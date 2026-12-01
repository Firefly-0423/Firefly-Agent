import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { app } from "electron";
import type { PluginPromptMode } from "../../../shared/plugin-host-events";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { computeInitialNextFireAt, normalizeOverdueNextFireAt } from "./schedule-calculator";
import { cleanToolIds, readConversationMode, readToolScope, validateSchedule } from "./schedule-validation";
import { buildRunReservationKey, createWorkspaceAutoStore } from "./workspace-auto-store";
import { computeExecutionSpecFingerprint, taskExecutionSpec } from "./execution-spec";
import type { NewScheduledTaskInput, RunReservationRequest, RunReservationResult, ScheduledTask, ScheduledTaskHistoryEntry, ScheduledTaskPatch, WorkspaceAutoTaskRow } from "../../platform/schedule/schedule-types";
export { validateSchedule };
interface StoreDeps {
    tasksFile: string;
    historyFile: string;
    workspaceAutoFile?: string;
    now: () => Date;
    id: () => string;
}
const PROCESS_INSTANCE = `${process.pid}:${performance.timeOrigin}`;
const MAX_HISTORY_PER_JOB = 50;
const MAX_HISTORY_TOTAL = 1000;
function systemPorts(): StoreDeps {
    const userDataDir = app.getPath("userData");
    return {
        tasksFile: path.join(userDataDir, "scheduled-tasks.json"),
        historyFile: path.join(userDataDir, "scheduled-tasks-history.jsonl"),
        workspaceAutoFile: path.join(userDataDir, "scheduled-tasks-workspace-auto.json"),
        now: () => new Date(),
        id: () => `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
}
function prepareDirectory(filename: string): void {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
}
function decodeJob(candidate: unknown): ScheduledTask | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
        return null;
    const raw = candidate as Record<string, unknown>;
    if (
        raw.tier !== undefined
        || raw.grant !== undefined
        || raw.workspaceGrant !== undefined
        || raw.staged !== undefined
        || raw.workspaceCanonicalPath !== undefined
        || raw.workspaceRootIdentity !== undefined
        || raw.policyVersion !== undefined
        || (typeof raw.schemaVersion === "number" && raw.schemaVersion > 1)
    ) {
        return null;
    }
    const job = candidate as Partial<ScheduledTask>;
    if (typeof job.id !== "string" || !job.id.trim())
        return null;
    if (typeof job.title !== "string" || typeof job.prompt !== "string")
        return null;
    if (!job.schedule)
        return null;
    try {
        validateSchedule(job.schedule);
    }
    catch {
        return null;
    }
    const pluginOwner = typeof job.ownerPluginId === "string" && job.ownerPluginId.trim() ? job.ownerPluginId : undefined;
    return {
        id: job.id,
        title: job.title.trim(),
        prompt: job.prompt.trim(),
        enabled: pluginOwner ? false : job.enabled !== false,
        schedule: job.schedule,
        nextFireAt: typeof job.nextFireAt === "string" ? job.nextFireAt : null,
        lastFiredAt: typeof job.lastFiredAt === "string" ? job.lastFiredAt : undefined,
        toolMode: pluginOwner ? "allow-list" : readToolScope(job.toolMode),
        allowedToolIds: cleanToolIds(Array.isArray(job.allowedToolIds) ? job.allowedToolIds : []),
        createdAt: typeof job.createdAt === "string" ? job.createdAt : new Date(0).toISOString(),
        updatedAt: typeof job.updatedAt === "string" ? job.updatedAt : new Date(0).toISOString(),
        ...(pluginOwner ? {
            ownerPluginId: pluginOwner,
            pluginUserEnabled: job.pluginUserEnabled === true,
            mode: (job.mode as unknown) === "learn" ? "work" : readConversationMode(job.mode),
            approvalFingerprint: typeof job.approvalFingerprint === "string" ? job.approvalFingerprint : "",
            ...(typeof job.executionGeneration === "string" && job.executionGeneration ? { executionGeneration: job.executionGeneration } : {}),
        } : {}),
    };
}
export function createSchedulerStore(ports: StoreDeps) {
    let jobs: ScheduledTask[] = [];
    let taskReadFailure: Error | undefined;
    let recoveryFailure: Error | undefined;
    let observers: Array<(upcoming: ScheduledTask[]) => void> = [];
    const workspaceAuto = createWorkspaceAutoStore(
        ports.workspaceAutoFile ?? path.join(path.dirname(ports.tasksFile), "scheduled-tasks-workspace-auto.json"),
    );
    const taskFile = new AtomicJsonStore<{
        tasks: unknown[];
    }>(ports.tasksFile, (candidate) => candidate !== null && typeof candidate === "object" && Array.isArray((candidate as {
        tasks?: unknown;
    }).tasks));
    function cloneJob(job: ScheduledTask): ScheduledTask {
        return { ...job, schedule: { ...job.schedule }, allowedToolIds: [...job.allowedToolIds] };
    }
    function requireTaskFile(): void {
        if (taskReadFailure)
            throw taskReadFailure;
    }
    function requireHistory(): void {
        if (recoveryFailure)
            throw recoveryFailure;
    }
    /** An unreadable workspace-auto file hides only workspace-auto rows; ordinary tasks must not depend on it. */
    function waReadable(): boolean {
        try {
            workspaceAuto.requireReadable();
            return true;
        }
        catch {
            return false;
        }
    }
    function listMergedTasks(): ScheduledTask[] {
        const activeWa = waReadable() ? workspaceAuto.getActiveTasks() : [];
        const waIds = new Set(activeWa.map((task) => task.id));
        const legacy = jobs.filter((job) => !waIds.has(job.id)).map(cloneJob);
        return [...legacy, ...activeWa.map(cloneJob)];
    }
    function publishJobs(): void {
        const snapshot = listMergedTasks();
        for (const observer of observers) {
            try {
                observer(snapshot.map(cloneJob));
            }
            catch (failure) {
                console.warn("[SchedulerStore] listener failed:", failure);
            }
        }
    }
    function persistJobs(upcoming: ScheduledTask[]): void {
        requireTaskFile();
        const persisted = upcoming.map(cloneJob);
        taskFile.write({ tasks: persisted });
        jobs = persisted;
        publishJobs();
    }
    function readJournal(): ScheduledTaskHistoryEntry[] {
        try {
            const contents = fs.readFileSync(ports.historyFile, "utf8");
            return contents.split(/\r?\n/)
                .filter(Boolean)
                .map((recordLine) => JSON.parse(recordLine) as ScheduledTaskHistoryEntry)
                .filter((row) => row && typeof row.taskId === "string");
        }
        catch (failure) {
            if ((failure as NodeJS.ErrnoException).code === "ENOENT")
                return [];
            throw new Error("SCHEDULER_HISTORY_UNAVAILABLE", { cause: failure });
        }
    }
    function replaceJournal(journal: ScheduledTaskHistoryEntry[]): void {
        const encoded = journal.map((row) => JSON.stringify(row)).join("\n") + (journal.length ? "\n" : "");
        const stagedFile = path.join(path.dirname(ports.historyFile), `.${path.basename(ports.historyFile)}.${randomUUID()}.tmp`);
        try {
            prepareDirectory(ports.historyFile);
            fs.writeFileSync(stagedFile, encoded, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
            fs.renameSync(stagedFile, ports.historyFile);
        }
        catch (failure) {
            try {
                fs.unlinkSync(stagedFile);
            }
            catch (removalFailure) {
                if ((removalFailure as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw new Error("SCHEDULER_HISTORY_WRITE_FAILED", {
                        cause: new AggregateError([failure, removalFailure]),
                    });
                }
            }
            throw new Error("SCHEDULER_HISTORY_WRITE_FAILED", { cause: failure });
        }
    }
    function reconcileJournal(): void {
        try {
            const journal = readJournal();
            let needsRewrite = false;
            const recovered = journal.map((row) => {
                if (row.status !== "running" || row.hostEpoch === PROCESS_INSTANCE)
                    return row;
                needsRewrite = true;
                return {
                    ...row,
                    status: "interrupted" as const,
                    executionOutcome: "unknown" as const,
                    externalEffectsMayContinue: true,
                    recoveredAt: ports.now().toISOString(),
                    reason: "host_interrupted",
                };
            });
            if (needsRewrite)
                replaceJournal(recovered);
            recoveryFailure = undefined;
        }
        catch (failure) {
            const alreadyKnown = failure instanceof Error && failure.message === "SCHEDULER_HISTORY_UNAVAILABLE";
            recoveryFailure = alreadyKnown
                ? failure : new Error("SCHEDULER_HISTORY_RECOVERY_FAILED", { cause: failure });
        }
    }
    function load(): void {
        try {
            const loaded = taskFile.read({ tasks: [] });
            jobs = loaded.tasks
                .map(decodeJob)
                .filter((job): job is ScheduledTask => job !== null)
                .map(cloneJob);
            taskReadFailure = undefined;
        }
        catch (failure) {
            taskReadFailure = new Error("SCHEDULER_TASKS_UNAVAILABLE", { cause: failure });
        }
        workspaceAuto.load();
        reconcileJournal();
    }
    function getTasks(): ScheduledTask[] {
        requireTaskFile();
        return listMergedTasks();
    }
    function allocateJobId(): string {
        const usedIds = new Set(listMergedTasks().map((job) => job.id));
        let candidate = ports.id();
        for (let attempt = 1; usedIds.has(candidate); attempt++) {
            candidate = `${ports.id()}-${attempt}`;
        }
        return candidate;
    }
    function addTask(request: NewScheduledTaskInput): ScheduledTask {
        requireTaskFile();
        const cleanTitle = String(request.title ?? "").trim();
        const cleanPrompt = String(request.prompt ?? "").trim();
        if (!cleanTitle)
            throw new Error("标题不能为空");
        if (!cleanPrompt)
            throw new Error("提示词不能为空");
        validateSchedule(request.schedule);
        if (request.mode !== undefined && readConversationMode(request.mode) === undefined) {
            throw new Error("会话模式无效");
        }
        const instant = ports.now();
        const upcoming = computeInitialNextFireAt(request.schedule, instant);
        if (request.schedule.kind === "once" && !upcoming)
            throw new Error("一次性任务时间必须晚于当前时间");
        const pluginOwner = typeof request.ownerPluginId === "string" && request.ownerPluginId.trim() ? request.ownerPluginId : undefined;
        const newJob: ScheduledTask = {
            id: allocateJobId(),
            title: cleanTitle,
            prompt: cleanPrompt,
            enabled: pluginOwner ? false : (request.enabled ?? true),
            schedule: request.schedule,
            nextFireAt: upcoming ? upcoming.toISOString() : null,
            toolMode: pluginOwner ? "allow-list" : readToolScope(request.toolMode),
            allowedToolIds: cleanToolIds(request.allowedToolIds ?? []),
            createdAt: instant.toISOString(),
            updatedAt: instant.toISOString(),
            ...(pluginOwner ? {
                ownerPluginId: pluginOwner,
                pluginUserEnabled: request.pluginUserEnabled === true,
                mode: readConversationMode(request.mode),
                approvalFingerprint: typeof request.approvalFingerprint === "string" ? request.approvalFingerprint : "",
                ...(typeof request.executionGeneration === "string" && request.executionGeneration ? { executionGeneration: request.executionGeneration } : {}),
            } : {}),
        };
        persistJobs([...jobs, newJob]);
        return cloneJob(newJob);
    }
    function buildUpdatedReplacement(previous: ScheduledTask, changes: ScheduledTaskPatch): ScheduledTask {
        const pluginManaged = previous.ownerPluginId !== undefined;
        const instant = ports.now();
        const plan = changes.schedule ?? previous.schedule;
        validateSchedule(plan);
        if (changes.mode !== undefined && readConversationMode(changes.mode) === undefined) {
            throw new Error("会话模式无效");
        }
        const cleanTitle = changes.title !== undefined ? String(changes.title).trim() : previous.title;
        const cleanPrompt = changes.prompt !== undefined ? String(changes.prompt).trim() : previous.prompt;
        if (!cleanTitle)
            throw new Error("标题不能为空");
        if (!cleanPrompt)
            throw new Error("提示词不能为空");
        const planChanged = changes.schedule !== undefined;
        const userEnabledNow = !pluginManaged && changes.enabled === true && previous.enabled === false;
        const pluginEnabledNow = pluginManaged && changes.pluginUserEnabled === true && previous.pluginUserEnabled !== true;
        let upcoming: Date | null;
        if (Object.prototype.hasOwnProperty.call(changes, "nextFireAt")) {
            upcoming = changes.nextFireAt ? new Date(changes.nextFireAt) : null;
        }
        else if (planChanged) {
            upcoming = computeInitialNextFireAt(plan, instant);
        }
        else {
            upcoming = previous.nextFireAt ? new Date(previous.nextFireAt) : null;
        }
        if (upcoming && Number.isNaN(upcoming.getTime()))
            upcoming = null;
        if (plan.kind === "once" && planChanged && !upcoming) {
            throw new Error("一次性任务时间必须晚于当前时间");
        }
        if (userEnabledNow || pluginEnabledNow) {
            if (!upcoming || Number.isNaN(upcoming.getTime())) {
                upcoming = computeInitialNextFireAt(plan, instant);
            }
            else if (upcoming.getTime() <= instant.getTime()) {
                upcoming = normalizeOverdueNextFireAt(plan, upcoming, instant);
            }
            if (plan.kind === "once" && (!upcoming || upcoming.getTime() <= instant.getTime()))
                upcoming = null;
        }
        return {
            ...previous,
            ...changes,
            title: cleanTitle,
            prompt: cleanPrompt,
            schedule: plan,
            nextFireAt: upcoming ? upcoming.toISOString() : null,
            enabled: pluginManaged ? false : (changes.enabled ?? previous.enabled),
            toolMode: pluginManaged ? "allow-list" : readToolScope(changes.toolMode ?? previous.toolMode),
            allowedToolIds: changes.allowedToolIds ? cleanToolIds(changes.allowedToolIds) : [...previous.allowedToolIds],
            updatedAt: instant.toISOString(),
        };
    }
    function updateTask(jobId: string, changes: ScheduledTaskPatch): ScheduledTask {
        requireTaskFile();
        const waRow = workspaceAuto.hasActiveRow(jobId) ? workspaceAuto.findRowByTaskId(jobId) : undefined;
        if (waRow && !waRow.staged) {
            const edited = buildUpdatedReplacement(waRow.task, changes);
            const executionChanged = computeExecutionSpecFingerprint(taskExecutionSpec(waRow.task)) !== computeExecutionSpecFingerprint(taskExecutionSpec(edited));
            // An execution edit must not run under the old consent, and a grant that is no longer active can never be revived by an edit.
            const grantActive = waRow.grant.state === "active";
            if (!executionChanged && grantActive) {
                workspaceAuto.updateRowTask(jobId, edited);
                publishJobs();
                return cloneJob(edited);
            }
            const replacement: ScheduledTask = {
                ...edited,
                pluginUserEnabled: false,
                nextFireAt: null,
                // The new spec is a new execution; keep the reviewed fingerprint so it never matches the unreviewed spec.
                approvalFingerprint: waRow.task.approvalFingerprint,
                executionGeneration: executionChanged ? randomUUID() : waRow.task.executionGeneration,
            };
            const grant = grantActive
                ? { ...waRow.grant, state: "revoked" as const, invalidatedReason: "unattended_grant_invalidated" as const }
                : waRow.grant;
            workspaceAuto.updateRowTask(jobId, replacement, grant);
            publishJobs();
            return cloneJob(replacement);
        }
        const position = jobs.findIndex((candidate) => candidate.id === jobId);
        if (position < 0)
            throw new Error("任务不存在");
        const replacement = buildUpdatedReplacement(jobs[position], changes);
        persistJobs([...jobs.slice(0, position), replacement, ...jobs.slice(position + 1)]);
        return cloneJob(replacement);
    }
    function deleteTask(jobId: string): boolean {
        requireTaskFile();
        const removedWa = waReadable() && workspaceAuto.deleteRow(jobId);
        const survivors = jobs.filter((candidate) => candidate.id !== jobId);
        if (survivors.length !== jobs.length) {
            persistJobs(survivors);
            return true;
        }
        if (removedWa) {
            publishJobs();
            return true;
        }
        return false;
    }
    function deleteTasksByOwner(ownerId: string): number {
        requireTaskFile();
        let removedWa = 0;
        if (waReadable()) {
            try {
                removedWa = workspaceAuto.deleteRowsByOwner(ownerId);
            } catch {
                // Workspace-auto grant file write failure must not block deleting ordinary plugin tasks on uninstall.
            }
        }
        const originalCount = jobs.length;
        const survivors = jobs.filter((candidate) => candidate.ownerPluginId !== ownerId);
        if (survivors.length !== originalCount) {
            persistJobs(survivors);
            return originalCount - survivors.length + removedWa;
        }
        if (removedWa > 0) {
            publishJobs();
        }
        return removedWa;
    }
    function toggleTask(jobId: string, active: boolean): ScheduledTask {
        return updateTask(jobId, { enabled: active });
    }
    function recordHistory(row: ScheduledTaskHistoryEntry): void {
        requireHistory();
        const existing = readJournal();
        const reserved = existing.find((historicalRow) => historicalRow.id === row.id && historicalRow.appointmentAt !== undefined);
        // A terminal write replaces the whole row; keep the identity the reservation stamped so dedupe still sees the run.
        const merged: ScheduledTaskHistoryEntry = reserved
            ? {
                ...row,
                firedAt: reserved.firedAt,
                appointmentAt: row.appointmentAt ?? reserved.appointmentAt,
                ...(row.executionGeneration ?? reserved.executionGeneration ? { executionGeneration: row.executionGeneration ?? reserved.executionGeneration } : {}),
                ...(row.grantId ?? reserved.grantId ? { grantId: row.grantId ?? reserved.grantId } : {}),
                ...(row.grantGeneration ?? reserved.grantGeneration ? { grantGeneration: row.grantGeneration ?? reserved.grantGeneration } : {}),
            }
            : row;
        const journal = existing.filter((historicalRow) => historicalRow.id !== row.id);
        journal.push(merged.status === "running" ? { ...merged, hostEpoch: PROCESS_INSTANCE } : merged);
        const grouped = new Map<string, ScheduledTaskHistoryEntry[]>();
        for (const row of journal) {
            const perJob = grouped.get(row.taskId);
            if (perJob)
                perJob.push(row);
            else
                grouped.set(row.taskId, [row]);
        }
        const retained = Array.from(grouped.values()).flatMap((perJob) => perJob.sort((left, right) => left.firedAt.localeCompare(right.firedAt)).slice(-MAX_HISTORY_PER_JOB));
        retained.sort((left, right) => left.firedAt.localeCompare(right.firedAt));
        replaceJournal(retained.slice(-MAX_HISTORY_TOTAL));
    }
    function getHistory(taskId: string, maximum = 10): ScheduledTaskHistoryEntry[] {
        requireHistory();
        return readJournal()
            .filter((row) => row.taskId === taskId)
            .sort((left, right) => right.firedAt.localeCompare(left.firedAt))
            .slice(0, maximum);
    }
    function onChange(observer: (upcoming: ScheduledTask[]) => void): () => void {
        observers.push(observer);
        return () => {
            observers = observers.filter((candidate) => candidate !== observer);
        };
    }
    function reserveRun(req: RunReservationRequest): RunReservationResult {
        requireHistory();
        const canonicalUtc = new Date(req.appointmentAt).toISOString();
        let result: RunReservationResult;
        if (!req.grantId && !waReadable()) {
            // The unreadable grant file cannot dedupe runs; an ordinary task falls back to its own history rows.
            const key = buildRunReservationKey(req);
            const prior = readJournal().find((row) => row.taskId === req.taskId
                && row.executionGeneration === req.executionGeneration
                && row.appointmentAt === canonicalUtc
                && (req.kind === "scheduled" || row.id === req.runId));
            result = prior
                ? { reserved: false, existingRunId: prior.id, reservationKey: key }
                : { reserved: true, runId: req.runId ?? ports.id(), reservationKey: key };
        }
        else {
            result = workspaceAuto.reserveRun({
                ...req,
                runId: req.runId ?? ports.id(),
                reservedAt: ports.now().toISOString(),
            });
        }
        if (!result.reserved) {
            return result;
        }
        recordHistory({
            id: result.runId,
            taskId: req.taskId,
            taskTitle: req.taskTitle,
            firedAt: canonicalUtc,
            appointmentAt: canonicalUtc,
            executionGeneration: req.executionGeneration,
            ...(req.grantId ? { grantId: req.grantId, grantGeneration: req.grantGeneration } : {}),
            status: "running",
            ...(req.reason ? { reason: req.reason } : {}),
            effectiveToolIds: [...req.effectiveToolIds],
        });
        return result;
    }
    function stageWorkspaceAutoTask(row: WorkspaceAutoTaskRow): WorkspaceAutoTaskRow {
        return workspaceAuto.stageRow(row);
    }
    function activateWorkspaceAutoTask(taskId: string, transactionId: string | undefined, nextFireAt: string | null): WorkspaceAutoTaskRow {
        const activated = workspaceAuto.activateRow(taskId, transactionId, nextFireAt);
        publishJobs();
        return activated;
    }
    function rollbackWorkspaceAutoTask(transactionId: string): boolean {
        return workspaceAuto.rollbackStaged(transactionId);
    }
    function invalidateWorkspaceAutoGrantsByOwner(ownerPluginId: string): WorkspaceAutoTaskRow[] {
        const invalidated = workspaceAuto.invalidateGrantsByOwner(ownerPluginId, ports.now().toISOString());
        if (invalidated.length > 0) {
            publishJobs();
        }
        return invalidated;
    }
    function invalidateWorkspaceAutoGrant(taskId: string): WorkspaceAutoTaskRow | undefined {
        const invalidated = workspaceAuto.invalidateGrantByTaskId(taskId, ports.now().toISOString());
        if (invalidated) {
            publishJobs();
        }
        return invalidated;
    }
    return {
        load,
        getTasks,
        addTask,
        updateTask,
        deleteTask,
        deleteTasksByOwner,
        toggleTask,
        recordHistory,
        getHistory,
        assertHistoryReady: requireHistory,
        reserveRun,
        stageWorkspaceAutoTask,
        activateWorkspaceAutoTask,
        rollbackWorkspaceAutoTask,
        invalidateWorkspaceAutoGrantsByOwner,
        invalidateWorkspaceAutoGrant,
        findWorkspaceAutoByTransaction: (txId: string) => workspaceAuto.findRowByTransaction(txId),
        isWorkspaceAutoTask: (taskId: string) => workspaceAuto.hasActiveRow(taskId),
        findWorkspaceAutoByTaskId: (taskId: string) => (waReadable() ? workspaceAuto.findRowByTaskId(taskId) : undefined),
        listStagedWorkspaceAutoTasks: () => workspaceAuto.getStagedRows(),
        getWorkspaceAutoRows: () => workspaceAuto.getRows(),
        onChange,
    };
}
let sharedRepository: ReturnType<typeof createSchedulerStore> | null = null;
export function getSchedulerStore(): ReturnType<typeof createSchedulerStore> {
    if (!sharedRepository)
        sharedRepository = createSchedulerStore(systemPorts());
    return sharedRepository;
}

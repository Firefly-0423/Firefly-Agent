import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ChatSession } from "../../../shared/chat-types";
import type { BoundSourceRef } from "../../../shared/memory-contracts";
import type { ReasoningPreference } from "../../../shared/reasoning";
import type {
  ConversationTranscriptStore,
  TranscriptMutation,
} from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import { HISTORY_PARTITION_SIZE } from "../../memory/context/history-session-selection";
import {
  createMemoryRunAuthority,
  type MemoryRunContext,
  type MemoryRunGrant,
} from "../../memory/context/main-memory-contracts";
import { createMemorySessionModes } from "../../memory/context/memory-session-modes";
import {
  openProductionMemoryBackend,
  type ProductionMemoryBackend,
} from "../../memory/context/production-memory-backend";
import { queryScopedHistory } from "../../memory/context/scoped-history-query";
import { parseHistoryTimeIntent } from "../../memory/core/history-time-intent";
import { createMainActorAuthority } from "../../memory/core/main-actor-authority";
import { canonicalJson } from "../../memory/core/repository-types";
import {
  historyOriginEvent,
  type HistoryAffiliation,
  type HistoryAudience,
  type HistoryProjectAncestor,
} from "../../memory/history/history-origins";
import { createMainHistory } from "../../memory/history/main-history";
import {
  createNativeHistoryProvider,
  type HistoryCaptureAuthority,
} from "../../memory/history/native-history-provider";
import { createMainPolicy } from "../../memory/policy/main-policy";
import { projectKeyForWorkspaceRoot } from "../../memory/policy/project-scope";
import { createMainFactSelector } from "../../memory/recall/main-fact-selector";
import { createMainRecall } from "../../memory/recall/main-recall";
import {
  createCliUserSourceProvider,
  createMainCliSessionAuthority,
} from "../../memory/sources/main-cli-session-authority";
import { createMainSourceRegistry } from "../../memory/sources/source-registry";
import type { ModelSettings } from "../../model/config/model-settings";
import type { WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
import type { TranscriptRunReader } from "../loop/conversation-transcript-context";
import { readTranscriptSinkBinding } from "../loop/transcript-sink";
import type { FireflyRunOptions } from "../runtime/firefly-agent";
import { createDefaultRunCapture } from "./default-run-capture";
import { createMainMemoryRuntime, type MainMemoryRun } from "./main-memory-runtime";
import { createProductionModelRegistry } from "./production-model-registry";

/**
 * 与桌面版共享同一本地用户 profile 作用域、主体与会话源命名空间
 * （使 MainContext.readFactSupports 与 F2 历史检索能实时核验桌面/CLI 历史源的存活与归属），
 * 但使用完全独立的 MainCliSessionAuthority（surface="cli"）与 entry="cli"，绝不伪造桌面窗口身份。
 */
export const CLI_SHARED_MEMORY_SCOPE = "desktop-local-profile-v1";
export const CLI_SHARED_MEMORY_ACTOR = "desktop-local-user-v1";
export const CLI_USER_SOURCE_PROVIDER = "desktop-chat-user-v1";

/**
 * F1 首版 B 方案明确告知模型当前仅支持只读召回：
 * 严禁向用户声称已记住或保存了新的长期偏好/事实。
 */
export const CLI_READONLY_MEMORY_NOTICE =
  "[CLI 记忆边界] 当前 CLI 首版处于 F1 只读召回模式：已授权的历史长期记忆可正常参考，但不会自动写入或更新新的长期记忆。若用户要求记住、修改或遗忘长期偏好，请如实说明 CLI 首版暂不支持写入长期记忆，切勿声称已记住新内容。";

export interface CliRunOverrides {
  modelProfileId?: string;
  reasoning?: ReasoningPreference;
}

export interface MainCliReadonlyMemoryOptions {
  isPrimaryLockOwned: () => boolean;
  getSession: (id: string) => ChatSession | undefined | null;
  getSessionKind?: (id: string) => { mode: ChatSession["mode"]; temporary: boolean } | null;
  listSessionIds: () => string[];
  lookupSessionTitles?: (ids: readonly string[]) => Map<string, string>;
  captureWorkspaceBindingForRun?: (id: string, mode: ChatSession["mode"]) => WorkspaceRunAuthority | null | undefined;
  store: ConversationTranscriptStore;
  runReader?: TranscriptRunReader;
  settings: () => ModelSettings;
  openBackend?: () => Promise<ProductionMemoryBackend>;
  clock?: () => number;
  timeZone?: string;
}

const fail = (code = "MEMORY_CLI_SESSION_DENIED"): never => {
  throw Error(code);
};

interface OriginClaim {
  mode: ChatSession["mode"];
  audience: HistoryAudience;
  bindingId?: string;
  check: () => boolean;
}

interface SessionActorState {
  sessionId: string;
  actor: object;
  native: ReturnType<typeof createNativeHistoryProvider>;
  releaseObserver?: () => void;
  active: boolean;
  pendingInvalidation: boolean;
  destructiveEpoch: number;
  eventEpochs: Map<string, number>;
}

interface CliRunAdmission {
  grant: object;
  signal: AbortSignal;
  revision: number;
  modelProfileId?: string;
  reasoning?: ReasoningPreference;
}

/**
 * CLI-0 受控只读记忆与 F2 历史检索运行时（F1 选 B + F2 只读历史）：
 * - 复用同一加密 SQLite 记忆库与 MainFactSelector 召回已授权 F1 长期记忆；
 * - 接入 MainHistory + NativeHistoryProvider + queryScopedHistory 检索已授权跨会话 F2 历史（遵循项目隔离与 includeCurrent:false）；
 * - 接入 transcriptLineage 启用 DeepSeek 等原生思考续聊签名与校验；
 * - 支持单次运行临时切换 modelProfileId 与 reasoning，仅进程内存生效，绝不改写桌面 model-settings.json；
 * - 物理禁写 F1 长期记忆（不挂载 coordinator / natural 队列 / explicit 写入），不伪造桌面窗口授权。
 */
export function createMainCliReadonlyMemory(options: MainCliReadonlyMemoryOptions) {
  const clock = options.clock ?? Date.now;
  const sessionModes = createMemorySessionModes();
  const authority = createMainCliSessionAuthority({
    enabled: true,
    scopeKey: CLI_SHARED_MEMORY_SCOPE,
    actorKey: CLI_SHARED_MEMORY_ACTOR,
    allowedModes: ["chat", "work", "code"],
    isPrimaryLockOwned: options.isPrimaryLockOwned,
    getSession: options.getSession,
  })!;

  const admissions = new Map<string, CliRunAdmission>();
  const models = createProductionModelRegistry({ settings: options.settings });
  // 每个带临时 reasoning 覆盖的运行独享自己的只读模型注册表视图，彻底隔离并发多会话，绝不互相覆盖 revision/fingerprint
  const runRegistries = new Map<string, ReturnType<typeof createProductionModelRegistry>>();

  function createRunModelRegistry(profileId: string, reasoning: ReasoningPreference) {
    return createProductionModelRegistry({
      settings: () => {
        const base = options.settings();
        if (!base.modelProfiles?.length) return base;
        let changed = false;
        const modelProfiles = base.modelProfiles.map((profile) => {
          if (profile.id !== profileId) return profile;
          changed = true;
          return { ...profile, reasoning };
        });
        if (!changed) return base;
        return {
          ...base,
          modelProfiles,
          ...(base.profileId === profileId ? { reasoning } : {}),
        };
      },
    });
  }

  function releaseRunRegistry(runId: string): void {
    const reg = runRegistries.get(runId);
    if (reg) {
      runRegistries.delete(runId);
      reg.close();
    }
  }
  const source = createCliUserSourceProvider({
    authority,
    providerId: CLI_USER_SOURCE_PROVIDER,
    scopeKey: CLI_SHARED_MEMORY_SCOPE,
    clock,
    ...(options.timeZone ? { timeZone: () => options.timeZone! } : {}),
    isOwnedSession: (id) => {
      const session = options.getSession(id);
      return !!session && session.temporary !== true;
    },
    readUser: ({ sessionId, messageId }) => {
      const session = options.getSession(sessionId);
      const message = session?.messages.find((item) => item.id === messageId);
      if (!message || message.role !== "user" || typeof message.content !== "string") return null;
      return { role: "user", text: message.content };
    },
  });

  const records = new Map<string, SessionActorState>();
  const pinnedHistoryRefs = new Map<string, number>();
  const pinnedByRun = new Map<string, Set<string>>();
  const freshHistoryModes = new Map<string, ChatSession["mode"]>();
  const originalHistoryUsers = new Map<string, { turnId: string; textDigest: string; origin: OriginClaim }>();
  const pendingUserOrigins = new WeakMap<object, { sessionId: string; turnId: string; textDigest: string; origin: OriginClaim }>();
  const historyRunScopes = new WeakMap<object, { others: Map<string, HistoryCaptureAuthority>; busyOthers: Set<string> }>();
  const captureTargets = new WeakMap<Readonly<MemoryRunContext>, ReturnType<typeof readTranscriptSinkBinding>>();
  const opening = new Set<Promise<unknown>>();
  let admissionRevision = 0;
  let closing = false;
  let closePromise: Promise<void> | undefined;

  function isHistoryPinned(sessionId: string): boolean {
    return (pinnedHistoryRefs.get(sessionId) ?? 0) > 0;
  }

  function pinHistorySession(runId: string, targetSessionId: string): void {
    let set = pinnedByRun.get(runId);
    if (!set) {
      set = new Set<string>();
      pinnedByRun.set(runId, set);
    }
    if (set.has(targetSessionId)) return;
    set.add(targetSessionId);
    pinnedHistoryRefs.set(targetSessionId, (pinnedHistoryRefs.get(targetSessionId) ?? 0) + 1);
  }

  async function flushPendingInvalidation(sessionId: string): Promise<void> {
    if (isHistoryPinned(sessionId)) return;
    const state = records.get(sessionId);
    if (!state || !state.pendingInvalidation) return;
    state.pendingInvalidation = false;
    try {
      await state.native.invalidate("append");
    } catch {
      // 关闭或失效竞态时忽略
    }
  }

  async function unpinHistorySession(runId: string, targetSessionId: string): Promise<void> {
    const set = pinnedByRun.get(runId);
    if (!set || !set.delete(targetSessionId)) return;
    if (set.size === 0) pinnedByRun.delete(runId);
    const next = (pinnedHistoryRefs.get(targetSessionId) ?? 1) - 1;
    if (next > 0) {
      pinnedHistoryRefs.set(targetSessionId, next);
      return;
    }
    pinnedHistoryRefs.delete(targetSessionId);
    await flushPendingInvalidation(targetSessionId);
  }

  async function releaseRunHistoryPins(runId: string): Promise<void> {
    const set = pinnedByRun.get(runId);
    if (!set) return;
    const targets = [...set];
    pinnedByRun.delete(runId);
    const toFlush: string[] = [];
    for (const targetSessionId of targets) {
      const next = (pinnedHistoryRefs.get(targetSessionId) ?? 1) - 1;
      if (next > 0) {
        pinnedHistoryRefs.set(targetSessionId, next);
      } else {
        pinnedHistoryRefs.delete(targetSessionId);
        toFlush.push(targetSessionId);
      }
    }
    await Promise.allSettled(toFlush.map((sessionId) => flushPendingInvalidation(sessionId)));
  }

  type CoreResources = {
    backend: ProductionMemoryBackend;
    actorAuthority: ReturnType<typeof createMainActorAuthority>;
    registry: ReturnType<typeof createMainSourceRegistry>;
    access: object;
    policy: ReturnType<typeof createMainPolicy>;
    recall: ReturnType<typeof createMainRecall>;
    history: ReturnType<typeof createMainHistory>;
    selector: ReturnType<typeof createMainFactSelector>;
    runAuthority: ReturnType<typeof createMemoryRunAuthority>;
    runtime: ReturnType<typeof createMainMemoryRuntime>;
  };

  let boot: Promise<CoreResources> | undefined;

  function selectedProfile(sessionId: string, admission?: CliRunAdmission): string {
    const session = options.getSession(sessionId);
    const settings = options.settings();
    const candidate =
      admission?.modelProfileId
      ?? session?.modelProfileId
      ?? settings.defaultModelProfileId
      ?? settings.modelProfiles?.[0]?.id;
    if (!candidate) return fail("MEMORY_RUN_PROFILE_DENIED");
    return candidate;
  }

  function isOwnedPersistentSession(sessionId: string): boolean {
    const kind = options.getSessionKind?.(sessionId);
    if (kind) return !kind.temporary;
    const session = options.getSession(sessionId);
    return !!session && session.temporary !== true;
  }

  function projectOf(sessionId: string): string | undefined {
    const session = options.getSession(sessionId);
    if (!session || (session.mode !== "work" && session.mode !== "code")) return undefined;
    const root = session.workspaceBinding?.workspaceRoot;
    return typeof root === "string" && root.trim() ? projectKeyForWorkspaceRoot(root) : undefined;
  }

  function historyClaim(
    id: string,
    mode: ChatSession["mode"],
    original: WorkspaceRunAuthority | null | undefined,
  ): OriginClaim | undefined {
    let valid = true;
    const current = () =>
      valid
      && (valid = isOwnedPersistentSession(id) && (options.getSessionKind?.(id)?.mode ?? options.getSession(id)?.mode) === mode);
    if (mode === "chat") return { mode, audience: { kind: "global" }, check: current };
    if (!original?.binding.bindingId || !original.directoryCurrent()) return undefined;
    try {
      const stat = fs.statSync(original.binding.workspaceRoot, { bigint: true });
      const key = [stat.dev, stat.ino].join(":");
      if (!stat.isDirectory() || !original.observedDirectoryKey(key)) return undefined;
      const audience = {
        kind: "project" as const,
        projectKey: projectKeyForWorkspaceRoot(original.binding.workspaceRoot),
        directoryKey: createHash("sha256").update(key).digest("hex"),
      };
      return {
        mode,
        audience,
        bindingId: original.binding.bindingId,
        check: () => current() && (valid = original.directoryCurrent()),
      };
    } catch {
      return undefined;
    }
  }

  function currentHistoryClaim(id: string): OriginClaim | undefined {
    const mode = options.getSessionKind?.(id)?.mode ?? options.getSession(id)?.mode;
    if (!mode) return undefined;
    return historyClaim(id, mode, mode === "chat" ? undefined : options.captureWorkspaceBindingForRun?.(id, mode));
  }

  function sameHistoryClaim(a: OriginClaim, b: OriginClaim): boolean {
    return a.mode === b.mode && a.bindingId === b.bindingId && canonicalJson(a.audience) === canonicalJson(b.audience);
  }

  function requireAdmission(sessionId: string): CliRunAdmission {
    if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
    const admission = admissions.get(sessionId);
    if (!admission) return fail("MEMORY_CLI_SESSION_DENIED");
    authority.require(admission.grant, sessionId);
    return admission;
  }

  async function beforeCanonicalMutation(
    state: SessionActorState,
    kind: TranscriptMutation,
    entry?: TranscriptEntry,
    ticket?: object,
  ): Promise<void> {
    let epoch: number | undefined;
    if (entry && !entry.id.startsWith("backfill:v1:")) {
      const core = await boot;
      if (!core) return fail("MEMORY_CONTEXT_CAPTURE_UNSUPPORTED");
      const actor = core.actorAuthority.requireActor(state.actor);
      epoch = await core.actorAuthority.coordinate(() =>
        core.backend.transport.policyCommand({
          kind: "generation",
          scopeKey: actor.scopeKey,
          body: { actorKey: actor.actorKey },
        }),
      ) as number;
      if (!Number.isSafeInteger(epoch) || epoch < 0) return fail("MEMORY_CONTEXT_INPUT_INVALID");
    }
    const isDestructive = kind === "delete" || kind === "repair" || entry?.kind === "turn_rewind";
    if (isDestructive) state.destructiveEpoch += 1;
    if (!isDestructive && isHistoryPinned(state.sessionId)) {
      // 另一笔在途运行正持有本会话的前缀验证证据：纯追加（非 rewind/delete/repair）推迟到在途运行结束后再失效，
      // 避免打断在途会话；所有破坏性变更仍立即失效并退役 origin。
      state.pendingInvalidation = true;
    } else {
      state.pendingInvalidation = false;
      await state.native.beforeMutation(kind, entry, ticket);
    }
    if (kind === "delete" || kind === "repair") state.eventEpochs.clear();
    if (epoch !== undefined && entry) state.eventEpochs.set(entry.id, epoch);
  }

  function nativeObserver(id: string, state: SessionActorState): void {
    if (closing || state.active || state.releaseObserver) return;
    if (typeof options.store.observeMutations !== "function") return;
    state.releaseObserver = options.store.observeMutations(id, (kind, entry, ticket) =>
      beforeCanonicalMutation(state, kind, entry, ticket),
    );
  }

  function resources(): Promise<CoreResources> {
    if (closing) return Promise.reject(Error("MEMORY_CONTEXT_RUNTIME_CLOSED"));
    boot ??= (async () => {
      const backend = await (options.openBackend ?? openProductionMemoryBackend)();
      try {
        const actorAuthority = createMainActorAuthority({
          resolveActor: (scope, id) =>
            scope === CLI_SHARED_MEMORY_SCOPE && id.providerId === CLI_USER_SOURCE_PROVIDER ? CLI_SHARED_MEMORY_ACTOR : null,
        });
        const registry = createMainSourceRegistry(backend.transport, { coordinate: actorAuthority.coordinate });
        const access = registry.authority.access(CLI_SHARED_MEMORY_SCOPE);
        const policy = createMainPolicy({
          registry,
          transport: backend.transport,
          actorAuthority,
          resolveActor: (scope, id) =>
            scope === CLI_SHARED_MEMORY_SCOPE && id.providerId === CLI_USER_SOURCE_PROVIDER ? CLI_SHARED_MEMORY_ACTOR : null,
        });
        const recall = createMainRecall({ actorAuthority, transport: backend.transport });
        const history = createMainHistory({
          actorAuthority,
          registry,
          transport: backend.transport,
          localRetrieval: backend.localRetrieval,
        });
        const selector = createMainFactSelector({ actorAuthority, registry, policy, recall });

        const runAuthority = createMemoryRunAuthority({
          actors: actorAuthority,
          sessionModes,
          resolveProfile: (id, identity) =>
            (identity ? runRegistries.get(identity.runId) : undefined)?.profile(id) ?? models.profile(id),
          resolveEntry: (identity, actor) => {
            if (identity.entry !== "cli" || actor.providerId !== CLI_USER_SOURCE_PROVIDER) return null;
            const admission = admissions.get(identity.sessionId);
            if (!admission) return null;
            try {
              const binding = authority.require(admission.grant, identity.sessionId);
              if (binding.scopeKey !== actor.scopeKey || binding.actorKey !== actor.actorKey) return null;
              if (selectedProfile(identity.sessionId, admission) !== identity.modelProfileId) return null;
              return { revision: admission.revision, signal: admission.signal };
            } catch {
              return null;
            }
          },
          canRead: (actor, target) => {
            if (
              actor.providerId !== CLI_USER_SOURCE_PROVIDER
              || target.providerId !== CLI_USER_SOURCE_PROVIDER
              || actor.scopeKey !== CLI_SHARED_MEMORY_SCOPE
              || target.scopeKey !== CLI_SHARED_MEMORY_SCOPE
              || actor.actorKey !== CLI_SHARED_MEMORY_ACTOR
              || target.actorKey !== CLI_SHARED_MEMORY_ACTOR
            ) {
              return false;
            }
            if (!isOwnedPersistentSession(target.sessionId)) return false;
            const targetProject = projectOf(target.sessionId);
            const actorProject = projectOf(actor.sessionId);
            return targetProject === undefined || targetProject === actorProject;
          },
        });

        const runtime = createMainMemoryRuntime({
          transcriptLineage: (id) => options.store.continuationLineage(id),
          actorAuthority,
          registry,
          transport: backend.transport,
          runAuthority,
          clock,
          resolveModel: (grant, localRunWindow, ollamaRunCapacity, target) => {
            const run = runAuthority.require(grant);
            const registryForRun = runRegistries.get(run.identity.runId) ?? models;
            return registryForRun.bind(run.identity.modelProfileId, localRunWindow, ollamaRunCapacity, target);
          },
          createCapture: ({ context, run }) => {
            const id = run.identity.sessionId;
            const target = captureTargets.get(run);
            if (!target) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
            const state = records.get(id);
            if (!state) return fail("MEMORY_CLI_SESSION_DENIED");
            state.releaseObserver?.();
            state.releaseObserver = undefined;

            const capture = createDefaultRunCapture({
              context,
              actorAuthority,
              actorToken: run.actorToken,
              registry,
              store: options.store,
              runReader: options.runReader,
              conversationId: id,
              runId: run.identity.runId,
              assistantTurnId: target.assistantTurnId,
              observedEventEpochs: state.eventEpochs,
              beforeMutation: (kind, entry, ticket) => beforeCanonicalMutation(state, kind, entry, ticket),
              // F1 首版 B 方案：仅提供只读 selector 与 sourceNotice，严格不传入写入型 coordinator！
              facts: {
                currentUserSource: async ({ userTurnId }): Promise<BoundSourceRef> => {
                  const admission = requireAdmission(id);
                  authority.require(admission.grant, id);
                  return registry.capture(
                    access,
                    source.token,
                    { providerId: CLI_USER_SOURCE_PROVIDER, sessionId: id, messageId: userTurnId },
                  );
                },
                sourceNotice: () => CLI_READONLY_MEMORY_NOTICE,
                selector,
                limits: { maxFacts: 12 },
              },
              // F2 授权跨会话只读历史检索（严格项目隔离、includeCurrent:false、无伪造桌面身份）
              history: {
                query: async (current, signal) => {
                  const assertCurrent = () => {
                    requireAdmission(id);
                    if (signal?.aborted) fail("MEMORY_CONTEXT_CANCELLED");
                  };
                  await releaseRunHistoryPins(run.identity.runId);
                  assertCurrent();
                  const scoped = historyRunScopes.get(run);
                  const actors = run.readActorTokens.filter((token) => {
                    const other = actorAuthority.requireActor(token);
                    return other.sessionId !== id && (scoped?.others.has(other.sessionId) || scoped?.busyOthers.has(other.sessionId));
                  });
                  if (!actors.length) return { tokens: [], coverage: "complete" as const };
                  const timeIntent = parseHistoryTimeIntent(
                    current.userText,
                    clock(),
                    options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
                  );
                  let titles: Map<object, string> | undefined;
                  if (actors.length > HISTORY_PARTITION_SIZE && options.lookupSessionTitles) {
                    const ids = actors.map((token) => actorAuthority.requireActor(token).sessionId);
                    const byId = options.lookupSessionTitles(ids);
                    titles = new Map<object, string>();
                    for (const token of actors) {
                      const title = byId.get(actorAuthority.requireActor(token).sessionId);
                      if (title) titles.set(token, title);
                    }
                  }
                  let totalHits = 0;
                  const result = await queryScopedHistory({
                    actors,
                    assertCurrent,
                    selection: { text: current.userText, titles: titles ?? new Map() },
                    ...(timeIntent ? { timeIntent: { label: timeIntent.label } } : {}),
                    capture: async (token) => {
                      const other = actorAuthority.requireActor(token);
                      const historical = records.get(other.sessionId);
                      if (!historical || historical.actor !== token || other.sessionId === id) {
                        return fail("MEMORY_ACTOR_DENIED");
                      }
                      if (admissions.has(other.sessionId) || historical.active || isHistoryPinned(other.sessionId)) {
                        return { status: "coverage-insufficient" as const, diagnostics: ["MEMORY_HISTORY_COVERAGE_INSUFFICIENT"] };
                      }
                      const original = scoped?.others.get(other.sessionId);
                      if (!original?.check()) {
                        return { status: "coverage-insufficient" as const, diagnostics: ["MEMORY_HISTORY_ORIGIN_UNPROVEN"] };
                      }
                      await flushPendingInvalidation(other.sessionId);
                      if (admissions.has(other.sessionId) || historical.active || isHistoryPinned(other.sessionId)) {
                        return { status: "coverage-insufficient" as const, diagnostics: ["MEMORY_HISTORY_COVERAGE_INSUFFICIENT"] };
                      }
                      pinHistorySession(run.identity.runId, other.sessionId);
                      try {
                        const captured = await historical.native.capture(signal, original);
                        if (captured.status !== "captured") {
                          await unpinHistorySession(run.identity.runId, other.sessionId);
                        }
                        return captured;
                      } catch (error) {
                        await unpinHistorySession(run.identity.runId, other.sessionId);
                        const code = error instanceof Error ? error.message : "";
                        if (
                          !signal?.aborted
                          && (code === "MEMORY_HISTORY_CANCELLED" || code === "MEMORY_HISTORY_STALE")
                          && (admissions.has(other.sessionId) || historical.active || !original.check())
                        ) {
                          return { status: "coverage-insufficient" as const, diagnostics: ["MEMORY_HISTORY_COVERAGE_INSUFFICIENT"] };
                        }
                        throw error;
                      }
                    },
                    query: async (covered) => {
                      const partition = history.grantSessions(state.actor, covered, { includeCurrent: false });
                      const retrieved = await history.query(state.actor, {
                        query: current.userText,
                        scope: partition,
                        signal,
                        ...(timeIntent ? { temporal: timeIntent.query } : {}),
                      });
                      totalHits += retrieved.hits.length;
                      return {
                        evidence: retrieved.evidence,
                        status: retrieved.status,
                        hitCount: retrieved.hits.length,
                        excerpted: retrieved.hits.filter((hit) => hit.document.excerpt !== undefined).length,
                        ...(retrieved.temporal ? { temporal: retrieved.temporal } : {}),
                      };
                    },
                  });
                  // 零命中且完整覆盖时无需把空闲会话的证据见证钉到本轮快照，立即释放历史 pin
                  if (totalHits === 0 && result.coverage.status === "complete") {
                    await releaseRunHistoryPins(run.identity.runId);
                    return {
                      tokens: [],
                      ...(result.notice ? { notice: result.notice } : {}),
                      coverage: "complete" as const,
                    };
                  }
                  if (result.tokens.length === 0) {
                    await releaseRunHistoryPins(run.identity.runId);
                  }
                  return {
                    tokens: result.tokens,
                    ...(result.notice ? { notice: result.notice } : {}),
                    coverage: result.coverage.status === "complete" ? ("complete" as const) : ("partial" as const),
                  };
                },
              },
            });

            return {
              ...capture,
              async close() {
                try {
                  await capture.close?.();
                } finally {
                  captureTargets.delete(run);
                  historyRunScopes.delete(run);
                  await releaseRunHistoryPins(run.identity.runId);
                  nativeObserver(id, state);
                }
              },
            };
          },
          close: async () => undefined,
        });

        return { backend, actorAuthority, registry, access, policy, recall, history, selector, runAuthority, runtime };
      } catch (error) {
        await backend.close().catch(() => undefined);
        throw error;
      }
    })();
    return boot;
  }

  async function ensureSessionRecord(core: CoreResources, sessionId: string): Promise<SessionActorState> {
    const existing = records.get(sessionId);
    if (existing) return existing;
    sessionModes.bind(sessionId, "persistent");
    const actor = core.actorAuthority.bindActor(
      core.access,
      source.token,
      { providerId: CLI_USER_SOURCE_PROVIDER, sessionId, messageId: "session-root" },
      { sessionMode: "persistent", project: () => projectOf(sessionId) },
    );
    const native = createNativeHistoryProvider({
      requireAffiliation: true,
      preserveAppendOnlyPrefixOnRefresh: true,
      actorAuthority: core.actorAuthority,
      actorToken: actor,
      store: options.store,
      history: core.history,
      endpointFactory: core.backend.endpointFactory,
      deadlineMs: 30_000,
    });
    const state: SessionActorState = { sessionId, actor, native, active: false, pendingInvalidation: false, destructiveEpoch: 0, eventEpochs: new Map() };
    records.set(sessionId, state);
    nativeObserver(sessionId, state);
    return state;
  }

  async function open(input: FireflyRunOptions): Promise<MainMemoryRun> {
    const id = input.conversationId;
    if (!id) return fail();
    const admission = requireAdmission(id);
    const runMode = options.getSessionKind?.(id)?.mode ?? options.getSession(id)?.mode;
    const receiver = runMode ? historyClaim(id, runMode, input.workspaceAuthority) : undefined;
    if (!input.runId || !input.transcriptSink) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    const target = readTranscriptSinkBinding(input.transcriptSink, options.store);
    if (target.conversationId !== id || target.runId !== input.runId) {
      return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    }

    const originalUser = originalHistoryUsers.get(id);
    const freshMode = freshHistoryModes.get(id);
    originalHistoryUsers.delete(id);
    freshHistoryModes.delete(id);

    const profileId = selectedProfile(id, admission);
    const core = await resources();
    requireAdmission(id);
    const state = await ensureSessionRecord(core, id);
    if (state.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
    state.active = true;

    let grant: MemoryRunGrant | undefined;
    let run: Readonly<MemoryRunContext> | undefined;
    try {
      if (isHistoryPinned(id)) {
        state.pendingInvalidation = true;
      } else {
        state.pendingInvalidation = false;
        await state.native.invalidate("grant-change");
      }
      requireAdmission(id);

      const currentProject = projectOf(id);
      const others = [...new Set(options.listSessionIds())].filter((otherId) => {
        if (otherId === id || !isOwnedPersistentSession(otherId)) return false;
        const otherProject = projectOf(otherId);
        if (otherProject !== undefined && otherProject !== currentProject) return false;
        return options.getSession(otherId)?.messages.some((m) => m.role === "user") ?? false;
      });

      const claims = new Map<string, OriginClaim>();
      for (const otherId of others) {
        const origin = currentHistoryClaim(otherId);
        if (!origin?.check()) continue;
        if (
          origin.audience.kind === "project"
          && (!receiver || receiver.audience.kind !== "project" || canonicalJson(receiver.audience) !== canonicalJson(origin.audience))
        ) {
          continue;
        }
        claims.set(otherId, origin);
      }

      const historicalScopes = new Map<string, HistoryCaptureAuthority & { incarnation: string }>();
      const actorKey = core.actorAuthority.requireActor(state.actor).actorKey;
      const checkProjectAncestors = (ancestors: readonly HistoryProjectAncestor[]) =>
        ancestors.every((ancestor) => {
          if (ancestor.actorKey !== actorKey || ancestor.providerId !== CLI_USER_SOURCE_PROVIDER || ancestor.sessionId === id) {
            return false;
          }
          const original = historicalScopes.get(ancestor.sessionId);
          return original?.audience.kind === "project" && original.incarnation === ancestor.incarnation && original.check();
        });

      const readActorTokens: object[] = [];
      const busyOthers = new Set<string>();
      for (const otherId of others) {
        const otherState = await ensureSessionRecord(core, otherId);
        readActorTokens.push(otherState.actor);
        const origin = claims.get(otherId);
        const lifecycle = origin && typeof options.store.captureHistoryOriginLifecycle === "function"
          ? options.store.captureHistoryOriginLifecycle(otherId)
          : undefined;
        if (!origin?.check()) continue;
        if (!lifecycle?.current()) {
          // 候选会话正处于并发活跃或历史 pin 状态导致暂时无法捕获 lifecycle 时，仍保留进候选集，
          // 由 queryScopedHistory 如实回报 coverage-insufficient（partial），绝不静默伪装成完整覆盖。
          if (admissions.has(otherId) || otherState.active || isHistoryPinned(otherId)) {
            busyOthers.add(otherId);
          }
          continue;
        }
        const capturedDestructiveEpoch = otherState.destructiveEpoch;
        const capturedIncarnation = lifecycle.incarnation;
        historicalScopes.set(otherId, {
          audience: origin.audience,
          incarnation: capturedIncarnation,
          check: () =>
            !closing
            && records.get(otherId) === otherState
            && otherState.destructiveEpoch === capturedDestructiveEpoch
            && options.store.historyOriginIncarnation(otherId) === capturedIncarnation
            && origin.check()
            && (!receiver || receiver.check()),
          checkProjectAncestors,
        });
      }

      // 为 CLI 新写入的规范事件签发真实 historyAffiliation，使其后续也可被跨会话 F2 历史安全检索
      const incarnation = typeof options.store.historyOriginIncarnation === "function"
        ? options.store.historyOriginIncarnation(id)
        : undefined;
      let originalEvent: ReturnType<typeof historyOriginEvent> | undefined;
      let userOriginIssued = false;
      if (
        incarnation
        && receiver?.check()
        && originalUser?.origin.check()
        && sameHistoryClaim(receiver, originalUser.origin)
        && typeof options.store.withDurableBatchReadLease === "function"
      ) {
        try {
          originalEvent = await options.store.withDurableBatchReadLease(id, async (snapshot, originalIncarnation) => {
            if (originalIncarnation !== incarnation || snapshot.entries.length > 10_000) return undefined;
            const last = snapshot.entries.at(-1);
            if (
              last?.kind !== "user"
              || last.turnId !== originalUser.turnId
              || last.revision !== 1
              || (last.runId && last.runId !== input.runId)
              || !state.eventEpochs.has(last.id)
              || last.payload.attachments?.length
              || createHash("sha256").update(last.payload.text).digest("hex") !== originalUser.textDigest
            ) {
              return undefined;
            }
            const prior: ReturnType<typeof historyOriginEvent>[] = [];
            let bytes = 0;
            for (const entry of snapshot.entries.slice(0, -1)) {
              bytes += Buffer.byteLength(JSON.stringify(entry));
              if (bytes > 4 * 1024 * 1024 || entry.kind === "backfill_boundary") return undefined;
              if (
                entry.kind === "user"
                || entry.kind === "assistant"
                || entry.kind === "tool_result"
                || (entry.kind === "turn_rewind" && entry.payload.disposition === "replace_user")
              ) {
                prior.push(historyOriginEvent(entry));
              }
            }
            if (!prior.length) {
              if (freshMode !== receiver.mode) return undefined;
            } else {
              const proof = await core.history.proveSessionAffiliation(state.actor, prior, incarnation, receiver.audience);
              if (!proof.allowed || !checkProjectAncestors(proof.projectAncestors)) return undefined;
            }
            return historyOriginEvent(last);
          });
        } catch {
          originalEvent = undefined;
        }
      }

      const historyAffiliation = (entry: TranscriptEntry): HistoryAffiliation | undefined => {
        if (
          !originalEvent
          || !receiver?.check()
          || !originalUser?.origin.check()
          || !incarnation
          || options.store.historyOriginIncarnation(id) !== incarnation
          || !state.eventEpochs.has(entry.id)
          || admissions.get(id) !== admission
          || admission.signal.aborted
        ) {
          return undefined;
        }
        if (entry.kind === "user") {
          if (userOriginIssued || canonicalJson(historyOriginEvent(entry)) !== canonicalJson(originalEvent)) {
            return undefined;
          }
          userOriginIssued = true;
        } else if (
          !userOriginIssued
          || entry.kind === "turn_rewind"
          || entry.runId !== input.runId
          || (entry.kind !== "assistant" && entry.kind !== "tool_result")
        ) {
          return undefined;
        }
        return receiver.audience.kind === "global"
          ? { kind: "global", mode: "chat", incarnation }
          : { ...receiver.audience, mode: receiver.mode as "work" | "code", incarnation };
      };

      if (admission.reasoning) {
        runRegistries.set(input.runId, createRunModelRegistry(profileId, admission.reasoning));
      }

      const runSignal = input.signal ? AbortSignal.any([input.signal, admission.signal]) : admission.signal;
      grant = core.runAuthority.issue({
        identity: {
          entry: "cli",
          sessionId: id,
          runId: input.runId,
          modelProfileId: profileId,
          sessionMode: "persistent",
        },
        actorToken: state.actor,
        sourceProvider: source.token,
        readActorTokens,
        signal: runSignal,
      });
      run = core.runAuthority.require(grant);
      captureTargets.set(run, target);
      historyRunScopes.set(run, { others: historicalScopes, busyOthers });

      const handle = await core.runtime.openRun(grant, {
        historyAffiliation,
        localRunWindow: input.settings.contextWindowTokens,
        ollamaRunCapacity: input.settings.ollamaRunCapacity,
        lifecycleHooks: input.lifecycleHooks,
        compactTarget: {
          mode: options.getSession(id)?.mode,
          runOverrideTokens: input.targetCompactWindowTokens,
          sessionTargetCompactTokens: options.getSession(id)?.targetCompactWindowTokens,
        },
      });

      const runIdToRelease = input.runId;
      const wrapped: MainMemoryRun = {
        ...handle,
        async close() {
          try {
            await handle.close();
          } finally {
            if (grant) core.runAuthority.revoke(grant);
            if (run) {
              captureTargets.delete(run);
              historyRunScopes.delete(run);
            }
            releaseRunRegistry(runIdToRelease);
            await releaseRunHistoryPins(runIdToRelease);
            state.active = false;
            nativeObserver(id, state);
          }
        },
      };
      return wrapped;
    } catch (error) {
      if (grant) core.runAuthority.revoke(grant);
      if (run) {
        captureTargets.delete(run);
        historyRunScopes.delete(run);
      }
      releaseRunRegistry(input.runId);
      await releaseRunHistoryPins(input.runId);
      state.active = false;
      nativeObserver(id, state);
      throw error;
    }
  }

  const owner = {
    bindSession(conversationId: string): object {
      if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      const grant = authority.bindSession(conversationId);
      source.attachSession(grant, conversationId);
      return grant;
    },

    noteFreshSession(conversationId: string, mode: ChatSession["mode"]): void {
      if (!closing && isOwnedPersistentSession(conversationId) && (options.getSession(conversationId)?.messages.length ?? 0) === 0) {
        freshHistoryModes.set(conversationId, mode);
      }
    },

    async ensureSessionObserved(conversationId: string): Promise<void> {
      if (closing || !isOwnedPersistentSession(conversationId)) return;
      const core = await resources();
      await ensureSessionRecord(core, conversationId);
    },

    prepareCliUserMessage(
      sessionGrant: object,
      conversationId: string,
      messageId: string,
      userText?: string,
      workspaceAuthority?: WorkspaceRunAuthority | null,
    ): object {
      if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      const ticket = source.prepareUserCommit(sessionGrant, conversationId, messageId);
      if (typeof userText === "string") {
        const mode = options.getSessionKind?.(conversationId)?.mode ?? options.getSession(conversationId)?.mode;
        const origin = mode
          ? historyClaim(
              conversationId,
              mode,
              workspaceAuthority !== undefined
                ? workspaceAuthority
                : mode === "chat"
                  ? undefined
                  : options.captureWorkspaceBindingForRun?.(conversationId, mode),
            )
          : undefined;
        if (origin?.check()) {
          pendingUserOrigins.set(ticket, {
            sessionId: conversationId,
            turnId: messageId,
            textDigest: createHash("sha256").update(userText).digest("hex"),
            origin,
          });
        }
      }
      return ticket;
    },

    finishCliUserMessage(ticket: object): void {
      source.finishUserCommit(ticket);
      const pending = pendingUserOrigins.get(ticket);
      pendingUserOrigins.delete(ticket);
      if (pending) {
        if (pending.origin.check()) {
          originalHistoryUsers.set(pending.sessionId, {
            turnId: pending.turnId,
            textDigest: pending.textDigest,
            origin: pending.origin,
          });
        } else {
          originalHistoryUsers.delete(pending.sessionId);
        }
      }
    },

    cancelCliUserMessage(ticket: object): void {
      pendingUserOrigins.delete(ticket);
      source.cancelUserCommit(ticket);
    },

    admitRun(sessionGrant: object, conversationId: string, overrides?: CliRunOverrides): () => void {
      if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      const runGrant = authority.retainRun(sessionGrant, conversationId);
      const binding = authority.require(runGrant, conversationId);
      const admission: CliRunAdmission = {
        grant: runGrant,
        signal: binding.signal,
        revision: ++admissionRevision,
        ...(overrides?.modelProfileId ? { modelProfileId: overrides.modelProfileId } : {}),
        ...(overrides?.reasoning ? { reasoning: overrides.reasoning } : {}),
      };
      admissions.set(conversationId, admission);
      return () => {
        if (admissions.get(conversationId) === admission) admissions.delete(conversationId);
        authority.releaseRun(runGrant);
      };
    },

    notifySessionDeleted(conversationId: string): void {
      authority.notifySessionDeleted(conversationId);
      freshHistoryModes.delete(conversationId);
      originalHistoryUsers.delete(conversationId);
      const admission = admissions.get(conversationId);
      if (admission) {
        admissions.delete(conversationId);
        authority.releaseRun(admission.grant);
      }
      const existing = records.get(conversationId);
      if (existing) {
        existing.destructiveEpoch += 1;
        existing.pendingInvalidation = false;
        existing.releaseObserver?.();
        existing.releaseObserver = undefined;
        void existing.native.invalidate("actor-teardown").catch(() => undefined);
        records.delete(conversationId);
      }
    },

    openRun(input: FireflyRunOptions): Promise<MainMemoryRun> {
      const pending = open(input);
      opening.add(pending);
      void pending.then(
        () => opening.delete(pending),
        () => opening.delete(pending),
      );
      return pending;
    },

    quiesce(): void {
      if (closing) return;
      closing = true;
      authority.dispose();
      for (const admission of admissions.values()) authority.releaseRun(admission.grant);
      admissions.clear();
      freshHistoryModes.clear();
      originalHistoryUsers.clear();
      for (const state of records.values()) {
        state.releaseObserver?.();
        state.releaseObserver = undefined;
      }
      void boot?.then((core) => core.runtime.quiesce(), () => undefined);
    },

    close(): Promise<void> {
      if (closePromise) return closePromise;
      closePromise = Promise.resolve().then(async () => {
        await Promise.allSettled([...opening]);
        const core = await boot?.catch(() => undefined);
        await Promise.allSettled([...records.values()].map((state) => state.native.invalidate("actor-teardown")));
        records.clear();
        if (!core) {
          models.close();
          return;
        }
        try {
          await core.runtime.close();
        } finally {
          await core.backend.close().catch(() => undefined);
          for (const runId of [...runRegistries.keys()]) releaseRunRegistry(runId);
          models.close();
        }
      });
      owner.quiesce();
      return closePromise;
    },
  };

  return Object.freeze(owner);
}

export type MainCliReadonlyMemory = ReturnType<typeof createMainCliReadonlyMemory>;

import { createHash, randomUUID } from "node:crypto";
import { MAX_CONVERSATION_CHECKPOINT_BYTES, type ConversationCheckpoint, type ConversationCompactionAction, type ConversationCompactionResult } from "../../../shared/conversation-compaction";
import type { ChatSession } from "../../../shared/chat-types";
import { EXTERNAL_DATA_UNTRUSTED_POLICY } from "../../../shared/external-data-policy";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptSnapshot } from "../../conversation/transcript/conversation-transcript-types";
import { createMainContext } from "../../memory/context/main-context";
import { assertContextSecretFree, maskContextSecrets } from "../../memory/core/source-secret-screen";
import { canonicalJson } from "../../memory/core/repository-types";
import { resolveSecondaryModel } from "../../model/config/secondary-model-routing";
import type { ModelSettings } from "../../model/config/model-settings";
import type { ContextUnit } from "../../model/context/context-contracts";
import { compactionStrategy } from "../../model/context/compaction-strategy";
import { clearOldToolPayloads } from "../../model/context/working-context";
import { createSecondaryModelTasks, MAX_BOUND_SUMMARY_REQUESTS } from "../../model/providers/secondary-model-tasks";
import { prepareModelCall } from "../../model/providers/prepared-model-call";
import type { ChatMessage } from "../../model/providers/types";
import { materializeTranscript, type TranscriptRunReader } from "../loop/conversation-transcript-context";
import { estimateMessageTokens, estimateTokens } from "../loop/context-manager";
import { emitPreCompact, emitPostCompact, type PreCompactEvent, type PostCompactEvent, type RunLifecycleHooks } from "../loop/lifecycle-hooks";
import { canCompactIdle } from "./conversation-compaction";
import { checkpointTurnProof, createConversationTranscriptAdapter } from "./conversation-transcript-adapter";
import type { MainMemoryModelBinding } from "./main-memory-runtime";
import { withSpan } from "../../base/telemetry";

type Version = {
  checkpoint: ConversationCheckpoint;
  prefix: readonly string[];
  binding: string;
  generation: number;
  previous?: Version;
};
type ContextDependencies = Pick<Parameters<typeof createMainContext>[0], "actorAuthority" | "registry" | "transport"> & {
  actorToken: object;
  eventEpochs: Map<string, number>;
};
type Options = {
  store: ConversationTranscriptStore;
  runReader?: TranscriptRunReader;
  clock(): number;
  lifetime: AbortSignal;
  lifecycleHooks?: RunLifecycleHooks;
  onChanged?(id: string): void;
  /** Published compression only; manual edits and cancellation are not intake events. */
  onPublished?(id: string): void;
  settings(): ModelSettings;
  getSession(id: string): ChatSession | null | undefined;
  isRunning(id: string): boolean;
  selectedProfile(id: string): string;
  modelFor(id: string): Promise<MainMemoryModelBinding>;
  open(id: string): Promise<ContextDependencies>;
};
type Read = () => Promise<TranscriptSnapshot>;
type AssertPage = () => AbortSignal;
const invalid = (error: string): ConversationCompactionResult => ({ ok: false, error });
const ready = (version?: Version): ConversationCompactionResult => ({ ok: true, checkpoint: version ? { ...version.checkpoint } : null });
function stale(): never { throw Error("MEMORY_DESKTOP_COMPACTION_STALE"); }
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const covered = (prefix: readonly string[], actual: readonly string[]) =>
  prefix.length <= actual.length && prefix.every((proof, index) => proof === actual[index]);

function rows(snapshot: TranscriptSnapshot, reader?: TranscriptRunReader) {
  const materialized = materializeTranscript(snapshot.entries, reader ?? { get: () => null }, { missingRunEvidence: "unknown" });
  const proofs: string[] = [], cuts: number[] = [];
  let current: Array<{ entryDigest: string }> | undefined;
  for (const [index, source] of materialized.messageSources?.entries() ?? []) {
    if (materialized.messages[index].role === "user") {
      if (current) proofs.push(checkpointTurnProof(current));
      current = [];
      cuts.push(index);
    }
    if (!current) stale();
    current.push({ entryDigest: digest(source) });
  }
  if (current) proofs.push(checkpointTurnProof(current));
  return { proofs, cuts, messages: materialized.messages };
}
function frame(text: string): ChatMessage {
  const escaped = text.replace(/[&<>]/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[value]!);
  return { role: "assistant", content: `${EXTERNAL_DATA_UNTRUSTED_POLICY}\n<external-data kind="prior-conversation-checkpoint">\n${escaped}\n</external-data>` };
}
function tokens(messages: ChatMessage[]): number {
  return estimateMessageTokens(clearOldToolPayloads(messages, estimateTokens));
}
function clean(value: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || Buffer.byteLength(text) > MAX_CONVERSATION_CHECKPOINT_BYTES) stale();
  assertContextSecretFree(text);
  return text;
}
function countRequest(binding: MainMemoryModelBinding, units: ContextUnit[]) {
  const { adapter, budget, config, counter } = binding;
  const messages = units.flatMap(unit => unit.messages.map(message => {
    const { text, toolCallIds: _, ...fields } = message;
    return { ...fields, content: message.content ?? text };
  }));
  return prepareModelCall(adapter, {
    model: config.model, stream: false, messages,
    ...(adapter.transport === "ollama-native" ? { maxTokens: budget.reservedOutputTokens } : {}),
  }, config, counter.capability, {
    validateCurrent: binding.assertCurrent, persistDiagnostics: false,
    ...(adapter.transport === "ollama-native" ? { ollamaContextTokens: budget.maxContextTokens } : {}),
  }).request;
}

/** Main-only derived cache. Neither publication nor edit writes canonical conversation data. */
export function createDesktopConversationCompaction(options: Options) {
  const versions = new Map<string, Version>();
  const pending = new Map<string, { controller: AbortController; promise: Promise<ConversationCompactionResult> }>();
  const operations = new Set<Promise<unknown>>();
  function cancel(id: string) { pending.get(id)?.controller.abort(); }
  function changed(id: string) {
    try { options.onChanged?.(id); } catch { /* A UI observer cannot alter a published checkpoint. */ }
  }
  function track<T>(task: Promise<T>): Promise<T> {
    operations.add(task);
    void task.then(() => operations.delete(task), () => operations.delete(task));
    return task;
  }
  function publish(id: string, previous: Version | undefined, prefix: readonly string[], binding: string,
    generation: number, reason: ConversationCheckpoint["reason"], text: string, beforeTokens: number, afterTokens: number) {
    if (versions.get(id) !== previous) stale();
    const version: Version = {
      binding, generation, prefix: Object.freeze([...prefix]), previous,
      checkpoint: { id: randomUUID(), version: (previous?.checkpoint.version ?? 0) + 1,
        createdAt: options.clock(), reason, text, beforeTokens, afterTokens },
    };
    versions.set(id, version);
    return ready(version);
  }
  function createContext(opened: ContextDependencies, binding: MainMemoryModelBinding) {
    return createMainContext({ ...opened, clock: options.clock, counter: binding.counter, budget: binding.budget,
      prepare: units => countRequest(binding, units), prepareS: units => countRequest(binding, units) });
  }
  function selected(id: string, profileId: string) {
    const settings = options.settings(), profiles = settings.modelProfiles ?? [];
    const [primary, duplicate] = profiles.filter(profile => profile.id === profileId);
    if (!primary || duplicate || !primary.summarizerProfileId) return;
    const [summary, repeated] = profiles.filter(profile => profile.id === primary.summarizerProfileId);
    if (!summary || repeated || !resolveSecondaryModel({ ...settings, summarizerProfileId: summary.id })) return;
    return { id: summary.id, fingerprint: digest(JSON.stringify([primary, summary, settings.contextWindowTokens, options.getSession(id)?.mode])) };
  }
  function usable(id: string, proof: readonly string[], profileId: string) {
    const version = versions.get(id);
    if (!version || !covered(version.prefix, proof)) return;
    try { if (selected(id, profileId)?.fingerprint === version.binding) return version; }
    catch { /* A revoked binding cannot project existing text. */ }
  }
  function start(id: string, reason: "idle" | "manual", page: AssertPage): Promise<ConversationCompactionResult> {
    const existing = pending.get(id);
    if (existing && reason === "idle") return existing.controller.signal.aborted
      ? existing.promise.then(() => start(id, reason, page)) : existing.promise;
    if (existing) return Promise.resolve(invalid("该会话正在整理或取消，请稍后再试"));
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, options.lifetime, page()]);
    const promise = track(Promise.resolve().then(async () => {
      let event: PreCompactEvent | undefined, outcome: PostCompactEvent["outcome"] = "failed", afterTokens = 0;
      let adapter: NonNullable<ReturnType<typeof createConversationTranscriptAdapter>> | undefined;
      try {
        const assertIdle = () => {
          signal.throwIfAborted(); page();
          const session = options.getSession(id);
          if (!session || session.temporary || options.isRunning(id)) stale();
          return session;
        };
        const { updatedAt, mode } = assertIdle(), idleMs = options.clock() - updatedAt;
        if (reason === "idle" && (!Number.isFinite(idleMs) || idleMs < 3_600_000)) return ready();
        const binding = await options.modelFor(id);
        assertIdle();
        const initial = selected(id, binding.profileId);
        if (!initial) return invalid("请先给当前模型档案绑定可用的摘要模型");
        const previous = versions.get(id);
        const assertBinding = () => {
          const current = assertIdle();
          binding.assertCurrent();
          if (controller !== pending.get(id)?.controller || versions.get(id) !== previous
            || initial.fingerprint !== selected(id, options.selectedProfile(id))?.fingerprint
            || current.updatedAt !== updatedAt) stale();
        };

        const snapshot = await options.store.read(id);
        assertBinding();
        const snapshotDigest = digest(snapshot.entries), original = rows(snapshot, options.runReader);
        const assertSnapshot = async (read: Read) => {
          const fresh = await read();
          if (fresh.throughSeq !== snapshot.throughSeq || digest(fresh.entries) !== snapshotDigest) stale();
        };
        const previousCurrent = previous?.binding === initial.fingerprint && covered(previous.prefix, original.proofs) ? previous : undefined;
        const effective = previousCurrent
          ? tokens([frame(previousCurrent.checkpoint.text), ...original.messages.slice(original.cuts[previousCurrent.prefix.length] ?? original.messages.length)])
          : tokens(original.messages);
        const keep = compactionStrategy(mode).protectedRecentTurns;
        if (original.proofs.length <= keep || (reason === "idle" && effective <= 200_000)) return ready(previousCurrent);
        const opened = await options.open(id);
        assertBinding();
        const context = createContext(opened, binding), { actorToken, actorAuthority } = opened;
        adapter = createConversationTranscriptAdapter({ enabled: true, checkpointCapture: true, scopedRetrieval:true, context, actorAuthority, actorToken,
          store: options.store, runReader: options.runReader, observedEventEpochs: opened.eventEpochs })!;
        const capture = await adapter.captureRun();
        const prefixSize = capture.summaryTurnCount(keep), prefix = capture.checkpointProofs.slice(0, prefixSize);
        const assertCurrent = () => { assertBinding(); capture.assertCurrent(); };
        assertCurrent();
        if (snapshot.throughSeq !== capture.throughSeq || !covered(original.proofs, capture.checkpointProofs)
          || original.proofs.length !== capture.checkpointProofs.length) stale();
        const newTurns = prefixSize - (previousCurrent?.prefix.length ?? 0);
        if (newTurns <= 0 || (reason === "idle" && !canCompactIdle({ temporary: false, running: false, idleMs, tokens: effective, newTurns })))
          return ready(previousCurrent);

        const generation = await context.transcriptGeneration(actorToken);
        assertCurrent();
        const lease = await context.prepareSummary(actorToken, {
          sessionId: id, transcriptTokens: capture.transcriptTokens.slice(0, prefixSize), leaseMs: 240_000,
        }, signal);
        if (generation !== await context.transcriptGeneration(actorToken)) stale();
        const input = await context.readSummaryInput(actorToken, lease, signal);
        const tail = input.slice(previousCurrent?.prefix.length ?? 0);
        const messages: ChatMessage[] = maskContextSecrets([
          ...(previousCurrent ? [frame(previousCurrent.checkpoint.text)] : []),
          ...tail.flatMap(turn => turn.messages.flatMap(message =>
            (message.role === "user" || message.role === "assistant") && message.visibility !== "internal"
            && message.internal === undefined && message.text.trim() ? [{ role: message.role, content: message.text }] : [])),
        ]);
        if (!messages.length) return invalid("没有可整理的会话内容");
        assertCurrent();
        event = { runId: randomUUID(), reason, beforeTokens: effective,
          softCompactTriggerTokens: binding.budget.softCompactTriggerTokens ?? binding.budget.maxSTokens,
          hardUsableInputTokens: binding.budget.maxContextTokens - binding.budget.reservedOutputTokens - binding.budget.safetyMarginTokens };
        afterTokens = effective;
        emitPreCompact(options.lifecycleHooks, event);
        const task = createSecondaryModelTasks({ profileId: binding.profileId, summarizerProfileId: initial.id }, options.settings);
        let sent = 0, inFlight = false;
        const response = await withSpan({
          kind: "compaction",
          primitive: "compaction",
          name: "compaction.desktop_conversation",
          sessionId: id,
          runId: event.runId,
          signal,
        }, () => task.summarizeBatch(messages, signal, async (send, attempt) => {
          const claim = await options.store.withReadLease(id, async read => {
            await assertSnapshot(read);
            return actorAuthority.coordinate(async () => {
              if (inFlight || sent >= MAX_BOUND_SUMMARY_REQUESTS || attempt !== 0) stale();
              assertCurrent();
              await context.assertSummaryLease(actorToken, lease, signal);
              assertCurrent();
              sent++; inFlight = true;
              return { response: send() };
            });
          });
          try { return await claim.response; } finally { inFlight = false; }
        }, clean));
        assertCurrent();
        if (!sent || inFlight) stale();
        const text = clean(response), after = tokens([frame(text), ...original.messages.slice(original.cuts[prefixSize])]);
        if (effective - after < Math.max(1024, Math.floor(effective * 0.05))) { outcome = "no-benefit"; return ready(previousCurrent); }
        const published = await options.store.withReadLease(id, async read => {
          await assertSnapshot(read);
          return actorAuthority.coordinate(async () => {
            await context.assertSummaryLease(actorToken, lease, signal);
            assertCurrent();
            return publish(id, previous, prefix, initial.fingerprint, generation, reason, text, effective, after);
          });
        });
        outcome = "success"; afterTokens = after;
        try { options.onPublished?.(id); } catch { /* Observers never change checkpoint success. */ }
        changed(id);
        return published;
      } catch {
        if (signal.aborted) outcome = "cancelled";
        return invalid(outcome === "cancelled" ? "本次整理已取消" : "会话暂时无法整理，原记录未改变");
      } finally {
        if (event) emitPostCompact(options.lifecycleHooks, { ...event, afterTokens, outcome, misses: 0, tripped: false });
        await adapter?.close().catch(() => undefined);
        if (pending.get(id)?.controller === controller) pending.delete(id);
      }
    }));
    pending.set(id, { controller, promise });
    return promise;
  }

  function respond(id: string, action: ConversationCompactionAction = { type: "compact" }, page: AssertPage): Promise<ConversationCompactionResult> {
    if (action.type === "compact") return start(id, "manual", page);
    if (action.type === "cancel") { page(); cancel(id); }
    async function readOrEdit(read: Read) {
      page();
      const session = options.getSession(id);
      if (!session || session.temporary) return ready();
      const previous = versions.get(id);
      if (!previous) return action.type === "edit" ? invalid("检查点已变化，请刷新后再编辑") : ready();
      const raw = await read(), current = rows(raw, options.runReader);
      page();
      const binding = await options.modelFor(id);
      page();
      binding.assertCurrent();
      if (binding.profileId !== options.selectedProfile(id)) stale();
      let version = usable(id, current.proofs, binding.profileId);
      if (version) {
        const opened = await options.open(id), context = createContext(opened, binding);
        const generation = await context.transcriptGeneration(opened.actorToken);
        page();
        if (generation !== version.generation || usable(id, current.proofs, binding.profileId) !== version) version = undefined;
      }
      if (action.type !== "edit") return ready(version);
      if (!version || version !== previous || action.checkpointId !== version.checkpoint.id || options.isRunning(id))
        return invalid("检查点已变化，请刷新后再编辑");
      const text = clean(action.text), before = tokens(current.messages);
      const after = tokens([frame(text), ...current.messages.slice(current.cuts[version.prefix.length])]);
      if (after >= before) return invalid("检查点内容过长，未能缩减上下文");
      cancel(id);
      return publish(id, previous, version.prefix, version.binding, version.generation, "edit", text, before, after);
    }
    return track(options.store.withReadLease(id, readOrEdit).then(result => {
      if (action.type === "edit" && result.ok) changed(id);
      return result;
    }, () => invalid("检查点无法读取或编辑，原记录未改变")));
  }
  return {
    checkIdle: (id: string, page: AssertPage) => start(id, "idle", page),
    respond,
    cancel,
    cancelAll() { for (const id of pending.keys()) cancel(id); },
    forget(id: string) { cancel(id); versions.delete(id); },
    drain: () => Promise.allSettled([...operations]),
    projection(id: string, profileId: string, proofs: readonly string[], eligiblePrefix: number) {
      const version = usable(id, proofs, profileId);
      if (!version || version.prefix.length > eligiblePrefix) return;
      return { prefix: version.prefix.length, message: frame(version.checkpoint.text) };
    },
  };
}

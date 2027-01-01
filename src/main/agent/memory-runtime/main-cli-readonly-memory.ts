import type { ChatSession } from "../../../shared/chat-types";
import type { BoundSourceRef } from "../../../shared/memory-contracts";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createMemoryRunAuthority, type MemoryRunContext, type MemoryRunGrant } from "../../memory/context/main-memory-contracts";
import { createMemorySessionModes } from "../../memory/context/memory-session-modes";
import { openProductionMemoryBackend, type ProductionMemoryBackend } from "../../memory/context/production-memory-backend";
import { createMainActorAuthority } from "../../memory/core/main-actor-authority";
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
import type { TranscriptRunReader } from "../loop/conversation-transcript-context";
import { readTranscriptSinkBinding } from "../loop/transcript-sink";
import type { FireflyRunOptions } from "../runtime/firefly-agent";
import { createDefaultRunCapture } from "./default-run-capture";
import { createMainMemoryRuntime, type MainMemoryRun } from "./main-memory-runtime";
import { createProductionModelRegistry } from "./production-model-registry";

/**
 * 与桌面版共享同一本地用户 profile 作用域、主体与会话源命名空间
 * （使 MainContext.readFactSupports 能实时核验桌面历史源消息的存活/防复活状态），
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

export interface MainCliReadonlyMemoryOptions {
  isPrimaryLockOwned: () => boolean;
  getSession: (id: string) => ChatSession | undefined | null;
  getSessionKind?: (id: string) => { mode: ChatSession["mode"]; temporary: boolean } | null;
  listSessionIds: () => string[];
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

interface SessionActorState {
  actor: object;
  active: boolean;
  eventEpochs: Map<string, number>;
}

interface CliRunAdmission {
  grant: object;
  signal: AbortSignal;
  revision: number;
}

/**
 * CLI-0 受控只读记忆运行时（F1 选 B）：
 * - 复用同一加密 SQLite 记忆库与 MainFactSelector 召回已授权 F1 长期记忆；
 * - 正常经 ConversationTranscriptStore 持久化当前会话（F0）；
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

  const models = createProductionModelRegistry({ settings: options.settings });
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

  const admissions = new Map<string, CliRunAdmission>();
  const records = new Map<string, SessionActorState>();
  const captureTargets = new WeakMap<Readonly<MemoryRunContext>, ReturnType<typeof readTranscriptSinkBinding>>();
  const opening = new Set<Promise<unknown>>();
  let admissionRevision = 0;
  let closing = false;
  let closePromise: Promise<void> | undefined;

  type CoreResources = {
    backend: ProductionMemoryBackend;
    actorAuthority: ReturnType<typeof createMainActorAuthority>;
    registry: ReturnType<typeof createMainSourceRegistry>;
    access: object;
    policy: ReturnType<typeof createMainPolicy>;
    recall: ReturnType<typeof createMainRecall>;
    selector: ReturnType<typeof createMainFactSelector>;
    runAuthority: ReturnType<typeof createMemoryRunAuthority>;
    runtime: ReturnType<typeof createMainMemoryRuntime>;
  };

  let boot: Promise<CoreResources> | undefined;

  function selectedProfile(sessionId: string): string {
    const session = options.getSession(sessionId);
    const settings = options.settings();
    const candidate = session?.modelProfileId ?? settings.defaultModelProfileId ?? settings.modelProfiles?.[0]?.id;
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

  function requireAdmission(sessionId: string): CliRunAdmission {
    if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
    const admission = admissions.get(sessionId);
    if (!admission) return fail("MEMORY_CLI_SESSION_DENIED");
    authority.require(admission.grant, sessionId);
    return admission;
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
        const selector = createMainFactSelector({ actorAuthority, registry, policy, recall });

        const runAuthority = createMemoryRunAuthority({
          actors: actorAuthority,
          sessionModes,
          resolveProfile: (id) => models.profile(id),
          resolveEntry: (identity, actor) => {
            if (identity.entry !== "cli" || actor.providerId !== CLI_USER_SOURCE_PROVIDER) return null;
            const admission = admissions.get(identity.sessionId);
            if (!admission) return null;
            try {
              const binding = authority.require(admission.grant, identity.sessionId);
              if (binding.scopeKey !== actor.scopeKey || binding.actorKey !== actor.actorKey) return null;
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
          actorAuthority,
          registry,
          transport: backend.transport,
          runAuthority,
          clock,
          resolveModel: (grant, localRunWindow, ollamaRunCapacity, target) => {
            const run = runAuthority.require(grant);
            return models.bind(run.identity.modelProfileId, localRunWindow, ollamaRunCapacity, target);
          },
          createCapture: ({ context, run }) => {
            const target = captureTargets.get(run);
            if (!target) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
            const state = records.get(run.identity.sessionId);
            if (!state) return fail("MEMORY_CLI_SESSION_DENIED");

            return createDefaultRunCapture({
              context,
              actorAuthority,
              actorToken: run.actorToken,
              registry,
              store: options.store,
              runReader: options.runReader,
              conversationId: run.identity.sessionId,
              runId: run.identity.runId,
              assistantTurnId: target.assistantTurnId,
              observedEventEpochs: state.eventEpochs,
              // F1 首版 B 方案：仅提供只读 selector 与 sourceNotice，严格不传入写入型 coordinator！
              facts: {
                currentUserSource: async ({ userTurnId }): Promise<BoundSourceRef> => {
                  const admission = requireAdmission(run.identity.sessionId);
                  authority.require(admission.grant, run.identity.sessionId);
                  return registry.capture(
                    access,
                    source.token,
                    { providerId: CLI_USER_SOURCE_PROVIDER, sessionId: run.identity.sessionId, messageId: userTurnId },
                  );
                },
                sourceNotice: () => CLI_READONLY_MEMORY_NOTICE,
                selector,
                limits: { maxFacts: 12 },
              },
            });
          },
          close: async () => undefined,
        });

        return { backend, actorAuthority, registry, access, policy, recall, selector, runAuthority, runtime };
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
    const state: SessionActorState = { actor, active: false, eventEpochs: new Map() };
    records.set(sessionId, state);
    return state;
  }

  async function open(input: FireflyRunOptions): Promise<MainMemoryRun> {
    const id = input.conversationId;
    if (!id) return fail();
    const admission = requireAdmission(id);
    if (!input.runId || !input.transcriptSink) return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    const target = readTranscriptSinkBinding(input.transcriptSink, options.store);
    if (target.conversationId !== id || target.runId !== input.runId) {
      return fail("MEMORY_CONTEXT_STREAM_SINK_DENIED");
    }

    const profileId = selectedProfile(id);
    const core = await resources();
    requireAdmission(id);
    const state = await ensureSessionRecord(core, id);
    if (state.active) return fail("MEMORY_CONTEXT_RUN_ACTIVE");
    state.active = true;

    let grant: MemoryRunGrant | undefined;
    try {
      const currentProject = projectOf(id);
      const readActorTokens: object[] = [];
      for (const otherId of new Set(options.listSessionIds())) {
        if (otherId === id || !isOwnedPersistentSession(otherId)) continue;
        const otherProject = projectOf(otherId);
        if (otherProject !== undefined && otherProject !== currentProject) continue;
        const otherState = await ensureSessionRecord(core, otherId);
        readActorTokens.push(otherState.actor);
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
      const run = core.runAuthority.require(grant);
      captureTargets.set(run, target);

      const handle = await core.runtime.openRun(grant, {
        lifecycleHooks: input.lifecycleHooks,
      });

      const wrapped: MainMemoryRun = {
        ...handle,
        async close() {
          try {
            await handle.close();
          } finally {
            if (grant) core.runAuthority.revoke(grant);
            state.active = false;
          }
        },
      };
      return wrapped;
    } catch (error) {
      if (grant) core.runAuthority.revoke(grant);
      state.active = false;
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

    prepareCliUserMessage(sessionGrant: object, conversationId: string, messageId: string): object {
      if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      return source.prepareUserCommit(sessionGrant, conversationId, messageId);
    },

    finishCliUserMessage(ticket: object): void {
      source.finishUserCommit(ticket);
    },

    cancelCliUserMessage(ticket: object): void {
      source.cancelUserCommit(ticket);
    },

    admitRun(sessionGrant: object, conversationId: string): () => void {
      if (closing) return fail("MEMORY_CONTEXT_RUNTIME_CLOSED");
      const runGrant = authority.retainRun(sessionGrant, conversationId);
      const binding = authority.require(runGrant, conversationId);
      const admission: CliRunAdmission = {
        grant: runGrant,
        signal: binding.signal,
        revision: ++admissionRevision,
      };
      admissions.set(conversationId, admission);
      return () => {
        if (admissions.get(conversationId) === admission) admissions.delete(conversationId);
        authority.releaseRun(runGrant);
      };
    },

    notifySessionDeleted(conversationId: string): void {
      authority.notifySessionDeleted(conversationId);
      const admission = admissions.get(conversationId);
      if (admission) {
        admissions.delete(conversationId);
        authority.releaseRun(admission.grant);
      }
      records.delete(conversationId);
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
      void boot?.then((core) => core.runtime.quiesce(), () => undefined);
    },

    close(): Promise<void> {
      if (closePromise) return closePromise;
      closePromise = Promise.resolve().then(async () => {
        await Promise.allSettled([...opening]);
        const core = await boot?.catch(() => undefined);
        if (!core) {
          models.close();
          return;
        }
        try {
          await core.runtime.close();
        } finally {
          await core.backend.close().catch(() => undefined);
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

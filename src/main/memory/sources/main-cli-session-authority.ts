import { createHash, randomUUID } from "node:crypto";
import { isPrivateSideSession } from "../../platform/interaction/side-chat-owner";
import { parseInternalId } from "../core/command-validation";
import { createMainSourceProvider, type SourceSnapshot } from "../core/main-source-provider";
import { canonicalJson } from "../core/repository-types";
import type { SourceIdentity, SourceObservation } from "../core/source-contracts";
import { parseSourceIdentity, parseSourceTimeZone } from "../core/source-ledger";

export interface CliMemorySession {
  id: string;
  mode?: string;
  modelProfileId?: string;
  temporary?: boolean;
}

export interface CliMemoryBinding {
  readonly surface: "cli";
  readonly conversationId: string;
  readonly scopeKey: string;
  readonly actorKey: string;
  readonly signal: AbortSignal;
}

export interface MainCliSessionAuthorityOptions<Session extends CliMemorySession> {
  enabled?: boolean;
  scopeKey: string;
  actorKey: string;
  allowedModes?: readonly ("chat" | "work" | "code")[];
  isPrimaryLockOwned: () => boolean;
  getSession: (id: string) => Session | undefined | null;
  isControlledSession?: (session: CliMemorySession) => boolean;
}

type CliGrantState = {
  kind: "session" | "run";
  mode: string;
  controller: AbortController;
  binding: CliMemoryBinding;
};

const denied = (): never => {
  throw Error("MEMORY_CLI_SESSION_DENIED");
};

function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * CLI 宿主独立等价授权颁发器（零 BrowserWindow / WebContents / IPC 伪造）。
 * 所有授权均绑定当前主进程单写者锁与真实持久化会话；丢锁、删会话或关闭时立即吊销。
 */
export function createMainCliSessionAuthority<Session extends CliMemorySession>(
  options: MainCliSessionAuthorityOptions<Session>,
) {
  if (options.enabled !== true) return null;
  const scopeKey = parseInternalId(options.scopeKey);
  const actorKey = parseInternalId(options.actorKey);
  const allowedModes = new Set<string>(options.allowedModes ?? ["chat", "work", "code"]);
  if (!allowedModes.size || [...allowedModes].some((mode) => !["chat", "work", "code"].includes(mode))) {
    return denied();
  }

  const grants = new WeakMap<object, CliGrantState>();
  const states = new Set<CliGrantState>();
  const deleted = new Set<string>();
  let disposed = false;

  function revoke(state: CliGrantState): void {
    state.controller.abort();
    states.delete(state);
  }

  function validateLiveSession(conversationId: string, expectedMode?: string): Session {
    if (disposed || deleted.has(conversationId) || isPrivateSideSession(conversationId) || options.isPrimaryLockOwned() !== true) {
      return denied();
    }
    const session = options.getSession(conversationId);
    if (!session || session.id !== conversationId || session.temporary === true || !session.mode || !allowedModes.has(session.mode)) {
      return denied();
    }
    if (expectedMode !== undefined && session.mode !== expectedMode) {
      return denied();
    }
    if (options.isControlledSession && options.isControlledSession(session) !== true) {
      return denied();
    }
    return session;
  }

  function check(state: CliGrantState, conversationId: string): Session {
    if (state.controller.signal.aborted || conversationId !== state.binding.conversationId) {
      return denied();
    }
    try {
      return validateLiveSession(conversationId, state.mode);
    } catch (error) {
      revoke(state);
      throw error;
    }
  }

  function requireChecked(token: object, conversationId: string) {
    const state = token && typeof token === "object" ? grants.get(token) : undefined;
    if (!state) return denied();
    const session = check(state, conversationId);
    return { binding: state.binding, session };
  }

  return Object.freeze({
    bindSession(conversationId: string): object {
      if (!isValidSessionId(conversationId)) return denied();
      const session = validateLiveSession(conversationId);
      const controller = new AbortController();
      const token = Object.freeze({});
      const binding: CliMemoryBinding = Object.freeze({
        surface: "cli",
        conversationId,
        scopeKey,
        actorKey,
        signal: controller.signal,
      });
      const state: CliGrantState = { kind: "session", mode: session.mode!, controller, binding };
      grants.set(token, state);
      states.add(state);
      return token;
    },

    require(token: object, conversationId: string): CliMemoryBinding {
      return requireChecked(token, conversationId).binding;
    },

    requireSession(token: object, conversationId: string): Readonly<Session> {
      return requireChecked(token, conversationId).session;
    },

    retainRun(token: object, conversationId: string): object {
      const parent = token && typeof token === "object" ? grants.get(token) : undefined;
      if (!parent || parent.kind !== "session") return denied();
      check(parent, conversationId);
      const controller = new AbortController();
      const runToken = Object.freeze({});
      const state: CliGrantState = {
        kind: "run",
        mode: parent.mode,
        controller,
        binding: Object.freeze({ ...parent.binding, signal: controller.signal }),
      };
      grants.set(runToken, state);
      states.add(state);
      return runToken;
    },

    releaseRun(token: object): void {
      const state = grants.get(token);
      if (state) revoke(state);
    },

    notifySessionDeleted(conversationId: string): void {
      deleted.add(conversationId);
      for (const state of [...states]) {
        if (state.binding.conversationId === conversationId) revoke(state);
      }
    },

    refresh(): void {
      for (const state of [...states]) {
        try {
          check(state, state.binding.conversationId);
        } catch {
          // 撤销通过已持有的 AbortSignal 可观测
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const state of [...states]) revoke(state);
    },
  });
}

export type MainCliSessionAuthority = NonNullable<ReturnType<typeof createMainCliSessionAuthority>>;

interface CliUserSourceProviderOptions {
  authority: MainCliSessionAuthority;
  providerId: string;
  scopeKey: string;
  readUser: (identity: SourceIdentity) => { role: string; text: string } | null;
  clock: () => number;
  timeZone?: () => string;
  isOwnedSession?: (sessionId: string) => boolean;
}

interface CliUserAdmission {
  grant: object;
  identity: SourceIdentity;
}

const sourceDenied = (): never => {
  throw Error("MEMORY_USER_SOURCE_DENIED");
};

const userFingerprint = (text: string, state: "live" | "deleted" = "live") =>
  createHash("sha256").update(canonicalJson({ text, state, role: "user", trust: "direct-user-event" })).digest("hex");

/**
 * CLI 独立用户源提供者：仅接受由 MainCliSessionAuthority 签发的受信主进程会话令牌，
 * 用于在 F1-B 只读召回路径中校验当前提问来源，不伪造桌面 IPC 来源。
 */
export function createCliUserSourceProvider(options: CliUserSourceProviderOptions) {
  const providerId = parseInternalId(options.providerId);
  const scopeKey = parseInternalId(options.scopeKey);
  const sessions = new Set<string>();
  const admissions = new WeakMap<object, CliUserAdmission>();
  const receipts = new Map<string, SourceSnapshot>();
  const admitted = new Set<string>();
  const key = (id: SourceIdentity) => canonicalJson(id);
  const timeZone = () => parseSourceTimeZone(options.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  let tail: Promise<unknown> = Promise.resolve();

  function mutate<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  }

  function attachSession(grant: object, conversationId: string): void {
    const binding = options.authority.require(grant, conversationId);
    if (binding.scopeKey !== scopeKey || binding.surface !== "cli") return sourceDenied();
    sessions.add(conversationId);
  }

  const token = createMainSourceProvider({
    providerId,
    authorize: (scope, id) =>
      scope === scopeKey && id.providerId === providerId && (sessions.has(id.sessionId) || options.isOwnedSession?.(id.sessionId) === true),
    async withLease<T>(
      identity: SourceIdentity,
      operation: (read: () => Promise<SourceSnapshot>) => Promise<T>,
      previous?: Readonly<SourceObservation>,
    ): Promise<T> {
      const id = parseSourceIdentity(identity);
      return mutate(() =>
        operation(async () => {
          const receipt = receipts.get(key(id));
          const user = options.readUser(id);
          if (receipt) {
            if (user?.role === "user" && user.text === receipt.text) return structuredClone(receipt);
            return { ...receipt, state: "deleted", text: "", contentRevision: receipt.contentRevision + 1 };
          }
          if (!previous || previous.state !== "live" || previous.role !== "user" || previous.trust !== "direct-user-event") {
            return sourceDenied();
          }
          const unchanged = user?.role === "user" && typeof user.text === "string" && userFingerprint(user.text) === previous.fingerprint;
          return {
            ...id,
            generation: previous.generation,
            contentRevision: previous.contentRevision + (unchanged ? 0 : 1),
            role: "user",
            trust: "direct-user-event",
            state: unchanged ? "live" : "deleted",
            text: unchanged ? user!.text : "",
            ...(previous.occurredAt === undefined ? {} : { occurredAt: previous.occurredAt }),
            ...(previous.timeZone === undefined ? {} : { timeZone: previous.timeZone }),
          };
        }),
      );
    },
  });

  return Object.freeze({
    token,
    attachSession,
    mutate,
    prepareUserCommit(grant: object, conversationId: string, messageId: string): object {
      attachSession(grant, conversationId);
      const identity = parseSourceIdentity({ providerId, sessionId: conversationId, messageId });
      if (options.readUser(identity) !== null || receipts.has(key(identity)) || admitted.has(key(identity))) {
        return sourceDenied();
      }
      const ticket = Object.freeze({});
      admitted.add(key(identity));
      admissions.set(ticket, { grant, identity });
      return ticket;
    },
    cancelUserCommit(ticket: object): void {
      const admission = ticket && typeof ticket === "object" ? admissions.get(ticket) : undefined;
      if (!admission) return sourceDenied();
      if (options.readUser(admission.identity) !== null || receipts.has(key(admission.identity))) {
        return sourceDenied();
      }
      admissions.delete(ticket);
      admitted.delete(key(admission.identity));
    },
    finishUserCommit(ticket: object): void {
      const admission = ticket && typeof ticket === "object" ? admissions.get(ticket) : undefined;
      if (!admission) return sourceDenied();
      admissions.delete(ticket);
      options.authority.require(admission.grant, admission.identity.sessionId);
      const user = options.readUser(admission.identity);
      const occurredAt = options.clock();
      if (!user || user.role !== "user" || typeof user.text !== "string" || !Number.isSafeInteger(occurredAt) || occurredAt < 0) {
        return sourceDenied();
      }
      receipts.set(
        key(admission.identity),
        Object.freeze({
          ...admission.identity,
          text: user.text,
          role: "user",
          trust: "direct-user-event",
          state: "live",
          contentRevision: 1,
          generation: randomUUID(),
          occurredAt,
          timeZone: timeZone(),
        }),
      );
    },
  });
}

import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { TaskSession } from "../../../shared/task-session";
import { TaskSessionStore } from "./task-session-store";

export interface AcquireAgentSessionInput {
  parentConversationId: string;
  parentRunId: string;
  mode: "work" | "code";
  resolvedWorkspaceRoot: string;
  agentId: string;
  modelProfile: string;
  savedModelProfileId: string;
  description: string;
  prompt: string;
}

type PersistentSessionKey = Pick<AcquireAgentSessionInput, "parentConversationId" | "resolvedWorkspaceRoot" | "agentId">;
function persistentSessionId(input: PersistentSessionKey): string {
  return `agent-${createHash("sha256").update(JSON.stringify([input.parentConversationId, path.resolve(input.resolvedWorkspaceRoot), input.agentId])).digest("hex")}`;
}

export class AgentSessionRegistry {
  constructor(private readonly store: TaskSessionStore) {}

  private latest(input: PersistentSessionKey): { session: TaskSession | null; nextId: string } {
    let nextId = persistentSessionId(input), current = this.store.get(nextId);
    if (!current) return { session: null, nextId };
    // Keep the original deterministic session as the first generation. Each
    // later configured-model switch opens a separate, durable generation;
    // switching back never silently reactivates an older model's history.
    for (;;) {
      nextId = "agent-" + createHash("sha256").update(JSON.stringify(["routing-generation", current.id])).digest("hex");
      const next = this.store.get(nextId);
      if (!next) return { session: current, nextId };
      current = next;
    }
  }

  private canResume(session: TaskSession, input: AcquireAgentSessionInput): boolean {
    if (session.parentConversationId !== input.parentConversationId) throw Error("TASK_PARENT_MISMATCH");
    if (session.agent.id !== input.agentId) throw Error("AGENT_IDENTITY_MISMATCH");
    if (session.mode !== input.mode) throw Error("AGENT_MODE_MISMATCH");
    if (session.resolvedWorkspaceRoot !== path.resolve(input.resolvedWorkspaceRoot)) throw Error("AGENT_WORKSPACE_MISMATCH");
    if (session.agent.modelProfile === input.modelProfile && session.agent.savedModelProfileId === input.savedModelProfileId)
      return true;
    if (session.status === "running") throw Error("TASK_ALREADY_RUNNING");
    // Never abandon a recovery or carry uncertain effects to a new model.
    if (session.status === "interrupted" || session.recoveryRunId || session.uncertainEffects?.length)
      throw Error("AGENT_MODEL_PROFILE_CHANGED");
    return false;
  }

  getPersistent(input: AcquireAgentSessionInput): TaskSession | null {
    if (!path.isAbsolute(input.resolvedWorkspaceRoot)) return null;
    const { session } = this.latest(input);
    return session && this.canResume(session, input) ? session : null;
  }

  acquire(input: AcquireAgentSessionInput): TaskSession { return this.open(input, false); }
  createIsolated(input: AcquireAgentSessionInput): TaskSession { return this.open(input, true); }

  private open(input: AcquireAgentSessionInput, isolated: boolean): TaskSession {
    if (!input.savedModelProfileId.trim() || !input.modelProfile.trim()) throw new Error("AGENT_MODEL_PROFILE_REQUIRED");
    if (!input.agentId.trim() || !input.parentConversationId.trim() || !input.prompt.trim()) throw new Error("AGENT_SESSION_INPUT_INVALID");
    if (!path.isAbsolute(input.resolvedWorkspaceRoot)) throw new Error("AGENT_WORKSPACE_REQUIRED");
    const workspace = path.resolve(input.resolvedWorkspaceRoot);
    const agent = { id: input.agentId, modelProfile: input.modelProfile, savedModelProfileId: input.savedModelProfileId };
    const { session, nextId: sessionId } = isolated
      ? { session: null, nextId: `agent-${randomBytes(32).toString("hex")}` } : this.latest(input);
    // Isolated parallel runs cannot be selected by the persistent generation chain.
    if (session && this.canResume(session, input)) {
      return this.store.resumeAgent(session.id, {
        agent, parentConversationId: input.parentConversationId, parentRunId: input.parentRunId,
        mode: input.mode, resolvedWorkspaceRoot: workspace, prompt: input.prompt,
      });
    }
    return this.store.createAgent({
      sessionId, agent, parentConversationId: input.parentConversationId, parentRunId: input.parentRunId,
      description: input.description, prompt: input.prompt, mode: input.mode, resolvedWorkspaceRoot: workspace,
    });
  }
}

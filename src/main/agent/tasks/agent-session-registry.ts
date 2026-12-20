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

  getPersistent(input: PersistentSessionKey): TaskSession | null {
    return path.isAbsolute(input.resolvedWorkspaceRoot) ? this.store.get(persistentSessionId(input)) : null;
  }

  acquire(input: AcquireAgentSessionInput): TaskSession { return this.open(input, false); }
  createIsolated(input: AcquireAgentSessionInput): TaskSession { return this.open(input, true); }

  private open(input: AcquireAgentSessionInput, isolated: boolean): TaskSession {
    if (!input.savedModelProfileId.trim() || !input.modelProfile.trim()) throw new Error("AGENT_MODEL_PROFILE_REQUIRED");
    if (!input.agentId.trim() || !input.parentConversationId.trim() || !input.prompt.trim()) throw new Error("AGENT_SESSION_INPUT_INVALID");
    if (!path.isAbsolute(input.resolvedWorkspaceRoot)) throw new Error("AGENT_WORKSPACE_REQUIRED");
    const workspace = path.resolve(input.resolvedWorkspaceRoot);
    const agent = { id: input.agentId, modelProfile: input.modelProfile, savedModelProfileId: input.savedModelProfileId };
    const sessionId = isolated ? `agent-${randomBytes(32).toString("hex")}` : persistentSessionId(input);
    // A single-route run may resume only its deterministic ID, never a sibling window.
    const session = isolated ? null : this.store.get(sessionId);
    if (session) {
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

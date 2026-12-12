import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { TaskSessionStore } from "../tasks/task-session-store";
import { runDesktopProposalChild } from "./desktop-proposal-child";
import type { AgentLoopInput } from "../loop/types";

const { model } = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock("../loop/agent-loop", () => ({ runAgentLoop: model }));
vi.mock("../../model/config/agent-model-routing", () => ({
  resolveSpecialistModelProfile: () => ({ id: "synthetic", model: "synthetic", provider: "synthetic" }),
}));
vi.mock("../../model/providers/vendor-config", () => ({ vendorConfigFromSettings: () => ({ model: "synthetic" }) }));

it.each(["valid", "cancel", "tools", "limit"])("runs isolated Work proposal through the actual child lifecycle: %s", async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-plan-fixture-"));
  const store = new TaskSessionStore(root), ctrl = new AbortController();
  const lifecycle: string[] = [];
  const expected = '["clear","left","add","right","equals"]';
  let seen: AgentLoopInput | undefined;
  model.mockImplementationOnce(async (input: AgentLoopInput) => {
    seen = input;
    if (kind === "cancel") ctrl.abort();
    if (kind === "tools") input.onToolsPlanned?.([]);
    return { finalState: { todoItems: [], uncertainEffects: [] }, rounds: 1,
      terminal: { status: "success" }, finalAnswer: expected,
      ...(kind === "limit" ? { terminateReason: "max_rounds" } : {}) };
  });
  try {
    const response = await runDesktopProposalChild({
      store, conversationId: "fixture", runId: "synthetic", operator: "add", signal: ctrl.signal,
      modelSettings: { modelProfiles: [], agentModelProfiles: {} }, onLifecycle: event => lifecycle.push(event.status),
    });
    expect(seen?.tools).toEqual([]);
    expect(seen?.allowedBuiltinToolIds?.size).toBe(0);
    expect(seen?.toolContext?.resolvedWorkspaceRoot).toBeUndefined();
    expect(seen?.toolContext?.caller).toMatchObject({ partnerId: "desktop-operator" });
    expect(seen?.messages).toEqual([{ role: "user", content: "add" }]);
    expect(seen?.memoryRun).toBeUndefined();
    expect(seen?.config?.maxRounds).toBe(1);
    expect(seen?.signal?.aborted).toBe(kind === "cancel" || kind === "tools" || kind === "limit");
    expect(response).toBe(kind === "valid" ? expected : null);
    expect(lifecycle).toEqual(["running", kind === "valid" ? "completed" : kind === "cancel" ? "cancelled" : "failed"]);
    expect(store.listForParent("fixture")).toHaveLength(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

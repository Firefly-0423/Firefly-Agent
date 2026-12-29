import { describe, expect, it, vi } from "vitest";
vi.mock("./permission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./permission")>();
  return { ...actual, getCurrentLevel: () => "per-action" };
});
import { policyFor } from "./permission-policy";
import { dispatchToolCall } from "../../agent/loop/tool-dispatcher";
import { createSpecialistProfiles } from "../../agent/runtime/specialist-profiles";
import { resolveAgentCapabilities } from "../../agent/runtime/agent-capabilities";
import { type ToolDefinition } from "../../tooling/registry/tool-registry";

describe("host permissions on write and delegation", () => {
  it("denies a write in read-only and asks in per-action mode", async () => {
      const execute = vi.fn(async () => "written");
      const write: ToolDefinition = {
        id: "write_file", name: "write_file", description: "fixture only", enabled: true,
        risk: "fs-write", effectKind: "mutation", inputSchema: { type: "object", properties: {} }, execute,
      };
      const denied = await dispatchToolCall({ id: "write", name: write.id, arguments: "{}" }, {
        state: { todoItems: [], uncertainEffects: [] }, tools: [write],
        checkPermission: async () => policyFor("read-only", write.risk!) === "allow",
      });
      expect(denied.category).toBe("permission_denied");
      expect(execute).not.toHaveBeenCalled();
      const approval = vi.fn(async () => false);
      await dispatchToolCall({ id: "ask", name: write.id, arguments: "{}" }, {
        state: { todoItems: [], uncertainEffects: [] }, tools: [write],
        checkPermission: approval,
      });
      expect(policyFor("per-action", write.risk!)).toBe("ask");
      expect(approval).toHaveBeenCalledWith("write_file", {});
      expect(execute).not.toHaveBeenCalled();
  });
  it("delegation intersects tools with parent authority", () => {
    const execute = vi.fn(async () => "unused");
    const parentTools = ["read_file", "task", "ask_user", "confirm_uncertain_effect"].map(id => ({
      id, name: id, description: id, enabled: true, inputSchema: { type: "object" as const, properties: {} }, execute,
    }));
    for (const profile of createSpecialistProfiles("work", parentTools, [])) {
      expect(resolveAgentCapabilities(profile, "work", parentTools, []).tools.map(tool => tool.id)).toEqual(["read_file"]);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});

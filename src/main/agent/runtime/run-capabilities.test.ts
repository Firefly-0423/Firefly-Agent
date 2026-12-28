import { it, expect, describe } from "vitest";
import { resolveRunCapabilities } from "./run-capabilities";

describe("Capabilities admitted to a conversation", () => {
  type Mode = "chat" | "work" | "code";
  function request(mode: Mode, overrides: Record<string, Partial<Record<Mode, boolean>>> = {}, chatToolsEnabled = false, activeSearchBackend: "off" | "minimax" | "bocha" = "off", publicWebQueryEnabled = false, foregroundPublicQuery = false) {
    const inventory = [
      { id: "read_file" }, { id: "git_commit", modes: ["code"] }, { id: "web_search" }, { id: "weather" },
      { id: "persona_read", modes: ["chat"], chatBuiltin: true }, { id: "persona_write", modes: ["chat"], chatBuiltin: true },
    ];
    return resolveRunCapabilities({ mode, chatToolsEnabled, activeSearchBackend, publicWebQueryEnabled, foregroundPublicQuery, toolModeOverrides: overrides,
      toolRegistry: { getEnabledToolsForMode: (target, settings) => inventory.filter((entry) => settings?.[entry.id]?.[target] ?? (!entry.modes || entry.modes.includes(target))) as any },
    });
  }

  it.each([false, true])("keeps ordinary tools opt-in even with enhancement set to %s", (enhancement) => {
    const capabilities = request("chat", {}, enhancement);
    expect(Array.from(capabilities.toolIds)).toEqual(["persona_read", "persona_write"]);
  });

  it("does not import a legacy provider opt-in", () => {
    expect(request("chat",{web_search:{chat:true}},true,"bocha").toolIds.has("web_search")).toBe(false);
    expect(request("code",{},false,"minimax").toolIds.has("web_search")).toBe(false);
    expect(request("chat",{},false,"off",true,true).toolIds.has("web_search")).toBe(true);
    expect(request("work",{"minimax-web-search-web_search":{work:false}},false,"off",true,true).toolIds.has("web_search")).toBe(false);
  });
  it("places builtins before opt-ins, deduplicates them, and allows explicit disabling", () => {
    const opted = request("chat", { persona_read: { chat: true }, git_commit: { chat: true }, read_file: { chat: false } }, true);
    expect([...opted.toolIds]).toEqual(["persona_read", "persona_write", "git_commit"]);
    expect(opted.tools.filter(({ id }) => id === "persona_read")).toHaveLength(1);
    expect([...request("chat", { persona_write: { chat: false } }).toolIds]).toEqual(["persona_read"]);
  });

  it("honors work and code visibility and rejects an unknown conversation mode", () => {
    const work = request("work");
    expect(work.toolIds).not.toContain("git_commit");
    expect(work.toolIds).not.toContain("persona_read");
    expect(request("code").toolIds).toContain("git_commit");
    expect(() => request("unsupported" as Mode)).toThrow("INVALID_CONVERSATION_MODE");
  });
});

it("does not consult a legacy Skills registry when building a work run", () => {
  const input = { mode: "work" as const, activeSearchBackend: "off" as const,
    toolRegistry: { getEnabledToolsForMode: () => [] },
    get skillRegistry(): never { throw Error("retired registry was read"); }
  };
  expect(resolveRunCapabilities(input)).toEqual({mode:"work",tools:[],toolIds:new Set()});
});

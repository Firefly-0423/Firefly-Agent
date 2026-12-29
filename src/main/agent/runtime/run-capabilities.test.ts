import { it, expect, describe } from "vitest";
import { resolveRunCapabilities } from "./run-capabilities";

describe("Capabilities admitted to a conversation", () => {
  type Mode = "chat" | "work" | "code";
  function request(mode: Mode, overrides: Record<string, Partial<Record<Mode, boolean>>> = {}, chatToolsEnabled = false, activeSearchBackend: "off" | "minimax" | "bocha" = "off") {
    const inventory = [
      { id: "read_file" }, { id: "git_commit", modes: ["code"] }, { id: "web_search" }, { id: "weather" },
      { id: "persona_read", modes: ["chat"], chatBuiltin: true }, { id: "persona_write", modes: ["chat"], chatBuiltin: true },
    ];
    return resolveRunCapabilities({ mode, chatToolsEnabled, activeSearchBackend, toolModeOverrides: overrides,
      toolRegistry: { getEnabledToolsForMode: (target, settings) => inventory.filter((entry) => settings?.[entry.id]?.[target] ?? (!entry.modes || entry.modes.includes(target))) as any },
    });
  }

  it.each([false, true])("keeps ordinary tools opt-in even with enhancement set to %s", (enhancement) => {
    const capabilities = request("chat", {}, enhancement);
    expect(Array.from(capabilities.toolIds)).toEqual(["persona_read", "persona_write"]);
  });

  it("changing a provider's public tool ID never overrides a prior refusal or opts Chat in", () => {
    const oldDeny = { "minimax-web-search-web_search": { work:false } };
    expect(request("work", oldDeny, false, "minimax").toolIds.has("web_search")).toBe(false);
    expect(request("work", oldDeny, false, "bocha").toolIds.has("web_search")).toBe(true);
    expect(request("code", {}, false, "minimax").toolIds.has("web_search")).toBe(true);
    expect(request("chat", {}, true, "minimax").toolIds.has("web_search")).toBe(false);
    expect(request("code", { web_search:{code:false} }, false, "minimax").toolIds.has("web_search")).toBe(false);
  });

  it("keeps each legacy Chat search provider's explicit authorization tied to its own destination", () => {
    const id = "web_search", mini = "minimax-web-search-web_search";
    expect(request("chat", { [id]: {chat:true} }, true, "minimax").toolIds.has(id)).toBe(false);
    expect(request("chat", { [mini]: {chat:true} }, true, "minimax").toolIds.has(id)).toBe(true);
    expect(request("chat", { [mini]: {chat:true} }, true, "bocha").toolIds.has(id)).toBe(false);
    expect(request("chat", { [id]: {chat:false}, [mini]: {chat:true} }, true, "minimax").toolIds.has(id)).toBe(true);
    expect(request("chat", { [mini]: {chat:true} }, false, "minimax").toolIds.has(id)).toBe(false);
    expect(request("chat", { [id]: {chat:true}, [mini]: {chat:false} }, true, "minimax").toolIds.has(id)).toBe(false);
    expect(request("chat", { [id]: {chat:true}, [mini]: {chat:false} }, true, "bocha").toolIds.has(id)).toBe(true);
  });

  it("places builtins before opt-ins, deduplicates them, and allows explicit disabling", () => {
    const opted = request("chat", { persona_read: { chat: true }, weather: { chat: true }, read_file: { chat: false } }, true);
    expect([...opted.toolIds]).toEqual(["persona_read", "persona_write", "weather"]);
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

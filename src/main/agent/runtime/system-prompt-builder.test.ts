import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";

const mocks = vi.hoisted(() => ({
  buildModePrompt: vi.fn((mode: string) => `MODE_PROMPT:${mode}`),
}));
vi.mock("./mode-prompt-profile", () => ({ buildModePrompt: mocks.buildModePrompt }));

import {
  buildSoulSystemBasePrompt,
  buildSystemPrompt,
  buildToolSystemPrompt,
} from "./system-prompt-builder";

beforeEach(() => {
  mocks.buildModePrompt.mockClear();
});

function tool(overrides: Partial<ToolDefinition> & Pick<ToolDefinition, "id">): ToolDefinition {
  return {
    description: "",
    inputSchema: {},
    ...overrides,
  } as ToolDefinition;
}

describe("buildSystemPrompt", () => {
  it.each([
    ["chat_system", "chat"],
    ["chat_identity", "chat"],
    ["talk_whatever", "chat"],
    ["work_system", "work"],
    ["code_system", "work"],
    ["soul", "work"],
    ["", "work"],
  ])("maps %j to the %s mode prompt", (name, mode) => {
    expect(buildSystemPrompt(name)).toBe(`MODE_PROMPT:${mode}`);
    expect(mocks.buildModePrompt).toHaveBeenLastCalledWith(mode);
  });

  it("matches prefixes case-sensitively", () => {
    expect(buildSystemPrompt("Chat_system")).toBe("MODE_PROMPT:work");
  });

  it("delegates the soul base prompt to the same mapping", () => {
    expect(buildSoulSystemBasePrompt("talk_identity")).toBe("MODE_PROMPT:chat");
    expect(buildSoulSystemBasePrompt("work_identity")).toBe("MODE_PROMPT:work");
  });
});

describe("buildToolSystemPrompt", () => {
  it("returns the catalog placeholder when no tools are enabled", () => {
    expect(buildToolSystemPrompt("work", [])).toBe("");
  });

  it("renders id, purpose and risk in input order", () => {
    const text = buildToolSystemPrompt("chat", [
      tool({ id: "alpha", description: "first line\nsecond line", risk: "safe" }),
      tool({ id: "beta", description: "ignored", catalogHint: "  hinted purpose  " }),
    ]);
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(text).toContain("safe");
    expect(text).toContain("hinted purpose");
    expect(text).not.toContain("first line");
    expect(text).not.toContain("second line");
    expect(text).not.toContain("ignored");
    expect(text.indexOf("alpha")).toBeLessThan(text.indexOf("beta"));
  });

  it("defaults to safe and falls back to the full description", () => {
    const text = buildToolSystemPrompt("work", [tool({ id: "gamma", description: "  full description  " })]);
    expect(text).toContain("gamma");
    expect(text).toContain("safe");
    expect(text).not.toContain("full description");
  });

  it("ignores the conversation mode when building the tool catalog", () => {
    const tools = [tool({ id: "one", description: "same" })];
    expect(buildToolSystemPrompt("chat", tools)).toBe(buildToolSystemPrompt("work", tools));
  });
});

it("retains unique local tool hints but not repeated schema descriptions or desktop safety text", () => {
  const text = buildToolSystemPrompt("work", [
    tool({id:"computer_use_desktop", description:"schema purpose", risk:"safe", catalogHint:"Extra actual hint"}),
    tool({id:"read", description:"Same repeated purpose", catalogHint:"Same repeated purpose"}),
  ]);
  expect(text).toContain("Extra actual hint");
  expect(text).not.toContain("schema purpose");
  expect(text).not.toContain("Same repeated purpose");
  expect(text).not.toContain("不可信观察");
});

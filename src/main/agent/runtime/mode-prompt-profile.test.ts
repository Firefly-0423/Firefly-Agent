import { describe, expect, it } from "vitest";
import { buildModePrompt } from "./mode-prompt-profile";

const marker = (name: string) => `[${name}]`;
const load = (name: string) => marker(name);

describe("buildModePrompt", () => {
  it("rejects retired Learn prompt requests", () => {
    expect(() => buildModePrompt("learn" as never, load)).toThrow("INVALID_CONVERSATION_MODE");
  });
  it("retains workspace hygiene in the Work protocol rather than an optional Skill", () => {
    expect(buildModePrompt("work", load)).toContain(marker("workflow-support/work-hygiene.md"));
    expect(buildModePrompt("chat", load)).not.toContain(marker("workflow-support/work-hygiene.md"));
  });
  it("does not permanently inject expression samples or add a scene classifier", () => {
    for (const name of ["greeting", "gratitude", "farewell", "praised", "playful", "encourage", "concern", "comfort", "boundary"]) {
      const reference = marker(`persona-support/references/${name}.md`);
      expect(buildModePrompt("chat", load)).not.toContain(reference);
      expect(buildModePrompt("code", load)).not.toContain(reference);
    }
  });
  it.each([
    ["chat", ["soul.md", "chat_system.md", "chat_identity.md"], ["canon_quotes_lite.md", "canon_quotes.md", "firefly_harness.md", "work_system.md", "learn_system.md", "code_system.md"]],
    ["work", ["soul.md", "work_system.md", "work_identity.md", "workflow-support/work-hygiene.md"], ["work_remark.md", "canon_quotes.md", "canon_quotes_lite.md", "chat_system.md", "learn_system.md", "code_system.md"]],
    ["code", ["soul.md", "code_system.md", "code_identity.md"], ["code_remark.md", "canon_quotes.md", "canon_quotes_lite.md", "chat_system.md", "work_system.md", "learn_system.md"]],
  ] as const)("isolates %s prompt files", (mode, included, excluded) => {
    const prompt = buildModePrompt(mode, load);
    expect(prompt.startsWith(marker("soul.md"))).toBe(true);
    expect(prompt.split(marker("soul.md")).length - 1).toBe(1);
    for (const file of included) expect(prompt).toContain(marker(file));
    for (const file of excluded) expect(prompt).not.toContain(marker(file));
  });

  it("builds the same mode persona without telling the model to delegate to cosmetic identities", () => {
    for (const mode of ["chat", "work", "code"] as const) {
      const prefix = buildModePrompt(mode, load);
      expect(prefix).not.toContain("当前模式的专业 Agent");
      expect(prefix).not.toMatch(/agent_id|documents-data|security-governance|companion_id|subagent_type/);
      expect(prefix).toContain(marker(mode + "_identity.md"));
    }
  });
});

describe("required installed prompt bundle", () => {
  it.each(["soul.md", "work_system.md", "workflow-support/work-hygiene.md"])("does not silently omit required %s", missing => {
    expect(() => buildModePrompt("work", name => name === missing ? "" : marker(name))).toThrow(expect.objectContaining({code:"E_CONTEXT_FAILURE"}));
  });
  it("keeps optional voice and calibration documents optional", () => {
    expect(buildModePrompt("chat", name => ["soul.md", "chat_system.md"].includes(name) ? marker(name) : "")).toContain(marker("soul.md"));
  });
});

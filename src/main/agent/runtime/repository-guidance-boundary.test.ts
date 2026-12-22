import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildModePrompt } from "./mode-prompt-profile";

// Keep the production mode assembler, profile/installation resolver and file
// reads. Only substitute Electron's locations and record real read calls.
const install = vi.hoisted(() => ({ root: "", packaged: false }));
vi.mock("electron", () => ({
  app: {
    get isPackaged() { return install.packaged; },
    getAppPath: () => install.root,
    getPath: (key: string) => join(install.root, key === "exe" ? "Firefly_Agent.exe" : "profile"),
  },
}));
vi.mock("node:fs", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});
beforeEach(() => { install.root = mkdtempSync(join(tmpdir(), "ff-guidance-prompt-")); });
afterEach(() => rmSync(install.root, { recursive: true, force: true }));

it.each([false, true])("does not read repository guidance in default mode assembly (packaged=%s)", packaged => {
  install.packaged = packaged;
  const marker = "FIXTURE_ENGINEERING_POLICY_NOT_A_PERSONA";
  const prompts = join(install.root, "prompts");
  mkdirSync(prompts);
  const forbidden = [install.root, prompts].flatMap(root =>
    ["AGENTS.md", "FIREFLY.md"].map(name => join(root, name)));
  for (const file of forbidden) writeFileSync(file, marker);
  for (const mode of ["chat", "work", "code"] as const) {
    const system = join(prompts, mode + "_system.md");
    writeFileSync(system, "Synthetic " + mode);
    vi.mocked(readFileSync).mockClear();
    const prompt = buildModePrompt(mode);
    expect(prompt).toContain("Synthetic " + mode);
    expect(prompt).not.toContain(marker);
    const reads = vi.mocked(readFileSync).mock.calls.map(([path]) => path);
    expect(reads).toContain(system);
    for (const file of forbidden) expect(reads).not.toContain(file);
  }
});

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
  const profile = join(install.root, "profile"); // Synthetic location supplied by the Electron mock.
  const profilePrompts = join(profile, "prompts");
  mkdirSync(prompts);
  mkdirSync(profilePrompts, { recursive: true });
  const forbidden = [install.root, prompts, profile, profilePrompts].flatMap(root =>
    ["AGENTS.md", "FIREFLY.md"].map(name => join(root, name)));
  for (const file of forbidden) writeFileSync(file, marker);
  for (const mode of ["chat", "work", "code"] as const) {
    const system = join(prompts, mode + "_system.md");
    const override = join(profilePrompts, mode + "_system.md");
    writeFileSync(system, "Installation " + mode);
    writeFileSync(override, "Profile " + mode);
    vi.mocked(readFileSync).mockClear();
    const prompt = buildModePrompt(mode);
    // A packaged app prefers a configured user template; a dev build reads only its own installation.
    const expectedFile = packaged ? override : system;
    expect(prompt).toContain((packaged ? "Profile " : "Installation ") + mode);
    expect(prompt).not.toContain((packaged ? "Installation " : "Profile ") + mode);
    expect(prompt).not.toContain(marker);
    const reads = vi.mocked(readFileSync).mock.calls.map(([path]) => path);
    expect(reads).toContain(expectedFile);
    expect(reads).not.toContain(packaged ? system : override);
    for (const file of forbidden) expect(reads).not.toContain(file);
  }
});

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveRuntimeProfile } from "./runtime-profile";
import { FIREFLY_DATA_DIRECTORY } from "./data-directory";

// A source checkout starts with plain `npm run dev` / `npm start`; the launcher, not the reader, supplies the
// isolation root. Whatever the README says, an unpackaged launch must never resolve to the production data.
const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { scripts: Record<string, string> };
async function launcher() {
  return await import(pathToFileURL(path.resolve("scripts/dev/launch-electron.mjs")).href) as {
    DEFAULT_ISOLATION: string;
    launchPlan(input: { repoRoot: string; env: Record<string, string | undefined>; vite: boolean }): { args: string[]; env: Record<string, string | undefined> };
  };
}

describe("runtime profile startup documentation", () => {
  // The READMEs only point at the installer; running from source is documented in the development guide.
  it("the development guide starts from source with plain pnpm commands", () => {
    const source = fs.readFileSync(path.resolve("docs/contributing/development.md"), "utf8");
    expect(source).toMatch(/pnpm install\r?\npnpm exec install-electron\r?\npnpm run dev\r?\n```/);
  });
  it.each(["README.md", "README.en.md", "docs/contributing/development.md"])("%s does not ask the reader to set the runtime profile by hand", (file) => {
    const source = fs.readFileSync(path.resolve(file), "utf8");
    expect(source).not.toContain("$env:FIREFLY_RUNTIME_PROFILE");
    expect(source).not.toContain("$env:FIREFLY_ISOLATION_ROOT");
    expect(source).not.toMatch(/开发与构建实例使用同一正式数据身份|Development and built instances share the production data identity/);
  });
  it("npm run dev and npm start both go through the launcher", () => {
    expect(pkg.scripts.dev).toContain("node scripts/dev/launch-electron.mjs --vite");
    expect(pkg.scripts.start).toBe("node scripts/dev/launch-electron.mjs");
  });
  it.each([{ vite: true }, { vite: false }])("the launcher's arguments resolve to an isolated development profile (vite: $vite)", async ({ vite }) => {
    const { DEFAULT_ISOLATION, launchPlan } = await launcher();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-start-docs-"));
    const repoRoot = path.join(root, "repo"), productionAppData = path.join(root, "production");
    fs.mkdirSync(repoRoot); fs.mkdirSync(productionAppData);
    try {
      const plan = launchPlan({ repoRoot, env: {}, vite });
      const resolved = resolveRuntimeProfile({ argv: plan.args, env: plan.env, isPackaged: false, productionAppData });
      expect(resolved.kind).toBe("development");
      expect(resolved.userData).toBe(path.join(fs.realpathSync.native(path.join(repoRoot, DEFAULT_ISOLATION)), "Firefly-development"));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("an explicit FIREFLY_ISOLATION_ROOT still decides where the data goes", async () => {
    const { launchPlan } = await launcher();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-start-docs-"));
    const repoRoot = path.join(root, "repo"), elsewhere = path.join(root, "elsewhere"), productionAppData = path.join(root, "production");
    for (const dir of [repoRoot, elsewhere, productionAppData]) fs.mkdirSync(dir);
    try {
      const plan = launchPlan({ repoRoot, env: { FIREFLY_ISOLATION_ROOT: elsewhere }, vite: false });
      const resolved = resolveRuntimeProfile({ argv: plan.args, env: plan.env, isPackaged: false, productionAppData });
      expect(resolved.userData).toBe(path.join(fs.realpathSync.native(elsewhere), "Firefly-development"));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("public release data directory documentation", () => {
  it.each(["docs/user-guide/index.md", "legal/disclaimer.zh-CN.md", "legal/disclaimer.en.md"])(
    "%s describes the shipped 1.2.x path, not a planned switch",
    (file) => {
      const text = fs.readFileSync(path.resolve(file), "utf8");
      expect(text).toContain(path.win32.join("%APPDATA%", FIREFLY_DATA_DIRECTORY));
      expect(text).not.toMatch(/尚待启动隔离|仍待启动隔离|pending implementation by the startup isolation work|起動分離の実装完了待ち/);
    },
  );
});

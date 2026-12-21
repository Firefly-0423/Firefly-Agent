import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");

function gitShowV122(repoPath: string): string {
  return execFileSync("git", ["show", `v1.2.2:${repoPath}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function resolveV122RepoPath(repoPath: string): { resolved: string; contents: string } | null {
  const candidates = repoPath.endsWith(".ts") || repoPath.endsWith(".json")
    ? [repoPath]
    : [`${repoPath}.ts`, `${repoPath}/index.ts`];
  for (const candidate of candidates) {
    try {
      return { resolved: candidate, contents: gitShowV122(candidate) };
    } catch {
      // try next candidate
    }
  }
  return null;
}

function createV122GitPlugin(): esbuild.Plugin {
  return {
    name: "v122-git-loader",
    setup(build) {
      build.onResolve({ filter: /^v122:/ }, (args) => {
        const hit = resolveV122RepoPath(args.path.slice("v122:".length));
        return hit ? { path: hit.resolved, namespace: "v122-git" } : undefined;
      });
      build.onResolve({ filter: /^\./, namespace: "v122-git" }, (args) => {
        const baseDir = path.posix.dirname(args.importer);
        const joined = path.posix.normalize(path.posix.join(baseDir, args.path));
        const hit = resolveV122RepoPath(joined);
        return hit ? { path: hit.resolved, namespace: "v122-git" } : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: "v122-git" }, (args) => {
        const contents = gitShowV122(args.path);
        const loader = args.path.endsWith(".json") ? "json" : "ts";
        return { contents, loader, resolveDir: REPO_ROOT };
      });
    },
  };
}

let tempDir: string;
let v122Import: typeof import("../../../../plugins/v2/package/importer").importPluginPackage;
let v122ValidateManifest: (
  input: unknown,
  opts: { hostVersion: string },
) => { ok: boolean; errors: Array<{ code: string; path: string; message: string }> };
let v122Marketplace: {
  MARKET_V2_REPOSITORY_ROOT: string;
  MARKET_REGISTRY_URLS: readonly string[];
  createPluginMarketplaceService: (deps: Record<string, unknown>) => {
    listMarket: () => Promise<{
      ok: boolean;
      mode: string;
      plugins: unknown[];
      sources: Array<{ url: string; ok: boolean; used: boolean }>;
    }>;
  };
};

beforeAll(async () => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "firefly-v122-compat-"));
  const validateOut = path.join(tempDir, "validate.mjs");
  const marketOut = path.join(tempDir, "market.mjs");
  const plugin = createV122GitPlugin();

  await esbuild.build({
    stdin: {
      contents: `export { validateManifest } from "v122:src/shared/plugin-manifest/validate.ts";`,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: validateOut,
    plugins: [plugin],
  });

  await esbuild.build({
    stdin: {
      contents: `export * from "v122:src/main/features/plugins/host/plugin-marketplace.ts";`,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["electron", "yauzl"],
    outfile: marketOut,
    plugins: [plugin],
  });

  const importerOut = path.join(tempDir,"importer.cjs");
  await esbuild.build({stdin:{contents:'export {importPluginPackage} from "v122:src/plugins/v2/package/importer.ts";',resolveDir:REPO_ROOT,loader:"ts"},
    bundle:true,platform:"node",format:"cjs",outfile:importerOut,plugins:[plugin]});
  v122Import = require(importerOut).importPluginPackage;
  const validateMod = await import(pathToFileURL(validateOut).href);
  v122ValidateManifest = validateMod.validateManifest;
  v122Marketplace = await import(pathToFileURL(marketOut).href);
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "dev.firefly.compat-check",
    name: "Compat Check",
    version: "1.0.0",
    sdk: "^1.2.0",
    main: "index.mjs",
    permissions: ["notifications"],
    ...overrides,
  };
}

describe("v1.2.2 real compatibility contract", () => {
  it("P2-4: old wire loads; recommendations and a genuine higher sdk floor are rejected by the original importer",async()=>{
    for(const [kind,patch,ok] of [["legacy",{},true],["modern",{recommendedSkills:["diagram"]},false],["floor",{sdk:">=2.0.0"},false]] as const){
      const pack=path.join(tempDir,"src-"+kind);mkdirSync(pack);writeFileSync(path.join(pack,"firefly.plugin.json"),JSON.stringify(baseManifest(patch)));
      writeFileSync(path.join(pack,"index.mjs"),"export default {};");
      const archiveRoot=process.env.FIREFLY_P24_TEST_ARCHIVES;
      const origin=archiveRoot?path.join(archiveRoot,kind+".ffplugin"):pack;
      const target=path.join(tempDir,"installed-"+kind);mkdirSync(target);
      const result=await v122Import(origin,{pluginsRoot:target,hostVersion:"1.2.2"});expect(result.ok,JSON.stringify(result)).toBe(ok);
      if(result.ok)await result.commit();
      else expect(result.errors.some(e=>kind==="modern"?e.code==="unknown_field":e.code==="sdk_incompatible" || /sdk/.test(e.code))).toBe(true);
    }
  });
  it("reads the empty marketplace-v2 catalog cleanly", async () => {
    expect(v122Marketplace.MARKET_V2_REPOSITORY_ROOT).toBe(
      "https://raw.githubusercontent.com/Firefly-0423/firefly-plugins/marketplace-v2/marketplace/",
    );
    expect(v122Marketplace.MARKET_REGISTRY_URLS).toEqual([
      "https://raw.githubusercontent.com/Firefly-0423/firefly-plugins/marketplace-v2/marketplace/registry.json",
    ]);

    const cacheDir = path.join(tempDir, "cache");
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe(
        "https://raw.githubusercontent.com/Firefly-0423/firefly-plugins/marketplace-v2/marketplace/registry.json",
      );
      return new Response(JSON.stringify({ apiVersion: 2, plugins: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const service = v122Marketplace.createPluginMarketplaceService({
      registryUrls: v122Marketplace.MARKET_REGISTRY_URLS,
      zipUrlPrefixes: ["https://github.com/Firefly-0423/firefly-plugins/releases/download/"],
      cacheDir,
      hostVersion: "1.2.2",
      installPackage: vi.fn(),
      fetchImpl,
    });

    const listed = await service.listMarket();
    expect(listed).toMatchObject({
      ok: true,
      mode: "online",
      plugins: [],
      sources: [
        {
          url: "https://raw.githubusercontent.com/Firefly-0423/firefly-plugins/marketplace-v2/marketplace/registry.json",
          ok: true,
          used: true,
        },
      ],
    });
  });

  it("accepts schemaVersion 1 with notifications permission and rejects unknown top-level fields, schemaVersion 2, and sdk ^2.0.0", () => {
    const valid = v122ValidateManifest(baseManifest(), { hostVersion: "1.2.2" });
    expect(valid.ok).toBe(true);

    const withUnknown = v122ValidateManifest(baseManifest({ extraTopLevelField: true }), {
      hostVersion: "1.2.2",
    });
    expect(withUnknown.ok).toBe(false);
    expect(withUnknown.errors.some((e) => e.code === "unknown_field")).toBe(true);

    const withSchemaV2 = v122ValidateManifest(baseManifest({ schemaVersion: 2 }), {
      hostVersion: "1.2.2",
    });
    expect(withSchemaV2.ok).toBe(false);
    expect(withSchemaV2.errors.length).toBeGreaterThan(0);

    const withSdkV2 = v122ValidateManifest(baseManifest({ sdk: "^2.0.0" }), {
      hostVersion: "1.2.2",
    });
    expect(withSdkV2.ok).toBe(false);
    expect(withSdkV2.errors.length).toBeGreaterThan(0);
  });
});

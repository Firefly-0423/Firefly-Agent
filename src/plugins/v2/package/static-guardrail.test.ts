import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectPackage } from "./inspect";
import {
  ALLOWED_BUILTIN_MODULES,
  FORBIDDEN_BUILTIN_MODULES,
  isForbiddenBuiltinSpecifier,
  scanPackageStaticGuardrails,
  scanPackageStaticGuardrailsSync,
  scanSourceForGuardrailViolations,
} from "./static-guardrail";
import {
  GOOD_FILES,
  HOST_VERSION,
  createPackage,
  createTempWorkspace,
  goodManifest,
  type TempWorkspace,
} from "./package.test-support";

let ws: TempWorkspace;
beforeEach(() => {
  ws = createTempWorkspace();
});
afterEach(() => ws.cleanup());

describe("static-guardrail: isForbiddenBuiltinSpecifier", () => {
  it.each(FORBIDDEN_BUILTIN_MODULES)("blocks %s with and without node: prefix and subpaths", (mod) => {
    expect(isForbiddenBuiltinSpecifier(mod)).toBe(true);
    expect(isForbiddenBuiltinSpecifier(`node:${mod}`)).toBe(true);
    expect(isForbiddenBuiltinSpecifier(`${mod}/subpath`)).toBe(true);
    expect(isForbiddenBuiltinSpecifier(`node:${mod}/subpath`)).toBe(true);
  });

  it.each(ALLOWED_BUILTIN_MODULES)("allows pure built-in %s with and without node: prefix", (mod) => {
    expect(isForbiddenBuiltinSpecifier(mod)).toBe(false);
    expect(isForbiddenBuiltinSpecifier(`node:${mod}`)).toBe(false);
  });

  it("does not block third-party packages sharing a prefix", () => {
    expect(isForbiddenBuiltinSpecifier("fs-extra")).toBe(false);
    expect(isForbiddenBuiltinSpecifier("./fs")).toBe(false);
  });
});

describe("static-guardrail: scanSourceForGuardrailViolations", () => {
  it("blocks static import, re-export, dynamic import(), require(), require.resolve(), and createRequire()", () => {
    const src = `
      import fs from "fs";
      import { readFile } from "node:fs/promises";
      import "child_process";
      export * from "node:net";
      const d = import("node:tls");
      const h = require("http");
      const hr = require.resolve("https");
      const r = createRequire(import.meta.url);
    `;
    const errors = scanSourceForGuardrailViolations(src, "dist/index.mjs");
    expect(errors.map((e) => e.code)).toEqual([
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
      "guardrail_forbidden_import",
    ]);
  });

  it("blocks process.dlopen, process.binding, process._linkedBinding, and process.getBuiltinModule", () => {
    const src = `
      process.dlopen(m, "x.node");
      process?.binding("natives");
      process["_linkedBinding"]("x");
      process.getBuiltinModule("node:worker_threads");
    `;
    const errors = scanSourceForGuardrailViolations(src, "index.cjs");
    expect(errors.map((e) => e.code)).toEqual([
      "guardrail_forbidden_api",
      "guardrail_forbidden_api",
      "guardrail_forbidden_api",
      "guardrail_forbidden_import",
    ]);
  });

  it("ignores comments, string literals, regex literals, and allowed pure built-ins", () => {
    const src = `
      // import fs from "node:fs";
      /* require("child_process"); process.dlopen(); */
      import path from "node:path";
      import { createHash } from "crypto";
      import { URL } from "node:url";
      import { EventEmitter } from "events";
      import { Readable } from "node:stream";
      import { gzipSync } from "zlib";
      const doc = "import('fs') and require('net') and process.binding('x')";
      const re = /['"]fs['"]/;
      export default { activate() {} };
    `;
    expect(scanSourceForGuardrailViolations(src, "dist/index.mjs")).toEqual([]);
  });
});

describe("static-guardrail: inspectPackage integration", () => {
  it("rejects non-native package with forbidden import in secondary .js/.mjs/.cjs file", async () => {
    const root = createPackage(ws.base, {
      files: {
        ...GOOD_FILES,
        "dist/helper.js": `const cp = require("node:child_process");`,
      },
    });
    const result = await inspectPackage(root, { hostVersion: HOST_VERSION });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({
        code: "guardrail_forbidden_import",
        path: "/native",
        file: "dist/helper.js",
      }),
    ]);
  });

  it("allows forbidden built-ins when manifest.native === true", async () => {
    const root = createPackage(ws.base, {
      manifest: goodManifest({ native: true }),
      files: {
        ...GOOD_FILES,
        "dist/index.mjs": `import fs from "node:fs"; export default { activate() { void fs; } };`,
      },
    });
    const result = await inspectPackage(root, { hostVersion: HOST_VERSION });
    expect(result.ok).toBe(true);
  });

  it.each(["text-stats", "json-tools", "timezone-tools", "code-language", "text-trim"])(
    "passes offline marketplace example plugin: %s",
    async (exampleName) => {
      const exampleDir = path.resolve(process.cwd(), "examples", exampleName);
      const result = await inspectPackage(exampleDir, { hostVersion: HOST_VERSION });
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );

  it("turns unreadable or missing JS files into structured ManifestError instead of throwing", async () => {
    const root = createPackage(ws.base, {
      manifest: goodManifest({ native: false }),
      files: GOOD_FILES,
    });
    const asyncErrors = await scanPackageStaticGuardrails(root, ["missing.mjs"], { native: false });
    expect(asyncErrors).toHaveLength(1);
    expect(asyncErrors[0]).toMatchObject({ code: "file_missing", file: "missing.mjs" });

    const syncErrors = scanPackageStaticGuardrailsSync(root, ["missing.mjs"], { native: false });
    expect(syncErrors).toHaveLength(1);
    expect(syncErrors[0]).toMatchObject({ code: "file_missing", file: "missing.mjs" });
  });
});

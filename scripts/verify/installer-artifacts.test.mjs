
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { verifyNoBundledExtensions } from "./installer-artifacts.mjs";

const require = createRequire(import.meta.url);
const { createPackage } = createRequire(require.resolve("app-builder-lib/package.json"))("@electron/asar");

test("verifies clean packaged extensions and refuses older payloads in resources, ASAR and install root", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-no-bundled-extensions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unpacked = path.join(root, "win-unpacked"), resources = path.join(unpacked, "resources");
  const source = path.join(root, "fixture");
  const asar = path.join(resources, "app.asar");
  const writeAsar = async () => {
    await rm(asar, { force: true });
    await createPackage(source, asar);
  };
  await mkdir(resources, { recursive: true });
  await mkdir(path.join(source, "dist", "main"), { recursive: true });
  await writeFile(path.join(source, "dist/main/app.js"), "// packaged fixture");
  await writeAsar();
  await verifyNoBundledExtensions(unpacked);
  for (const relative of ["skills", "resources/firefly-skills", "resources/plugin-marketplace", "resources/app.asar.unpacked/dist/main/plugin-marketplace"]) {
    const pathInPackage = path.join(unpacked, relative);
    await mkdir(pathInPackage, { recursive: true });
    await assert.rejects(verifyNoBundledExtensions(unpacked), /retired.*extension/i);
    await rm(pathInPackage, { recursive: true });
  }
  const offline = path.join(source, "dist/main/plugin-marketplace");
  await mkdir(offline);
  await writeFile(path.join(offline, "registry.json"), '{"plugins":[]}');
  await writeAsar();
  await assert.rejects(verifyNoBundledExtensions(unpacked), /retired.*extension/i);
});

test("rejects retired MXC in new package resources or archive without rejecting the existing SRT vendor layout", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "firefly-retired-command-sandbox-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unpacked = path.join(root, "win-unpacked"), resources = path.join(unpacked, "resources");
  const source = path.join(root, "fixture"), asar = path.join(resources, "app.asar");
  const bundledSrt = path.join(resources, "app.asar.unpacked/node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64");
  await mkdir(bundledSrt, { recursive: true });
  await writeFile(path.join(bundledSrt, "srt-win.exe"), "fixture");
  await mkdir(source);
  await writeFile(path.join(source, "app.js"), "fixture");
  await createPackage(source, asar);
  await verifyNoBundledExtensions(unpacked);
  for (const entry of ["bin/command-sandbox", "bin/firefly-command-host.exe", "bin/mxc_ffi.dll",
    "app.asar.unpacked/dist/main/main/platform/command-sandbox"]) {
    const retired = path.join(resources, entry);
    await mkdir(path.dirname(retired), { recursive: true });
    await writeFile(retired, "fixture");
    await assert.rejects(verifyNoBundledExtensions(unpacked), /retired.*command sandbox/i);
    await rm(retired);
  }
  const oldModule = path.join(source, "dist/main/main/platform/command-sandbox");
  await mkdir(oldModule, { recursive: true });
  await writeFile(path.join(oldModule, "mxc-host.js"), "fixture");
  await rm(asar);
  await createPackage(source, asar);
  await assert.rejects(verifyNoBundledExtensions(unpacked), /retired.*command sandbox/i);
});

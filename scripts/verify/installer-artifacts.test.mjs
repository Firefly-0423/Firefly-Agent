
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

import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { DriverFault } from "./session-driver";

interface CuaDriverManifest {
  resourceDir: string;
  binaryPath: string;
  files: { path: string; size: number; sha256: string }[];
}

function parseManifest(raw: string): CuaDriverManifest {
  const value = JSON.parse(raw) as Partial<CuaDriverManifest>;
  if (typeof value.resourceDir !== "string" || typeof value.binaryPath !== "string" || !Array.isArray(value.files)
    || value.files.some(file => typeof file?.path !== "string" || !Number.isSafeInteger(file.size) || typeof file.sha256 !== "string")) {
    throw new DriverFault("unavailable");
  }
  return value as CuaDriverManifest;
}

/**
 * The manifest is read at run time from the path the composition root passes in (the app's `vendor/` folder).
 * It is not imported: the compiled file sits one folder deeper under `dist/main/main/` than its source,
 * so a relative import that works in tests would point outside the app after the build.
 */
export async function verifyBundledCuaDriver(resourcesDirectory: string, manifestPath: string): Promise<string> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new DriverFault("unavailable");
  try {
    const manifest = parseManifest(await readFile(manifestPath, "utf8"));
    const directory = path.resolve(resourcesDirectory, manifest.resourceDir);
    for (let current = directory; ; current = path.dirname(current)) {
      const metadata = await lstat(current);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new DriverFault("unavailable");
      if (path.dirname(current) === current) break;
    }
    const entries = (await readdir(directory)).sort();
    if (JSON.stringify(entries) !== JSON.stringify(manifest.files.map(file => file.path).sort())) throw new DriverFault("unavailable");
    for (const file of manifest.files) {
      const filename = path.join(directory, file.path);
      const metadata = await lstat(filename);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== file.size) throw new DriverFault("unavailable");
      const bytes = await readFile(filename);
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new DriverFault("unavailable");
    }
    return path.join(directory, manifest.binaryPath);
  } catch {
    throw new DriverFault("unavailable");
  }
}

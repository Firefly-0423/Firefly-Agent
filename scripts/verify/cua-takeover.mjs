import { lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPeX64 } from "./cua-driver/package.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// Packaging checks must never start the desktop listener.
export async function verifyCuaTakeover(directory = path.join(repoRoot, "native", "target", "release")) {
  const helperPath = path.resolve(directory, "firefly-cua-takeover.exe");
  const stat = await lstat(helperPath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("CUA takeover requires a regular file: " + helperPath);
  await verifyPeX64(helperPath);
  return { helperPath, size: stat.size };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyCuaTakeover(process.argv[2])
    .then(result => console.log(`[cua-takeover] verified ${result.helperPath} (${result.size} bytes)`))
    .catch(error => {
      console.error(`[cua-takeover] ${error.message}`);
      process.exitCode = 1;
    });
}

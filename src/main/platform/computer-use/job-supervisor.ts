import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import type { StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";

const SUPERVISOR_BIN = process.platform === "win32" ? "firefly-cua-supervisor.exe" : "firefly-cua-supervisor";

function isUsableBinary(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    const stat = lstatSync(candidate);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveCuaSupervisorPath(options: {
  resourcesDirectory?: string;
  appPath?: string;
} = {}): string | null {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  if (options.resourcesDirectory) {
    candidates.push(path.join(options.resourcesDirectory, "bin", SUPERVISOR_BIN));
  }
  if (options.appPath) {
    candidates.push(
      path.join(options.appPath, "resources", "bin", SUPERVISOR_BIN),
      path.join(options.appPath, "native", "target", "release", SUPERVISOR_BIN),
      path.join(options.appPath, "native", "target", "debug", SUPERVISOR_BIN),
    );
  }
  for (const candidate of candidates) {
    if (isUsableBinary(candidate)) return candidate;
  }
  return null;
}

export function wrapWithJobSupervisor(
  parameters: StdioServerParameters,
  supervisorPath: string | null | undefined,
): { parameters: StdioServerParameters; supervised: boolean } {
  if (process.platform !== "win32" || !supervisorPath) {
    return { parameters, supervised: false };
  }
  return {
    supervised: true,
    parameters: {
      ...parameters,
      command: supervisorPath,
      args: ["--", parameters.command, ...(parameters.args ?? [])],
    },
  };
}

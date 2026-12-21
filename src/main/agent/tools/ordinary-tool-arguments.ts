import * as path from "node:path";

// Validate syntax only. Never consult cwd, infer a drive, grant access or probe a target here.
export function localAbsolutePath(value: string): string | null {
  if (!value || value.includes("\0") || value.split(process.platform === "win32" ? /[\\/]/ : "/").includes("..")) return null;
  if (process.platform === "win32") {
    const native = value.replace(/\//g, "\\").replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
    if (!/^[a-z]:\\/i.test(native) || native.slice(2).includes(":")) return null;
    return path.normalize(value);
  }
  return path.isAbsolute(value) ? path.normalize(value) : null;
}

export function localPathExample(leaf = ""): string {
  return path.join(process.platform === "win32" ? "C:\\workspace" : "/workspace", leaf);
}

export function invalidArgument(name: string, errorCode: string, cause: string, args: Record<string, unknown>): string {
  return JSON.stringify({ success: false, errorCode, error: cause, cause, retryable: false, example: { name, arguments: args } });
}

// id is the old wire name. Keep accepting it, but never pick one of two different identities.
export function semanticId(input: Record<string, unknown>, field: "serverId" | "memoryId"): string | null {
  if ([field, "id"].some(key => input[key] !== undefined && typeof input[key] !== "string")) return null;
  const preferred = (input[field] as string | undefined)?.trim(), old = (input.id as string | undefined)?.trim();
  return preferred && old && preferred !== old ? null : preferred || old || "";
}

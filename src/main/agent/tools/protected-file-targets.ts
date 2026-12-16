import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installedStorageContext } from "../../base/storage/storage-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

const windows = process.platform === "win32";

function localAbsolute(value: string): string | undefined {
  if (value.includes("\0")) return undefined;
  if (!windows) return path.resolve(value);
  let absolute = path.resolve(value);
  if (absolute.startsWith("\\\\?\\")) absolute = absolute.slice(4);
  // Only local filesystem objects; a preflight must not access a network share or a device.
  if (!/^[a-z]:\\/i.test(absolute) || absolute.slice(2).includes(":")) return undefined;
  return path.normalize(absolute);
}

function policyName(value: string): string {
  const name = windows ? value.split(path.sep).map(part => part.replace(/[. ]+$/g, "")).join(path.sep).toLowerCase() : value;
  return name;
}

function canonicalExistingPrefix(absolute: string): string | undefined {
  const suffix: string[] = [];
  for (let prefix = absolute; ; prefix = path.dirname(prefix)) {
    try {
      return localAbsolute(path.join(fs.realpathSync.native(prefix), ...suffix));
    } catch (error) {
      // A nonexistent output is allowed only if its nearest existing ancestor can be resolved.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(prefix) === prefix) return undefined;
      try {
        // A dangling link is not a new file or directory.
        fs.lstatSync(prefix);
        return undefined;
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
      suffix.unshift(path.basename(prefix));
    }
  }
}

export function createProtectedFilePolicy(roots: readonly string[]): (file: string) => boolean {
  const protectedRoots = new Set<string>();
  for (const root of roots) {
    const lexical = localAbsolute(root);
    if (!lexical) continue;
    protectedRoots.add(policyName(lexical));
    const canonical = canonicalExistingPrefix(lexical);
    if (canonical) protectedRoots.add(policyName(canonical));
  }
  const protectedName = (value: string) => {
    const target = policyName(value);
    const components = target.split(path.sep);
    return components.some((name, index) => name === ".env" || name === "host-credential-vault.json"
      || (name === "hooks" && components[index - 1] === ".git"))
      || [...protectedRoots].some(root => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  };
  return file => {
    const lexical = localAbsolute(file);
    if (!lexical || protectedName(lexical)) return true;
    const canonical = canonicalExistingPrefix(lexical);
    if (!canonical || protectedName(canonical)) return true;
    try {
      const stat = fs.statSync(canonical);
      return !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  };
}

function protectedRoots(): string[] {
  const storage = installedStorageContext();
  const system = windows
    ? [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
      process.env.ProgramW6432, path.join(process.env.SystemDrive || "C:", "\\Windows")]
    : ["/etc", "/boot", "/sys", "/proc", "/dev", "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/lib",
      ...(process.platform === "darwin" ? ["/System", "/Library/Keychains"] : [])];
  return [...system.filter((root): root is string => Boolean(root)), path.join(os.homedir(), ".ssh"),
    ...(storage ? [storage.dataRoot, storage.sessionRoot, storage.logsRoot] : [])];
}

/** Model-facing filesystem boundary. This is not privilege isolation for arbitrary code. */
export function protectedFilePolicy(): (file: string) => boolean {
  return createProtectedFilePolicy(protectedRoots());
}
export function fileTarget(target: string | null | undefined): readonly string[] {
  return target ? [target] : [];
}

export function searchFileTargets(args: Record<string, unknown>, root: string): string[] {
  return (Array.isArray(args.paths) ? args.paths.map(String) : ["."]).map(location => path.resolve(root, location));
}

export function assertUnprotectedFileTargets(files: readonly string[]): void {
  if (files.length === 0) return;
  const blocked = protectedFilePolicy();
  for (const candidate of files) {
    if (blocked(candidate)) throw new ToolExecutionError("E_PROTECTED_TARGET", "当前工具不允许访问该文件位置", "permission_denied", false, "not_applied", false);
  }
}

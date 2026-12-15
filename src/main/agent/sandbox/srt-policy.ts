import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { getStorageContext } from "../../base/storage/storage-context";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";

function literal(value: string): string {
  // srt-win expands globs and may create placeholders for missing literal denies.
  if (!path.isAbsolute(value) || value.startsWith("\\\\") || /[*?]/.test(value)
    || path.parse(value).root === value) throw Error("SRT_INVALID_LITERAL");
  return value;
}
function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

export function sandboxPolicy(level: Exclude<AgentFileAccessLevel, "full">, trustedRoot: string, cwd: string) {
  const root = literal(fs.realpathSync(literal(trustedRoot)));
  const directory = literal(fs.realpathSync(literal(cwd)));
  if (!inside(root, directory) || !fs.statSync(directory).isDirectory()) throw Error("SRT_UNBOUND_CWD");
  const storage = getStorageContext();
  const home = literal(homedir());
  const candidates = [storage.configRoot, storage.dataRoot, storage.sessionRoot,
    ...[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".config/gh", ".git-credentials"].map(name => path.join(home, name))];
  const denied = new Set<string>();
  for (const candidate of new Set(candidates)) {
    if (!fs.lstatSync(literal(candidate), { throwIfNoEntry: false })) continue;
    const target = literal(fs.realpathSync(candidate));
    if (inside(root, target) || inside(target, root)) throw Error("SRT_PROTECTED_WORKSPACE");
    denied.add(target);
  }
  const denyRead = [...denied];
  const readOnly = level === "read-only";
  const denyWrite = readOnly ? [...denied, root] : [...denied];
  // Windows only accepts grants at session initialization. Per-exec can add
  // denies, not grants. The SDK deduplicates denies already held by the session.
  const identities = [root, directory, ...denied].map(target => {
    const { dev, ino } = fs.statSync(target, { bigint: true });
    return [target, dev.toString(), ino.toString()];
  });
  return { identity: JSON.stringify(identities), directory, filesystem: {
    allowRead: readOnly ? [root] : [], allowWrite: readOnly ? [] : [root], denyRead, denyWrite,
  } };
}

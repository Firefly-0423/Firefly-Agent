import type { BigIntStats } from "node:fs";
import * as fs from "fs/promises";
import * as path from "node:path";

const FILE_LIMIT = 1024 * 1024;
const READ_LIMIT = 4 * 1024 * 1024;
const ENTRY_LIMIT = 1024;
const NOTE_LIMIT = 256;
export const VAULT_DEPTH_LIMIT = 40;

export class ObsidianReadBoundaryError extends Error {
  constructor(readonly code: "RETRIEVAL_SCOPE_UNAVAILABLE" | "OBSIDIAN_READ_ABORTED" | "OBSIDIAN_READ_LIMIT") {
    super(code);
  }
}

const deny = (): never => { throw new ObsidianReadBoundaryError("RETRIEVAL_SCOPE_UNAVAILABLE"); };
const lower = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
const version = (s: BigIntStats) => [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(":");

const readInternal = new Set([".obsidian", ".firefly", ".git"]);
export const isVaultReadInternal = (name: string) => readInternal.has(lower(name));

/** Per-tool-call read lease. It cannot enable a vault or modify a note. */
export class ObsidianReadGuard {
  private bytes = 0;
  private entries = 0;
  private notes = 0;
  private readonly observed = new Map<string, string>();
  limited = false;

  constructor(
    readonly root: string,
    private readonly active: () => boolean,
    private readonly allows: (absolute: string) => boolean,
    private readonly signal?: AbortSignal,
  ) {
    this.checkpoint();
    if (!path.isAbsolute(root) || !this.authorized(root)) deny();
  }

  checkpoint() {
    if (this.signal?.aborted) throw new ObsidianReadBoundaryError("OBSIDIAN_READ_ABORTED");
    if (!this.active()) deny();
  }

  resolve(relative: string, marker = false): string {
    if (relative.length > 4096 || relative.includes("\0") || path.isAbsolute(relative)
        || (process.platform === "win32" && relative.includes(":"))) deny();
    const pieces = relative.split(process.platform === "win32" ? /[\\/]/ : "/");
    if (pieces.length > VAULT_DEPTH_LIMIT || pieces.some((s) => s === ".." || (!marker && isVaultReadInternal(s))
        || (process.platform === "win32" && s !== "." && /[. ]$/.test(s)))) deny();
    return path.resolve(this.root, relative || ".");
  }

  authorized(absolute: string): boolean {
    this.checkpoint();
    const rel = path.relative(this.root, absolute);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return false;
    let current = this.root;
    if (!this.allows(current)) return false;
    for (const component of rel === "" ? [] : rel.split(path.sep)) {
      current = path.join(current, component);
      if (!this.allows(current)) return false;
    }
    this.checkpoint();
    return true;
  }

  assert(absolute: string) {
    if (!this.authorized(absolute)) deny();
  }

  async stat(absolute: string): Promise<BigIntStats> {
    this.assert(absolute);
    const actual = await fs.realpath(absolute);
    this.assert(absolute);
    if (lower(path.normalize(actual)) !== lower(path.normalize(absolute))) deny();
    const result = await fs.lstat(absolute, { bigint: true });
    this.assert(absolute);
    if (result.isSymbolicLink() || (!result.isDirectory() && (!result.isFile() || result.nlink !== 1n))) deny();
    return result;
  }

  async hasWorkspaceMarker(): Promise<boolean> {
    for (const [p, kind] of [[".obsidian", "directory"], ["learn/progress.md", "file"]] as const) {
      const file = this.resolve(p, true);
      if (!this.authorized(file)) continue;
      try {
        const info = await this.stat(file);
        if (kind === "directory" ? info.isDirectory() : info.isFile()) return true;
      } catch (error) {
        this.checkpoint();
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return false;
  }

  takeEntry(): boolean {
    if (++this.entries <= ENTRY_LIMIT) return true;
    this.limited = true;
    return false;
  }

  takeNote(): boolean {
    if (++this.notes <= NOTE_LIMIT) return true;
    this.limited = true;
    return false;
  }

  remember(absolute: string, info: BigIntStats) {
    const key = version(info);
    const previous = this.observed.get(absolute);
    if (previous !== undefined && previous !== key) deny();
    this.observed.set(absolute, key);
  }

  async verifyResults(files: readonly string[]) {
    this.assert(this.root);
    for (const name of new Set(files)) {
      const absolute = this.resolve(name);
      if (version(await this.stat(absolute)) !== this.observed.get(absolute)) deny();
    }
    this.assert(this.root);
    for (const name of new Set(files)) this.assert(this.resolve(name));
  }

  async readText(absolute: string): Promise<string> {
    const before = await this.stat(absolute);
    if (!before.isFile()) deny();
    const length = Number(before.size);
    if (length > FILE_LIMIT || this.bytes + length > READ_LIMIT) {
      this.limited = true;
      throw new ObsidianReadBoundaryError("OBSIDIAN_READ_LIMIT");
    }
    // Debit the whole original file before opening. Neither failure nor partial reads refund the budget.
    this.bytes += length;
    this.remember(absolute, before);
    this.assert(absolute);
    const handle = await fs.open(absolute, "r");
    try {
      if (version(await handle.stat({ bigint: true })) !== version(before)
          || version(await this.stat(absolute)) !== version(before)) deny();
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        this.assert(absolute);
        const read = await handle.read(buffer, offset, Math.min(length - offset, 64 * 1024), offset);
        this.assert(absolute);
        if (!read.bytesRead) deny();
        offset += read.bytesRead;
      }
      if (version(await handle.stat({ bigint: true })) !== version(before)
          || version(await this.stat(absolute)) !== version(before)) deny();
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  }
}

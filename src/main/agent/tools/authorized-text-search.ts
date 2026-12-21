import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { extractSearchDocument } from "./text-search-document";
import { isExtractedDocumentExt } from "../../knowledge/rag/document-text";
import type { PendingChatAttachment } from "../../../shared/chat-types";
import type { ToolContext } from "../../tooling/registry/tool-context";
import { protectedFilePolicy } from "./protected-file-targets";
import { matchAuthorizedText, type SearchHostOptions } from "./text-search-backend";

interface LocalPort {
  current(id: string): boolean;
  workspaceRoot(id: string): string | undefined;
  assertCandidate(id: string, file: string): boolean;
  document(id: string, file: string): PendingChatAttachment | undefined;
  listDocuments(id: string): readonly PendingChatAttachment[];
}
type BoundContext = ToolContext & { localRetrieval?: LocalPort };
const MAX_FILES = 512,
  MAX_ENTRIES = 4096,
  MAX_BYTES = 12 * 1024 * 1024,
  MAX_FILE = 1024 * 1024,
  DOC_FILE = 8 * 1024 * 1024,
  MAX_TIME = 30_000;
const ignoreDirs = new Set(
  ".git .svn .hg node_modules bower_components dist build out output release .next .nuxt .cache __pycache__ .pytest_cache .idea .vscode coverage .nyc_output target vendor .venv venv .worktrees worktrees".split(
    " ",
  ),
);
const ignoreExt = new Set(
  ".exe .dll .so .dylib .png .jpg .jpeg .gif .webp .bmp .ico .svg .mp3 .mp4 .wav .avi .mov .zip .tar .gz .rar .7z .doc .xls .ppt .woff .woff2 .ttf .eot .pyc .pyo .class .o .obj".split(
    " ",
  ),
);
const key = (p: string) => (process.platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p));
function nested(p: string, r: string) {
  const rel = path.relative(r, p);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}
function fail(code: string, msg = code) {
  return {
    success: false,
    errorCode: code,
    error: msg,
    retryable: false,
    matches: [],
    totalMatches: 0,
    returnedMatches: 0,
    truncated: false,
  };
}
function list(x: unknown, max: number): string[] | null {
  if (
    !Array.isArray(x) ||
    x.length > max ||
    !x.every((y) => typeof y === "string" && y.length <= 4096 && !y.includes("\0"))
  )
    return null;
  return [...x];
}
function maybeGlob(name: string, pattern: string) {
  try {
    return path.posix.matchesGlob(pattern.includes("/") ? name : path.posix.basename(name), pattern);
  } catch {
    return false;
  }
}
interface Rule {
  base: string;
  pattern: string;
  dirOnly: boolean;
}
interface Doc {
  file: string;
  label: string;
  text: string;
  scope: string | null;
  version: string;
}
const extractedCache = new WeakMap<LocalPort, Map<string, string>>();
const version = (s: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }) =>
  [s.dev, s.ino, s.mtimeNs, s.ctimeNs, s.size].join(":");
function stamp(d: PendingChatAttachment | undefined): string | null {
  return d
    ? JSON.stringify([
        d.filePath,
        d.readScope?.path,
        d.readScope?.endLine,
        d.readScope?.sha256,
        d.readScope?.totalLines,
      ])
    : null;
}
function checkedLimit(value: unknown, def: number, max: number, min: number) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : def;
}
export function searchTargets(id: string, args: Record<string, unknown>, ctx?: BoundContext): readonly string[] {
  const owner = ctx?.localRetrieval;
  if (!owner?.current(id)) return [];
  const root = owner.workspaceRoot(id);
  const selected = owner.listDocuments(id);
  const paths = args.paths === undefined ? null : list(args.paths, 32);
  if (args.paths !== undefined && !paths) return [];
  return (paths ?? [...(root ? ["."] : []), ...selected.map((d) => d.filePath)])
    .map((p) => (path.isAbsolute(p) ? path.normalize(p) : root ? path.resolve(root, p) : ""))
    .filter((p) => p && owner.assertCandidate(id, p));
}
export async function authorizedSearch(
  id: string,
  args: Record<string, unknown>,
  ctx: BoundContext | undefined,
  host: SearchHostOptions = {},
): Promise<string> {
  if (args.response_format !== undefined && args.response_format !== "concise" && args.response_format !== "detailed")
    return JSON.stringify({
      ...fail("INVALID_RESPONSE_FORMAT"),
      cause: "response_format must be concise or detailed.",
      example: { name: "search_text", arguments: { query: "example", response_format: "concise" } },
    });
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query || Buffer.byteLength(query) > 4096)
    return JSON.stringify(fail("INVALID_QUERY", "query 不能为空且不能超过 4096 字节"));
  const provided = ctx?.localRetrieval;
  if (!provided?.current(id)) {
    if (provided) extractedCache.delete(provided);
    return JSON.stringify(fail("SEARCH_NOT_AUTHORIZED"));
  }
  const owner: LocalPort = provided;
  const root = owner.workspaceRoot(id),
    selected = owner.listDocuments(id);
  if ((root && !path.isAbsolute(root)) || (!root && !selected.length))
    return JSON.stringify(fail("SEARCH_NOT_AUTHORIZED"));
  const paths = args.paths === undefined ? null : list(args.paths, 32);
  const globs = args.fileGlobs === undefined ? [] : list(args.fileGlobs, 32);
  if ((args.paths !== undefined && !paths) || !globs) return JSON.stringify(fail("INVALID_SEARCH_INPUT"));
  const maximum = checkedLimit(args.maxMatches, 20, 100, 1),
    context = checkedLimit(args.contextLines, 2, 5, 0);
  const controller = new AbortController(),
    signal = controller.signal;
  const cancel = () => controller.abort();
  ctx?.signal?.addEventListener("abort", cancel, { once: true });
  if (ctx?.signal?.aborted) cancel();
  const fileLimit = checkedLimit(host.limits?.files, MAX_FILES, MAX_FILES, 1),
    entryLimit = checkedLimit(host.limits?.entries, MAX_ENTRIES, MAX_ENTRIES, 1),
    byteLimit = checkedLimit(host.limits?.bytes, MAX_BYTES, MAX_BYTES, 1),
    deadline = checkedLimit(host.limits?.timeoutMs, MAX_TIME, MAX_TIME, 1);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    cancel();
  }, deadline);
  const check = () => {
    if (signal.aborted) throw Error(timedOut ? "SEARCH_TIMEOUT" : "SEARCH_CANCELLED");
    if (!owner.current(id)) {
      extractedCache.delete(owner);
      throw Error("SEARCH_NOT_AUTHORIZED");
    }
  };
  const blocked = protectedFilePolicy();
  const allowed = (p: string) => {
    check();
    return owner.assertCandidate(id, p) && !blocked(p);
  };
  const docs: Doc[] = [],
    seen = new Set<string>(),
    rejectedPaths: string[] = [],
    skippedDirs = new Set<string>();
  let entries = 0,
    files = 0,
    inputBytes = 0,
    textBytes = 0,
    limited = false,
    oversized = false;
  const tick = async () => {
    if ((entries & 31) === 0) await new Promise<void>((r) => setImmediate(r));
    check();
  };
  async function samePhysical(p: string) {
    try {
      return key(await fs.realpath(p)) === key(p);
    } catch {
      return false;
    }
  }
  async function readBytes(p: string, cap: number) {
    check();
    if (!allowed(p) || !(await samePhysical(p))) return null;
    const before = await fs.lstat(p, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return null;
    if (before.size > BigInt(cap)) {
      oversized = true;
      return null;
    }
    const length = Number(before.size);
    if (inputBytes + length > byteLimit) {
      limited = true;
      return null;
    }
    inputBytes += length;
    if (!allowed(p)) return null;
    const fh = await fs.open(p, "r");
    try {
      const st = await fh.stat({ bigint: true });
      if (
        !st.isFile() ||
        st.dev !== before.dev ||
        st.ino !== before.ino ||
        st.nlink !== 1n ||
        st.size !== before.size ||
        !(await samePhysical(p)) ||
        !allowed(p)
      )
        return null;
      const b = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        check();
        const { bytesRead } = await fh.read(b, done, Math.min(64 * 1024, length - done), done);
        if (!bytesRead) return null;
        done += bytesRead;
      }
      const after = await fh.stat({ bigint: true });
      const closedName = await fs.lstat(p, { bigint: true });
      if (
        st.mtimeNs !== after.mtimeNs ||
        st.ctimeNs !== after.ctimeNs ||
        after.size !== st.size ||
        closedName.dev !== st.dev ||
        closedName.ino !== st.ino ||
        !allowed(p) ||
        !(await samePhysical(p))
      )
        return null;
      return { bytes: b, version: version(after) };
    } finally {
      await fh.close();
    }
  }
  async function visit(p: string, rules: Rule[], depth: number): Promise<void> {
    check();
    if (limited) return;
    if (++entries > entryLimit || depth > 48) {
      limited = true;
      return;
    }
    await tick();
    if (seen.has(key(p)) || !allowed(p) || !(await samePhysical(p))) return;
    seen.add(key(p));
    let stat;
    try {
      stat = await fs.lstat(p);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    const name = path.basename(p),
      rel = root && nested(p, root) ? path.relative(root, p).split(path.sep).join("/") : name;
    if (
      rules.some(
        (rule) =>
          (!rule.dirOnly || stat.isDirectory()) &&
          maybeGlob(path.relative(rule.base, p).split(path.sep).join("/"), rule.pattern),
      )
    )
      return;
    if (stat.isDirectory()) {
      if (!root || !nested(p, root)) return;
      if (key(p) !== key(root) && ignoreDirs.has(name)) {
        skippedDirs.add(name);
        return;
      }
      let localRules = rules;
      const ig = path.join(p, ".gitignore");
      try {
        const data = await readBytes(ig, 32 * 1024);
        if (data) {
          const extra: Rule[] = [];
          for (let line of data.bytes.toString("utf8").split(/\r?\n/).slice(0, 256)) {
            line = line.trim();
            if (!line || line.length > 180 || line.startsWith("#") || line.startsWith("!")) continue;
            const dirOnly = line.endsWith("/");
            if (dirOnly) line = line.slice(0, -1);
            if (line.startsWith("/")) line = line.slice(1);
            if (line) extra.push({ base: p, pattern: line, dirOnly });
          }
          localRules = [...rules, ...extra].slice(-1024);
        }
      } catch (err) {
        check();
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      if (!allowed(p)) return;
      let dir;
      try {
        dir = await fs.opendir(p);
      } catch {
        return;
      }
      for await (const child of dir) {
        if (limited) break;
        check();
        if (child.isSymbolicLink()) continue;
        if (child.isDirectory() && ignoreDirs.has(child.name)) {
          skippedDirs.add(child.name);
          if (++entries > entryLimit) limited = true;
          continue;
        }
        await visit(path.join(p, child.name), localRules, depth + 1);
      }
      return;
    }
    const ext = path.extname(name).toLowerCase();
    if (
      !stat.isFile() ||
      ignoreExt.has(ext) ||
      name === ".gitignore" ||
      (globs!.length && !globs!.some((g) => maybeGlob(rel, g)))
    )
      return;
    if (++files > fileLimit) {
      limited = true;
      return;
    }
    const selected = owner.document(id, p);
    const scope = selected?.readScope;
    const originalScope = stamp(selected);
    if (!root || !nested(p, root)) {
      if (!selected || key(path.resolve(selected.filePath)) !== key(p)) return;
    }
    let loaded: { bytes: Buffer; version: string } | null;
    try {
      loaded = await readBytes(p, isExtractedDocumentExt(ext) ? DOC_FILE : MAX_FILE);
    } catch {
      check();
      return;
    }
    if (!loaded) return;
    const data = loaded.bytes;
    if (
      scope &&
      (scope.sha256 !== createHash("sha256").update(data).digest("hex") ||
        key(scope.path) !== key(p) ||
        !Number.isSafeInteger(scope.endLine) ||
        scope.endLine < 1 ||
        scope.endLine > scope.totalLines)
    )
      return;
    let text: string;
    const extracted = isExtractedDocumentExt(ext),
      digest = extracted ? createHash("sha256").update(data).digest("hex") : "";
    const cacheKey = JSON.stringify([p, originalScope, ext, digest]);
    let cache = extractedCache.get(owner);
    const prior = extracted ? cache?.get(cacheKey) : undefined;
    if (prior !== undefined) {
      text = prior;
    } else {
      if (extracted) {
        try {
          text = await extractSearchDocument(data, ext, signal);
        } catch {
          check();
          return;
        }
      } else {
        if (data.subarray(0, 1024).includes(0)) return;
        text = data.toString("utf8");
      }
      if (scope) text = text.split(/\r?\n/, scope.endLine).join("\n");
      check();
      if (!allowed(p) || stamp(owner.document(id, p)) !== originalScope) {
        extractedCache.delete(owner);
        return;
      }
      if (extracted && text.length <= 120_000) {
        if (!cache) {
          cache = new Map();
          extractedCache.set(owner, cache);
        }
        if (cache.size >= 8) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, text);
      }
    }
    check();
    if (!allowed(p) || stamp(owner.document(id, p)) !== originalScope) return;
    textBytes += Buffer.byteLength(text);
    if (textBytes > byteLimit) {
      limited = true;
      return;
    }
    let count = 0;
    for (let i = 0; i < text.length; i++)
      if (text.charCodeAt(i) === 10 && ++count > 50_000) {
        text = text.slice(0, i);
        limited = true;
        break;
      }
    docs.push({ file: p, label: rel, text, scope: originalScope, version: loaded.version });
  }
  try {
    check();
    const starts = paths ?? [...(root ? ["."] : []), ...selected.map((d) => d.filePath)];
    for (const item of starts) {
      if (limited) break;
      const p = path.isAbsolute(item) ? path.normalize(item) : root ? path.resolve(root, item) : null;
      if (!p || ((!root || !nested(p, root)) && !selected.some((d) => key(d.filePath) === key(p))) || !allowed(p)) {
        rejectedPaths.push(item);
        continue;
      }
      await visit(p, [], 0);
    }
    const hits = await matchAuthorizedText(
      docs,
      query,
      args.mode === "regex",
      args.caseSensitive === true,
      maximum + 1,
      signal,
      host,
      [...(root ? [root] : []), ...selected.map((d) => path.dirname(d.filePath))],
    );
    const all = hits.slice(0, maximum),
      matches = [],
      rowCache = new Map<number, string[]>();
    for (const [index, line, col] of all) {
      const d = docs[index];
      if (!d) throw Error("SEARCH_FAILED");
      let rows = rowCache.get(index);
      if (!rows) {
        rows = d.text.split("\n");
        rowCache.set(index, rows);
      }
      if (line < 1 || line > rows.length) throw Error("SEARCH_FAILED");
      const preview = rows[line - 1].slice(0, 500),
        at = line - 1;
      matches.push(
        args.response_format === "concise"
          ? { path: d.label, line, column: col, preview: preview.slice(0, 160) }
          : {
              path: d.label,
              line,
              column: col,
              preview,
              before: rows.slice(Math.max(0, at - context), at).map((s) => s.slice(0, 500)),
              after: rows.slice(line, line + context).map((s) => s.slice(0, 500)),
            },
      );
    }
    // Display counts, previews, context and truncation flags only after checking all sources again.
    check();
    for (const d of docs) {
      if (
        !allowed(d.file) ||
        stamp(owner.document(id, d.file)) !== d.scope ||
        version(await fs.lstat(d.file, { bigint: true })) !== d.version
      )
        throw Error("SEARCH_NOT_AUTHORIZED");
    }
    check();
    if (docs.some((d) => !allowed(d.file) || stamp(owner.document(id, d.file)) !== d.scope))
      throw Error("SEARCH_NOT_AUTHORIZED");
    let message = rejectedPaths.length ? "部分路径不在已授权范围，已跳过。" : !matches.length ? "未找到匹配内容。" : "";
    if (skippedDirs.size) message += " 已排除镜像/依赖目录：" + [...skippedDirs].slice(0, 5).join(", ") + "。";
    if (limited || oversized) message += " 扫描已达预算，仅返回已检查部分。";
    return JSON.stringify({
      matches,
      totalMatches: hits.length,
      returnedMatches: matches.length,
      truncated: limited || oversized || hits.length > maximum,
      searchType: "content",
      ...(limited || oversized ? { scanLimited: true } : {}),
      ...(message ? { message } : {}),
      ...(rejectedPaths.length ? { rejectedPaths } : {}),
      ...(skippedDirs.size ? { skippedDirs: [...skippedDirs].slice(0, 10) } : {}),
    });
  } catch (e) {
    const code = signal.aborted
      ? timedOut
        ? "SEARCH_TIMEOUT"
        : "SEARCH_CANCELLED"
      : e instanceof Error &&
          [
            "SEARCH_CANCELLED",
            "SEARCH_TIMEOUT",
            "SEARCH_NOT_AUTHORIZED",
            "INVALID_REGEX",
            "NATIVE_SEARCH_FAILED",
          ].includes(e.message)
        ? e.message
        : "SEARCH_FAILED";
    return JSON.stringify(fail(code));
  } finally {
    clearTimeout(timer);
    ctx?.signal?.removeEventListener("abort", cancel);
  }
}

import * as fs from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { searchPolicyFence } from "./search-observation-policy";
import { extractSearchDocument } from "./text-search-document";
import { isExtractedDocumentExt } from "../../knowledge/rag/document-text";
import type { PendingChatAttachment } from "../../../shared/chat-types";
import { localRetrievalCacheScope, retrievalSearchView, isWithdrawnSearchPath, type ToolContext, type SearchHitExcerpt, type SearchDisclosureBudget, type SearchPolicyState, type WorkspaceReadAuthority } from "../../tooling/registry/tool-context";
import { protectedFilePolicy } from "./protected-file-targets";
import { contextFail } from "../../model/context/context-contracts";
import { matchAuthorizedText, type SearchHit, type SearchHostOptions } from "./text-search-backend";

interface LocalPort {
  captureWorkspaceReadAuthority?(id:string):WorkspaceReadAuthority|undefined;
  recordReadObservation?(observedAt: number, policyCurrent: (budget?:SearchDisclosureBudget) => SearchPolicyState, excerpt?: SearchHitExcerpt, fullRuleBytes?:number, ordinary?:WorkspaceReadAuthority, projection?:"mixed-excerpt"): void;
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
type ReadSource = "workspace" | "selected-file";
interface Doc {
  source: ReadSource;
  file: string;
  label: string;
  text: string;
  scope: string | null;
  /** Set only after the selected line scope has passed its actual path/hash/range checks. */
  exactReadScope: boolean;
  version: string;
  contentDigest: string;
}
interface Corpus {
  fingerprint: string;
  manifest: string;
  admittedFiles: ReadonlySet<string>;
  hitCache: Map<string, SearchHit[]>;
  expires: number;
}
// A bounded, same-owner coordinate memo. It never contains raw text or authorizes a read.
const corpora = new WeakMap<object, Corpus>();
const extractedCache = new WeakMap<object, Map<string, string>>();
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
  const original = ctx?.localRetrieval;
  const owner=original?retrievalSearchView(original,id,args):undefined;
  if (!owner?.current(id)) return [];
  const root = owner.workspaceRoot(id);
  const selected = owner.listDocuments(id);
  const paths = args.paths === undefined ? null : list(args.paths, 32);
  if (args.paths !== undefined && !paths) return [];
  const targets = (paths ?? [...(root ? ["."] : []), ...selected.map((d) => d.filePath)])
    .map((p) => (path.isAbsolute(p) ? path.normalize(p) : root ? path.resolve(root, p) : ""))
    .filter((p) => {
      if(p&&paths&&isWithdrawnSearchPath(owner,p))contextFail("MEMORY_ATTACHMENT_DENIED");
      return p&&owner.assertCandidate(id,p);
    });
  if(ctx?.workspaceSearchOnly&&(!root||selected.length||targets.length!==(paths?.length??1)))return [];
  return targets;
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
    if (provided) {
      corpora.delete(localRetrievalCacheScope(provided));
      extractedCache.delete(localRetrievalCacheScope(provided));
    }
    return JSON.stringify(fail("SEARCH_NOT_AUTHORIZED"));
  }
  const owner: LocalPort = provided;
  const cacheScope=localRetrievalCacheScope(provided);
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
  let failure: Error | undefined;
  const check = () => {
    if (failure) throw failure;
    if (signal.aborted) throw Error(timedOut ? "SEARCH_TIMEOUT" : "SEARCH_CANCELLED");
    if (!owner.current(id)) {
      corpora.delete(cacheScope);
      extractedCache.delete(cacheScope);
      throw Error("SEARCH_NOT_AUTHORIZED");
    }
  };
  // Capture from this dispatch's Main lease, never derive grants from file locators or output.
  const ordinary=owner.captureWorkspaceReadAuthority?.(id);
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
  const observed = new Map<string, string>();
  // The host key groups equivalent spellings; the exact filesystem-resolved
  // spelling also has to agree. Never infer an alias from case-folding alone.
  type RuleFact = { canonicalDir: string; digest: string | null; bytes:number };
  const ruleFacts = new Map<string, RuleFact>();
  const sameRule = (left: RuleFact | undefined, right: RuleFact) =>
    left?.canonicalDir === right.canonicalDir && left.digest === right.digest;
  let incomplete = false, rejectedReadBudgets = 0;

  let lostAdmission = false;
  let cacheable = true;
  const observe = (p: string, v: string) => {
    const prev = observed.get(p);
    if ((prev !== undefined && prev !== v) || observed.size >= 256) cacheable = false;
    if (cacheable) observed.set(p, v);
  };
  const fingerprint = JSON.stringify([id, root, selected.map(stamp), paths, globs, fileLimit, entryLimit, byteLimit]);
  // A previous read set is meaningful only inside the very same live tool/scope.
  // A workspace-only alias rejecting an attachment is not loss of another tool's grant.
  const candidateMemo = corpora.get(cacheScope);
  const debitWork = () => {
    if (entries >= entryLimit) { limited = true; rejectedReadBudgets++; return false; }
    entries++;
    return true;
  };
  const previous = candidateMemo?.fingerprint === fingerprint && candidateMemo.expires >= Date.now() ? candidateMemo : undefined;
  const tick = async () => {
    if ((entries & 31) === 0) await new Promise<void>((r) => setImmediate(r));
    check();
  };
  async function physicalName(p: string) {
    try {
      const resolved = path.normalize(await fs.realpath(p));
      return key(resolved) === key(p) ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  async function readBytes(p: string, cap: number, admitted?: BigIntStats) {
    check();
    if (!admitted && (!allowed(p) || !(await physicalName(p)))) return null;
    const before = admitted ?? (await fs.lstat(p, { bigint: true }));
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return null;
    if (before.size > BigInt(cap)) {
      oversized = true;
      return null;
    }
    const length = Number(before.size);
    if (inputBytes + length > byteLimit) {
      rejectedReadBudgets++;
      limited = true;
      return null;
    }
    if (!allowed(p) || !debitWork()) return null;
    inputBytes += length;
    const fh = await fs.open(p, "r");
    try {
      const st = await fh.stat({ bigint: true });
      if (
        !st.isFile() ||
        st.dev !== before.dev ||
        st.ino !== before.ino ||
        st.nlink !== 1n ||
        st.size !== before.size ||
        !(await physicalName(p)) ||
        !allowed(p)
      )
        return null;
      const b = Buffer.alloc(length);
      const hash = createHash("sha256");
      let done = 0;
      while (done < length) {
        if (!allowed(p)) throw Error("SEARCH_NOT_AUTHORIZED");
        const { bytesRead } = await fh.read(b, done, Math.min(64 * 1024, length - done), done);
        if (!bytesRead) return null;
        hash.update(b.subarray(done, done + bytesRead));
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
        !(await physicalName(p))
      )
        return null;
      observe(p, version(after));
      return { bytes: b, version: version(after), digest: hash.digest("hex") };
    } finally {
      await fh.close();
    }
  }
  // What was the rule content? Missing is evidence, unreadable is not missing.
  // The parent directory is governed before inspecting even the name's absence.
  async function readRuleInput(dir: string) {
    if (!debitWork() || !allowed(dir)) return undefined;
    const canonicalDir = await physicalName(dir);
    if (!canonicalDir || !allowed(dir)) return undefined;
    const file = path.join(dir, ".gitignore");
    try {
      const captured = await readBytes(file, 32 * 1024);
      if (captured) return { canonicalDir, data: captured };
      if (!allowed(dir) || !debitWork()) return undefined;
      try {
        await fs.lstat(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" && allowed(dir)) return { canonicalDir, data: null };
      }
    } catch { check(); }
    return undefined;
  }
  async function directoryRules(dir: string, rules: Rule[]): Promise<Rule[] | null> {
    try {
      const input = await readRuleInput(dir);
      if (input === undefined) {
        incomplete = true;
        return null;
      }
      const { canonicalDir, data } = input;
      const fact = { canonicalDir, digest: data?.digest ?? null, bytes:data?.bytes.length??0 }, ruleKey = key(dir);
      const prior = ruleFacts.get(ruleKey);
      if (prior && !sameRule(prior, fact)) {
        // Earlier documents were captured under another rule from this directory.
        // The later observation cannot overwrite their provenance.
        failure = Error("SEARCH_NOT_AUTHORIZED");
        throw failure;
      }
      ruleFacts.set(ruleKey, fact);
      if (!data) return rules;
      const lines = data.bytes.toString("utf8").split(/\r?\n/);
      if (lines.length > 256) {
        oversized = true;
        return null;
      }
      const extra: Rule[] = [];
      for (let line of lines) {
        line = line.trim();
        if (!line || line.startsWith("#") || line.startsWith("!")) continue;
        if (line.length > 180 || rules.length + extra.length >= 1024) {
          oversized = true;
          return null;
        }
        const dirOnly = line.endsWith("/");
        if (dirOnly) line = line.slice(0, -1);
        if (line.startsWith("/")) line = line.slice(1);
        if (line) extra.push({ base: dir, pattern: line, dirOnly });
      }
      return [...rules, ...extra];
    } catch {
      check();
      oversized = true;
      return null;
    }
  }
  async function inherited(p: string): Promise<Rule[] | null> {
    if (!root || key(p) === key(root) || !nested(p, root)) return [];
    // A direct path still inherits all ancestor exclusions. This is not an indexable
    // traversal: the default root path is separately observed and cached.
    cacheable = false;
    let dir = root,
      rules: Rule[] = [];
    for (const part of path.relative(root, p).split(path.sep)) {
      if (ignoreDirs.has(part)) {
        skippedDirs.add(part);
        return null;
      }
      if (!allowed(dir) || !(await physicalName(dir))) return null;
      const next = await directoryRules(dir, rules);
      if (!next) return null;
      rules = next;
      dir = path.join(dir, part);
      if (
        rules.some(
          (rule) =>
            (!rule.dirOnly || key(dir) !== key(p)) &&
            maybeGlob(path.relative(rule.base, dir).split(path.sep).join("/"), rule.pattern),
        )
      )
        return null;
    }
    return rules;
  }
  // Bounded cold work: independent handles may read while a document worker is decoding.
  // Only the parent assigns visit order and aggregate budget; every result is joined, never partial-by-default.
  const pending = new Set<Promise<void>>(),
    heavy = new Set<Promise<void>>(),
    loadedDocs: { ordinal: number; doc: Doc }[] = [];
  async function schedule(ordinal: number, p: string, rel: string, ext: string, stat: BigIntStats, source: ReadSource) {
    const office = isExtractedDocumentExt(ext);
    while (pending.size >= 3 || (office && heavy.size >= 2)) {
      await Promise.race(office && heavy.size >= 2 ? heavy : pending);
      check();
    }
    check();
    const task = materialize(ordinal, p, rel, ext, stat, source)
      .catch((e) => {
        failure = e instanceof Error ? e : Error("SEARCH_FAILED");
      })
      .finally(() => {
        pending.delete(task);
        heavy.delete(task);
        host.onScanWork?.(pending.size);
      });
    pending.add(task);
    if (office) heavy.add(task);
    host.onScanWork?.(pending.size);
  }
  async function visit(p: string, rules: Rule[], depth: number, source: ReadSource): Promise<void> {
    check();
    if (limited) return;
    if (!debitWork() || depth > 48) {
      limited = true;
      return;
    }
    await tick();
    if (seen.has(key(p))) return;
    if (!allowed(p)) {
      if (previous?.admittedFiles.has(key(p))) lostAdmission = true;
      cacheable = false;
      return;
    }
    if (!(await physicalName(p))) {
      incomplete = true;
      return;
    }
    seen.add(key(p));
    let stat;
    try {
      stat = await fs.lstat(p, { bigint: true });
      observe(p, version(stat));
    } catch {
      incomplete = true;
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
    ) {
      // A workspace exclusion is not a veto on a separately selected exact
      // document. Only this exclusion can release dedup, never failure or revocation.
      if (!paths && source === "workspace" && stat.isFile() && stat.nlink === 1n &&
          selected.some(d => key(d.filePath) === key(p))) seen.delete(key(p));
      return;
    }
    if (stat.isDirectory()) {
      if (!root || !nested(p, root)) return;
      if (key(p) !== key(root) && ignoreDirs.has(name)) {
        skippedDirs.add(name);
        return;
      }
      const localRules = await directoryRules(p, rules);
      if (!localRules) return;
      if (!allowed(p) || !debitWork()) return;
      let dir;
      try {
        dir = await fs.opendir(p);
      } catch {
        incomplete = true;
        return;
      }
      for await (const child of dir) {
        if (limited) break;
        check();
        if (child.isSymbolicLink()) { if (!debitWork()) break; continue; }
        if (child.isDirectory() && ignoreDirs.has(child.name)) {
          skippedDirs.add(child.name);
          if (!debitWork()) break;
          continue;
        }
        await visit(path.join(p, child.name), localRules, depth + 1, source);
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
    await schedule(files, p, rel, ext, stat, source);
  }
  async function materialize(ordinal: number, p: string, rel: string, ext: string, stat: BigIntStats, source: ReadSource) {
    check();
    const selected = owner.document(id, p);
    const scope = selected?.readScope;
    const originalScope = stamp(selected);
    if (source === "selected-file" || !root || !nested(p, root)) {
      if (!selected || key(path.resolve(selected.filePath)) !== key(p)) return;
    }
    let loaded: Awaited<ReturnType<typeof readBytes>>;
    try {
      loaded = await readBytes(p, isExtractedDocumentExt(ext) ? DOC_FILE : MAX_FILE, stat);
    } catch {
      check();
      incomplete = true;
      return;
    }
    if (!loaded) {
      incomplete = true;
      return;
    }
    const data = loaded.bytes;
    if (
      scope &&
      (scope.sha256 !== loaded.digest ||
        key(scope.path) !== key(p) ||
        !Number.isSafeInteger(scope.endLine) ||
        scope.endLine < 1 ||
        scope.endLine > scope.totalLines)
    )
      return;
    let text: string,
      checkedBeforeCache = false;
    const extracted = isExtractedDocumentExt(ext),
      digest = loaded.digest;
    const cacheKey = JSON.stringify([p, originalScope, ext, digest]);
    let cache = extractedCache.get(cacheScope);
    const prior = extracted ? cache?.get(cacheKey) : undefined;
    if (prior !== undefined) {
      text = prior;
    } else {
      if (extracted) {
        try {
          text = await extractSearchDocument(data, ext, signal);
        } catch {
          check();
          incomplete = true;
          return;
        }
      } else {
        if (data.subarray(0, 1024).includes(0)) return;
        text = data.toString("utf8");
      }
      if (scope) text = text.split(/\r?\n/, scope.endLine).join("\n");
      check();
      if (!allowed(p) || stamp(owner.document(id, p)) !== originalScope) {
        extractedCache.delete(cacheScope);
        return;
      }
      checkedBeforeCache = true;
      if (extracted && text.length <= 120_000) {
        cache = extractedCache.get(cacheScope);
        if (!cache) {
          cache = new Map();
          extractedCache.set(cacheScope, cache);
        }
        if (cache.size >= 8) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, text);
      }
    }
    check();
    if (!checkedBeforeCache && (!allowed(p) || stamp(owner.document(id, p)) !== originalScope)) return;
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
    loadedDocs.push({ ordinal, doc: { source, file: p, label: rel, text, scope: originalScope, exactReadScope: !!scope && originalScope !== null, version: loaded.version, contentDigest: loaded.digest } });
  }
  try {
    check();
    const starts = paths ? paths.map(item => ({ item, independent: false })) : [
      ...(root ? [{ item: ".", independent: false }] : []),
      ...selected.map(d => ({ item: d.filePath, independent: true })),
    ];
    // A private side or delegated search must not silently reduce the requested
    // scope. The Main search's existing selected-document behavior is unchanged.
    if(ctx?.workspaceSearchOnly&&(!root||selected.length||!starts.length||starts.some(({item})=>{
      const p=path.isAbsolute(item)?path.normalize(item):path.resolve(root,item);
      return !nested(p,root)||!allowed(p);
    })))throw Error("SEARCH_NOT_AUTHORIZED");
    for (const { item, independent } of starts) {
      if (limited) break;
      const p = path.isAbsolute(item) ? path.normalize(item) : root ? path.resolve(root, item) : null;
      if (!p || ((!root || !nested(p, root)) && !selected.some((d) => key(d.filePath) === key(p))) || !allowed(p)) {
        if(ctx?.workspaceSearchOnly)throw Error("SEARCH_NOT_AUTHORIZED");
        rejectedPaths.push(item);
        continue;
      }
      const rules = paths ? await inherited(p) : [];
      const source = independent || !root || !nested(p, root) ? "selected-file" : "workspace";
      if (rules) await visit(p, rules, 0, source);
    }
    await Promise.all([...pending]);
    check();
    docs.push(...loadedDocs.sort((a, b) => a.ordinal - b.ordinal).map((x) => x.doc));
    if (lostAdmission) {
      corpora.delete(cacheScope);
      host.onCorpus?.("revalidated");
      throw Error("SEARCH_NOT_AUTHORIZED");
    }
    // The index/order and all source bytes were captured anew in this invocation.
    // Fingerprint only bounded, complete captures; never hold raw projections in this memo.
    const complete = cacheable && !incomplete && !limited && !oversized && !rejectedPaths.length && textBytes <= 2 * 1024 * 1024;
    const manifest = complete ? createHash("sha256").update(JSON.stringify([
      [...observed].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      [...ruleFacts], docs.map(d => [d.source, d.file, d.scope, d.version, d.contentDigest]),
    ])).digest("hex") : undefined;
    const reusable = manifest && previous && previous.expires >= Date.now() &&
      previous.fingerprint === fingerprint && previous.manifest === manifest ? previous : undefined;
    if (!reusable) corpora.delete(cacheScope);
    host.onCorpus?.(reusable ? "revalidated" : "materialized");
    const hitKey = createHash("sha256")
      .update(JSON.stringify([query, args.mode === "regex", args.caseSensitive === true, maximum]))
      .digest("hex");
    const savedHits = reusable?.hitCache.get(hitKey);
    if (savedHits) host.onHitCache?.();
    // The memo contains coordinates only, never executable authority, rendered context or prose.
    const hits =
      savedHits ??
      (await matchAuthorizedText(
        () => {
          // This is an invocation-local supplier, not an issued/cached grant. The
          // selected backend calls it only when it is ready to accept the payload.
          check();
          return docs.map(d => {
            if (!allowed(d.file) || stamp(owner.document(id, d.file)) !== d.scope)
              throw Error("SEARCH_NOT_AUTHORIZED");
            return { text: d.text };
          });
        },
        query,
        args.mode === "regex",
        args.caseSensitive === true,
        maximum + 1,
        signal,
        host,
        [...(root ? [root] : []), ...selected.map((d) => path.dirname(d.filePath))],
      ));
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
    // Include every matching contributor, including lookahead used only for a count.
    check();
    const contributing = [...new Set(hits.map(([i]) => docs[i]))];
    const proofDirs = new Map<string, string>();
    for (const d of contributing) {
      if (d.source !== "workspace" || !root) continue;
      for (let dir = path.dirname(d.file); nested(dir, root); dir = path.dirname(dir)) {
        proofDirs.set(key(dir), dir);
        if (key(dir) === key(root)) break;
      }
    }
    // Verification cannot silently buy more bytes or entries than the original call.
    // When proof does not fit, an explicit partial with no unverified coordinates is truthful.
    const unverified = () => {
      check();
      return JSON.stringify({ matches: [], totalMatches: 0, returnedMatches: 0, truncated: true, scanLimited: true, searchType: "content" });
    };
    const needsCoverage = !contributing.length || !!rejectedPaths.length || !!skippedDirs.size || limited || oversized || incomplete;
    // These bytes, scopes and inherited ordinary ignore rules were already verified while reading.
    // Only an actual Main-issued observation may carry that historical result across the matcher.
    const completeObservation=ordinary && owner.recordReadObservation && ordinary.root===root && !needsCoverage && hits.length<=maximum &&
      [...proofDirs.keys()].every(dir=>ruleFacts.has(dir));
    if (completeObservation) {
      if (!ordinary.current() || ordinary.policyCurrent()!=="allowed") throw Error("SEARCH_NOT_AUTHORIZED");
    } else {
      for (const [ruleKey, dir] of proofDirs) {
        if (!debitWork()) return unverified();
        const budgetBefore = rejectedReadBudgets;
        const now = await readRuleInput(dir);
        if (rejectedReadBudgets > budgetBefore) return unverified();
        if (!now || !sameRule(ruleFacts.get(ruleKey), { canonicalDir: now.canonicalDir, digest: now.data?.digest ?? null, bytes:now.data?.bytes.length??0 }))
          throw Error("SEARCH_NOT_AUTHORIZED");
      }
      for (const d of contributing) {
        if (!allowed(d.file) || stamp(owner.document(id, d.file)) !== d.scope) throw Error("SEARCH_NOT_AUTHORIZED");
        if (!debitWork()) return unverified();
        const budgetBefore = rejectedReadBudgets;
        const again = await readBytes(d.file, isExtractedDocumentExt(path.extname(d.file).toLowerCase()) ? DOC_FILE : MAX_FILE);
        if (rejectedReadBudgets > budgetBefore) return unverified();
        if (!again || again.version !== d.version || again.digest !== d.contentDigest) throw Error("SEARCH_NOT_AUTHORIZED");
      }
    }
    check();
    if (contributing.some((d) => !allowed(d.file) || stamp(owner.document(id, d.file)) !== d.scope))
      throw Error("SEARCH_NOT_AUTHORIZED");
    if (owner.recordReadObservation) {
      // Positive historical counts depend on every matching contributor, including the non-returned lookahead;
      // no claim is made about current membership of unrelated directories. Without a small proof for a
      // zero/partial result or diagnostic path list, do not silently project that aggregate.
      const rules = needsCoverage ? Array.from(ruleFacts.values()) : [...proofDirs.keys()].map(k=>ruleFacts.get(k)!);
      const sources = contributing.map(({file,scope})=>({file,scope}));
      const fence=(facts:typeof rules,inputs:typeof sources)=>searchPolicyFence(owner,id,facts,inputs,stamp,entryLimit-entries,byteLimit-inputBytes,ctx?.signal);
      // Only complete, implicit-root results with two actually returned source kinds
      // select the mixed excerpt route. Mere selection presence is not a match;
      // an unscoped whole-file selection is not a verified exact line scope.
      const mixed=!!root&&!paths&&!needsCoverage&&hits.length<=maximum&&
        all.some(([i])=>docs[i].source==="workspace"&&docs[i].scope===null)&&
        all.some(([i])=>docs[i].exactReadScope);
      // Fix the original first exact row before any projection or send. A
      // missing proof for it is unavailable, never a second row or whole body.
      const rowIndex=mixed?all.findIndex(([i])=>docs[i].exactReadScope):0;
      const first=all.length&&rowIndex>=0?docs[all[rowIndex][0]]:undefined, row=matches[rowIndex];
      let excerpt:SearchHitExcerpt|undefined;
      if(first && row){
        const applicable:RuleFact[]=[];
        let proved=true;
        if(first.source==="workspace" && root){
          for(let dir=path.dirname(first.file);nested(dir,root);dir=path.dirname(dir)){
            const fact=ruleFacts.get(key(dir));
            if(!fact){proved=false;break;}
            applicable.push(fact);if(key(dir)===key(root))break;
          }
        }
        if(proved)excerpt={row:{path:row.path,line:row.line,preview:row.preview},
          witnessPaths:[first.file,...applicable.flatMap(r=>r.digest===null?[r.canonicalDir]:[r.canonicalDir,path.join(r.canonicalDir,".gitignore")])],
          policy:fence(applicable,[{file:first.file,scope:first.scope}])};
      }
      // A lower bound from the same actual reads, not a permission decision or another I/O.
      // Complete results retain their read-time body. An incomplete or mixed result
      // can disclose only a proved returned row, never a reconstructed aggregate.
      const scopedExcerpt=mixed||needsCoverage||hits.length>maximum;
      owner.recordReadObservation(Date.now(),fence(rules,sources),excerpt,rules.reduce((n,r)=>n+r.bytes,0),
        completeObservation||scopedExcerpt&&excerpt?ordinary:undefined,scopedExcerpt?"mixed-excerpt":undefined);
    }
    if (reusable && !savedHits) {
      if (reusable.hitCache.size >= 32) reusable.hitCache.delete(reusable.hitCache.keys().next().value!);
      reusable.hitCache.set(hitKey, hits);
    }
    if (!reusable && manifest) {
      corpora.set(cacheScope, {
        fingerprint, manifest, admittedFiles: new Set(docs.map(d => key(d.file))),
        hitCache: new Map([[hitKey, hits]]), expires: Date.now() + 60_000,
      });
    }
    let message = rejectedPaths.length ? "部分路径不在已授权范围，已跳过。" : !matches.length ? "未找到匹配内容。" : "";
    if (skippedDirs.size) message += " 已排除镜像/依赖目录：" + [...skippedDirs].slice(0, 5).join(", ") + "。";
    if (limited || oversized || incomplete) message += " 扫描已达预算，仅返回已检查部分。";
    return JSON.stringify({
      matches,
      totalMatches: hits.length,
      returnedMatches: matches.length,
      truncated: limited || oversized || incomplete || hits.length > maximum,
      searchType: "content",
      ...(limited || oversized || incomplete ? { scanLimited: true } : {}),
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
    controller.abort();
    await Promise.allSettled([...pending]);
    clearTimeout(timer);
    ctx?.signal?.removeEventListener("abort", cancel);
  }
}

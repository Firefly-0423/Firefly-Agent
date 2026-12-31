import { isLocalRetrievalId } from "../../../tooling/registry/local-retrieval-ids";
import { assertContextSecretFree } from "../../../memory/core/source-secret-screen";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fireflyDataDirectory } from "../../../base/storage/firefly-data-paths";
import { ephemeralConversations } from "../../../base/storage/ephemeral-conversations";
import type { ToolOutputStore, ToolOutputRef, ReadToolOutputResult, ReadToolOutputInput, PutToolOutputInput,
  FindToolOutputResult, FindToolOutputMatch, FindToolOutputInput, ReadArtifactInput, ReadArtifactResult } from "./types";
import { ARTIFACT_INLINE_BYTES, ARTIFACT_PAGE_BYTES, readArtifactTextRange } from "./artifact-range";

export const MAX_READ_CODE_POINTS = 8_192;
const referencePrefix = "tool-result://v1/";
const artifactPrefix = "artifact://v1/";
const hexDigest = /^[a-f0-9]{64}$/u;
type RecordMeta = Omit<ToolOutputRef, "resultRef" | "artifactRef"> & {
  artifactBlocks?: readonly string[];
  artifactModelReadable?: boolean;
  requiresSourceLease?:boolean;
  sha256: string; outcome: PutToolOutputInput["outcome"]; ownerSessionId?: string; conversationId: string; schemaVersion: 1;
};
export class ToolOutputInvalidInputError extends Error { readonly code = "E_TOOL_OUTPUT_INVALID_INPUT"; }
export class ToolOutputCorruptError extends Error { readonly code = "E_TOOL_OUTPUT_CORRUPT"; }
export class ToolOutputPersistenceError extends Error {
  readonly code = "E_TOOL_OUTPUT_PERSISTENCE";
  constructor(message: string, readonly cause?: unknown) { super(message); }
}
function sha256(input: string | Buffer): string { return createHash("sha256").update(input).digest("hex"); }
function artifactBlocks(body: Buffer): string[] {
  const blocks: string[] = [];
  for (let start = 0; start < body.length; start += ARTIFACT_PAGE_BYTES)
    blocks.push(sha256(body.subarray(start, start + ARTIFACT_PAGE_BYTES)));
  return blocks;
}
async function writeArtifactAtomic(target: string, body: string): Promise<void> {
  const staging = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(staging, target);
  } finally { await rm(staging, { force: true }).catch(() => {}); }
}
export function toolOutputRecordId(conversationId: string, runId: string, toolCallId: string): string {
  return sha256(conversationId + "\0" + runId + "\0" + toolCallId);
}
export function toolOutputResultRef(recordId: string): string { return referencePrefix + recordId; }
function countCodePoints(text: string): number {
  let cursor = 0, total = 0;
  while (cursor < text.length) {
    cursor += text.codePointAt(cursor)! > 0xffff ? 2 : 1;
    total++;
  }
  return total;
}
function sliceCodePoints(text: string, offset: number, length: number): string {
  let from = 0, skipped = 0;
  while (skipped < offset && from < text.length) { from += text.codePointAt(from)! > 0xffff ? 2 : 1; skipped++; }
  let until = from, taken = 0;
  while (taken < length && until < text.length) { until += text.codePointAt(until)! > 0xffff ? 2 : 1; taken++; }
  return text.slice(from, until);
}
function parseResultRef(reference: string): string {
  const id = reference.startsWith(referencePrefix) ? reference.slice(referencePrefix.length) : "";
  if (/^[a-f0-9]{64}$/.test(id)) return id;
  throw new ToolOutputInvalidInputError("工具结果引用无效");
}
function validateRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ToolOutputInvalidInputError("offset 必须是非负整数");
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_READ_CODE_POINTS) throw new ToolOutputInvalidInputError(`length 必须是 1-${MAX_READ_CODE_POINTS} 的整数`);
}
function validateOwnerSessionId(ownerSessionId: string | undefined): void {
  if (ownerSessionId !== undefined && (typeof ownerSessionId !== "string" || !ownerSessionId.trim())) throw new ToolOutputInvalidInputError("工具结果所有者标识无效");
}
function isNodeNotFound(cause: unknown): boolean {
  return !!cause && typeof cause === "object" && (cause as { code?: unknown }).code === "ENOENT";
}
function isRecordMeta(value: unknown): value is RecordMeta {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return entry.schemaVersion === 1 && typeof entry.recordId === "string" && /^[a-f0-9]{64}$/.test(entry.recordId)
    && typeof entry.conversationId === "string"
    && (entry.ownerSessionId === undefined || (typeof entry.ownerSessionId === "string" && entry.ownerSessionId.trim().length > 0))
    && typeof entry.runId === "string" && typeof entry.toolCallId === "string" && typeof entry.toolName === "string"
    && (entry.outcome === "success" || entry.outcome === "failure" || entry.outcome === "unknown")
    && typeof entry.createdAt === "number" && typeof entry.bytes === "number" && typeof entry.codePoints === "number"
    && (entry.requiresSourceLease === undefined || typeof entry.requiresSourceLease === "boolean")
    && typeof entry.truncatedForModel === "boolean" && typeof entry.sha256 === "string"
    && (entry.artifactBlocks === undefined || Array.isArray(entry.artifactBlocks) && Number.isSafeInteger(entry.bytes)
      && entry.bytes > ARTIFACT_INLINE_BYTES && entry.artifactBlocks.length === Math.ceil(entry.bytes / ARTIFACT_PAGE_BYTES)
      && entry.artifactBlocks.every(digest => typeof digest === "string" && hexDigest.test(digest)))
    && (entry.artifactModelReadable === undefined || typeof entry.artifactModelReadable === "boolean");
}
function modelMayRead(meta:RecordMeta,denyScopedRetrieval=false):boolean {
  // Older local-tool records did not preserve whether their original scope can be recovered.
  return !["invoke_skill", "read_skill_reference"].includes(meta.toolName) && meta.requiresSourceLease !== true&&!(isLocalRetrievalId(meta.toolName)&&(denyScopedRetrieval||meta.requiresSourceLease===undefined));
}
function toRef(record: RecordMeta): ToolOutputRef {
  return { recordId: record.recordId, resultRef: toolOutputResultRef(record.recordId), runId: record.runId,
    ...(record.artifactBlocks ? { artifactRef: artifactPrefix + record.recordId } : {}),
    toolCallId: record.toolCallId, toolName: record.toolName, bytes: record.bytes, codePoints: record.codePoints,
    truncatedForModel: record.truncatedForModel, createdAt: record.createdAt };
}
type Stored = { meta: RecordMeta; output: string };
const memoryResults = new Map<string, Map<string, Stored>>();
export type FileToolOutputStoreOptions = { now?: () => number };
export class FileToolOutputStore implements ToolOutputStore {
  private readonly directory: string;
  private readonly sessionDirectory: string;
  private readonly clock: () => number;
  private sectionId?: string;
  get modelSectionRunId(): string | undefined { return this.sectionId; }
  constructor(private readonly root: string, options: FileToolOutputStoreOptions = {}) {
    this.directory = path.resolve(fireflyDataDirectory(root, "runs"), "tool-results");
    this.sessionDirectory = path.resolve(root, ".firefly", "sessions");
    this.clock = options.now ?? Date.now;
  }
  forNextModel(): FileToolOutputStore {
    const store = new FileToolOutputStore(this.root, {now:this.clock});
    store.sectionId = "model-results-" + randomUUID();
    return store;
  }
  private owner<T extends {ownerSessionId?:string}>(input:T):T {
    return this.sectionId ? {...input,ownerSessionId:this.sectionId} : input;
  }
  private metadata(input: PutToolOutputInput, id: string): RecordMeta {
    const body = Buffer.from(input.output, "utf8");
    const pageable = body.length > ARTIFACT_INLINE_BYTES && input.artifactPaging !== false;
    // Screen once while the full tool result is already available: scanning each page
    // in isolation cannot detect a credential deliberately split at a byte boundary.
    let readable = false;
    if (pageable && input.requiresSourceLease!==true) {
      try { assertContextSecretFree(input.output); readable = true; }
      catch { /* No model pages if the entire original cannot be screened safely. */ }
    }
    return { schemaVersion: 1, recordId: id, conversationId: input.conversationId, requiresSourceLease:input.requiresSourceLease===true,
      ...(pageable ? { artifactBlocks: artifactBlocks(body), artifactModelReadable: readable } : {}),
      ...(input.ownerSessionId !== undefined ? { ownerSessionId: input.ownerSessionId } : {}),
      runId: input.runId, toolCallId: input.toolCallId, toolName: input.toolName, outcome: input.outcome, createdAt: this.clock(),
      bytes: body.length, codePoints: countCodePoints(input.output),
      truncatedForModel: input.truncatedForModel, sha256: sha256(input.output) };
  }
  private sameInvocation(meta: RecordMeta, input: PutToolOutputInput): void {
    if (meta.runId !== input.runId || meta.toolCallId !== input.toolCallId || meta.ownerSessionId !== input.ownerSessionId || meta.requiresSourceLease===false&&input.requiresSourceLease===true) throw new ToolOutputCorruptError("工具结果记录身份不匹配");
  }
  async put(input: PutToolOutputInput): Promise<ToolOutputRef> {
    if (this.sectionId) input = {...this.owner(input),runId:this.sectionId};
    this.validatePutInput(input);
    const id = toolOutputRecordId(input.conversationId, input.runId, input.toolCallId);
    if (ephemeralConversations.has(input.conversationId)) {
      const records = memoryResults.get(input.conversationId) ?? new Map<string, Stored>();
      memoryResults.set(input.conversationId, records);
      const previous = records.get(id);
      if (previous) { this.sameInvocation(previous.meta, input); return toRef(previous.meta); }
      const meta = this.metadata(input, id);
      records.set(id, { meta, output: input.output });
      return toRef(meta);
    }
    const location = this.recordDir(input.conversationId, id);
    try {
      const previous = await this.readMetaIfPresent(location);
      if (previous) {
        await this.readAndValidate(location, input.conversationId, id);
        this.sameInvocation(previous, input);
        return toRef(previous);
      }
      await mkdir(location, { recursive: true });
      const meta = this.metadata(input, id);
      if (meta.artifactBlocks) await mkdir(this.artifactDir(input.conversationId), { recursive: true, mode: 0o700 });
      await writeArtifactAtomic(this.bodyPath(meta, location), input.output);
      const metaFile = path.join(location, "meta.json");
      const metaStaging = `${metaFile}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(metaStaging, JSON.stringify(meta), "utf8");
      await rename(metaStaging, metaFile);
      return toRef(meta);
    } catch (cause) {
      if (cause instanceof ToolOutputCorruptError) throw cause;
      throw new ToolOutputPersistenceError("工具结果保存失败", cause);
    }
  }
  private sourceBudgetClass(name:string):"unverified"|"other" {
    // A re-read can contain an earlier readback; never discard transitive or unknown provenance.
    return !name || ["invoke_skill","read_skill_reference","read_tool_result","load_artifact"].includes(name) ? "unverified" : "other";
  }
  async read(input: ReadToolOutputInput): Promise<ReadToolOutputResult | null> {
    input=this.owner(input);
    validateOwnerSessionId(input.ownerSessionId);
    validateRange(input.offset, input.length);
    const id = parseResultRef(input.resultRef);
    const stored = await this.readAndValidate(this.recordDir(input.conversationId, id), input.conversationId, id, input.ownerSessionId, input.forModel, input.denyScopedRetrieval);
    if (!stored) return null;
    return { ...(input.forModel?{sourceBudgetClass:this.sourceBudgetClass(stored.meta.toolName)}:{}), content: sliceCodePoints(stored.output, input.offset, input.length), offset: input.offset,
      totalCodePoints: stored.meta.codePoints, resultRef: input.resultRef };
  }
  async find(input: FindToolOutputInput): Promise<FindToolOutputResult | null> {
    input=this.owner(input);
    validateOwnerSessionId(input.ownerSessionId);
    if (!input.query || Array.from(input.query).length > MAX_READ_CODE_POINTS) throw new ToolOutputInvalidInputError("query 必须是 1-8192 个 Unicode 码点");
    const id = parseResultRef(input.resultRef);
    const stored = await this.readAndValidate(this.recordDir(input.conversationId, id), input.conversationId, id, input.ownerSessionId, input.forModel, input.denyScopedRetrieval);
    if (!stored) return null;
    const content = Array.from(stored.output);
    const needle = Array.from(input.query);
    const matches: FindToolOutputMatch[] = [];
    for (let cursor = 0; cursor <= content.length - needle.length && matches.length < 8; cursor++) {
      if (!needle.every((character, position) => content[cursor + position] === character)) continue;
      const from = Math.max(0, cursor - 160);
      const until = Math.min(content.length, cursor + needle.length + 160);
      matches.push({ offset: cursor, preview: content.slice(from, until).join("") });
    }
    return { ...(input.forModel?{sourceBudgetClass:this.sourceBudgetClass(stored.meta.toolName)}:{}), resultRef: input.resultRef, totalCodePoints: content.length, matches };
  }
  /** Resolve only storage metadata so the compatibility tool can redirect a new
   * artifact without silently switching the caller's byte and code-point units. */
  async findArtifactRef(input: Pick<ReadToolOutputInput, "resultRef" | "conversationId" | "ownerSessionId" | "denyScopedRetrieval">): Promise<string | null> {
    input=this.owner(input);
    validateOwnerSessionId(input.ownerSessionId);
    const id = parseResultRef(input.resultRef);
    const meta = ephemeralConversations.has(input.conversationId) ? memoryResults.get(input.conversationId)?.get(id)?.meta
      : await this.readMetaIfPresent(this.recordDir(input.conversationId, id));
    return meta?.conversationId === input.conversationId && meta.recordId === id
      && meta.ownerSessionId === input.ownerSessionId && modelMayRead(meta,input.denyScopedRetrieval) && meta.artifactBlocks ? artifactPrefix + id : null;
  }
  /** Receipts may be retained, but tool resumption never receives this body unless requested.
   * Hash only the bounded set of blocks selected by the requested byte range. */
  async readArtifact(input: ReadArtifactInput): Promise<ReadArtifactResult | null> {
    input=this.owner(input);
    validateOwnerSessionId(input.ownerSessionId);
    const recordId = typeof input.artifactRef === "string" && input.artifactRef.startsWith(artifactPrefix) ? input.artifactRef.slice(artifactPrefix.length) : "";
    if (!hexDigest.test(recordId)) throw new ToolOutputInvalidInputError("工件引用无效");
    const conversation = input.conversationId;
    const owned = (meta: RecordMeta | undefined | null) => meta?.recordId === recordId
      && meta.conversationId === conversation && meta.ownerSessionId === input.ownerSessionId
      && modelMayRead(meta,input.denyScopedRetrieval) && Boolean(meta.artifactBlocks) && meta.artifactModelReadable === true;
    if (ephemeralConversations.has(conversation)) {
      const stored = memoryResults.get(conversation)?.get(recordId);
      if (!stored || !owned(stored.meta)) return null;
      const bytes = Buffer.from(stored.output, "utf8");
      const page = await readArtifactTextRange({ read: async (target, offset, length, start) =>
        ({ bytesRead: bytes.copy(target, offset, start, start + length) }) }, bytes.length, input.byteOffset, input.length);
      return { sourceBudgetClass:this.sourceBudgetClass(stored.meta.toolName), artifactRef: input.artifactRef, ...page };
    }
    const location = this.recordDir(conversation, recordId);
    const meta = await this.readMetaIfPresent(location);
    if (!meta || !owned(meta)) return null;
    const handle = await open(this.bodyPath(meta, location), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const initial = await handle.stat();
      if (!initial.isFile() || initial.size !== meta.bytes) throw new ToolOutputCorruptError("ARTIFACT_CONTENT_CHANGED");
      const cache = new Map<number, Buffer>();
      const page = await readArtifactTextRange({ read: async (target, offset, length, start) => {
        let filled = 0;
        while (filled < length) {
          const blockIndex = Math.floor((start + filled) / ARTIFACT_PAGE_BYTES);
          const blockStart = blockIndex * ARTIFACT_PAGE_BYTES;
          let block = cache.get(blockIndex);
          if (!block) {
            block = Buffer.alloc(Math.min(ARTIFACT_PAGE_BYTES, meta.bytes - blockStart));
            let bytes = 0;
            while (bytes < block.length) {
              const result = await handle.read(block, bytes, block.length - bytes, blockStart + bytes);
              if (!result.bytesRead) throw new ToolOutputCorruptError("ARTIFACT_CONTENT_CHANGED");
              bytes += result.bytesRead;
            }
            if (sha256(block) !== meta.artifactBlocks?.[blockIndex]) throw new ToolOutputCorruptError("ARTIFACT_BLOCK_MISMATCH");
            cache.set(blockIndex, block);
          }
          const from = start + filled - blockStart;
          filled += block.copy(target, offset + filled, from, Math.min(block.length, from + length - filled));
        }
        return { bytesRead: filled };
      } }, meta.bytes, input.byteOffset, input.length);
      const latest = await handle.stat();
      if (latest.size !== initial.size || latest.mtimeMs !== initial.mtimeMs || latest.ctimeMs !== initial.ctimeMs)
        throw new ToolOutputCorruptError("ARTIFACT_CONTENT_CHANGED");
      return { sourceBudgetClass:this.sourceBudgetClass(meta.toolName), artifactRef: input.artifactRef, ...page };
    } finally { await handle.close(); }
  }
  async deleteConversation(conversationId: string): Promise<void> {
    if (!conversationId) throw new ToolOutputInvalidInputError("conversationId 不能为空");
    memoryResults.delete(conversationId);
    const location = this.conversationDir(conversationId);
    this.assertWithinRoot(location);
    await rm(location, { recursive: true, force: true });
    const artifacts = this.artifactDir(conversationId);
    await rm(artifacts, { recursive: true, force: true });
    try { await rmdir(path.dirname(artifacts)); }
    catch (cause) {
      if (!isNodeNotFound(cause) && (cause as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw cause;
    }
  }
  private validatePutInput(input: PutToolOutputInput): void {
    validateOwnerSessionId(input.ownerSessionId);
    if (!input.conversationId || !input.runId || !input.toolCallId || !input.toolName) throw new ToolOutputInvalidInputError("工具结果缺少会话、运行、调用或工具标识");
    if (typeof input.output !== "string") throw new ToolOutputInvalidInputError("工具结果必须是字符串");
  }
  private artifactDir(conversationId: string): string {
    return path.join(this.sessionDirectory, sha256(conversationId), "artifacts");
  }
  private bodyPath(meta: RecordMeta, recordDirectory: string): string {
    return meta.artifactBlocks ? path.join(this.artifactDir(meta.conversationId), meta.recordId + ".utf8") : path.join(recordDirectory, "output.txt");
  }
  private conversationDir(conversationId: string): string { return path.join(this.directory, sha256(conversationId)); }
  private recordDir(conversationId: string, recordId: string): string {
    const location = path.join(this.conversationDir(conversationId), "records", recordId);
    this.assertWithinRoot(location);
    return location;
  }
  private assertWithinRoot(target: string): void {
    const suffix = path.relative(this.directory, target);
    if (suffix === "" || suffix.startsWith("..") || path.isAbsolute(suffix)) throw new ToolOutputInvalidInputError("工具结果存储路径无效");
  }
  private async readMetaIfPresent(directory: string): Promise<RecordMeta | null> {
    try {
      const content = await readFile(path.join(directory, "meta.json"), "utf8");
      const decoded = JSON.parse(content) as unknown;
      if (!isRecordMeta(decoded)) throw new ToolOutputCorruptError("工具结果元数据损坏");
      return decoded;
    } catch (cause) { if (isNodeNotFound(cause)) return null; throw cause; }
  }
  private async readAndValidate(directory: string, conversationId: string, recordId: string, ownerSessionId?: string, forModel = false, denyScopedRetrieval = false): Promise<Stored | null> {
    if (ephemeralConversations.has(conversationId)) {
      const stored = memoryResults.get(conversationId)?.get(recordId);
      if (!stored || stored.meta.recordId !== recordId || stored.meta.conversationId !== conversationId) return null;
      if ((forModel || ownerSessionId !== undefined) && stored.meta.ownerSessionId !== ownerSessionId) return null;
      if (forModel && (stored.meta.artifactBlocks || !modelMayRead(stored.meta,denyScopedRetrieval))) return null;
      return stored;
    }
    const meta = await this.readMetaIfPresent(directory);
    if (!meta || meta.recordId !== recordId || meta.conversationId !== conversationId) return null;
    if ((forModel || ownerSessionId !== undefined) && meta.ownerSessionId !== ownerSessionId) return null;
    if (forModel && (meta.artifactBlocks || !modelMayRead(meta,denyScopedRetrieval))) return null;
    let content: string;
    try { content = await readFile(this.bodyPath(meta, directory), "utf8"); }
    catch (cause) { if (isNodeNotFound(cause)) throw new ToolOutputCorruptError("工具结果内容缺失"); throw cause; }
    if (sha256(content) !== meta.sha256 || Buffer.byteLength(content, "utf8") !== meta.bytes || countCodePoints(content) !== meta.codePoints) throw new ToolOutputCorruptError("工具结果内容校验失败");
    return { meta, output: content };
  }
}

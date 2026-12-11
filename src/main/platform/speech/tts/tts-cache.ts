import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalPath, within } from "../../../base/identity/runtime-profile";
import type { TtsAudioFormat, TtsEngineId, TtsMinimaxRegion } from "../../../../shared/tts-types";

export const TTS_CACHE_FORMAT_VERSION = 2;
export const DEFAULT_TTS_CACHE_MAX_BYTES = 200 * 1024 * 1024;

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;

export interface TtsCacheKeyInput {
  sessionId?: string;
  messageId?: string;
  text: string;
  engineId: TtsEngineId;
  model: string;
  voiceId: string;
  format: TtsAudioFormat;
  region?: TtsMinimaxRegion | "";
  textConversionVersion: number;
  extraParams?: Record<string, string | number | boolean | null | undefined>;
}

export interface TtsAudioCacheOptions {
  cacheRoot: string;
  maxBytes?: number;
  formatVersion?: number;
}

export interface TtsCacheEntryResult {
  digest: string;
  audio: Buffer;
  format: TtsAudioFormat;
  mimeType: string;
}

export interface TtsCachePutOptions {
  beforeRenameHook?: () => Promise<void>;
}

export interface TtsCachePutResult {
  digest: string;
  published: boolean;
}

export interface TtsCacheClearResult {
  freedBytes: number;
  removedEntries: number;
}

export interface TtsCacheStats {
  totalBytes: number;
  entryCount: number;
}

interface TtsCacheMetadata {
  cacheFormatVersion: number;
  textConversionVersion: number;
  sessionId: string;
  messageId: string;
  engineId: TtsEngineId;
  model: string;
  voiceId: string;
  format: TtsAudioFormat;
  region: TtsMinimaxRegion | "";
  byteLength: number;
  contentSha256: string;
  mimeType: string;
  createdAt: number;
  lastAccessedAt: number;
}

interface IndexedCacheEntry {
  digest: string;
  byteLength: number;
  lastAccessedAt: number;
}

function assertNoApiKey(input: TtsCacheKeyInput): void {
  const raw = input as unknown as Record<string, unknown>;
  if ("apiKey" in raw && raw.apiKey !== undefined) {
    throw new Error("TTS_CACHE_API_KEY_FORBIDDEN");
  }
  if (input.extraParams && "apiKey" in input.extraParams && input.extraParams.apiKey !== undefined) {
    throw new Error("TTS_CACHE_API_KEY_FORBIDDEN");
  }
}

const EXCLUDED_EXTRA_PARAMS = new Set(["sessionId", "messageId", "runId", "segmentIndex"]);

function normalizeExtraParams(
  extraParams: TtsCacheKeyInput["extraParams"],
): Record<string, string | number | boolean | null> {
  if (!extraParams) return {};
  const normalized: Record<string, string | number | boolean | null> = {};
  for (const key of Object.keys(extraParams).sort()) {
    if (EXCLUDED_EXTRA_PARAMS.has(key)) continue;
    const value = extraParams[key];
    if (value !== undefined) {
      normalized[key] = value;
    }
  }
  return normalized;
}

export function hasValidAudioMagicBytes(buf: Buffer, format: TtsAudioFormat): boolean {
  if (format === "wav") {
    return (
      buf.length >= 12 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WAVE"
    );
  }
  if (buf.length >= 3 && buf.toString("ascii", 0, 3) === "ID3") {
    return true;
  }
  return buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

export function computeTtsCacheKey(
  input: TtsCacheKeyInput,
  cacheFormatVersion: number = TTS_CACHE_FORMAT_VERSION,
): string {
  assertNoApiKey(input);
  const payload = {
    cacheFormatVersion,
    textConversionVersion: input.textConversionVersion,
    text: input.text,
    engineId: input.engineId,
    model: input.model,
    voiceId: input.voiceId,
    format: input.format,
    region: input.region ?? "",
    extraParams: normalizeExtraParams(input.extraParams),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function unlinkIfExists(targetPath: string): void {
  try {
    const stat = lstatIfExists(targetPath);
    if (!stat || stat.isSymbolicLink() || stat.isDirectory()) return;
    fs.unlinkSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

function isValidMetadata(value: unknown): value is TtsCacheMetadata {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if ("text" in obj || "apiKey" in obj) return false;
  return (
    typeof obj.cacheFormatVersion === "number" &&
    typeof obj.textConversionVersion === "number" &&
    typeof obj.sessionId === "string" &&
    typeof obj.messageId === "string" &&
    typeof obj.engineId === "string" &&
    typeof obj.model === "string" &&
    typeof obj.voiceId === "string" &&
    (obj.format === "mp3" || obj.format === "wav") &&
    typeof obj.region === "string" &&
    typeof obj.byteLength === "number" &&
    Number.isInteger(obj.byteLength) &&
    obj.byteLength >= 0 &&
    typeof obj.contentSha256 === "string" &&
    typeof obj.mimeType === "string" &&
    typeof obj.createdAt === "number" &&
    typeof obj.lastAccessedAt === "number"
  );
}

export class TtsAudioCache {
  readonly cacheRoot: string;
  readonly ttsDir: string;
  readonly maxBytes: number;
  readonly formatVersion: number;

  private readonly canonicalCacheRoot: string;
  private readonly canonicalTtsDir: string;
  private readonly entries = new Map<string, IndexedCacheEntry>();
  private readonly protectedDigests = new Map<string, number>();
  private readonly publishingDigests = new Set<string>();
  private clearGeneration = 0;
  /** Publishing one digest is serialised so two writers can never leave audio from one and metadata from the other. */
  private readonly keyLocks = new Map<string, Promise<unknown>>();

  constructor(options: TtsAudioCacheOptions) {
    this.cacheRoot = path.resolve(options.cacheRoot);
    this.maxBytes = options.maxBytes ?? DEFAULT_TTS_CACHE_MAX_BYTES;
    this.formatVersion = options.formatVersion ?? TTS_CACHE_FORMAT_VERSION;

    const rootStat = lstatIfExists(this.cacheRoot);
    if (rootStat) {
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error("TTS_CACHE_SYMLINK_REJECTED");
      }
    } else {
      fs.mkdirSync(this.cacheRoot, { recursive: true });
    }

    this.canonicalCacheRoot = canonicalPath(this.cacheRoot);
    this.ttsDir = path.join(this.cacheRoot, "tts");

    const ttsStat = lstatIfExists(this.ttsDir);
    if (ttsStat) {
      if (ttsStat.isSymbolicLink() || !ttsStat.isDirectory()) {
        throw new Error("TTS_CACHE_SYMLINK_REJECTED");
      }
    } else {
      fs.mkdirSync(this.ttsDir, { recursive: true });
      const createdStat = fs.lstatSync(this.ttsDir);
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new Error("TTS_CACHE_SYMLINK_REJECTED");
      }
    }

    this.canonicalTtsDir = canonicalPath(this.ttsDir);
    if (!within(this.canonicalCacheRoot, this.canonicalTtsDir)) {
      throw new Error("TTS_CACHE_PATH_ESCAPE");
    }

    this.initializeFromDisk();
  }

  computeKey(input: TtsCacheKeyInput): string {
    return computeTtsCacheKey(input, this.formatVersion);
  }

  protect(digest: string): void {
    this.protectedDigests.set(digest, (this.protectedDigests.get(digest) ?? 0) + 1);
  }

  unprotect(digest: string): void {
    const count = this.protectedDigests.get(digest) ?? 0;
    if (count <= 1) {
      this.protectedDigests.delete(digest);
    } else {
      this.protectedDigests.set(digest, count - 1);
    }
  }

  getStats(): TtsCacheStats {
    let totalBytes = 0;
    for (const entry of this.entries.values()) {
      totalBytes += entry.byteLength;
    }
    return {
      totalBytes,
      entryCount: this.entries.size,
    };
  }

  async get(input: TtsCacheKeyInput): Promise<TtsCacheEntryResult | null> {
    this.assertCacheDirSafe();
    const digest = this.computeKey(input);
    // Reads share the key's queue with publishing: a read that met the new audio next to
    // the old sidecar would fail its hash check and delete the entry being published.
    return await this.withKeyLock(digest, () => this.readEntry(input, digest));
  }

  private async readEntry(input: TtsCacheKeyInput, digest: string): Promise<TtsCacheEntryResult | null> {
    const startClearGen = this.clearGeneration;
    const audioPath = this.resolveCacheFilePath(`${digest}.audio`);
    const metaPath = this.resolveCacheFilePath(`${digest}.meta.json`);

    const audioStat = lstatIfExists(audioPath);
    const metaStat = lstatIfExists(metaPath);

    if (!audioStat || !metaStat) {
      this.entries.delete(digest);
      return null;
    }

    if (
      audioStat.isSymbolicLink() ||
      !audioStat.isFile() ||
      metaStat.isSymbolicLink() ||
      !metaStat.isFile()
    ) {
      return null;
    }

    let meta: TtsCacheMetadata;
    try {
      const rawMeta = await fs.promises.readFile(metaPath, "utf8");
      const parsed = JSON.parse(rawMeta) as unknown;
      if (!isValidMetadata(parsed)) {
        this.deleteEntryFiles(digest, audioPath, metaPath);
        return null;
      }
      meta = parsed;
    } catch {
      this.deleteEntryFiles(digest, audioPath, metaPath);
      return null;
    }

    const expectedRegion = input.region ?? "";
    if (
      meta.cacheFormatVersion !== this.formatVersion ||
      meta.textConversionVersion !== input.textConversionVersion ||
      meta.engineId !== input.engineId ||
      meta.model !== input.model ||
      meta.voiceId !== input.voiceId ||
      meta.format !== input.format ||
      meta.region !== expectedRegion
    ) {
      return null;
    }

    let audio: Buffer;
    try {
      audio = await fs.promises.readFile(audioPath);
    } catch {
      this.deleteEntryFiles(digest, audioPath, metaPath);
      return null;
    }

    const actualSha256 = crypto.createHash("sha256").update(audio).digest("hex");
    if (
      audio.byteLength !== meta.byteLength ||
      actualSha256 !== meta.contentSha256 ||
      !hasValidAudioMagicBytes(audio, input.format)
    ) {
      this.deleteEntryFiles(digest, audioPath, metaPath);
      return null;
    }

    const result: TtsCacheEntryResult = { digest, audio, format: meta.format, mimeType: meta.mimeType };
    // A clear or an eviction may have removed the files while they were being read: the
    // audio read before that is still valid to play, but the entry must not come back into
    // the index. The check and the index update run in the same tick, so nothing can
    // remove the files in between.
    const stillOnDisk = lstatIfExists(audioPath)?.isFile() === true && lstatIfExists(metaPath)?.isFile() === true;
    if (this.clearGeneration !== startClearGen || !stillOnDisk) {
      return result;
    }

    const now = Date.now();
    this.entries.set(digest, {
      digest,
      byteLength: meta.byteLength,
      lastAccessedAt: now,
    });

    // The access time survives a restart through the audio file's mtime. Touching the
    // timestamp never rewrites the sidecar, so a crash or a racing clear cannot corrupt
    // or recreate it; a missing file (cleared meanwhile) just fails quietly.
    try {
      const touchedAt = new Date(now);
      await fs.promises.utimes(audioPath, touchedAt, touchedAt);
    } catch {
      // Non-fatal: in-memory access time is already updated.
    }

    return result;
  }

  async put(
    input: TtsCacheKeyInput,
    audio: Buffer,
    mimeType: string,
    options?: TtsCachePutOptions,
  ): Promise<TtsCachePutResult> {
    this.assertCacheDirSafe();
    if (!hasValidAudioMagicBytes(audio, input.format)) {
      throw new Error("TTS_CACHE_INVALID_AUDIO_FORMAT");
    }

    const digest = this.computeKey(input);
    const startClearGen = this.clearGeneration;

    // Reject a link at the entry's own name before resolving it: resolving follows the
    // link, so an outside target would otherwise surface as a path escape instead.
    this.assertNotSymlink(path.join(this.ttsDir, `${digest}.audio`));
    this.assertNotSymlink(path.join(this.ttsDir, `${digest}.meta.json`));
    const audioPath = this.resolveCacheFilePath(`${digest}.audio`);
    const metaPath = this.resolveCacheFilePath(`${digest}.meta.json`);

    const nonce = crypto.randomUUID();
    const audioTmpPath = this.resolveCacheFilePath(`.${digest}.${nonce}.audio.tmp`);
    const metaTmpPath = this.resolveCacheFilePath(`.${digest}.${nonce}.meta.tmp`);

    const now = Date.now();
    const contentSha256 = crypto.createHash("sha256").update(audio).digest("hex");
    const meta: TtsCacheMetadata = {
      cacheFormatVersion: this.formatVersion,
      textConversionVersion: input.textConversionVersion,
      sessionId: input.sessionId ?? "",
      messageId: input.messageId ?? "",
      engineId: input.engineId,
      model: input.model,
      voiceId: input.voiceId,
      format: input.format,
      region: input.region ?? "",
      byteLength: audio.byteLength,
      contentSha256,
      mimeType,
      createdAt: now,
      lastAccessedAt: now,
    };

    try {
      await this.writeAndFsyncTempFile(audioTmpPath, audio);
      await this.writeAndFsyncTempFile(metaTmpPath, Buffer.from(JSON.stringify(meta), "utf8"));

      return await this.withKeyLock(digest, async () => {
        this.publishingDigests.add(digest);
        try {
          if (options?.beforeRenameHook) {
            await options.beforeRenameHook();
          }

          if (this.clearGeneration !== startClearGen) {
            unlinkIfExists(audioTmpPath);
            unlinkIfExists(metaTmpPath);
            return { digest, published: false };
          }

          await fs.promises.rename(audioTmpPath, audioPath);
          try {
            await fs.promises.rename(metaTmpPath, metaPath);
          } catch (err) {
            // The audio without its sidecar is never accepted; remove it instead of leaking it.
            this.deleteEntryFiles(digest, audioPath, metaPath);
            throw err;
          }

          if (this.clearGeneration !== startClearGen) {
            this.deleteEntryFiles(digest, audioPath, metaPath);
            return { digest, published: false };
          }

          this.entries.set(digest, {
            digest,
            byteLength: audio.byteLength,
            lastAccessedAt: now,
          });

          this.evictIfNeeded(digest);
          return { digest, published: true };
        } finally {
          this.publishingDigests.delete(digest);
        }
      });
    } catch (err) {
      unlinkIfExists(audioTmpPath);
      unlinkIfExists(metaTmpPath);
      throw err;
    }
  }

  private async withKeyLock<T>(digest: string, task: () => Promise<T>): Promise<T> {
    const previous = this.keyLocks.get(digest) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.keyLocks.set(digest, current);
    try {
      return await current;
    } finally {
      if (this.keyLocks.get(digest) === current) this.keyLocks.delete(digest);
    }
  }

  clear(): TtsCacheClearResult {
    this.clearGeneration += 1;
    this.assertCacheDirSafe();

    let freedBytes = 0;
    let removedEntries = 0;

    const names = fs.readdirSync(this.ttsDir);
    for (const name of names) {
      const fullPath = this.resolveCacheFilePath(name);
      const stat = lstatIfExists(fullPath);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      if (name.endsWith(".audio")) {
        freedBytes += stat.size;
        removedEntries += 1;
        fs.unlinkSync(fullPath);
      } else if (name.endsWith(".meta.json") || name.endsWith(".tmp")) {
        fs.unlinkSync(fullPath);
      }
    }

    this.entries.clear();
    return { freedBytes, removedEntries };
  }

  private assertCacheDirSafe(): void {
    const rootStat = lstatIfExists(this.cacheRoot);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error("TTS_CACHE_SYMLINK_REJECTED");
    }
    const ttsStat = lstatIfExists(this.ttsDir);
    if (!ttsStat || ttsStat.isSymbolicLink() || !ttsStat.isDirectory()) {
      throw new Error("TTS_CACHE_SYMLINK_REJECTED");
    }
    const currentCanonical = canonicalPath(this.ttsDir);
    if (!within(this.canonicalCacheRoot, currentCanonical) || currentCanonical !== this.canonicalTtsDir) {
      throw new Error("TTS_CACHE_PATH_ESCAPE");
    }
  }

  private resolveCacheFilePath(fileName: string): string {
    const candidate = path.join(this.ttsDir, fileName);
    const resolved = canonicalPath(candidate);
    if (!within(this.canonicalTtsDir, resolved) || path.dirname(resolved) !== this.canonicalTtsDir) {
      throw new Error("TTS_CACHE_PATH_ESCAPE");
    }
    return candidate;
  }

  private assertNotSymlink(filePath: string): void {
    const stat = lstatIfExists(filePath);
    if (stat && stat.isSymbolicLink()) {
      throw new Error("TTS_CACHE_SYMLINK_REJECTED");
    }
  }

  private async writeAndFsyncTempFile(tempPath: string, data: Buffer): Promise<void> {
    const handle = await fs.promises.open(tempPath, "wx");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private deleteEntryFiles(digest: string, audioPath: string, metaPath: string): void {
    unlinkIfExists(audioPath);
    unlinkIfExists(metaPath);
    this.entries.delete(digest);
  }

  private evictIfNeeded(protectedNewDigest: string): void {
    let totalBytes = 0;
    for (const entry of this.entries.values()) {
      totalBytes += entry.byteLength;
    }
    if (totalBytes <= this.maxBytes) return;

    const candidates = Array.from(this.entries.values())
      .filter((entry) =>
        entry.digest !== protectedNewDigest &&
        !this.protectedDigests.has(entry.digest) &&
        !this.publishingDigests.has(entry.digest),
      )
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    for (const candidate of candidates) {
      if (totalBytes <= this.maxBytes) break;
      const audioPath = this.resolveCacheFilePath(`${candidate.digest}.audio`);
      const metaPath = this.resolveCacheFilePath(`${candidate.digest}.meta.json`);
      this.deleteEntryFiles(candidate.digest, audioPath, metaPath);
      totalBytes -= candidate.byteLength;
    }
  }

  /**
   * Rebuilds the index and sweeps what a crash can leave behind: temp files, an audio
   * file without a usable sidecar, or a sidecar without its audio. Such leftovers are
   * never accepted by get(), so without the sweep they would only hold disk space
   * outside the size cap.
   */
  private initializeFromDisk(): void {
    const names = fs.readdirSync(this.ttsDir);
    const digests = new Set<string>();
    for (const name of names) {
      const fullPath = path.join(this.ttsDir, name);
      const stat = lstatIfExists(fullPath);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      if (name.endsWith(".tmp")) {
        unlinkIfExists(fullPath);
        continue;
      }
      const digest = name.endsWith(".meta.json")
        ? name.slice(0, -".meta.json".length)
        : name.endsWith(".audio")
          ? name.slice(0, -".audio".length)
          : "";
      if (DIGEST_HEX_RE.test(digest)) {
        digests.add(digest);
      }
    }

    for (const digest of digests) {
      const audioPath = path.join(this.ttsDir, `${digest}.audio`);
      const metaPath = path.join(this.ttsDir, `${digest}.meta.json`);
      const audioStat = lstatIfExists(audioPath);
      const metaStat = lstatIfExists(metaPath);
      if (audioStat?.isSymbolicLink() || metaStat?.isSymbolicLink()) {
        continue;
      }
      let parsed: unknown = null;
      if (audioStat?.isFile() && metaStat?.isFile()) {
        try {
          parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as unknown;
        } catch {
          parsed = null;
        }
      }
      if (!audioStat?.isFile() || !isValidMetadata(parsed) || audioStat.size !== parsed.byteLength) {
        this.deleteEntryFiles(digest, audioPath, metaPath);
        continue;
      }
      this.entries.set(digest, {
        digest,
        byteLength: parsed.byteLength,
        lastAccessedAt: Math.max(parsed.lastAccessedAt, audioStat.mtimeMs),
      });
    }
  }
}

/**
 * The cache is optional: a cache root that is a link, a file, or cannot be created must not stop the app from
 * starting. Returns undefined so speech falls back to synthesising without a cache.
 */
export function openTtsAudioCache(
  options: TtsAudioCacheOptions,
  onUnavailable: (reason: string) => void,
): TtsAudioCache | undefined {
  try {
    return new TtsAudioCache(options);
  } catch (error) {
    onUnavailable(ttsCacheUnavailableReason(error));
    return undefined;
  }
}

/** Only a stable code goes to the log: file-system messages carry the profile's absolute path. */
function ttsCacheUnavailableReason(error: unknown): string {
  if (error instanceof Error && /^TTS_CACHE_[A-Z_]+$/.test(error.message)) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "unknown";
}

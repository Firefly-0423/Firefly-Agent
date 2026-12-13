// 本地模型下载与校验服务：支持断点续传、镜像回退、SHA-256 校验与原子落盘。

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectModelsDir, getUserDataModelsDir } from "./model-status";

export type LocalModelId = "bge-m3" | "bge-reranker-base";

export type LocalModelDownloadState =
  | "idle"
  | "downloading"
  | "verifying"
  | "completed"
  | "cancelled"
  | "failed";

export interface LocalModelDownloadProgress {
  modelId: LocalModelId;
  state: LocalModelDownloadState;
  downloadedBytes: number;
  totalBytes: number;
  currentFile: string | null;
  completedFiles: number;
  totalFiles: number;
  error?: string;
  updatedAt: number;
}

export interface LocalModelDownloadStartResult {
  ok: boolean;
  alreadyRunning?: boolean;
  progress: LocalModelDownloadProgress;
  error?: string;
}

export interface LocalModelDownloadCancelResult {
  ok: boolean;
  cancelled: boolean;
  progress: LocalModelDownloadProgress;
}

export interface LocalModelManifestFile {
  path: string;
  size: number;
  sha256: string;
  url: string;
  mirrors?: string[];
}

export interface LocalModelManifestEntry {
  id: LocalModelId;
  kind: "embedding" | "reranker";
  key: string;
  name: string;
  repo: string;
  revision: string;
  license: string;
  installSubPath: string;
  files: LocalModelManifestFile[];
}

export interface LocalModelsManifest {
  schemaVersion: number;
  models: Record<LocalModelId, LocalModelManifestEntry>;
}

export type FetchLike = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  body: ReadableStream<Uint8Array> | null;
}>;

export interface LocalModelDownloadServiceOptions {
  manifest?: LocalModelsManifest;
  modelsRootDir?: string;
  getModelsRootDir?: () => string;
  fetch?: FetchLike;
  maxRetriesPerSource?: number;
}

const MODEL_IDS: readonly LocalModelId[] = ["bge-m3", "bge-reranker-base"];
const DEFAULT_MAX_RETRIES_PER_SOURCE = 2;

function electronAppPath(): string | undefined {
  try {
    const { app } = require("electron") as typeof import("electron");
    return typeof app?.getAppPath === "function" ? app.getAppPath() : undefined;
  } catch {
    return undefined;
  }
}

function getManifestCandidatePaths(): string[] {
  const candidates: string[] = [];
  const add = (p: string) => {
    if (!candidates.includes(p)) candidates.push(p);
  };
  const appPath = electronAppPath();
  if (appPath) add(path.join(appPath, "vendor", "local-models-manifest.json"));
  if (process.resourcesPath) {
    add(path.join(process.resourcesPath, "vendor", "local-models-manifest.json"));
  }
  add(path.resolve(__dirname, "../../../../vendor/local-models-manifest.json"));
  add(path.join(process.cwd(), "vendor", "local-models-manifest.json"));
  return candidates;
}

export function loadLocalModelsManifest(): LocalModelsManifest {
  const candidates = getManifestCandidatePaths();
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const raw = fs.readFileSync(candidate, "utf8");
    const parsed = JSON.parse(raw) as LocalModelsManifest;
    if (!parsed || typeof parsed !== "object" || !parsed.models) {
      throw new Error(`Invalid local models manifest at ${candidate}`);
    }
    return parsed;
  }
  throw new Error(`Local models manifest not found in: ${candidates.join(", ")}`);
}

/** 校验相对路径，防止路径穿越或绝对路径注入。 */
export function assertSafeRelativePath(relPath: string, baseDir?: string): string {
  if (!relPath || typeof relPath !== "string") {
    throw new Error(`Invalid relative path: ${String(relPath)}`);
  }
  if (path.isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\") || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Absolute path is not allowed: ${relPath}`);
  }
  const segments = relPath.split(/[/\\]+/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`Path traversal segment is not allowed: ${relPath}`);
  }
  if (baseDir) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, relPath);
    const rel = path.relative(resolvedBase, resolvedTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Resolved path escapes base directory: ${relPath}`);
    }
  }
  return relPath;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

async function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed) return;
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    stream.once("close", done);
    stream.once("error", done);
    stream.destroy();
  });
}

/** Never throws: a staging dir that cannot be removed must not hide the download's own result or leave it shown as running. */
function cleanupStagingDir(stagingDir: string): void {
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch (err) {
    console.warn("[ModelDownload] Could not remove staging dir:", stagingDir, err);
    return;
  }
  const downloadsRoot = path.dirname(stagingDir);
  try {
    if (fs.existsSync(downloadsRoot) && fs.readdirSync(downloadsRoot).length === 0) {
      fs.rmdirSync(downloadsRoot);
    }
  } catch {
    // 忽略并发清理或非空目录错误
  }
}

function createAbortError(): Error {
  const err = new Error("Download cancelled");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function makeIdleProgress(modelId: LocalModelId): LocalModelDownloadProgress {
  return {
    modelId,
    state: "idle",
    downloadedBytes: 0,
    totalBytes: 0,
    currentFile: null,
    completedFiles: 0,
    totalFiles: 0,
    updatedAt: Date.now(),
  };
}

interface ActiveTask {
  abortController: AbortController;
  cancelled: boolean;
  promise: Promise<LocalModelDownloadStartResult>;
}

export class LocalModelDownloadService {
  private readonly manifestOverride?: LocalModelsManifest;
  private readonly resolveModelsRootDir: () => string;
  private readonly fetchFn: FetchLike;
  private readonly maxRetriesPerSource: number;

  private readonly progressMap = new Map<LocalModelId, LocalModelDownloadProgress>();
  private readonly activeTasks = new Map<LocalModelId, ActiveTask>();
  private readonly listeners = new Set<(progress: LocalModelDownloadProgress) => void>();

  constructor(options: LocalModelDownloadServiceOptions = {}) {
    this.manifestOverride = options.manifest;
    if (options.getModelsRootDir) {
      this.resolveModelsRootDir = options.getModelsRootDir;
    } else if (options.modelsRootDir) {
      const fixed = options.modelsRootDir;
      this.resolveModelsRootDir = () => fixed;
    } else {
      this.resolveModelsRootDir = () => getUserDataModelsDir() ?? getProjectModelsDir();
    }
    this.fetchFn = options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    this.maxRetriesPerSource = Math.max(1, options.maxRetriesPerSource ?? DEFAULT_MAX_RETRIES_PER_SOURCE);

    for (const id of MODEL_IDS) {
      this.progressMap.set(id, makeIdleProgress(id));
    }
  }

  onProgress(listener: (progress: LocalModelDownloadProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getProgress(modelId: LocalModelId): LocalModelDownloadProgress {
    return { ...(this.progressMap.get(modelId) ?? makeIdleProgress(modelId)) };
  }

  getAllProgress(): Record<LocalModelId, LocalModelDownloadProgress> {
    return {
      "bge-m3": this.getProgress("bge-m3"),
      "bge-reranker-base": this.getProgress("bge-reranker-base"),
    };
  }

  private emitProgress(progress: LocalModelDownloadProgress): void {
    const snapshot = { ...progress };
    this.progressMap.set(progress.modelId, snapshot);
    for (const listener of this.listeners) {
      try {
        listener({ ...snapshot });
      } catch {
        // 忽略单个监听器异常，避免影响下载流程
      }
    }
  }

  async startDownload(modelId: LocalModelId): Promise<LocalModelDownloadStartResult> {
    const existing = this.activeTasks.get(modelId);
    if (existing) {
      return {
        ok: true,
        alreadyRunning: true,
        progress: this.getProgress(modelId),
      };
    }

    const abortController = new AbortController();
    const task: ActiveTask = {
      abortController,
      cancelled: false,
      promise: Promise.resolve({ ok: false, progress: this.getProgress(modelId) }),
    };

    const runPromise = this.executeDownload(modelId, task).finally(() => {
      if (this.activeTasks.get(modelId) === task) {
        this.activeTasks.delete(modelId);
      }
    });
    task.promise = runPromise;
    this.activeTasks.set(modelId, task);

    return runPromise;
  }

  async cancelDownload(modelId: LocalModelId): Promise<LocalModelDownloadCancelResult> {
    const task = this.activeTasks.get(modelId);
    if (!task) {
      return {
        ok: true,
        cancelled: false,
        progress: this.getProgress(modelId),
      };
    }

    task.cancelled = true;
    task.abortController.abort();
    await task.promise.catch(() => undefined);

    return {
      ok: true,
      cancelled: true,
      progress: this.getProgress(modelId),
    };
  }

  private async executeDownload(
    modelId: LocalModelId,
    task: ActiveTask,
  ): Promise<LocalModelDownloadStartResult> {
    let stagingDir: string | null = null;
    let totalBytes = 0;
    let totalFiles = 0;
    let completedFiles = 0;
    let completedBytes = 0;
    let currentFile: string | null = null;

    const update = (
      state: LocalModelDownloadState,
      downloadedBytes: number,
      extra?: { error?: string },
    ): LocalModelDownloadProgress => {
      const progress: LocalModelDownloadProgress = {
        modelId,
        state,
        downloadedBytes,
        totalBytes,
        currentFile,
        completedFiles,
        totalFiles,
        updatedAt: Date.now(),
        ...(extra?.error ? { error: extra.error } : {}),
      };
      this.emitProgress(progress);
      return progress;
    };

    try {
      const manifest = this.manifestOverride ?? loadLocalModelsManifest();
      const entry = manifest.models?.[modelId];
      if (!entry) {
        throw new Error(`Model "${modelId}" not found in manifest`);
      }

      const modelsRoot = this.resolveModelsRootDir();
      assertSafeRelativePath(entry.installSubPath, modelsRoot);
      const targetDir = path.resolve(modelsRoot, entry.installSubPath);
      stagingDir = path.join(modelsRoot, ".downloads", modelId);

      for (const file of entry.files) {
        assertSafeRelativePath(file.path, stagingDir);
        assertSafeRelativePath(file.path, targetDir);
      }

      totalFiles = entry.files.length;
      totalBytes = entry.files.reduce((sum, f) => sum + Math.max(0, f.size), 0);

      fs.mkdirSync(stagingDir, { recursive: true });
      update("downloading", 0);

      const stagedFiles: Array<{ partPath: string; targetPath: string }> = [];

      for (const file of entry.files) {
        if (task.cancelled || task.abortController.signal.aborted) {
          throw createAbortError();
        }

        currentFile = file.path;
        const partPath = path.resolve(stagingDir, `${file.path}.part`);
        const targetPath = path.resolve(targetDir, file.path);

        await this.downloadAndVerifyFile(
          file,
          partPath,
          task,
          (fileBytes) => {
            update("downloading", completedBytes + fileBytes);
          },
          () => {
            update("verifying", completedBytes + file.size);
          },
        );

        const verifiedSize = fs.statSync(partPath).size;
        completedBytes += verifiedSize;
        completedFiles += 1;
        stagedFiles.push({ partPath, targetPath });
        update("downloading", completedBytes);
      }

      if (task.cancelled || task.abortController.signal.aborted) {
        throw createAbortError();
      }

      // 所有文件校验通过后，再原子搬迁到目标目录，确保安装目录绝不出现半成品。
      currentFile = null;
      update("verifying", completedBytes);

      for (const { partPath, targetPath } of stagedFiles) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        if (fs.existsSync(targetPath)) {
          fs.rmSync(targetPath, { force: true });
        }
        try {
          fs.renameSync(partPath, targetPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EXDEV") {
            fs.copyFileSync(partPath, targetPath);
            fs.rmSync(partPath, { force: true });
          } else {
            throw err;
          }
        }
      }

      cleanupStagingDir(stagingDir);
      const finalProgress = update("completed", totalBytes > 0 ? totalBytes : completedBytes);
      return { ok: true, progress: finalProgress };
    } catch (err) {
      if (stagingDir) {
        cleanupStagingDir(stagingDir);
      }
      currentFile = null;
      if (task.cancelled || isAbortError(err)) {
        const cancelledProgress = update("cancelled", 0);
        return { ok: false, progress: cancelledProgress, error: "Download cancelled" };
      }
      const message = err instanceof Error ? err.message : String(err);
      const failedProgress = update("failed", 0, { error: message });
      return { ok: false, progress: failedProgress, error: message };
    }
  }

  private async downloadAndVerifyFile(
    file: LocalModelManifestFile,
    partPath: string,
    task: ActiveTask,
    onBytes: (fileBytes: number) => void,
    onVerifying: () => void,
  ): Promise<void> {
    const sources = [file.url, ...(file.mirrors ?? [])];
    let lastError: Error = new Error(`Failed to download ${file.path}`);

    for (const sourceUrl of sources) {
      for (let attempt = 1; attempt <= this.maxRetriesPerSource; attempt++) {
        if (task.cancelled || task.abortController.signal.aborted) {
          throw createAbortError();
        }

        try {
          await this.downloadSingleAttempt(file, sourceUrl, partPath, task, onBytes, onVerifying);
          return;
        } catch (err) {
          if (task.cancelled || isAbortError(err)) {
            throw err;
          }
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      }
    }

    throw lastError;
  }

  private async downloadSingleAttempt(
    file: LocalModelManifestFile,
    sourceUrl: string,
    partPath: string,
    task: ActiveTask,
    onBytes: (fileBytes: number) => void,
    onVerifying: () => void,
  ): Promise<void> {
    fs.mkdirSync(path.dirname(partPath), { recursive: true });

    let existingBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;

    // 若 .part 已达到目标大小，先做一次校验，通过则直接复用。
    if (file.size > 0 && existingBytes === file.size) {
      onVerifying();
      if (await this.verifyPartFile(file, partPath)) {
        return;
      }
      fs.rmSync(partPath, { force: true });
      existingBytes = 0;
    }

    let resetOn416Retried = false;

    while (true) {
      if (task.cancelled || task.abortController.signal.aborted) {
        throw createAbortError();
      }

      const headers: Record<string, string> = {};
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
      }

      const response = await this.fetchFn(sourceUrl, {
        headers,
        signal: task.abortController.signal,
      });

      if (response.status === 416 && existingBytes > 0 && !resetOn416Retried) {
        fs.rmSync(partPath, { force: true });
        existingBytes = 0;
        resetOn416Retried = true;
        continue;
      }

      if (!response.ok || (response.status !== 200 && response.status !== 206)) {
        throw new Error(`HTTP ${response.status} from ${sourceUrl}`);
      }

      if (!response.body) {
        throw new Error(`Empty response body from ${sourceUrl}`);
      }

      const appendMode = response.status === 206 && existingBytes > 0;
      let writtenTotal = appendMode ? existingBytes : 0;
      if (appendMode) {
        onBytes(writtenTotal);
      }

      const writeStream = fs.createWriteStream(partPath, {
        flags: appendMode ? "a" : "w",
      });

      const writeStreamError = new Promise<never>((_, reject) => {
        writeStream.once("error", reject);
      });
      let onAbortListener: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        if (task.abortController.signal.aborted) {
          reject(createAbortError());
          return;
        }
        onAbortListener = () => reject(createAbortError());
        task.abortController.signal.addEventListener("abort", onAbortListener, { once: true });
      });

      const reader = response.body.getReader();
      try {
        while (true) {
          if (task.cancelled || task.abortController.signal.aborted) {
            throw createAbortError();
          }

          const readResult = await Promise.race([reader.read(), writeStreamError, abortPromise]);
          if (readResult.done) break;

          const chunk = readResult.value;
          if (chunk && chunk.byteLength > 0) {
            await Promise.race([
              new Promise<void>((resolve, reject) => {
                const canContinue = writeStream.write(chunk, (err) => {
                  if (err) reject(err);
                });
                if (canContinue) resolve();
                else writeStream.once("drain", resolve);
              }),
              writeStreamError,
              abortPromise,
            ]);
            writtenTotal += chunk.byteLength;
            onBytes(writtenTotal);
          }
        }

        await new Promise<void>((resolve, reject) => {
          writeStream.once("error", reject);
          writeStream.end(() => resolve());
        });
      } catch (err) {
        await reader.cancel().catch(() => undefined);
        await closeWriteStream(writeStream);
        throw err;
      } finally {
        if (onAbortListener) {
          task.abortController.signal.removeEventListener("abort", onAbortListener);
        }
      }

      onVerifying();
      const verified = await this.verifyPartFile(file, partPath);
      if (!verified) {
        fs.rmSync(partPath, { force: true });
        throw new Error(`Checksum or size mismatch for ${file.path}`);
      }

      return;
    }
  }

  private async verifyPartFile(file: LocalModelManifestFile, partPath: string): Promise<boolean> {
    if (!fs.existsSync(partPath)) return false;
    const stat = fs.statSync(partPath);
    if (file.size > 0 && stat.size !== file.size) {
      return false;
    }
    const actualSha256 = await computeFileSha256(partPath);
    return actualSha256 === file.sha256.toLowerCase();
  }
}

let singleton: LocalModelDownloadService | undefined;

export function getLocalModelDownloadService(): LocalModelDownloadService {
  if (!singleton) {
    singleton = new LocalModelDownloadService();
  }
  return singleton;
}

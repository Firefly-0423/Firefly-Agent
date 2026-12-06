import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  LocalModelDownloadService,
  loadLocalModelsManifest,
  type LocalModelDownloadProgress,
  type LocalModelsManifest,
} from "./model-download-service";
import { getModelInstallStatusDetail } from "./model-status";

function sha256Hex(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function listAllFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeManifest(
  baseUrl: string,
  files: Array<{ path: string; content: Buffer; sha256Override?: string; mirrors?: string[] }>,
): LocalModelsManifest {
  return {
    schemaVersion: 1,
    models: {
      "bge-m3": {
        id: "bge-m3",
        kind: "embedding",
        key: "bgem3",
        name: "BGE-M3",
        repo: "Xenova/bge-m3",
        revision: "0".repeat(40),
        license: "MIT",
        installSubPath: "Xenova/bge-m3",
        files: files.map((f) => ({
          path: f.path,
          size: f.content.byteLength,
          sha256: f.sha256Override ?? sha256Hex(f.content),
          url: `${baseUrl}/primary/${f.path}`,
          mirrors: f.mirrors,
        })),
      },
      "bge-reranker-base": {
        id: "bge-reranker-base",
        kind: "reranker",
        key: "standard",
        name: "bge-reranker-base",
        repo: "Xenova/bge-reranker-base",
        revision: "1".repeat(40),
        license: "MIT",
        installSubPath: "bge-reranker-base",
        files: [],
      },
    },
  };
}

describe("LocalModelDownloadService", () => {
  let tempRoot: string;
  let modelsRoot: string;
  let activeServers: TestServer[];

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ff-model-dl-"));
    modelsRoot = path.join(tempRoot, "models");
    fs.mkdirSync(modelsRoot, { recursive: true });
    vi.stubEnv("FIREFLY_MODELS_DIR", modelsRoot);
    activeServers = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(activeServers.map((s) => s.close()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("downloads multi-file model, verifies SHA-256, promotes atomically, and passes model-status check", async () => {
    const fileMap = new Map<string, Buffer>([
      ["tokenizer.json", Buffer.from('{"version":"1.0"}')],
      ["config.json", Buffer.from('{"model_type":"xlm-roberta"}')],
      ["sentencepiece.bpe.model", Buffer.from("fake-sentencepiece")],
      ["onnx/model_quantized.onnx", Buffer.from("fake-onnx-binary-payload-0123456789")],
    ]);

    const server = await startTestServer((req, res) => {
      const rel = (req.url ?? "").replace(/^\/primary\//, "");
      const payload = fileMap.get(rel);
      if (!payload) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.statusCode = 200;
      res.end(payload);
    });
    activeServers.push(server);

    const manifest = makeManifest(
      server.baseUrl,
      [...fileMap.entries()].map(([p, content]) => ({ path: p, content })),
    );
    const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });
    const events: LocalModelDownloadProgress[] = [];
    const unsubscribe = service.onProgress((p) => events.push(p));

    const result = await service.startDownload("bge-m3");
    unsubscribe();

    expect(result.ok).toBe(true);
    expect(result.progress.state).toBe("completed");
    expect(result.progress.completedFiles).toBe(4);
    expect(result.progress.totalFiles).toBe(4);
    expect(events.some((e) => e.state === "downloading")).toBe(true);
    expect(events.some((e) => e.state === "verifying")).toBe(true);
    expect(events[events.length - 1]?.state).toBe("completed");

    const status = getModelInstallStatusDetail("embedding", "bgem3");
    expect(status.installed).toBe(true);
    expect(status.source).toBe("project");
    expect(status.matchedAt).toBe(path.join(modelsRoot, "Xenova", "bge-m3"));

    const allFiles = listAllFilesRecursive(modelsRoot);
    expect(allFiles.some((f) => f.endsWith(".part"))).toBe(false);
    expect(fs.existsSync(path.join(modelsRoot, ".downloads"))).toBe(false);
  });

  it("rejects SHA-256 mismatch, deletes .part files, and leaves model uninstalled", async () => {
    const fileMap = new Map<string, Buffer>([
      ["tokenizer.json", Buffer.from('{"ok":true}')],
      ["config.json", Buffer.from('{"corrupted":true}')],
      ["sentencepiece.bpe.model", Buffer.from("fake-sentencepiece")],
      ["onnx/model_quantized.onnx", Buffer.from("onnx-bytes")],
    ]);

    const server = await startTestServer((req, res) => {
      const rel = (req.url ?? "").replace(/^\/primary\//, "");
      const payload = fileMap.get(rel);
      if (!payload) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(payload);
    });
    activeServers.push(server);

    const manifest = makeManifest(server.baseUrl, [
      { path: "tokenizer.json", content: fileMap.get("tokenizer.json")! },
      {
        path: "config.json",
        content: fileMap.get("config.json")!,
        sha256Override: "f".repeat(64),
      },
      { path: "onnx/model_quantized.onnx", content: fileMap.get("onnx/model_quantized.onnx")! },
    ]);

    const service = new LocalModelDownloadService({
      manifest,
      modelsRootDir: modelsRoot,
      maxRetriesPerSource: 2,
    });

    const result = await service.startDownload("bge-m3");
    expect(result.ok).toBe(false);
    expect(result.progress.state).toBe("failed");
    expect(result.error).toMatch(/Checksum|mismatch/i);

    expect(listAllFilesRecursive(modelsRoot)).toEqual([]);
    expect(fs.existsSync(path.join(modelsRoot, "Xenova", "bge-m3"))).toBe(false);
    expect(getModelInstallStatusDetail("embedding", "bgem3").installed).toBe(false);
  });

  it("cancels mid-download, removes all .part files, and leaves target uninstalled", async () => {
    let signalFirstChunk!: () => void;
    const firstChunkSent = new Promise<void>((resolve) => {
      signalFirstChunk = resolve;
    });

    const server = await startTestServer((req, res) => {
      if (req.url === "/primary/tokenizer.json") {
        res.statusCode = 200;
        res.end(Buffer.from('{"ok":true}'));
        return;
      }
      res.statusCode = 200;
      res.write(Buffer.from("partial-stream-chunk-"));
      signalFirstChunk();
      req.on("close", () => res.destroy());
    });
    activeServers.push(server);

    const tokenizer = Buffer.from('{"ok":true}');
    const bigFile = Buffer.alloc(1024 * 64, 0x41);
    const manifest = makeManifest(server.baseUrl, [
      { path: "tokenizer.json", content: tokenizer },
      { path: "onnx/model_quantized.onnx", content: bigFile },
    ]);

    const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });
    const startPromise = service.startDownload("bge-m3");
    await firstChunkSent;
    const cancelResult = await service.cancelDownload("bge-m3");
    const startResult = await startPromise;

    expect(startResult.ok).toBe(false);
    expect(startResult.progress.state).toBe("cancelled");
    expect(cancelResult.ok).toBe(true);
    expect(cancelResult.cancelled).toBe(true);
    expect(cancelResult.progress.state).toBe("cancelled");

    expect(listAllFilesRecursive(modelsRoot)).toEqual([]);
    expect(fs.existsSync(path.join(modelsRoot, "Xenova", "bge-m3"))).toBe(false);
    expect(getModelInstallStatusDetail("embedding", "bgem3").installed).toBe(false);
  });

  it("falls back to mirror when primary URL fails", async () => {
    const requests: string[] = [];
    const fileMap = new Map<string, Buffer>([
      ["tokenizer.json", Buffer.from('{"tok":1}')],
      ["config.json", Buffer.from('{"cfg":1}')],
      ["sentencepiece.bpe.model", Buffer.from("fake-sentencepiece")],
      ["onnx/model_quantized.onnx", Buffer.from("mirror-onnx-data")],
    ]);

    const server = await startTestServer((req, res) => {
      const urlPath = req.url ?? "";
      requests.push(urlPath);
      if (urlPath.startsWith("/primary/")) {
        res.statusCode = 502;
        res.end("bad gateway");
        return;
      }
      const rel = urlPath.replace(/^\/mirror\//, "");
      const payload = fileMap.get(rel);
      if (!payload) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(payload);
    });
    activeServers.push(server);

    const manifest = makeManifest(
      server.baseUrl,
      [...fileMap.entries()].map(([p, content]) => ({
        path: p,
        content,
        mirrors: [`${server.baseUrl}/mirror/${p}`],
      })),
    );

    const service = new LocalModelDownloadService({
      manifest,
      modelsRootDir: modelsRoot,
      maxRetriesPerSource: 2,
    });

    const result = await service.startDownload("bge-m3");
    expect(result.ok).toBe(true);
    expect(result.progress.state).toBe("completed");
    expect(requests.filter((u) => u === "/primary/tokenizer.json")).toHaveLength(2);
    expect(requests).toContain("/mirror/tokenizer.json");
    expect(getModelInstallStatusDetail("embedding", "bgem3").installed).toBe(true);
  });

  it("resumes existing .part file via HTTP Range 206 and passes SHA-256 verification", async () => {
    const fullOnnx = Buffer.from("0123456789abcdef-rest-of-model-payload");
    const splitAt = 16;
    const seenRangeHeaders: Array<string | undefined> = [];

    const fileMap = new Map<string, Buffer>([
      ["tokenizer.json", Buffer.from('{"tok":true}')],
      ["config.json", Buffer.from('{"cfg":true}')],
      ["sentencepiece.bpe.model", Buffer.from("fake-sentencepiece")],
      ["onnx/model_quantized.onnx", fullOnnx],
    ]);

    const server = await startTestServer((req, res) => {
      const rel = (req.url ?? "").replace(/^\/primary\//, "");
      const payload = fileMap.get(rel);
      if (!payload) {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (rel === "onnx/model_quantized.onnx") {
        seenRangeHeaders.push(req.headers.range);
        const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
        if (match) {
          const offset = Number(match[1]);
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${offset}-${payload.byteLength - 1}/${payload.byteLength}`);
          res.end(payload.subarray(offset));
          return;
        }
      }
      res.statusCode = 200;
      res.end(payload);
    });
    activeServers.push(server);

    // 预置未完成的 .part 文件
    const partFile = path.join(modelsRoot, ".downloads", "bge-m3", "onnx", "model_quantized.onnx.part");
    fs.mkdirSync(path.dirname(partFile), { recursive: true });
    fs.writeFileSync(partFile, fullOnnx.subarray(0, splitAt));

    const manifest = makeManifest(
      server.baseUrl,
      [...fileMap.entries()].map(([p, content]) => ({ path: p, content })),
    );

    const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });
    const result = await service.startDownload("bge-m3");

    expect(result.ok).toBe(true);
    expect(seenRangeHeaders).toEqual([`bytes=${splitAt}-`]);
    const finalOnnx = fs.readFileSync(path.join(modelsRoot, "Xenova", "bge-m3", "onnx", "model_quantized.onnx"));
    expect(finalOnnx).toEqual(fullOnnx);
    expect(getModelInstallStatusDetail("embedding", "bgem3").installed).toBe(true);
  });

  it("still reports failed and clears the running state when the staging dir cannot be removed", async () => {
    const server = await startTestServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    activeServers.push(server);
    // The service imports node:fs as an ESM namespace, which cannot be spied on; patch the CommonJS object and resync.
    const realRmSync = fsModule.rmSync;
    const rmSync = vi.spyOn(fsModule, "rmSync").mockImplementation((target, options) => {
      if (String(target).includes(".downloads")) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return realRmSync(target, options);
    });
    syncBuiltinESMExports();
    try {
      const manifest = makeManifest(server.baseUrl, [{ path: "tokenizer.json", content: Buffer.from("{}") }]);
      const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });
      const result = await service.startDownload("bge-m3");
      expect(result).toMatchObject({ ok: false, progress: { state: "failed" } });
      expect(result.error).toMatch(/HTTP 404/);
      expect(service.getProgress("bge-m3").state).toBe("failed");
      expect(rmSync).toHaveBeenCalledWith(expect.stringContaining(".downloads"), expect.anything());
    } finally {
      rmSync.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("cleans up staging files and leaves model uninstalled when disk write fails", async () => {
    const tokenizer = Buffer.from('{"tok":true}');
    const server = await startTestServer((req, res) => {
      if (req.url === "/primary/tokenizer.json") {
        res.statusCode = 200;
        res.end(tokenizer);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    activeServers.push(server);

    // 将 .downloads/bge-m3 预先占位为普通文件，使 mkdirSync(..., { recursive: true }) 必然失败
    fs.writeFileSync(path.join(modelsRoot, ".downloads"), "occupied-file-blocking-mkdir");

    const manifest = makeManifest(server.baseUrl, [{ path: "tokenizer.json", content: tokenizer }]);
    const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });

    const result = await service.startDownload("bge-m3");
    expect(result.ok).toBe(false);
    expect(result.progress.state).toBe("failed");
    expect(fs.existsSync(path.join(modelsRoot, "Xenova", "bge-m3"))).toBe(false);
    expect(getModelInstallStatusDetail("embedding", "bgem3").installed).toBe(false);
  });

  it("enforces single-flight per modelId so duplicate startDownload returns alreadyRunning without extra fetches", async () => {
    let fetchCount = 0;
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });

    const tokenizer = Buffer.from('{"tok":true}');
    const config = Buffer.from('{"cfg":true}');
    const onnx = Buffer.from("single-flight-onnx");
    const fileMap = new Map<string, Buffer>([
      ["tokenizer.json", tokenizer],
      ["config.json", config],
      ["onnx/model_quantized.onnx", onnx],
    ]);

    const server = await startTestServer(async (req, res) => {
      fetchCount += 1;
      await responseGate;
      const rel = (req.url ?? "").replace(/^\/primary\//, "");
      const payload = fileMap.get(rel);
      res.statusCode = payload ? 200 : 404;
      res.end(payload ?? "");
    });
    activeServers.push(server);

    const manifest = makeManifest(
      server.baseUrl,
      [...fileMap.entries()].map(([p, content]) => ({ path: p, content })),
    );

    const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });

    const firstPromise = service.startDownload("bge-m3");
    const duplicateResult = await service.startDownload("bge-m3");

    expect(duplicateResult.ok).toBe(true);
    expect(duplicateResult.alreadyRunning).toBe(true);
    expect(["downloading", "verifying"]).toContain(duplicateResult.progress.state);

    releaseResponse();
    const firstResult = await firstPromise;

    expect(firstResult.ok).toBe(true);
    expect(firstResult.alreadyRunning).toBeUndefined();
    expect(fetchCount).toBe(3);
  });

  it.each(["../escape.bin", "/abs/path.bin", "C:\\win\\path.bin", "onnx/../../escape.bin"])(
    "rejects unsafe relative path %s without writing outside modelsRoot",
    async (badRelPath) => {
      const manifest = makeManifest("http://127.0.0.1:1", [
        { path: badRelPath, content: Buffer.from("x") },
      ]);
      const service = new LocalModelDownloadService({ manifest, modelsRootDir: modelsRoot });
      const result = await service.startDownload("bge-m3");

      expect(result.ok).toBe(false);
      expect(result.progress.state).toBe("failed");
      expect(result.error).toMatch(/path|Absolute|traversal/i);
      expect(listAllFilesRecursive(modelsRoot)).toEqual([]);
    },
  );

  it("downloads every file the local loaders verify, with the same revision and SHA-256", async () => {
    const { BGE_M3_PINNED_FILES } = await import("./embedding");
    const { PINNED_RERANKER_FILES } = await import("./reranker");
    const manifest = loadLocalModelsManifest();
    const hashes = (id: "bge-m3" | "bge-reranker-base") => Object.fromEntries(manifest.models[id].files.map((file) => [file.path, file.sha256]));
    expect(hashes("bge-m3")).toEqual(Object.fromEntries(BGE_M3_PINNED_FILES));
    expect(hashes("bge-reranker-base")).toEqual(PINNED_RERANKER_FILES);
  });

  it("loads the pinned vendor/local-models-manifest.json with both models", () => {
    const manifest = loadLocalModelsManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.models["bge-m3"].installSubPath).toBe("Xenova/bge-m3");
    expect(manifest.models["bge-reranker-base"].installSubPath).toBe("bge-reranker-base");
    for (const model of [manifest.models["bge-m3"], manifest.models["bge-reranker-base"]]) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(model.files.length).toBeGreaterThanOrEqual(3);
      for (const file of model.files) {
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(file.size).toBeGreaterThan(0);
      }
    }
  });
});

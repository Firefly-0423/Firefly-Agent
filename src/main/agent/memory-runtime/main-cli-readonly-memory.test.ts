import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import type { ChatSession } from "../../../shared/chat-types";
import type { ModelSettings } from "../../model/config/model-settings";
import { getAdapterForConfig } from "../../model/providers";
import { vendorConfigFromSettings } from "../../model/providers/vendor-config";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import { createStorageContext } from "../../base/storage/storage-context";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink } from "../loop/transcript-sink";
import {
  CLI_READONLY_MEMORY_NOTICE,
  CLI_SHARED_MEMORY_ACTOR,
  CLI_SHARED_MEMORY_SCOPE,
  CLI_USER_SOURCE_PROVIDER,
  createMainCliReadonlyMemory,
} from "./main-cli-readonly-memory";
import { MemoryClient } from "../../memory/core/worker-client";
import { openPayload, sealPayload } from "../../memory/core/payload-codec";
import type { ProductionMemoryBackend } from "../../memory/context/production-memory-backend";
import { createMainSourceRegistry } from "../../memory/sources/source-registry";
import { createMainActorAuthority } from "../../memory/core/main-actor-authority";
import { createMainPolicy } from "../../memory/policy/main-policy";
import { createMainSourceProvider } from "../../memory/core/main-source-provider";

const workerBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-cli-f1b-worker-"));
const workerPath = path.join(workerBuildDir, "worker.cjs");
const wrappingKey = randomBytes(32);
const tempDirs: string[] = [];

beforeAll(async () => {
  await build({
    entryPoints: ["src/main/memory/database/worker.ts"],
    outfile: workerPath,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
  });
});

afterAll(() => {
  wrappingKey.fill(0);
  fs.rmSync(workerBuildDir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSettings(baseUrl: string): ModelSettings {
  return {
    provider: "openai",
    apiKey: "test-key",
    baseUrl,
    model: "gpt-test",
    defaultModelProfileId: "profile-test",
    modelProfiles: [
      {
        id: "profile-test",
        name: "Test Model",
        provider: "openai",
        apiKey: "test-key",
        baseUrl,
        model: "gpt-4o",
        contextWindowTokens: 128000,
      },
    ],
  } as unknown as ModelSettings;
}

describe("createMainCliReadonlyMemory (F1 option B: read-only recall, zero writes)", () => {
  it("recalls authorized F1 facts into CLI context, blocks all F1 policy writes, and attaches the no-write notice", async () => {
    const root = makeTempDir("ff-cli-f1b-");
    const isolation = path.join(root, "isolated");
    const syntheticProd = path.join(root, "synthetic-prod");
    fs.mkdirSync(isolation, { recursive: true });
    fs.mkdirSync(syntheticProd, { recursive: true });
    const storageContext = createStorageContext(
      resolveRuntimeProfile({
        argv: ["--firefly-profile=test", `--firefly-isolation-root=${isolation}`],
        env: {},
        isPackaged: false,
        productionAppData: syntheticProd,
      }),
    );
    for (const dir of [storageContext.dataRoot, storageContext.logsRoot, storageContext.sessionRoot, ...Object.values(storageContext.memory)]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const wrapBinding = { recordType: "synthetic-wrap", id: "cli-f1b-test", schemaVersion: 1, keyVersion: 1 };

    const client = await MemoryClient.open({
      storage: storageContext,
      keyProtection: {
        protect: async (bytes) => sealPayload(wrappingKey, wrapBinding, bytes),
        unprotect: async (bytes) => openPayload(wrappingKey, wrapBinding, bytes),
      },
      workerFactory: (data) => new Worker(workerPath, { workerData: data, execArgv: [] }),
    });

    let clientClosed = false;
    const closeClientOnce = async () => {
      if (clientClosed) return;
      clientClosed = true;
      await client.close().catch(() => undefined);
    };

    const capturedBodies: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        capturedBodies.push(body);
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "你好，开拓者！" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;

    try {
    // 1. 预置一条由桌面版合法写入的 F1 长期记忆（称呼偏好）
    const desktopSeedText = "请叫我开拓者";
    const seedAuthority = createMainActorAuthority({
      resolveActor: () => CLI_SHARED_MEMORY_ACTOR,
    });
    const seedRegistry = createMainSourceRegistry(client, { coordinate: seedAuthority.coordinate });
    const seedAccess = seedRegistry.authority.access(CLI_SHARED_MEMORY_SCOPE);
    const seedProvider = createMainSourceProvider({
      providerId: "desktop-chat-user-v1",
      authorize: () => true,
      withLease: async (identity, op) =>
        op(async () => ({
          ...identity,
          text: desktopSeedText,
          role: "user",
          trust: "direct-user-event",
          state: "live",
          contentRevision: 1,
          generation: "gen-seed-1",
          occurredAt: 1700000000000,
          timeZone: "Asia/Shanghai",
        })),
    });
    const seedActor = seedAuthority.bindActor(
      seedAccess,
      seedProvider,
      { providerId: "desktop-chat-user-v1", sessionId: "desktop-sess-1", messageId: "u-seed-1" },
      { sessionMode: "persistent" },
    );
    const seedRef = await seedRegistry.capture(
      seedAccess,
      seedProvider,
      { providerId: "desktop-chat-user-v1", sessionId: "desktop-sess-1", messageId: "u-seed-1" },
    );
    const seedPolicy = createMainPolicy({
      registry: seedRegistry,
      transport: client,
      actorAuthority: seedAuthority,
      resolveActor: () => CLI_SHARED_MEMORY_ACTOR,
    });
    const integrated = await seedPolicy.integrate(seedActor, seedRef);
    expect(integrated.items.some((item) => item.status === "active")).toBe(true);

    // 2. 包装 transport，记录所有对 policyCommand 的调用，断言 CLI 运行期间零写入
    const policyCalls: Array<{ kind: string }> = [];
    const wrappedBackend: ProductionMemoryBackend = {
      transport: {
        sourceCommand: (req) => client.sourceCommand(req),
        policyCommand: (req) => {
          policyCalls.push({ kind: req.kind });
          return client.policyCommand(req);
        },
        recallCommand: (req) => client.recallCommand(req),
        historyCommand: (req) => client.historyCommand(req),
        contextCommand: (req) => client.contextCommand(req),
      },
      endpointFactory: { open: async () => { throw new Error("NOT_USED"); } } as never,
      close: closeClientOnce,
    };

    const transcriptStore = new ConversationTranscriptStore(storageContext.dataRoot);
    const sessions = new Map<string, ChatSession>();
    sessions.set("desktop-sess-1", {
      id: "desktop-sess-1",
      title: "桌面预置",
      mode: "chat",
      modelProfileId: "profile-test",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [{ id: "u-seed-1", role: "user", content: desktopSeedText, timestamp: 1700000000000 }],
    });
    const session: ChatSession = {
      id: "cli-sess-1",
      title: "CLI 测试",
      mode: "chat",
      modelProfileId: "profile-test",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    sessions.set(session.id, session);

    let lockOwned = true;
    const cliMemory = createMainCliReadonlyMemory({
      isPrimaryLockOwned: () => lockOwned,
      getSession: (id) => sessions.get(id),
      getSessionKind: (id) => {
        const s = sessions.get(id);
        return s ? { mode: s.mode, temporary: Boolean(s.temporary) } : null;
      },
      listSessionIds: () => [...sessions.keys()],
      store: transcriptStore,
      settings: () => createSettings(baseUrl),
      openBackend: async () => wrappedBackend,
    });

    try {
      // 3. 绑定 CLI 会话并发起一条原本在桌面会直接写入 F1 的偏好句（“我默认用 bash”），验证 F1-B 物理零写入且召回已有“开拓者”
      const sessionGrant = cliMemory.bindSession("cli-sess-1");
      const userTurnId = "cli-u-1";
      const assistantTurnId = "cli-a-1";
      const userText = "我默认用 bash";

      const ticket = cliMemory.prepareCliUserMessage(sessionGrant, "cli-sess-1", userTurnId);
      session.messages.push({ id: userTurnId, role: "user", content: userText, timestamp: Date.now() });
      await transcriptStore.append("cli-sess-1", {
        id: `user:${userTurnId}:r1`,
        kind: "user",
        turnId: userTurnId,
        revision: 1,
        at: Date.now(),
        payload: { text: userText },
      });
      cliMemory.finishCliUserMessage(ticket);

      const releaseRun = cliMemory.admitRun(sessionGrant, "cli-sess-1");
      const sink = createTranscriptSink({
        store: transcriptStore,
        conversationId: "cli-sess-1",
        runId: "cli-run-1",
        assistantTurnId,
      });

      const memRun = await cliMemory.openRun({
        conversationId: "cli-sess-1",
        runId: "cli-run-1",
        transcriptSink: sink,
        messages: [{ role: "user", content: userText }],
        soulSystemBaseContent: "你是流萤。",
        toolSystemContent: "",
        timeoutMs: 30_000,
        settings: { provider: "openai", apiKey: "test-key", baseUrl, model: "gpt-4o", contextWindowTokens: 128000 },
      });

      const vendorConfig = vendorConfigFromSettings(createSettings(baseUrl).modelProfiles![0]);
      const deltas: string[] = [];
      const response = await memRun.call({
        request: {
          model: vendorConfig.model,
          messages: [
            { role: "system", content: "你是流萤。" },
            { role: "user", content: userText },
          ],
          stream: true,
        },
        config: vendorConfig,
        adapter: getAdapterForConfig(vendorConfig),
        timeoutMs: 15_000,
        onDelta: (delta) => { if (typeof delta === "string") deltas.push(delta); },
      });

      expect(response.content ?? response.text ?? deltas.join("")).toContain("你好，开拓者！");
      expect(capturedBodies).toHaveLength(1);
      const wireBody = capturedBodies[0];

      // 断言 1：已授权的 F1 记忆（“开拓者”）被真实召回进发往模型的 HTTP wire body
      expect(wireBody).toContain("开拓者");
      // 断言 2：明确注入只读边界提醒，防止模型声称记住了新内容
      expect(wireBody).toContain(CLI_READONLY_MEMORY_NOTICE);
      // 断言 3：policyCommand 仅发生了只读 audit，零 event / integrate / natural 写入！
      const writeOps = policyCalls.filter((c) => c.kind !== "audit");
      expect(writeOps).toEqual([]);
      // 断言 4：使用的是共享本地用户源命名空间 + 独立 CLI 会话权威（不伪造桌面窗口）
      expect(CLI_USER_SOURCE_PROVIDER).toBe("desktop-chat-user-v1");

      await memRun.close();
      releaseRun();

      // 4. 丢锁后再次 openRun 必须 fail-closed 拒绝
      lockOwned = false;
      await expect(
        cliMemory.openRun({
          conversationId: "cli-sess-1",
          runId: "cli-run-2",
          transcriptSink: sink,
          messages: [{ role: "user", content: "hi" }],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 30_000,
          settings: { provider: "openai", apiKey: "test-key", baseUrl, model: "gpt-4o", contextWindowTokens: 128000 },
        }),
      ).rejects.toThrow("MEMORY_CLI_SESSION_DENIED");
    } finally {
      await cliMemory.close();
    }
    } finally {
      await closeClientOnce();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

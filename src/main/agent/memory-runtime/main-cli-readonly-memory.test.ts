import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { initializeStorageContext, type StorageContext } from "../../base/storage/storage-context";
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
const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ff-cli-f1b-storage-"));
const wrappingKey = randomBytes(32);
let storageContext: StorageContext;

beforeAll(async () => {
  await build({
    entryPoints: ["src/main/memory/database/worker.ts"],
    outfile: workerPath,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    packages: "external",
  });
  const isolation = path.join(storageRoot, "isolated");
  const syntheticProd = path.join(storageRoot, "synthetic-prod");
  fs.mkdirSync(isolation, { recursive: true });
  fs.mkdirSync(syntheticProd, { recursive: true });
  storageContext = initializeStorageContext(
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
});

afterAll(() => {
  wrappingKey.fill(0);
  fs.rmSync(workerBuildDir, { recursive: true, force: true });
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

function createSettings(baseUrl: string): ModelSettings {
  return {
    provider: "openai",
    apiKey: "test-key",
    baseUrl,
    model: "gpt-4o",
    defaultModelProfileId: "profile-test",
    modelProfiles: [
      {
        id: "profile-test",
        displayName: "Test Model",
        provider: "openai",
        apiKey: "test-key",
        baseUrl,
        model: "gpt-4o",
        contextWindowTokens: 128000,
      },
      {
        id: "profile-alt",
        displayName: "Alt Reasoning Model",
        provider: "ChatGPT",
        apiKey: "test-key-alt",
        baseUrl,
        model: "gpt-5",
        explicitTransport: "openai",
        contextWindowTokens: 128000,
      },
      {
        id: "profile-deepseek",
        displayName: "DeepSeek V4",
        provider: "DeepSeek（深度求索）",
        apiKey: "test-key-ds",
        baseUrl,
        model: "deepseek-v4",
        explicitTransport: "openai",
        reasoning: { mode: "on", effort: "high" },
        contextWindowTokens: 128000,
      },
    ],
  } as unknown as ModelSettings;
}

async function openFreshMemoryClient(tag: string) {
  for (const dir of Object.values(storageContext.memory)) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  const wrapBinding = { recordType: "synthetic-wrap", id: tag, schemaVersion: 1, keyVersion: 1 };
  const client = await MemoryClient.open({
    storage: storageContext,
    keyProtection: {
      protect: async (bytes) => sealPayload(wrappingKey, wrapBinding, bytes),
      unprotect: async (bytes) => openPayload(wrappingKey, wrapBinding, bytes),
    },
    workerFactory: (data) =>
      new Worker(workerPath, {
        workerData: data,
        execArgv: [],
        env: { ...process.env, NODE_PATH: path.resolve("node_modules") },
      }),
  });
  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    await client.close().catch(() => undefined);
  };
  return { client, closeOnce };
}

describe("createMainCliReadonlyMemory (F1-B + F2 history + P1-3/P1-4)", () => {
  it("recalls authorized F1 facts into CLI context, blocks all F1 policy writes, and attaches the no-write notice", async () => {
    const { client, closeOnce } = await openFreshMemoryClient("cli-f1b-test");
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    try {
      const desktopSeedText = "请叫我开拓者";
      const seedAuthority = createMainActorAuthority({ resolveActor: () => CLI_SHARED_MEMORY_ACTOR });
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
        close: closeOnce,
      };

      const transcriptStore = new ConversationTranscriptStore(storageContext.dataRoot);
      const sqliteOwner = transcriptStore.startSqliteOwner({
        legacyDataRoot: storageContext.dataRoot,
        assertPrimary: () => true,
      });
      const sessions = new Map<string, ChatSession>();
      sessions.set("desktop-sess-1", {
        id: "desktop-sess-1",
        title: "桌面预置",
        mode: "chat",
        modelProfileId: "profile-test",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [{ id: "u-seed-1", role: "user", content: desktopSeedText, at: 1700000000000 }],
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
        const sessionGrant = cliMemory.bindSession("cli-sess-1");
        cliMemory.noteFreshSession("cli-sess-1", "chat");
        await cliMemory.ensureSessionObserved("cli-sess-1");
        const userTurnId = "cli-u-1";
        const assistantTurnId = "cli-a-1";
        const userText = "我默认用 bash";

        const ticket = cliMemory.prepareCliUserMessage(sessionGrant, "cli-sess-1", userTurnId, userText);
        session.messages.push({ id: userTurnId, role: "user", content: userText, at: Date.now() });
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

        expect(wireBody).toContain("开拓者");
        expect(wireBody).toContain(CLI_READONLY_MEMORY_NOTICE);
        // 仅允许只读 audit / generation 查询，零写入命令
        const writeOps = policyCalls.filter((c) => c.kind !== "audit" && c.kind !== "generation");
        expect(writeOps).toEqual([]);
        expect(CLI_USER_SOURCE_PROVIDER).toBe("desktop-chat-user-v1");

        await memRun.close();
        releaseRun();

        // 丢锁后 fail-closed 拒绝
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
        sqliteOwner.close();
      }
    } finally {
      await closeOnce();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports temporary modelProfileId + reasoning override (P1-3), DeepSeek thinking continuation (P1-4), and cross-session F2 history retrieval (P1-5)", async () => {
    const { client, closeOnce } = await openFreshMemoryClient("cli-p1-345-test");
    const capturedPayloads: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
        capturedPayloads.push(parsed);
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        const model = String(parsed.model ?? "");
        if (model === "deepseek-v4") {
          res.write(`data: ${JSON.stringify({ id: "ds-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "DS_CHAIN_THOUGHT_OK" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "ds-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "DeepSeek 思考回复完成。" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "ds-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ id: "cmpl-alt", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "收到，青铜阀门已核对。" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "cmpl-alt", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const baseSettings = createSettings(baseUrl);

    try {
      const wrappedBackend: ProductionMemoryBackend = {
        transport: {
          sourceCommand: (req) => client.sourceCommand(req),
          policyCommand: (req) => client.policyCommand(req),
          recallCommand: (req) => client.recallCommand(req),
          historyCommand: (req) => client.historyCommand(req),
          contextCommand: (req) => client.contextCommand(req),
        },
        endpointFactory: { open: async () => { throw new Error("NOT_USED"); } } as never,
        close: closeOnce,
      };

      const transcriptStore = new ConversationTranscriptStore(storageContext.dataRoot);
      const sqliteOwner = transcriptStore.startSqliteOwner({
        legacyDataRoot: storageContext.dataRoot,
        assertPrimary: () => true,
      });
      const sessions = new Map<string, ChatSession>();
      const sessionA: ChatSession = {
        id: "cli-hist-a",
        title: "曲率引擎维修",
        mode: "chat",
        modelProfileId: "profile-test",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      const sessionB: ChatSession = {
        id: "cli-hist-b",
        title: "跨会话查询",
        mode: "chat",
        modelProfileId: "profile-test",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      const sessionDs: ChatSession = {
        id: "cli-ds-cont",
        title: "DeepSeek 续聊",
        mode: "chat",
        modelProfileId: "profile-deepseek",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      sessions.set(sessionA.id, sessionA);
      sessions.set(sessionB.id, sessionB);
      sessions.set(sessionDs.id, sessionDs);

      const cliMemory = createMainCliReadonlyMemory({
        isPrimaryLockOwned: () => true,
        getSession: (id) => sessions.get(id),
        getSessionKind: (id) => {
          const s = sessions.get(id);
          return s ? { mode: s.mode, temporary: Boolean(s.temporary) } : null;
        },
        listSessionIds: () => [...sessions.keys()],
        store: transcriptStore,
        settings: () => baseSettings,
        openBackend: async () => wrappedBackend,
      });

      try {
        // --- P1-3 + P1-5 准备：在 Session A 临时切换到 profile-alt + reasoning_effort=high，并落盘受 F2 归属证明保护的对话 ---
        const grantA = cliMemory.bindSession(sessionA.id);
        cliMemory.noteFreshSession(sessionA.id, "chat");
        await cliMemory.ensureSessionObserved(sessionA.id);
        const uA = "u-hist-a1";
        const aA = "a-hist-a1";
        const textA = "去年我们在星穹列车修好了曲率引擎的青铜阀门。";
        const ticketA = cliMemory.prepareCliUserMessage(grantA, sessionA.id, uA, textA);
        sessionA.messages.push({ id: uA, role: "user", content: textA, at: Date.now() });
        await transcriptStore.append(sessionA.id, {
          id: `user:v1:${uA}:r1`,
          kind: "user",
          turnId: uA,
          revision: 1,
          at: Date.now(),
          payload: { text: textA },
        });
        cliMemory.finishCliUserMessage(ticketA);

        const releaseA = cliMemory.admitRun(grantA, sessionA.id, {
          modelProfileId: "profile-alt",
          reasoning: { mode: "on", effort: "high" },
        });
        const sinkA = createTranscriptSink({ store: transcriptStore, conversationId: sessionA.id, runId: "run-a1", assistantTurnId: aA });
        const altProfile = baseSettings.modelProfiles![1];
        const altVendor = vendorConfigFromSettings({ ...altProfile, reasoning: { mode: "on", effort: "high" } });
        const memRunA = await cliMemory.openRun({
          conversationId: sessionA.id,
          runId: "run-a1",
          transcriptSink: sinkA,
          messages: [{ role: "user", content: textA }],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 30_000,
          settings: { ...altVendor, profileId: "profile-alt", contextWindowTokens: 128000 },
        });
        const boundSinkA = memRunA.bindSink(sinkA);
        const respA = await memRunA.call({
          request: {
            model: altVendor.model,
            messages: [
              { role: "system", content: "你是流萤。" },
              { role: "user", content: textA },
            ],
            stream: true,
          },
          config: altVendor,
          adapter: getAdapterForConfig(altVendor),
          timeoutMs: 15_000,
        });
        await boundSinkA.appendAssistant({ message: respA.assistantMessage });
        await boundSinkA.checkpoint();
        await memRunA.close();
        releaseA();

        // P1-3 断言：发往模型的请求使用了临时切换的 gpt-5 与 reasoning_effort=high，且未改写原设置
        expect(capturedPayloads[0]?.model).toBe("gpt-5");
        expect(capturedPayloads[0]?.reasoning_effort).toBe("high");
        expect(baseSettings.modelProfiles![1].reasoning).toBeUndefined();

        // --- P1-5 断言：在全新的 Session B 查询曲率引擎零件，F2 历史检索应召回 Session A 的“青铜阀门” ---
        const grantB = cliMemory.bindSession(sessionB.id);
        cliMemory.noteFreshSession(sessionB.id, "chat");
        await cliMemory.ensureSessionObserved(sessionB.id);
        const uB = "u-hist-b1";
        const aB = "a-hist-b1";
        const textB = "还记得上次修曲率引擎的时候换了什么青铜阀门吗？";
        const ticketB = cliMemory.prepareCliUserMessage(grantB, sessionB.id, uB, textB);
        sessionB.messages.push({ id: uB, role: "user", content: textB, at: Date.now() });
        await transcriptStore.append(sessionB.id, {
          id: `user:v1:${uB}:r1`,
          kind: "user",
          turnId: uB,
          revision: 1,
          at: Date.now(),
          payload: { text: textB },
        });
        cliMemory.finishCliUserMessage(ticketB);

        const releaseB = cliMemory.admitRun(grantB, sessionB.id);
        const sinkB = createTranscriptSink({ store: transcriptStore, conversationId: sessionB.id, runId: "run-b1", assistantTurnId: aB });
        const defVendor = vendorConfigFromSettings(baseSettings.modelProfiles![0]);
        const memRunB = await cliMemory.openRun({
          conversationId: sessionB.id,
          runId: "run-b1",
          transcriptSink: sinkB,
          messages: [{ role: "user", content: textB }],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 30_000,
          settings: { ...defVendor, profileId: "profile-test", contextWindowTokens: 128000 },
        });
        await memRunB.call({
          request: {
            model: defVendor.model,
            messages: [
              { role: "system", content: "你是流萤。" },
              { role: "user", content: textB },
            ],
            stream: true,
          },
          config: defVendor,
          adapter: getAdapterForConfig(defVendor),
          timeoutMs: 15_000,
        });
        await memRunB.close();
        releaseB();

        const wireB = JSON.stringify(capturedPayloads[1]);
        expect(wireB).toContain("星穹列车修好了曲率引擎的青铜阀门");

        // --- P1-4 断言：DeepSeek 思考模式 + tools 两轮续聊（带原生 reasoning_content 签名回传，绝不报 CONTINUATION_UNAVAILABLE） ---
        const dsVendor = vendorConfigFromSettings(baseSettings.modelProfiles![2]);
        const dsAdapter = getAdapterForConfig(dsVendor);
        const dummyTool = {
          name: "ping_tool",
          description: "ping",
          parameters: { type: "object", properties: {} },
        };
        const grantDs = cliMemory.bindSession(sessionDs.id);
        cliMemory.noteFreshSession(sessionDs.id, "chat");
        await cliMemory.ensureSessionObserved(sessionDs.id);

        // Turn 1
        const uDs1 = "u-ds-1";
        const aDs1 = "a-ds-1";
        const tDs1 = cliMemory.prepareCliUserMessage(grantDs, sessionDs.id, uDs1, "第一轮思考问题");
        sessionDs.messages.push({ id: uDs1, role: "user", content: "第一轮思考问题", at: Date.now() });
        await transcriptStore.append(sessionDs.id, {
          id: `user:v1:${uDs1}:r1`,
          kind: "user",
          turnId: uDs1,
          revision: 1,
          at: Date.now(),
          payload: { text: "第一轮思考问题" },
        });
        cliMemory.finishCliUserMessage(tDs1);
        const relDs1 = cliMemory.admitRun(grantDs, sessionDs.id);
        const sinkDs1 = createTranscriptSink({ store: transcriptStore, conversationId: sessionDs.id, runId: "run-ds-1", assistantTurnId: aDs1 });
        const runDs1 = await cliMemory.openRun({
          conversationId: sessionDs.id,
          runId: "run-ds-1",
          transcriptSink: sinkDs1,
          messages: [{ role: "user", content: "第一轮思考问题" }],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 30_000,
          settings: { ...dsVendor, profileId: "profile-deepseek", contextWindowTokens: 128000 },
        });
        const boundSinkDs1 = runDs1.bindSink(sinkDs1);
        const respDs1 = await runDs1.call({
          request: {
            model: dsVendor.model,
            messages: [
              { role: "system", content: "你是流萤。" },
              { role: "user", content: "第一轮思考问题" },
            ],
            tools: [dummyTool],
            stream: true,
          },
          config: dsVendor,
          adapter: dsAdapter,
          timeoutMs: 15_000,
        });
        await boundSinkDs1.appendAssistant({ message: respDs1.assistantMessage });
        await boundSinkDs1.checkpoint();
        await runDs1.close();
        relDs1();

        // Turn 2：带 tools 继续聊，DeepSeek 适配器会校验第 1 轮 assistant 消息的 nativeContinuationAuthorized 与 reasoning_content
        const uDs2 = "u-ds-2";
        const aDs2 = "a-ds-2";
        const tDs2 = cliMemory.prepareCliUserMessage(grantDs, sessionDs.id, uDs2, "继续展开讲第二轮");
        sessionDs.messages.push({ id: uDs2, role: "user", content: "继续展开讲第二轮", at: Date.now() });
        await transcriptStore.append(sessionDs.id, {
          id: `user:v1:${uDs2}:r1`,
          kind: "user",
          turnId: uDs2,
          revision: 1,
          at: Date.now(),
          payload: { text: "继续展开讲第二轮" },
        });
        cliMemory.finishCliUserMessage(tDs2);
        const relDs2 = cliMemory.admitRun(grantDs, sessionDs.id);
        const sinkDs2 = createTranscriptSink({ store: transcriptStore, conversationId: sessionDs.id, runId: "run-ds-2", assistantTurnId: aDs2 });
        const runDs2 = await cliMemory.openRun({
          conversationId: sessionDs.id,
          runId: "run-ds-2",
          transcriptSink: sinkDs2,
          messages: [
            { role: "user", content: "第一轮思考问题" },
            { role: "assistant", content: "DeepSeek 思考回复完成。" },
            { role: "user", content: "继续展开讲第二轮" },
          ],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 30_000,
          settings: { ...dsVendor, profileId: "profile-deepseek", contextWindowTokens: 128000 },
        });
        await runDs2.call({
          request: {
            model: dsVendor.model,
            messages: [
              { role: "system", content: "你是流萤。" },
              { role: "user", content: "第一轮思考问题" },
              { role: "assistant", content: "DeepSeek 思考回复完成。" },
              { role: "user", content: "继续展开讲第二轮" },
            ],
            tools: [dummyTool],
            stream: true,
          },
          config: dsVendor,
          adapter: dsAdapter,
          timeoutMs: 15_000,
        });
        await runDs2.close();
        relDs2();

        const dsTurn2Payload = capturedPayloads[3] as { messages?: Array<{ role: string; reasoning_content?: string }> };
        const dsAssistantMsg = dsTurn2Payload.messages?.find((m) => m.role === "assistant");
        expect(dsAssistantMsg?.reasoning_content).toBe("DS_CHAIN_THOUGHT_OK");
      } finally {
        await cliMemory.close();
        sqliteOwner.close();
      }
    } finally {
      await closeOnce();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps in-flight session A valid when session B starts mid-request after A hit B's F2 history, and refreshes B after A completes", async () => {
    let holdNextA = false;
    let releaseA: (() => void) | undefined;
    let onAInFlight: (() => void) | undefined;
    const wireRequests: Array<{ effort: string; body: string }> = [];

    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk.toString("utf8"); });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as { reasoning_effort?: string; messages?: unknown };
        const effort = String(parsed.reasoning_effort ?? "default");
        const reply = (text: string) => {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        };
        wireRequests.push({ effort, body: raw });
        if (holdNextA) {
          holdNextA = false;
          releaseA = () => reply("reply-A-staggered");
          onAInFlight?.();
          return;
        }
        reply(`reply-${effort}`);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const { client, closeOnce } = await openFreshMemoryClient("stag");
    const backend: ProductionMemoryBackend = {
      transport: client,
      endpointFactory: async () => { throw new Error("MEMORY_HISTORY_NATIVE_UNAVAILABLE"); },
      close: closeOnce,
    };

    const transcriptStore = new ConversationTranscriptStore(storageContext.dataRoot);
    const sqliteOwner = transcriptStore.startSqliteOwner({ legacyDataRoot: storageContext.dataRoot, assertPrimary: () => true });
    const sessions = new Map<string, ChatSession>();
    const sessA: ChatSession = { id: "stag-a", title: "A", mode: "chat", modelProfileId: "profile-alt", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    const sessB: ChatSession = { id: "stag-b", title: "B", mode: "chat", modelProfileId: "profile-alt", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    sessions.set(sessA.id, sessA);
    sessions.set(sessB.id, sessB);

    const cliMemory = createMainCliReadonlyMemory({
      isPrimaryLockOwned: () => true,
      getSession: (id) => sessions.get(id),
      getSessionKind: (id) => {
        const s = sessions.get(id);
        return s ? { mode: s.mode, temporary: Boolean(s.temporary) } : null;
      },
      listSessionIds: () => [...sessions.keys()],
      store: transcriptStore,
      settings: () => createSettings(baseUrl),
      openBackend: async () => backend,
    });

    const baseVendor = vendorConfigFromSettings(createSettings(baseUrl).modelProfiles![1]);
    const runTurn = async (
      sess: ChatSession,
      grant: object,
      runId: string,
      text: string,
      effort?: "low" | "high",
      onReadyToWait?: () => Promise<void>,
    ) => {
      const uId = `${runId}-u`;
      const aId = `${runId}-a`;
      const ticket = cliMemory.prepareCliUserMessage(grant, sess.id, uId, text);
      sess.messages.push({ id: uId, role: "user", content: text, at: Date.now() });
      await transcriptStore.append(sess.id, { id: `user:v1:${uId}:r1`, kind: "user", turnId: uId, revision: 1, at: Date.now(), payload: { text } });
      cliMemory.finishCliUserMessage(ticket);
      const release = cliMemory.admitRun(grant, sess.id, effort ? { reasoning: { mode: "on", effort } } : undefined);
      const sink = createTranscriptSink({ store: transcriptStore, conversationId: sess.id, runId, assistantTurnId: aId });
      const run = await cliMemory.openRun({
        conversationId: sess.id,
        runId,
        transcriptSink: sink,
        messages: sess.messages.map((m) => ({ role: m.role === "model" ? "assistant" : "user", content: m.content })),
        soulSystemBaseContent: "你是流萤。",
        toolSystemContent: "",
        timeoutMs: 30_000,
        settings: { ...baseVendor, profileId: "profile-alt", ...(effort ? { reasoning: { mode: "on", effort } } : {}), contextWindowTokens: 128000 },
      });
      const boundSink = run.bindSink(sink);
      const cfg = effort ? { ...baseVendor, reasoning: { mode: "on" as const, effort } } : baseVendor;
      try {
        const callPromise = run.call({
          request: { model: cfg.model, messages: [{ role: "system", content: "你是流萤。" }, { role: "user", content: text }], stream: true },
          config: cfg,
          adapter: getAdapterForConfig(cfg),
          timeoutMs: 15_000,
        });
        if (onReadyToWait) await onReadyToWait();
        const resp = await callPromise;
        await boundSink.appendAssistant({ message: resp.assistantMessage });
        await boundSink.checkpoint();
        sess.messages.push({ id: aId, role: "model", content: resp.text, at: Date.now() });
        return resp;
      } finally {
        await run.close();
        release();
      }
    };

    try {
      const grantA = cliMemory.bindSession(sessA.id);
      const grantB = cliMemory.bindSession(sessB.id);
      cliMemory.noteFreshSession(sessA.id, "chat");
      cliMemory.noteFreshSession(sessB.id, "chat");
      await cliMemory.ensureSessionObserved(sessA.id);
      await cliMemory.ensureSessionObserved(sessB.id);

      // 1. 先让 B 落盘一条带共享关键字的历史记录
      await runTurn(sessB, grantB, "seed-b", "shared_anchor_alpha from session B turn 1", "low");

      // 2. 启动 A（命中 B 的 F2 历史）并在 A 等待模型回复期间启动 B
      holdNextA = true;
      const aWaiting = new Promise<void>((resolve) => { onAInFlight = resolve; });
      const turnAPromise = runTurn(sessA, grantA, "ovl-a", "query shared_anchor_alpha during overlap", "low", async () => {
        await aWaiting;
        // 确认 A 的请求已带着 B 的历史发到模型端
        expect(wireRequests.at(-1)?.body).toContain('<untrusted_memory source=\\"history\\">');
        expect(wireRequests.at(-1)?.body).toContain("shared_anchor_alpha from session B turn 1");
        // 在 A 仍在等待模型回复时，完整运行 B（向 B 追加新消息并完成回复）
        const respB = await runTurn(sessB, grantB, "ovl-b", "fresh_marker_beta appended while A in flight", "high");
        expect(respB.text).toBe("reply-high");
        // 释放 A 的模型回复
        releaseA?.();
      });
      const respA = await turnAPromise;
      expect(respA.text).toBe("reply-A-staggered");

      // 3. A 完成后推迟的失效立即生效，后续 A 的新一轮能检索到 B 刚才新追加的 fresh_marker_beta
      const countBeforeFollowup = wireRequests.length;
      await runTurn(sessA, grantA, "followup-a", "check fresh_marker_beta from B", "low");
      expect(wireRequests[countBeforeFollowup].body).toContain("fresh_marker_beta appended while A in flight");
    } finally {
      await cliMemory.close();
      sqliteOwner.close();
      await closeOnce();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("distinguishes partial coverage from zero-hit when sessions A and B concurrently query historical session C, and recovers after A finishes", async () => {
    let holdNextA = false;
    let releaseA: (() => void) | undefined;
    let onAInFlight: (() => void) | undefined;
    const wireRequests: Array<{ body: string }> = [];

    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk.toString("utf8"); });
      req.on("end", () => {
        const reply = (text: string) => {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        };
        wireRequests.push({ body: raw });
        if (holdNextA) {
          holdNextA = false;
          releaseA = () => reply("reply-A-from-C");
          onAInFlight?.();
          return;
        }
        reply("reply-ok");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const { client, closeOnce } = await openFreshMemoryClient("three-sess");
    const backend: ProductionMemoryBackend = {
      transport: client,
      endpointFactory: async () => { throw new Error("MEMORY_HISTORY_NATIVE_UNAVAILABLE"); },
      close: closeOnce,
    };

    const transcriptStore = new ConversationTranscriptStore(storageContext.dataRoot);
    const sqliteOwner = transcriptStore.startSqliteOwner({ legacyDataRoot: storageContext.dataRoot, assertPrimary: () => true });
    const sessions = new Map<string, ChatSession>();
    const sessA: ChatSession = { id: "tri-a", title: "A", mode: "chat", modelProfileId: "profile-alt", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    const sessB: ChatSession = { id: "tri-b", title: "B", mode: "chat", modelProfileId: "profile-alt", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    const sessC: ChatSession = { id: "tri-c", title: "C", mode: "chat", modelProfileId: "profile-alt", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    sessions.set(sessA.id, sessA);
    sessions.set(sessB.id, sessB);
    sessions.set(sessC.id, sessC);

    const cliMemory = createMainCliReadonlyMemory({
      isPrimaryLockOwned: () => true,
      getSession: (id) => sessions.get(id),
      getSessionKind: (id) => {
        const s = sessions.get(id);
        return s ? { mode: s.mode, temporary: Boolean(s.temporary) } : null;
      },
      listSessionIds: () => [...sessions.keys()],
      store: transcriptStore,
      settings: () => createSettings(baseUrl),
      openBackend: async () => backend,
    });

    const baseVendor = vendorConfigFromSettings(createSettings(baseUrl).modelProfiles![1]);
    const runTurn = async (
      sess: ChatSession,
      grant: object,
      runId: string,
      text: string,
      onReadyToWait?: () => Promise<void>,
    ) => {
      const uId = `${runId}-u`;
      const aId = `${runId}-a`;
      const ticket = cliMemory.prepareCliUserMessage(grant, sess.id, uId, text);
      sess.messages.push({ id: uId, role: "user", content: text, at: Date.now() });
      await transcriptStore.append(sess.id, { id: `user:v1:${uId}:r1`, kind: "user", turnId: uId, revision: 1, at: Date.now(), payload: { text } });
      cliMemory.finishCliUserMessage(ticket);
      const release = cliMemory.admitRun(grant, sess.id);
      const sink = createTranscriptSink({ store: transcriptStore, conversationId: sess.id, runId, assistantTurnId: aId });
      const run = await cliMemory.openRun({
        conversationId: sess.id,
        runId,
        transcriptSink: sink,
        messages: sess.messages.map((m) => ({ role: m.role === "model" ? "assistant" : "user", content: m.content })),
        soulSystemBaseContent: "你是流萤。",
        toolSystemContent: "",
        timeoutMs: 30_000,
        settings: { ...baseVendor, profileId: "profile-alt", contextWindowTokens: 128000 },
      });
      const boundSink = run.bindSink(sink);
      try {
        const callPromise = run.call({
          request: { model: baseVendor.model, messages: [{ role: "system", content: "你是流萤。" }, { role: "user", content: text }], stream: true },
          config: baseVendor,
          adapter: getAdapterForConfig(baseVendor),
          timeoutMs: 15_000,
        });
        if (onReadyToWait) await onReadyToWait();
        const resp = await callPromise;
        const memoryUse = run.getMemoryUse?.();
        await boundSink.appendAssistant({ message: resp.assistantMessage });
        await boundSink.checkpoint();
        sess.messages.push({ id: aId, role: "model", content: resp.text, at: Date.now() });
        return { resp, memoryUse };
      } finally {
        await run.close();
        release();
      }
    };

    try {
      const grantA = cliMemory.bindSession(sessA.id);
      const grantB = cliMemory.bindSession(sessB.id);
      const grantC = cliMemory.bindSession(sessC.id);
      cliMemory.noteFreshSession(sessA.id, "chat");
      cliMemory.noteFreshSession(sessB.id, "chat");
      cliMemory.noteFreshSession(sessC.id, "chat");
      await cliMemory.ensureSessionObserved(sessA.id);
      await cliMemory.ensureSessionObserved(sessB.id);
      await cliMemory.ensureSessionObserved(sessC.id);

      // 1. 历史会话 C 写入锚点内容
      await runTurn(sessC, grantC, "seed-c", "obsidian_starlight_token stored in session C");

      // 2. A 查 C（命中并钉住 C），A 在途等待模型回复期间 B 并发查 C
      holdNextA = true;
      const aWaiting = new Promise<void>((resolve) => { onAInFlight = resolve; });
      let bConcurrentWire = "";
      let bConcurrentMemoryUse: ReturnType<Awaited<ReturnType<typeof cliMemory.openRun>>["getMemoryUse"]>;
      const resAPromise = runTurn(sessA, grantA, "tri-run-a", "find obsidian_starlight_token for A", async () => {
        await aWaiting;
        expect(wireRequests.at(-1)?.body).toContain("obsidian_starlight_token stored in session C");
        const beforeB = wireRequests.length;
        const resB = await runTurn(sessB, grantB, "tri-run-b-concurrent", "find obsidian_starlight_token for B while A holds C");
        bConcurrentWire = wireRequests[beforeB].body;
        bConcurrentMemoryUse = resB.memoryUse;
        releaseA?.();
      });
      const resA = await resAPromise;

      // A 完整命中 C
      expect(resA.resp.text).toBe("reply-A-from-C");
      expect(resA.memoryUse).toMatchObject({ historyMatches: 1, historyCoverage: "complete" });

      // B 并发查询 C 时，必须明确标出“暂时没查全”（partial + 覆盖不足提示），不得伪装成完整无命中
      expect(bConcurrentWire).toContain("历史检索覆盖不足");
      expect(bConcurrentWire).toContain("MEMORY_HISTORY_COVERAGE_INSUFFICIENT");
      expect(bConcurrentMemoryUse).toMatchObject({ historyMatches: 0, historyCoverage: "partial" });

      // 3. A 完成后 B 再查 C：完整覆盖并命中 C
      const beforeB2 = wireRequests.length;
      const resB2 = await runTurn(sessB, grantB, "tri-run-b-after", "find obsidian_starlight_token after A done");
      expect(wireRequests[beforeB2].body).toContain("obsidian_starlight_token stored in session C");
      expect(wireRequests[beforeB2].body).not.toContain("历史检索覆盖不足");
      expect(resB2.memoryUse).toMatchObject({ historyCoverage: "complete" });
      expect(resB2.memoryUse!.historyMatches).toBeGreaterThanOrEqual(1);

      // 4. 真正的零命中（无人占锁、全部历史都查过且确实没查到）：不报 partial，也不含“覆盖不足”
      const beforeZero = wireRequests.length;
      const resZero = await runTurn(sessB, grantB, "tri-run-b-zero", "query nonexistent_xyzzy_999");
      expect(wireRequests[beforeZero].body).not.toContain("历史检索覆盖不足");
      expect(resZero.memoryUse).toBeUndefined();
    } finally {
      await cliMemory.close();
      sqliteOwner.close();
      await closeOnce();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

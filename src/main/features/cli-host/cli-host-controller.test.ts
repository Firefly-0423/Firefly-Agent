import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Observable } from "rxjs";
import { EventType, type BaseEvent } from "@ag-ui/core";

const { profileDir, cleanup } = await vi.hoisted(async () => {
  const f = await vi.importActual<typeof import("node:fs")>("node:fs");
  const o = await import("node:os");
  const p = await import("node:path");
  const dir = f.mkdtempSync(p.join(o.tmpdir(), "ff-cli-ctrl-"));
  return { profileDir: dir, cleanup: () => f.rmSync(dir, { recursive: true, force: true }) };
});

vi.mock("electron", () => ({
  app: { getPath: () => profileDir, isPackaged: false, getVersion: () => "1.2.2" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

import { createCliHostController } from "./cli-host-controller";
import type { CliHostOutboundFrame } from "../../../shared/cli-host-protocol";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import {
  enterSessionOnlyPermissionMode,
  getCurrentLevel,
  requestApproval,
  restoreDiskPermissionMode,
} from "../../platform/permission/permission";
import * as chatsStore from "../sessions/chats-store";
import { createWorkspaceBindingOwner } from "../sessions/workspace-binding-owner";

afterAll(cleanup);

describe("createCliHostController", () => {
  let frames: CliHostOutboundFrame[] = [];
  let workspaceDir: string;
  let workspaceOwner: ReturnType<typeof createWorkspaceBindingOwner>;
  let transcriptStore: ConversationTranscriptStore;
  let desktopPermFile: string;

  beforeAll(() => {
    workspaceOwner = createWorkspaceBindingOwner();
    chatsStore.initialize(workspaceOwner);
  });

  afterAll(() => {
    workspaceOwner.dispose();
  });

  beforeEach(() => {
    frames = [];
    workspaceDir = fs.mkdtempSync(path.join(profileDir, "ws-"));
    desktopPermFile = path.join(profileDir, "agent-permission.json");
    fs.writeFileSync(desktopPermFile, JSON.stringify({ level: "full" }, null, 2), "utf8");
    enterSessionOnlyPermissionMode("read-only");
    transcriptStore = new ConversationTranscriptStore(profileDir);
  });

  afterEach(() => {
    restoreDiskPermissionMode();
  });

  function createController(overrides: Partial<Parameters<typeof createCliHostController>[0]> = {}) {
    const memory = {
      bindSession: vi.fn(() => Object.freeze({})),
      prepareCliUserMessage: vi.fn(() => Object.freeze({})),
      finishCliUserMessage: vi.fn(),
      cancelCliUserMessage: vi.fn(),
      admitRun: vi.fn(() => vi.fn()),
    };
    const runtime = {
      buildOptions: vi.fn(async (input: { sessionId?: string }) => ({
        options: {
          conversationId: input.sessionId,
          messages: [],
          soulSystemBaseContent: "你是流萤。",
          toolSystemContent: "",
          timeoutMs: 10_000,
          settings: {
            provider: "openai",
            apiKey: "sk-secret-must-not-leak",
            baseUrl: "http://127.0.0.1:1",
            model: "gpt-4o",
            profileId: "p1",
            contextWindowTokens: 128000,
          },
        },
        latestUserText: "",
      })),
    };
    return createCliHostController({
      hostVersion: "1.2.2",
      profileKind: "test",
      isPrimaryLockOwned: () => true,
      transcriptStore,
      workspaceBindingOwner: workspaceOwner,
      runtime: runtime as never,
      memory: memory as never,
      loadModelSettings: () => ({
        defaultModelProfileId: "p1",
        modelProfiles: [
          { id: "p1", displayName: "DeepSeek-V3.2", provider: "deepseek", model: "deepseek-chat", apiKey: "sk-secret-must-not-leak", baseUrl: "https://api.deepseek.com" },
          { id: "variant-dup-primary", connectionId: "p1", displayName: "DeepSeek-V3.2", provider: "deepseek", model: "deepseek-chat", apiKey: "sk-secret-must-not-leak", baseUrl: "https://api.deepseek.com" },
          { id: "p2", displayName: "GPT-5", provider: "chatgpt", model: "gpt-5", apiKey: "sk-secret-2", baseUrl: "https://api.openai.com/v1" },
        ],
      }) as never,
      sendFrame: (frame) => frames.push(frame),
      onShutdownRequested: vi.fn(),
      ...overrides,
    });
  }

  it("handles handshake, sanitized models.list, session-only permission switches, and workspace binding validation", async () => {
    const ctrl = createController();
    try {
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "1", method: "host.hello", params: {} }));
      expect(frames[0]).toMatchObject({ kind: "response", id: "1", ok: true, result: { accessLevel: "read-only", memoryMode: "f1-read-only-recall" } });

      // models.list 不得泄露 apiKey
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "2", method: "models.list", params: {} }));
      expect(JSON.stringify(frames[1])).not.toContain("sk-secret-must-not-leak");
      expect(frames[1]).toMatchObject({ kind: "response", id: "2", ok: true, result: { defaultModelProfileId: "p1" } });

      // 切换权限仅影响当前 CLI 内存会话，不改桌面磁盘文件
      const beforeDisk = fs.readFileSync(desktopPermFile, "utf8");
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "3", method: "permission.set", params: { level: "per-action" } }));
      expect(getCurrentLevel()).toBe("per-action");
      expect(fs.readFileSync(desktopPermFile, "utf8")).toBe(beforeDisk);

      // chat 模式禁止绑定工作区
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "4", method: "session.create", params: { mode: "chat" } }));
      const chatId = (frames[3] as { result: { session: { id: string } } }).result.session.id;
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "5", method: "workspace.bind", params: { sessionId: chatId, workspaceRoot: workspaceDir } }));
      expect(frames[4]).toMatchObject({ kind: "response", id: "5", ok: false, error: { code: "CLI_HOST_WORKSPACE_INVALID" } });

      // code 模式合法绑定工作区并可清除
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "6", method: "session.create", params: { mode: "code", workspaceRoot: workspaceDir } }));
      expect(frames[5]).toMatchObject({ kind: "response", id: "6", ok: true, result: { session: { mode: "code", workspaceRoot: fs.realpathSync.native(workspaceDir) } } });
      const codeId = (frames[5] as { result: { session: { id: string } } }).result.session.id;
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "7", method: "workspace.clear", params: { sessionId: codeId } }));
      expect(frames[6]).toMatchObject({ kind: "response", id: "7", ok: true, result: { session: { workspaceRoot: undefined } } });
    } finally {
      await ctrl.dispose();
    }
  });

  it("streams text, hides raw reasoning (H-1), routes headless approvals, cancels cleanly, and persists session messages", async () => {
    const ctrl = createController({
      createAgent: () => {
        const agent = {
          lastResult: undefined as { reply: string; toolResults: []; terminal: { status: "success"; externalEffectsMayContinue: false } } | undefined,
          runWithEvents: (opts: { runId?: string; signal?: AbortSignal }) =>
            new Observable<BaseEvent>((observer) => {
              void (async () => {
                observer.next({ type: EventType.RUN_STARTED, runId: opts.runId, threadId: "t1" } as BaseEvent);
                observer.next({ type: EventType.REASONING_MESSAGE_START, messageId: "r1", delta: "SECRET_RAW_REASONING" } as BaseEvent);
                observer.next({ type: EventType.REASONING_MESSAGE_END, messageId: "r1" } as BaseEvent);
                observer.next({ type: EventType.TOOL_CALL_START, toolCallId: "tc-1", toolCallName: "read_file", toolCallDisplayName: "读取文件" } as BaseEvent);
                const allowed = await requestApproval(
                  {
                    runId: opts.runId,
                    toolId: "read_file",
                    toolName: "读取文件",
                    toolDescription: "读取工作区文件",
                    args: { path: "README.md" },
                    risk: "fs-read",
                  },
                  opts.signal,
                );
                observer.next({ type: EventType.TOOL_CALL_RESULT, toolCallId: "tc-1", status: allowed ? "ok" : "denied" } as BaseEvent);
                observer.next({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: allowed ? "已读取完毕。" : "已停止。" } as BaseEvent);
                agent.lastResult = {
                  reply: allowed ? "已读取完毕。" : "已停止。",
                  toolResults: [],
                  terminal: { status: "success", externalEffectsMayContinue: false },
                };
                observer.next({ type: EventType.RUN_FINISHED, runId: opts.runId, threadId: "t1", result: agent.lastResult.terminal } as BaseEvent);
                observer.complete();
              })().catch((err) => observer.error(err));
            }),
        };
        return agent as never;
      },
    });

    try {
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "c1", method: "session.create", params: { mode: "code", workspaceRoot: workspaceDir } }));
      const sessionId = (frames[0] as { result: { session: { id: string } } }).result.session.id;

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "r1", method: "run.start", params: { sessionId, text: "帮我读 README.md" } }));
      // 等待审批卡片下发
      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "approval.requested")).toBe(true);
      });
      const approvalEvt = frames.find((f) => f.kind === "event" && f.event === "approval.requested") as { payload: { requestId: string } };
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "a1", method: "approval.resolve", params: { requestId: approvalEvt.payload.requestId, allowed: true } }));

      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "run.finished")).toBe(true);
      });

      // H-1 红线：所有输出帧中绝不出现原始 reasoning 字符串
      expect(JSON.stringify(frames)).not.toContain("SECRET_RAW_REASONING");
      expect(frames.some((f) => f.kind === "event" && f.event === "status.phase" && f.payload.phase === "thinking")).toBe(true);
      expect(frames.some((f) => f.kind === "event" && f.event === "text.delta" && f.payload.delta === "已读取完毕。")).toBe(true);
      expect(ctrl.activeRunCount()).toBe(0);

      // 会话记录持久化可查
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "g1", method: "session.get", params: { sessionId } }));
      const getResp = frames.find((f) => f.kind === "response" && f.id === "g1") as { result: { messages: Array<{ role: string; content: string }> } };
      expect(getResp.result.messages.map((m) => [m.role, m.content])).toEqual([
        ["user", "帮我读 README.md"],
        ["assistant", "已读取完毕。"],
      ]);
    } finally {
      await ctrl.dispose();
    }
  });

  it("cancels pending approval and emits exactly one terminal error on run.cancel, and blocks concurrent runs in the same session", async () => {
    const ctrl = createController({
      createAgent: () => ({
        lastResult: undefined,
        runWithEvents: (opts: { runId?: string; signal?: AbortSignal }) =>
          new Observable<BaseEvent>((observer) => {
            void (async () => {
              observer.next({ type: EventType.RUN_STARTED, runId: opts.runId, threadId: "t1" } as BaseEvent);
              await requestApproval(
                {
                  runId: opts.runId,
                  toolId: "write_file",
                  toolName: "写入文件",
                  toolDescription: "写入测试文件",
                  args: { path: "a.txt" },
                  risk: "fs-write",
                },
                opts.signal,
              );
              observer.complete();
            })().catch((err) => observer.error(err));
          }),
      }) as never,
    });

    try {
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "s1", method: "session.create", params: { mode: "code", workspaceRoot: workspaceDir } }));
      const sessionId = (frames[0] as { result: { session: { id: string } } }).result.session.id;

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "r1", method: "run.start", params: { sessionId, text: "修改文件" } }));
      const runId = (frames.find((f) => f.kind === "response" && f.id === "r1") as { result: { runId: string } }).result.runId;

      // 同会话并发 run 必须被拒
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "r2", method: "run.start", params: { sessionId, text: "并发消息" } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "r2")).toMatchObject({
        ok: false,
        error: { code: "CLI_HOST_RUN_ALREADY_ACTIVE" },
      });

      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "approval.requested")).toBe(true);
      });

      // 取消运行：未决审批结算为 cancelled，仅发唯一 run.error(E_RUN_CANCELLED)
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "x1", method: "run.cancel", params: { runId } }));
      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "run.error")).toBe(true);
      });

      expect(frames.some((f) => f.kind === "event" && f.event === "approval.settled" && f.payload.reason === "cancelled")).toBe(true);
      const terminals = frames.filter((f) => f.kind === "event" && (f.event === "run.finished" || f.event === "run.error"));
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ event: "run.error", payload: { runId, code: "E_RUN_CANCELLED" } });
      expect(ctrl.activeRunCount()).toBe(0);
    } finally {
      await ctrl.dispose();
    }
  });

  it("maps failed tools to ok:false and timeout/max_rounds/runtime_error terminals to run.error (never run.finished)", async () => {
    const scenarios = [
      { terminal: { status: "timeout", reason: "timeout" }, expectedCode: "E_RUN_TIMEOUT", expectedCategory: "timeout" },
      { terminal: { status: "timeout", reason: "max_rounds" }, expectedCode: "E_AGENT_MAX_ROUNDS", expectedCategory: "timeout" },
      { terminal: { status: "runtime_error", reason: "provider_down" }, expectedCode: "E_RUN_FAILED", expectedCategory: "runtime_error" },
    ] as const;

    for (const [idx, scenario] of scenarios.entries()) {
      frames.length = 0;
      const ctrl = createController({
        createAgent: () => {
          const agent = {
            lastResult: { reply: "", toolResults: [], terminal: scenario.terminal },
            runWithEvents: (opts: { runId?: string }) =>
              new Observable<BaseEvent>((observer) => {
                observer.next({ type: EventType.RUN_STARTED, runId: opts.runId, threadId: "t1" } as BaseEvent);
                observer.next({ type: EventType.TOOL_CALL_START, toolCallId: `tc-${idx}`, toolCallName: "read_file", toolCallDisplayName: "读取文件" } as BaseEvent);
                observer.next({ type: EventType.TOOL_CALL_RESULT, toolCallId: `tc-${idx}`, content: "denied", status: "failed" } as BaseEvent);
                observer.next({ type: EventType.RUN_FINISHED, runId: opts.runId, threadId: "t1", result: scenario.terminal } as BaseEvent);
                observer.complete();
              }),
          };
          return agent as never;
        },
      });
      try {
        await ctrl.handleLine(JSON.stringify({ kind: "request", id: `sc-${idx}`, method: "session.create", params: { mode: "code", workspaceRoot: workspaceDir } }));
        const sessionId = (frames[0] as { result: { session: { id: string } } }).result.session.id;
        await ctrl.handleLine(JSON.stringify({ kind: "request", id: `rs-${idx}`, method: "run.start", params: { sessionId, text: "测试失败与超时" } }));

        await vi.waitFor(() => {
          expect(frames.some((f) => f.kind === "event" && f.event === "run.error")).toBe(true);
        });

        expect(frames.some((f) => f.kind === "event" && f.event === "tool.finished" && f.payload.toolCallId === `tc-${idx}` && f.payload.ok === false)).toBe(true);
        expect(frames.some((f) => f.kind === "event" && f.event === "run.finished")).toBe(false);
        const errEvt = frames.find((f) => f.kind === "event" && f.event === "run.error");
        expect(errEvt).toMatchObject({
          event: "run.error",
          payload: { code: scenario.expectedCode, category: scenario.expectedCategory },
        });
      } finally {
        await ctrl.dispose();
      }
    }
  });

  it("validates temporary modelProfileId and reasoningEffort overrides and forwards them consistently to memory and runtime", async () => {
    const admitRun = vi.fn(() => vi.fn());
    const observedRunSettings: Array<{ profileId?: string; reasoning?: unknown }> = [];
    const ctrl = createController({
      memory: {
        bindSession: vi.fn(() => Object.freeze({})),
        noteFreshSession: vi.fn(),
        ensureSessionObserved: vi.fn(async () => undefined),
        prepareCliUserMessage: vi.fn(() => Object.freeze({})),
        finishCliUserMessage: vi.fn(),
        cancelCliUserMessage: vi.fn(),
        admitRun,
      } as never,
      createAgent: () => ({
        lastResult: { reply: "ok", toolResults: [], terminal: { status: "success", externalEffectsMayContinue: false } },
        runWithEvents: (opts: { runId?: string; settings: { profileId?: string; reasoning?: unknown } }) => {
          observedRunSettings.push({ profileId: opts.settings.profileId, reasoning: opts.settings.reasoning });
          return new Observable<BaseEvent>((observer) => {
            observer.next({ type: EventType.RUN_STARTED, runId: opts.runId, threadId: "t1" } as BaseEvent);
            observer.next({ type: EventType.RUN_FINISHED, runId: opts.runId, threadId: "t1", result: { status: "success" } } as BaseEvent);
            observer.complete();
          });
        },
      }) as never,
    });
    try {
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "s1", method: "session.create", params: { mode: "chat" } }));
      const sessionId = (frames[0] as { result: { session: { id: string } } }).result.session.id;

      // 非法模型档案与非法思考强度必须在写消息/启动前被拒绝
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "bad-m", method: "run.start", params: { sessionId, text: "hi", modelProfileId: "missing-profile" } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "bad-m")).toMatchObject({ ok: false, error: { code: "CLI_HOST_PROTOCOL_INVALID" } });

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "bad-r", method: "run.start", params: { sessionId, text: "hi", reasoningEffort: "ultra-invalid" } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "bad-r")).toMatchObject({ ok: false, error: { code: "CLI_HOST_PROTOCOL_INVALID" } });
      expect(admitRun).not.toHaveBeenCalled();

      // 合法临时模型 + 思考强度：同时传入 admitRun 与 runOptions.settings
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "ok-1", method: "run.start", params: { sessionId, text: "用 p2 高强度思考", modelProfileId: "p2", reasoningEffort: "high" } }));
      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "run.finished")).toBe(true);
      });
      expect(admitRun).toHaveBeenCalledWith(expect.anything(), sessionId, {
        modelProfileId: "p2",
        reasoning: { mode: "on", effort: "high" },
      });
      expect(observedRunSettings[0]?.reasoning).toEqual({ mode: "on", effort: "high" });
    } finally {
      await ctrl.dispose();
    }
  });

  it("emits real H-3 context.summary from firefly.context.usage and preserves bindingId fixed-model semantics (P2-1 & P2-2)", async () => {
    let profiles: Array<Record<string, unknown>> = [
      { id: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-A", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
      { id: "variant-model-a", connectionId: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-A", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
      { id: "variant-model-b", connectionId: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-B", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
    ];
    const requestedProfileIds: Array<string | undefined> = [];
    const ctrl = createController({
      loadModelSettings: () => ({
        defaultModelProfileId: "conn-1",
        modelProfiles: profiles,
      }) as never,
      runtime: {
        buildOptions: vi.fn(async (input: { sessionId?: string; modelProfileId?: string }) => {
          requestedProfileIds.push(input.modelProfileId);
          return {
            options: {
              conversationId: input.sessionId,
              messages: [],
              soulSystemBaseContent: "你是流萤。",
              toolSystemContent: "",
              timeoutMs: 10_000,
              settings: {
                provider: "chatgpt",
                apiKey: "sk-1",
                baseUrl: "http://127.0.0.1:1",
                model: profiles.find((p) => p.id === input.modelProfileId)?.model ?? "model-A",
                profileId: input.modelProfileId ?? "conn-1",
                contextWindowTokens: 128000,
              },
            },
            latestUserText: "",
          };
        }),
      } as never,
      createAgent: () => ({
        lastResult: { reply: "ok", toolResults: [], terminal: { status: "success", externalEffectsMayContinue: false } },
        runWithEvents: (opts: { runId?: string }) =>
          new Observable<BaseEvent>((observer) => {
            observer.next({ type: EventType.RUN_STARTED, runId: opts.runId, threadId: "t1" } as BaseEvent);
            observer.next({
              type: EventType.CUSTOM,
              name: "firefly.context.usage",
              value: {
                updatedAt: Date.now(),
                messageCount: 2,
                totalTokens: 1200,
                contextWindowTokens: 128000,
                phase: "preRequest",
                measured: false,
                categories: [
                  { key: "systemPrompt", tokens: 800 },
                  { key: "conversation", tokens: 400 },
                ],
              },
            } as BaseEvent);
            observer.next({
              type: EventType.CUSTOM,
              name: "firefly.context.usage",
              value: {
                updatedAt: Date.now(),
                messageCount: 3,
                totalTokens: 1400,
                contextWindowTokens: 128000,
                phase: "terminal",
                measured: true,
                memoryUse: { facts: 0, historyMatches: 0, historyCoverage: "partial" },
                categories: [
                  { key: "systemPrompt", tokens: 800 },
                  { key: "conversation", tokens: 400 },
                  { key: "retrieved", tokens: 200 },
                ],
              },
            } as BaseEvent);
            observer.next({ type: EventType.RUN_FINISHED, runId: opts.runId, threadId: "t1", result: { status: "success" } } as BaseEvent);
            observer.complete();
          }),
      }) as never,
    });
    try {
      // 1. models.list 保留 bindingId，明确区分固定型号 variant-*
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "m1", method: "models.list", params: {} }));
      const listResp = frames.find((f) => f.kind === "response" && f.id === "m1") as {
        result: { models: Array<{ id: string; bindingId: string; bindingKind: string; model: string }> };
      };
      expect(listResp.result.models).toHaveLength(2);
      const rowA = listResp.result.models.find((m) => m.model === "model-A");
      expect(rowA).toMatchObject({ id: "conn-1", bindingId: "variant-model-a", bindingKind: "fixed-model" });

      // 2. 用固定 bindingId 创建 work 会话并绑定工作区：即使连接默认切为 model-B，会话仍固定走 variant-model-a
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "s-fix", method: "session.create", params: { mode: "work", modelProfileId: "variant-model-a", workspaceRoot: workspaceDir } }));
      const fixedSessionId = (frames.find((f) => f.kind === "response" && f.id === "s-fix") as { result: { session: { id: string } } }).result.session.id;

      // 连接默认改为 model-B（仍保留 variant-model-a）
      profiles = [
        { id: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-B", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
        { id: "variant-model-a", connectionId: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-A", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
        { id: "variant-model-b", connectionId: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-B", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
      ];
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "r-fix", method: "run.start", params: { sessionId: fixedSessionId, text: "hi" } }));
      await vi.waitFor(() => {
        expect(frames.some((f) => f.kind === "event" && f.event === "run.finished")).toBe(true);
      });
      expect(requestedProfileIds[0]).toBe("variant-model-a");

      // 3. 验证真实 context.summary 事件（preRequest 估算 + terminal 实测总量，但分类明细始终为 estimated-tokens）
      const ctxEvts = frames.filter((f) => f.kind === "event" && f.event === "context.summary") as Array<{
        payload: {
          totalTokens: number;
          totalBasis: string;
          measured: boolean;
          contextWindowTokens: number;
          phase: string;
          categories: Array<{ category: string; tokens: number; basis: string; status: string }>;
        };
      }>;
      expect(ctxEvts).toHaveLength(2);
      expect(ctxEvts[0].payload).toMatchObject({
        totalTokens: 1200,
        totalBasis: "estimated-tokens",
        measured: false,
        phase: "preRequest",
        categories: [
          { category: "systemPrompt", tokens: 800, basis: "estimated-tokens", status: "preRequest" },
          { category: "conversation", tokens: 400, basis: "estimated-tokens", status: "preRequest" },
        ],
      });
      expect(ctxEvts[1].payload).toMatchObject({
        totalTokens: 1400,
        totalBasis: "measured-tokens",
        measured: true,
        phase: "terminal",
        memoryUse: { facts: 0, historyMatches: 0, historyCoverage: "partial" },
        categories: [
          { category: "systemPrompt", tokens: 800, basis: "estimated-tokens", status: "terminal" },
          { category: "conversation", tokens: 400, basis: "estimated-tokens", status: "terminal" },
          { category: "retrieved", tokens: 200, basis: "estimated-tokens", status: "terminal" },
        ],
      });

      // 4. 移除 model-A 后，session.get / workspace.bind / workspace.clear 均一致标明 modelAvailable:false，run.start 明确报不可用
      profiles = [
        { id: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-B", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
        { id: "variant-model-b", connectionId: "conn-1", displayName: "OpenAI Conn", provider: "chatgpt", model: "model-B", apiKey: "sk-1", baseUrl: "https://api.openai.com/v1" },
      ];
      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "g-removed", method: "session.get", params: { sessionId: fixedSessionId } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "g-removed")).toMatchObject({
        ok: true,
        result: { session: { id: fixedSessionId, modelProfileId: "variant-model-a", modelAvailable: false } },
      });

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "wb-removed", method: "workspace.bind", params: { sessionId: fixedSessionId, workspaceRoot: workspaceDir } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "wb-removed")).toMatchObject({
        ok: true,
        result: { session: { id: fixedSessionId, modelProfileId: "variant-model-a", modelAvailable: false } },
      });

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "wc-removed", method: "workspace.clear", params: { sessionId: fixedSessionId } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "wc-removed")).toMatchObject({
        ok: true,
        result: { session: { id: fixedSessionId, modelProfileId: "variant-model-a", modelAvailable: false } },
      });

      await ctrl.handleLine(JSON.stringify({ kind: "request", id: "r-removed", method: "run.start", params: { sessionId: fixedSessionId, text: "still model A?" } }));
      expect(frames.find((f) => f.kind === "response" && f.id === "r-removed")).toMatchObject({
        ok: false,
        error: { code: "CLI_HOST_CAPABILITY_UNSUPPORTED" },
      });
    } finally {
      await ctrl.dispose();
    }
  });
});

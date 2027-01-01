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
});

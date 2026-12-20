import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { ApprovalRequest } from "../../../shared/permission-approval";
import type { ChatResponse, ToolCall, ToolSpec } from "../../model/providers/types";
import type { FireflyRunOptions } from "../../agent/runtime/firefly-agent";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import { createCodeWritePilot, type CodeWritePilot } from "../sessions/code-write-pilot";
import { registerAgUiIpc } from "./agui-bridge";
import { activeChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import * as chats from "../sessions/chats-store";
import { answerApproval, cancelPendingApprovalsForRun, registerPermissionIpc, setCurrentLevel } from "../../platform/permission/permission";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import "../../agent/tools/fs-tools";
import { approvePlan, enterPlanDiscussing, getPlanPath, getPlanReview, markPlanWritten, moveToReview,
  recordPlanPreview } from "../../agent/tools/plan-mode";

vi.setConfig({ testTimeout: 18_000, hookTimeout: 32_000 });
const wire = vi.hoisted(() => ({ root: "", windows: [] as { webContents: unknown }[], llm: vi.fn(),
  native: [] as Array<{ root: string; phase: "start" | "receipt"; at: number }>, barrier: false, commits: [] as (() => void)[],
  holdNativeClose: false, closeNotifications: [] as (() => void)[] }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (...input: Parameters<typeof actual.spawn>) => {
    const launch = actual.spawn as (...args: any[]) => import("node:child_process").ChildProcessWithoutNullStreams;
    const child = launch(...input);
    if (!String(input[0]).endsWith("firefly-workspace.exe")) return child;
    const emit = child.emit.bind(child);
    child.emit = ((event: string | symbol, ...values: any[]) => {
      if (event === "close" && wire.holdNativeClose) {
        wire.closeNotifications.push(() => emit(event, ...values));
        return true;
      }
      return emit(event, ...values);
    }) as typeof child.emit;
    const args = input[1] as readonly string[], root = args[args.indexOf("--root") + 1];
    const send = child.stdin.write.bind(child.stdin);
    let receivingCommit = false;
    child.stdout.prependListener("data", () => {
      if (receivingCommit) {
        wire.native.push({ root, phase: "receipt", at: performance.now() });
        receivingCommit = false;
      }
    });
    child.stdin.write = ((data: string, ...rest: any[]) => {
      if (typeof data !== "string" || !data.startsWith('{"type":"commit",')) return send(data, ...rest);
      const deliver = () => {
        wire.native.push({ root, phase: "start", at: performance.now() });
        receivingCommit = true;
        send(data, ...rest);
      };
      if (!wire.barrier) { deliver(); return true; }
      // Only schedule when both actual helper leases are prepared. The helper
      // receives original writes; no before-image, commit, stderr or receipt is mocked.
      wire.commits.push(deliver);
      if (wire.commits.length === 2) for (const run of wire.commits.splice(0)) run();
      return true;
    }) as typeof child.stdin.write;
    return child;
  } };
});
vi.mock("electron", () => ({
  app: { getPath: () => wire.root, getAppPath: () => process.cwd(), isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => wire.windows }, ipcMain: {}, shell: {}, dialog: {},
}));
vi.mock("../../agent/loop/agent-loop-llm", () => ({ callLLM: wire.llm, summarizeHistory: vi.fn() }));
vi.mock("../../base/storage/token-usage-store", () => ({ recordMessage: vi.fn(), recordPluginCall: vi.fn(),
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordRequest: vi.fn(), recordUsage: vi.fn() }));

const executable = { source: "system" as const, version: "fixture", command: "git" };
const seed = "Original project calendar.\n";
function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "core.hooksPath=" + path.join(fixture, "empty-hooks"), ...args],
    { cwd, windowsHide: true, stdio: "pipe", timeout: 5_000 });
}
let fixture: string, left: string, right: string, primary: string, counter = 0;
let ids: [string, string], pilot: CodeWritePilot;
const argsFor = (rel: string, body: string) => JSON.stringify({ path: rel + "/calendar.txt", content: body });
const first = "Revised first project calendar.\n", second = "Revised second project calendar.\n";
const write = (rel: string, body: string): ToolCall => ({ id: "one-calendar-edit", name: "write_file", arguments: argsFor(rel, body) });
const modelReply = (calls: ToolCall[] = []): ChatResponse => ({
  text: calls.length ? "" : "Calendar task complete", toolCalls: calls, finishReason: calls.length ? "tool_calls" : "stop",
  assistantMessage: { role: "assistant", content: calls.length ? "" : "Calendar task complete", ...(calls.length ? { toolCalls: calls } : {}) }, raw: {},
});
const competingTool: ToolDefinition = { id: "bulk_fixture_edit", name: "Bulk fixture editor", description: "Fixture unrelated writer",
  risk: "fs-write", effectKind: "mutation", enabled: true, execute: async () => { throw Error("UNEXPECTED_SECOND_WRITER"); },
  inputSchema: { type: "object", properties: {} } };
function native(t: { skip(reason: string): never }) {
  if (process.platform !== "win32") t.skip("Windows native write helper only");
  if (!fs.existsSync(path.join(process.cwd(), "native", "target", "release", "firefly-workspace.exe"))) {
    if (process.env.FIREFLY_REQUIRE_WORKSPACE_HELPER === "1") throw Error("Required Windows write helper missing");
    t.skip("Build the existing Windows workspace helper first");
  }
}

beforeAll(() => {
  const tempRoot = fs.realpathSync.native(os.tmpdir());
  const created = fs.realpathSync.native(fs.mkdtempSync(path.join(tempRoot, "firefly-code-pilot-")));
  if (path.dirname(created) !== tempRoot) throw Error("Fixture is not in the expected temporary directory");
  fixture = created;
  fs.mkdirSync(path.join(fixture, "empty-hooks"));
  primary = path.join(fixture, "root"); left = path.join(fixture, "left"); right = path.join(fixture, "right");
  fs.mkdirSync(primary); git(primary, "init", "--template=");
  for (const rel of ["src", "src/panel", "docs"]) {
    fs.mkdirSync(path.join(primary, rel));
    fs.writeFileSync(path.join(primary, rel, "calendar.txt"), seed);
  }
  git(primary, "add", "--", "src", "docs");
  git(primary, "-c", "user.name=Calendar Fixture", "-c", "user.email=fixture@invalid.example", "commit", "--no-gpg-sign", "-m", "Synthetic calendar");
  git(primary, "worktree", "add", "-b", "calendar-work", left);
  git(primary, "worktree", "add", "-b", "calendar-docs", right);
});
beforeEach(() => {
  wire.root = path.join(fixture, "profile-" + ++counter);
  fs.mkdirSync(wire.root);
  wire.llm.mockReset();
  wire.native.length = 0;
  wire.commits.length = 0;
  wire.barrier = false;
  wire.closeNotifications.length = 0;
  wire.holdNativeClose = false;
  for (const root of [left, right, primary]) for (const rel of ["src", "src/panel", "docs"])
    fs.writeFileSync(path.join(root, rel, "calendar.txt"), seed);
  chats.initialize();
  ids = [left, right].map((root, i) => {
    const session = chats.createSession({ mode: "code", title: "Fixture calendar " + i });
    chats.setWorkspaceBinding(session.id, { workspaceRoot: root, displayName: "Fixture calendar " + i, boundAt: 10 });
    return session.id;
  }) as [string, string];
  setCurrentLevel("per-action");
  pilot = createCodeWritePilot({ resolveGit: async () => executable });
});
let cleanupHost: (() => void) | undefined;
afterEach(() => {
  wire.holdNativeClose = false;
  for (const finish of wire.closeNotifications.splice(0)) finish();
  cleanupHost?.(); cleanupHost = undefined; pilot.dispose();
});
afterAll(() => { if (fixture) fs.rmSync(fixture, { recursive: true, force: true }); });

const chosen = (a = "src", b = "docs") => ids.map((id, i) => ({ sessionId: id, expectedBoundAt: 10, relativeDirectory: i ? b : a })) as
  [{ sessionId: string; expectedBoundAt: number; relativeDirectory: string }, { sessionId: string; expectedBoundAt: number; relativeDirectory: string }];
const arm = (a = "src", b = "docs") => pilot.enable(chosen(a, b), async () => true);

function host(inputs: { baseUrl?: string; beforeBuild?: () => void } = {}) {
  const routes = new Map<string, (...args: any[]) => any>(), writtenCalls = new Set<string>();
  const ipc: IpcScope = { handle: (id, handler) => { routes.set(id, handler); }, on: vi.fn(), dispose: vi.fn(), removeHandler: vi.fn() };
  const sender = Object.assign(new EventEmitter(), { id: 333, mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
  const win = { webContents: sender, isDestroyed: () => false };
  wire.windows = [win];
  registerPermissionIpc(ipc);
  registerAgUiIpc(async request => {
    inputs.beforeBuild?.();
    const binding = chats.getWorkspaceBinding(request.sessionId!)!;
    const options: FireflyRunOptions = {
      settings: { provider: "custom", model: "calendar-fixture", baseUrl: inputs.baseUrl ?? "http://127.0.0.1:19777/v1",
        explicitTransport: "openai", apiKey: "", contextWindowTokens: 96_000 },
      conversationId: request.sessionId, messages: request.messages as FireflyRunOptions["messages"],
      resolvedWorkspaceRoot: binding.workspaceRoot, tools: [toolRegistry.getById("write_file")!, competingTool],
      soulSystemBaseContent: "Calendar fixture", skillLayerContent: "", toolSystemContent: "",
      timeoutMs: 8000, allowDelegation: true, maxToolRounds: 3,
    };
    return { options, boundRunWorkspace: binding, latestUserText: String(options.messages.at(-1)?.content) };
  }, async () => ({}), () => win as never, undefined, ipc, undefined, undefined, undefined, pilot);
  cleanupHost = () => {
    activeChatTargetRegistry.clearActive(sender as never);
    for (const runId of writtenCalls) cancelPendingApprovalsForRun(runId);
  };
  const select = (sessionId: string) => activeChatTargetRegistry.setActive({ sender: sender as never, sessionId, mode: "code", rendererTargetId: "fixture-" + sessionId });
  const launch = async (sessionId: string, userText: string) => {
    select(sessionId);
    const ack = await routes.get(IPC.AGUI_RUN)!({ sender, senderFrame: sender.mainFrame },
      { sessionId, mode: "code", messages: [{ role: "user", content: userText }] });
    writtenCalls.add(ack.runId);
    return ack.runId as string;
  };
  const approvals = (): ApprovalRequest[] => [...new Map(sender.send.mock.calls.filter(([channel]) => channel === IPC.PERMISSION_APPROVAL_REQUEST)
    .map(([, card]) => [card.id, card as ApprovalRequest])).values()];
  const terminal = (runId: string) => sender.send.mock.calls.filter(([channel, packet]) =>
    channel === IPC.AGUI_EVENT && packet.runId === runId && (packet.type === "RUN_FINISHED" || packet.type === "RUN_ERROR"))
    .at(-1)?.[1];
  return { sender, routes, launch, approvals, terminal };
}

it("defaults off and declines same or nested repo-relative directories on independent worktrees", async (t) => {
  native(t);
  expect(pilot.status(ids[0])).toEqual({ state: "off" });
  await expect(arm("src", "src")).resolves.toEqual({ state: "blocked", reason: "directory_overlap" });
  await expect(arm("src", "src/panel")).resolves.toEqual({ state: "blocked", reason: "directory_overlap" });
  expect(pilot.status(ids[0])).toEqual({ state: "off" });
});

it("requires real scope confirmation before enabling, then blocks a normally rebound pair without reverting to ordinary writes", async (t) => {
  native(t);
  const sawScope: string[] = [];
  await expect(pilot.enable(chosen(), async scopes => { sawScope.push(...scopes.map(item => item.relativeDirectory)); return false; }))
    .resolves.toEqual({ state: "blocked", reason: "not_confirmed" });
  expect(sawScope).toEqual(["src", "docs"]);
  expect(pilot.status(ids[0])).toEqual({ state: "off" });
  expect((await arm()).state).toBe("on");
  chats.setWorkspaceBinding(ids[0], { workspaceRoot: primary, displayName: "Fixture now primary", boundAt: 11 });
  expect(pilot.status(ids[0])).toEqual({ state: "blocked", reason: "binding_changed" });
  expect(pilot.status(ids[1])).toEqual({ state: "blocked", reason: "binding_changed" });
  const h = host();
  const run = await h.launch(ids[0], "Update the calendar");
  await expect.poll(() => h.terminal(run)?.code).toBe("CODE_WRITE_PILOT_STALE");
  expect(wire.llm).not.toHaveBeenCalled();
  expect(h.approvals()).toEqual([]);
  expect(fs.readFileSync(path.join(primary, "src/calendar.txt"), "utf8")).toBe(seed);
});

it("runs two top-level Code turns together, waits for both original write approvals, and changes only each approved directory", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  const turns = new Map<string, number>(), seen = new Map<string, ToolSpec[]>();
  wire.llm.mockImplementation(async (_vendor: unknown, _layers: unknown, messages: { content: string }[], tools: ToolSpec[]) => {
    const label = messages.find(m => m.content === "Update the first calendar" || m.content === "Update the second calendar")?.content;
    if (!label) return modelReply();
    seen.set(label, tools);
    const rounds = (turns.get(label) ?? 0) + 1; turns.set(label, rounds);
    const alpha = label.includes("first");
    return modelReply(rounds === 1 ? [write(alpha ? "src" : "docs", alpha ? first : second)] : []);
  });
  const h = host(), a = await h.launch(ids[0], "Update the first calendar"), b = await h.launch(ids[1], "Update the second calendar");
  await expect.poll(() => h.approvals().map(card => card.runId).sort()).toEqual([a, b].sort());
  expect(h.approvals().map(card => [card.toolId, card.risk])).toEqual([["write_file", "fs-write"], ["write_file", "fs-write"]]);
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(right, "docs/calendar.txt"), "utf8")).toBe(seed);
  for (const tools of seen.values()) {
    expect(tools.map(tool => tool.name)).toContain("write_file");
    expect(tools.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["bulk_fixture_edit"]));
    expect(tools.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["delegate_agent"]));
    expect(tools.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["write_plan"]));
  }
  wire.barrier = true;
  for (const card of h.approvals()) expect(answerApproval(card.id, true)).toBe(true);
  await expect.poll(() => [h.terminal(a)?.result?.status, h.terminal(b)?.result?.status], { timeout: 5000 }).toEqual(["success", "success"]);
  const windows = [path.join(left, "src"), path.join(right, "docs")].map(root => wire.native.filter(item => item.root === root));
  expect(windows.map(events => events.map(e => e.phase))).toEqual([["start", "receipt"], ["start", "receipt"]]);
  expect(Math.max(...windows.map(events => events[0].at))).toBeLessThan(Math.min(...windows.map(events => events[1].at)));
  console.info("[code-write-pilot-native-commit-overlap]", JSON.stringify(windows.map(events =>
    events.map(e => ({ phase: e.phase, at: e.at })))));
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(first);
  expect(fs.readFileSync(path.join(right, "docs/calendar.txt"), "utf8")).toBe(second);
  expect(fs.readFileSync(path.join(left, "docs/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(right, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(primary, "src/calendar.txt"), "utf8")).toBe(seed);
});

it("a normal rebind or cancel while the ordinary write approval is open cannot write under the old selection", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  wire.llm.mockResolvedValueOnce(modelReply([write("src", first)]));
  const h = host(), a = await h.launch(ids[0], "Update the first calendar");
  await expect.poll(() => h.approvals().length).toBe(1);
  chats.setWorkspaceBinding(ids[0], { workspaceRoot: primary, displayName: "Fixture now primary", boundAt: 11 });
  await expect.poll(() => h.terminal(a)?.result?.status).toBe("cancelled");
  expect(answerApproval(h.approvals()[0].id, true)).toBe(false);
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(primary, "src/calendar.txt"), "utf8")).toBe(seed);
});

it("does not ask for approval or reopen the existing writer when a task selects the other ordinary directory", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  wire.llm.mockResolvedValueOnce(modelReply([write("docs", first)])).mockResolvedValue(modelReply());
  const h = host(), a = await h.launch(ids[0], "Update the first calendar");
  await expect.poll(() => h.terminal(a)?.result?.status).toBe("success");
  expect(h.approvals()).toEqual([]);
  expect(wire.native).toEqual([]);
  expect(fs.readFileSync(path.join(left, "docs/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
});

it("keeps ordinary Code sends serial when neither bound task turns on the pilot", async (t) => {
  native(t);
  wire.llm.mockResolvedValueOnce(modelReply([write("src", first)])).mockResolvedValue(modelReply());
  const h = host(), one = await h.launch(ids[0], "Update the first calendar");
  await expect.poll(() => h.approvals().length).toBe(1);
  const two = await h.launch(ids[1], "Update the second calendar");
  expect(h.approvals()[0].runId).toBe(one);
  await new Promise(resolve => setTimeout(resolve, 120));
  expect(wire.llm).toHaveBeenCalledTimes(1);
  expect(answerApproval(h.approvals()[0].id, true)).toBe(true);
  await expect.poll(() => [h.terminal(one)?.result?.status, h.terminal(two)?.result?.status]).toEqual(["success", "success"]);
  expect(wire.native).toEqual([]); // The ordinary writer was not silently switched.
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(first);
});

it("refuses a pilot whose saved model is not a no-credential loopback model before any provider request", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  const h = host({ baseUrl: "https://provider.invalid/v1" });
  await expect(h.launch(ids[0], "Update the first calendar")).rejects.toThrow("CODE_WRITE_PILOT_LOCAL_MODEL_REQUIRED");
  expect(wire.llm).not.toHaveBeenCalled();
  expect(h.approvals()).toEqual([]);
});

it("does not silently run unscoped if selection is stopped while that pilot run is being prepared", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  const h = host({ beforeBuild: () => { pilot.stop(ids[0]); } });
  await expect(h.launch(ids[0], "Update the first calendar")).rejects.toThrow("CODE_WRITE_PILOT_STALE");
  expect(wire.llm).not.toHaveBeenCalled();
  expect(h.approvals()).toEqual([]);
});

it("enters cancellation while a real helper is active and retains the task lease until helper close is observed", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  wire.llm.mockResolvedValueOnce(modelReply([write("src", first)])).mockResolvedValue(modelReply());
  const h = host(), a = await h.launch(ids[0], "Update the first calendar");
  await expect.poll(() => h.approvals().length).toBe(1);
  const sibling = chats.createSession({ mode: "code", title: "Fixture ordinary third task" });
  chats.setWorkspaceBinding(sibling.id, { workspaceRoot: primary, displayName: "Fixture main tree", boundAt: 30 });
  wire.barrier = true; // Delay before the existing commit frame is sent, independent of approvals.
  wire.holdNativeClose = true; // The real child still closes; deliver the OS observation explicitly.
  const priorCard = h.approvals()[0];
  answerApproval(priorCard.id, true);
  await expect.poll(() => wire.commits.length, { timeout: 5000 }).toBe(1);
  h.routes.get(IPC.AGUI_CANCEL)!({ sender: h.sender, senderFrame: h.sender.mainFrame }, a);
  await expect.poll(() => wire.closeNotifications.length, { timeout: 5000 }).toBe(1);
  const b = await h.launch(sibling.id, "Read the ordinary calendar after the trial");
  await new Promise(resolve => setTimeout(resolve, 1200)); // exceeds the legacy helper release fallback bound
  expect(wire.llm).toHaveBeenCalledTimes(1);
  expect(h.terminal(a)).toBeUndefined();
  wire.holdNativeClose = false;
  wire.closeNotifications.shift()!();
  await expect.poll(() => h.terminal(a)?.result?.status).toBe("cancelled");
  await expect.poll(() => h.terminal(b)?.result?.status, { timeout: 5000 }).toBe("success");
  expect(wire.native).toEqual([]);
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(path.join(primary, "src/calendar.txt"), "utf8")).toBe(seed);
});

it("an already approved Code plan still requires the distinct write_file approval", async (t) => {
  native(t);
  expect((await arm()).state).toBe("on");
  expect(enterPlanDiscussing(ids[0], left).ok).toBe(true);
  const plan = "Update the approved calendar file.\n", file = getPlanPath(ids[0]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, plan);
  markPlanWritten(ids[0]);
  expect(moveToReview(ids[0])).toBe(true);
  expect(approvePlan(ids[0], recordPlanPreview(ids[0], getPlanReview(ids[0]), plan), plan)).toBe(true);
  wire.llm.mockResolvedValueOnce(modelReply([write("src", first)])).mockResolvedValue(modelReply());
  const h = host(), a = await h.launch(ids[0], "Implement my approved calendar plan");
  await expect.poll(() => h.approvals().length).toBe(1);
  expect(h.approvals()[0]).toMatchObject({ toolId: "write_file", runId: a, approvalTarget: path.join(left, "src", "calendar.txt") });
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(answerApproval(h.approvals()[0].id, false)).toBe(true);
  await expect.poll(() => h.terminal(a)?.result?.status).toBe("success");
  expect(wire.native).toEqual([]);
  expect(fs.readFileSync(path.join(left, "src/calendar.txt"), "utf8")).toBe(seed);
  expect(fs.readFileSync(file, "utf8")).toBe(plan);
});

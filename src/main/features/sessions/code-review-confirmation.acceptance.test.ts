import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { SavedModelProfile } from "../../model/config/model-catalog";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodeGitApi } from "../../../preload/workspace";
import { resolveRuntimeProfile, within } from "../../base/identity/runtime-profile";
import { initializeStorageContext } from "../../base/storage/storage-context";
import { createIpcScope, type IpcScopeMainLike } from "../../base/ipc/ipc-scope";
import { buildAgentRunOptions, type BuildOptionsDeps } from "../../agent/runtime/build-options";
import { prepareAgentLoopRun } from "../../agent/runtime/adapter/run-preparation";
import { openTaskModelBudget } from "../../agent/runtime/task-model-budget-owner";
import type { OfflineReviewerRequest } from "../../agent/runtime/independent-reviewer-offline";
import type { ChatMessage } from "../../model/providers/types";
import { createActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { createGitService } from "../../platform/git/git-service";
import { createCodeReviewConfirmation, createLocalCodeReviewConfirmation } from "./code-review-confirmation";
import { registerCodeReviewConfirmationIpc } from "./code-review-confirmation-ipc";
import {createWorkspaceBindingOwner} from "./workspace-binding-owner";
import {selectFixtureWorkspace,captureFixtureWorkspace} from "./retrieval-fixture-grants.test-support";

const appMock = vi.hoisted(() => ({ data: "" }));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => appMock.data, on: () => undefined } }));
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const file = "settings.mjs", other = "presentation.mjs", image = "picture.bin", large = "long.txt";
const stagedLine = "export const retries = 3;";
const wholeLine = "export const waitMs = 150;";
const reasonCode = "boundary-condition" as const;
const hostNote = "边界值或空值没处理好时，结果可能不对";
let isolation: string;
const temp = fs.realpathSync.native(os.tmpdir());
let dispose: (() => Promise<void>) | undefined;
let network: ReturnType<typeof vi.fn>, sequence = 0;

beforeAll(() => {
  isolation = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, "p21-code-review-confirmation-")));
  const profile = resolveRuntimeProfile({ isPackaged: false, env: {}, argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolation],
    productionAppData: path.join(temp, "unused-p21-production-appdata") });
  appMock.data = initializeStorageContext(profile).dataRoot;
  fs.mkdirSync(appMock.data, { recursive: true });
});

beforeEach(() => {
  network = vi.fn(async () => { throw Error("Offline confirmation fixture prohibits network"); });
  vi.stubGlobal("fetch", network);
});
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => {
  if (!within(temp, isolation) || path.dirname(isolation) !== temp || !path.basename(isolation).startsWith("p21-code-review-confirmation-"))
    throw Error("Refusing to remove a non-fixture directory");
  fs.rmSync(isolation, { recursive: true, force: true });
});

async function setup({ wired = true, local = false, preferred = "" } = {}) {
  const id = ++sequence, root = path.join(isolation, "repo-" + id);
  fs.mkdirSync(root);
  const parent = new AbortController();
  const git = (...args: string[]): string => execFileSync("git", [
    "-c", "core.autocrlf=false", "-c", "user.name=Offline Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: root, windowsHide: true, encoding: "utf8", env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  } });
  const write = (name: string, contents: string | Buffer) => fs.writeFileSync(path.join(root, name), contents);
  git("init", "--initial-branch=main", "--template=");
  write(file, "export const retries = 2;\nexport const waitMs = 100;\n");
  write(other, "export const label = 'before';\n");
  write(image, Buffer.from([0, 1, 2, 3]));
  write(large, "before\n");
  git("add", "--", file, other, image, large);
  git("commit", "--no-gpg-sign", "-m", "Synthetic local base");
  const baseRevision = git("rev-parse", "HEAD").trim();
  write(file, stagedLine + "\nexport const waitMs = 100;\n");
  git("add", "--", file);
  write(file, stagedLine + "\n" + wholeLine + "\n");
  write(other, "export const label = 'OUTSIDE_SELECTED_FILES';\n");
  write(image, Buffer.from([0, 2, 4, 6]));
  write(large, Array.from({ length: 240 }, (_, line) => "after row " + line).join("\n") + "\n");
  write("untracked.mjs", "export const theme = 'blue';\n");
  const sessionId = "confirmation-session-" + id, runId = "confirmation-run-" + id;
  const owner=createWorkspaceBindingOwner();owner.created(sessionId,"code",false);
  let binding=selectFixtureWorkspace(owner,sessionId,fs.realpathSync.native(root),100+id,"Fixture");
  const session = () => ({ id: sessionId, title: "Synthetic Code session", mode: "code" as const,
    workspaceBinding: captureFixtureWorkspace(owner,sessionId,"code")?.binding, schemaVersion: 1 as const, identityId: null, createdAt: 1, updatedAt: 1, messages: [] });
  const gitService = createGitService({ getSession: received => received === sessionId ? session() : null,
    resolveExecutable: async () => ({ command: "git", source: "system", version: "fixture" }) });
  const load = () => ({ provider: "OpenAI", model: "synthetic-parent", baseUrl: "https://unused-fixture.invalid/v1",
    apiKey: "", explicitTransport: "openai", contextWindowTokens: 128_000 });
  const dependencies = {
    captureWorkspaceBindingForRun: (id:string,mode:string) => captureFixtureWorkspace(owner,id,mode), loadModelSettings: load,
    chatRequestTimeoutMs: 2_000, normalizeChatMessages: (messages: ReadonlyArray<unknown>) => messages as ChatMessage[],
    toolRegistry: { getEnabled: () => [], getEnabledToolsForMode: () => [] },
    loadGeneralSettings: () => ({}), loadUserProfile: () => ({ nickname: "Fixture" }),
    buildToolSystemPrompt: () => "", buildSoulSystemBasePrompt: () => "", buildModePrompt: () => "",
    buildEnvironmentContext: () => "", buildRelationshipContext: async () => "", buildAlwaysOnContext: async () => "",
    buildToneInjection: () => "", } as unknown as BuildOptionsDeps;
  const built = await buildAgentRunOptions({ mode: "code", executionMode: "code", sessionId, messages: [
    { role: "user", content: "PARENT_HISTORY_SENTINEL" }, { role: "assistant", content: "Earlier synthetic reply." },
    { role: "user", content: "Review the selected changes." },
  ] }, dependencies);
  const options = { ...built.options, runId, conversationMode: "code" as const };
  const prepared = await prepareAgentLoopRun(options, parent.signal);
  const budget = openTaskModelBudget(prepared.runStore, runId, sessionId, options.settings.contextWindowTokens);
  const send = vi.fn(async (_request: OfflineReviewerRequest, _signal: AbortSignal): Promise<unknown> => ({
    findings: [{ path: file, line: 1, reasonCode }], usage: { input: 40, output: 8 },
  }));
  let fixture = { destinationId: "p21-local-review", modelId: "fixture-v1", send };
  const run = { built: { ...built, options }, baseRevision, budget, signal: parent.signal };
  let activeRun: typeof run | undefined = run;
  type TestChat = EventEmitter & { id: number; mainFrame: object; isDestroyed: () => boolean };
  const chat: TestChat = Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false });
  const target = createActiveChatTargetRegistry();
  const setTarget = (mode: "work" | "chat" | "code" = "code", session = sessionId, page = "p21-current") => {
    target.setActive({ sender: chat as unknown as Electron.WebContents, sessionId: session, rendererTargetId: page, mode });
  };
  setTarget();
  let now = 0;
  const budgetLifetime = new AbortController();
  const localRun = { built: run.built, signal: run.signal, getBudget: () => budget, budgetSignal: budgetLifetime.signal };
  let localModels: SavedModelProfile[] = [];
  const localLeases = new Map<AbortController, { id: string; snapshot: string }>();
  const acquireLocalModelLease = (id: string) => {
    const candidate = localModels.find(item => item.id === id);
    if (!candidate) return undefined;
    const lease = new AbortController();
    localLeases.set(lease, { id, snapshot: JSON.stringify(candidate) });
    return { signal: lease.signal, release: () => { localLeases.delete(lease); } };
  };
  const bindingFor = (received: string) => captureFixtureWorkspace(owner,received,"code")?.binding;
  const controller = !wired ? undefined : local
    ? createLocalCodeReviewConfirmation({ git: gitService, currentRun: received => received === sessionId && activeRun ? localRun : undefined,
        binding: bindingFor, preferredLocalModelId: () => preferred, getLocalModelProfiles: () => localModels, acquireLocalModelLease, now: () => now })
    : createCodeReviewConfirmation({ git: gitService, currentRun: received => received === sessionId ? activeRun : undefined,
        binding: bindingFor, currentFixture: () => fixture, now: () => now });
  const handlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown> | unknown>();
  const transport: IpcScopeMainLike = {
    on: () => undefined, removeListener: () => undefined, removeHandler: name => handlers.delete(name),
    handle: (name, listener) => { handlers.set(name, listener); },
  };
  const ipc = createIpcScope(transport);
  const registration = registerCodeReviewConfirmationIpc({ ipc, controller, getChatContents: () => chat, getActiveTarget: () => target.getActive(), captureTargetSignal: () => target.captureActiveSignal() });
  const bridge = (frame: () => object = () => chat.mainFrame) => createCodeGitApi({
    invoke: async (channel, payload) => {
      const handler = handlers.get(channel);
      if (!handler) throw Error("Preload has no matching Main handler");
      return handler({ sender: chat, senderFrame: frame() }, payload);
    }, on: () => undefined, removeListener: () => undefined,
  });
  dispose = async () => {
    registration.dispose(); ipc.dispose(); target.dispose(); parent.abort(); budgetLifetime.abort(); owner.dispose();
    prepared.runStore.markTerminal(runId, "completed");
    await gitService.dispose();
  };
  const api = bridge();
  const preview = async (paths = [file], view: "workspace" | "staged" = "workspace") => {
    const result = await api.previewReadOnlyReview({ sessionId, paths, view });
    if (result.status !== "preview") throw Error("Expected preview, got " + result.status);
    return result;
  };
  const ticket = (previewId: string) => ({ sessionId, previewId });
  return { root, baseRevision, sessionId, write, git, preview, ticket, api, bridge, target, setTarget, send, parent, budget, prepared, runId,
    initialBudget: prepared.runStore.readTaskModelBudget(runId, sessionId),
    latestBudget: () => prepared.runStore.readTaskModelBudget(runId, sessionId),
    changeFixture: () => { fixture = { ...fixture, modelId: "fixture-v2" }; },
    rebase: () => {
      git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Synthetic new base");
      activeRun = { ...run, baseRevision: git("rev-parse", "HEAD").trim() };
    },
    changeBinding: () => { binding=selectFixtureWorkspace(owner,sessionId,binding.workspaceRoot,binding.boundAt+1,binding.displayName); },
    setLocalModels: (profiles: SavedModelProfile[]) => {
      localModels = profiles;
      for (const [lease, { id, snapshot }] of localLeases) {
        if (JSON.stringify(profiles.find(item => item.id === id)) !== snapshot) lease.abort();
      }
    },
    advanceHead: () => git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Move real base without modifying scope"),
    revoke: () => { activeRun = undefined; },
    advance: (ms: number) => { now += ms; },
  };
}

async function withLocalModel(run: (model: SavedModelProfile, calls: { path?: string; body: Record<string, unknown> }[]) => Promise<void>,
    respond?: (response: ServerResponse, calls: { path?: string; body: Record<string, unknown> }[]) => void) {
  const calls: { path?: string; body: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      calls.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      if (respond) return respond(response, calls);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ findings: [{ path: file, line: 1, reasonCode }] }) } }],
        usage: { prompt_tokens: 40, completion_tokens: 8 } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const bound = server.address();
    if (!bound || typeof bound === "string") throw Error("Missing loopback validation address");
    await run({ id: "selected-model", displayName: "Synthetic local choice", provider: getCustomEndpointProvider("local"),
      explicitTransport: "openai", apiKey: "", baseUrl: "http://127.0.0.1:" + bound.port + "/v1", model: "synthetic-review-v1",
      contextWindowTokens: 64_000 }, calls);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}

describe("Code Main + preload offline review confirmation", () => {
  it("本地审查预选只用于界面，未显式选择仍按本地规则预览，模型移除后清除预选", async () => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({local:true, preferred:model.id});
      f.setLocalModels([model]);
      expect(await f.api.listReadOnlyReviewLocalModels(f.sessionId)).toEqual([{
        profileId:model.id, label:model.displayName, modelId:model.model, url:model.baseUrl + "/chat/completions", preferred:true,
      }]);
      expect((await f.preview([file], "staged")).destination.provider).toBe("local-rules");
      f.setLocalModels([]);
      expect(await f.api.listReadOnlyReviewLocalModels(f.sessionId)).toEqual([]);
      expect(calls).toHaveLength(0);
    });
  });
  it("requires distinct selection and one confirmation before a clean request to the pinned local model", async () => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model, { ...model, id: "with-key", apiKey: "DUMMY_VALUE_NOT_A_SECRET" },
        { ...model, id: "off-device", baseUrl: "http://localhost:11434/v1" }]);
      expect(await f.api.listReadOnlyReviewLocalModels(f.sessionId)).toEqual([
        { profileId: "selected-model", label: "Synthetic local choice", modelId: "synthetic-review-v1",
          url: model.baseUrl + "/chat/completions" },
      ]);
      expect((await f.preview([file], "staged")).destination.provider).toBe("local-rules");
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      expect(pending.status).toBe("preview");
      if (pending.status !== "preview") throw Error("Missing model review preview");
      expect(pending.destination).toEqual({ provider: "local-model", profileId: model.id, modelId: model.model, url: model.baseUrl + "/chat/completions" });
      expect(JSON.stringify(pending)).not.toContain(stagedLine);
      expect(calls).toHaveLength(0);
      expect(f.latestBudget()).toEqual(f.initialBudget);
      const ticket = f.ticket(pending.previewId);
      expect(await f.api.confirmReadOnlyReview(ticket)).toEqual({ status: "reviewed", coverage: pending.coverage,
        findings: [{ path: file, line: 1, reasonCode, note: hostNote }] });
      expect(await f.api.confirmReadOnlyReview(ticket)).toEqual({ status: "stale" });
      expect(calls).toHaveLength(1);
      expect(calls[0].path).toBe("/v1/chat/completions");
      const wire = calls[0].body;
      expect(Object.keys(wire).sort()).toEqual(["max_tokens", "messages", "model", "stream"]);
      expect(wire.model).toBe(model.model);
      expect(wire.stream).toBe(false);
      expect(JSON.stringify(wire)).toContain(stagedLine);
      for (const absent of ["PARENT_HISTORY_SENTINEL", "OUTSIDE_SELECTED_FILES", wholeLine, "DUMMY_VALUE_NOT_A_SECRET"]) {
        expect(JSON.stringify(wire).includes(absent)).toBe(false);
      }
      expect(f.latestBudget()).toMatchObject({ charged: 48, attempts: 1 });
    });
  });

  it("cancels a real in-flight loopback reply and cannot consume its ticket again", async () => {
    let modelReceived!: () => void;
    let receiverClosed!: () => void;
    const received = new Promise<void>(resolve => { modelReceived = resolve; });
    const closed = new Promise<void>(resolve => { receiverClosed = resolve; });
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      const ticket = f.ticket(pending.previewId);
      const result = f.api.confirmReadOnlyReview(ticket);
      await received;
      expect(await f.api.cancelReadOnlyReview(ticket)).toEqual({ status: "cancelled" });
      expect(await result).toEqual({ status: "cancelled" });
      await closed;
      expect(await f.api.confirmReadOnlyReview(ticket)).toEqual({ status: "stale" });
      expect(calls).toHaveLength(1);
      expect(f.latestBudget()).toMatchObject({ attempts: 1 });
    }, response => {
      response.once("close", receiverClosed);
      modelReceived();
    });
  });

  it("sends nothing to the selected local model if the shared parent ledger is exhausted", async () => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      f.budget.reserve({ estimatedInput: 500_000, maxOutput: 8 }).settle({ input: 499_995, output: 5 });
      f.budget.reserve({ estimatedInput: 267_500, maxOutput: 8 }).settle({ input: 267_499, output: 1 });
      const before = f.latestBudget();
      expect(await f.api.confirmReadOnlyReview(f.ticket(pending.previewId))).toEqual({ status: "budget" });
      expect(calls).toHaveLength(0);
      expect(f.latestBudget()).toEqual(before);
    });
  });

  it("retires a model confirmation when the selected profile descriptor changes", async () => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      f.setLocalModels([{ ...model, model: "synthetic-replacement" }]);
      expect(await f.api.confirmReadOnlyReview(f.ticket(pending.previewId))).toEqual({ status: "stale" });
      expect(calls).toHaveLength(0);
      expect(f.latestBudget()).toEqual(f.initialBudget);
    });
  });

  it.each(["edit", "delete"] as const)("cannot revive an unconsumed model review confirmation after %s and restore", async change => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      f.setLocalModels(change === "edit" ? [{ ...model, contextWindowTokens: 32_768 }] : []);
      f.setLocalModels([model]);
      expect(await f.api.confirmReadOnlyReview(f.ticket(pending.previewId))).toEqual({ status: "stale" });
      expect(calls).toHaveLength(0);
      expect(f.latestBudget()).toEqual(f.initialBudget);
      const rules = await f.preview([file], "staged");
      f.setLocalModels([]);
      expect(await f.api.confirmReadOnlyReview(f.ticket(rules.previewId))).toMatchObject({ status: "reviewed" });
      expect(calls).toHaveLength(0);
    });
  });

  it("closes an unfinished loopback request when a selected profile is edited", async () => {
    let received!: () => void;
    let disconnected!: () => void;
    const request = new Promise<void>(resolve => { received = resolve; });
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      const result = f.api.confirmReadOnlyReview(f.ticket(pending.previewId));
      await request;
      f.setLocalModels([{ ...model, contextWindowTokens: 32_768 }]);
      f.setLocalModels([model]);
      // The fixture never sends a reply. The only completion here is Main closing its real request.
      const closeDeadline = AbortSignal.timeout(1_500);
      await expect(Promise.race([closed.then(() => true), new Promise(resolve => closeDeadline.addEventListener("abort", () => resolve(false), { once: true }))])).resolves.toBe(true);
      expect(await result).toEqual({ status: "stale" });
      expect(calls).toHaveLength(1);
      expect(f.latestBudget()).toMatchObject({ attempts: 1 });
    }, response => { response.once("close", disconnected); received(); });
  }, 5_000);

  it("does not follow a local service redirect or retry a confirmed review", async () => {
    await withLocalModel(async (model, calls) => {
      const f = await setup({ local: true });
      f.setLocalModels([model]);
      const pending = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged", localModelProfileId: model.id });
      if (pending.status !== "preview") throw Error("Missing model review preview");
      expect(await f.api.confirmReadOnlyReview(f.ticket(pending.previewId))).toEqual({ status: "failed" });
      expect(calls.map(call => call.path)).toEqual(["/v1/chat/completions"]);
      expect(f.latestBudget()).toMatchObject({ attempts: 1 });
    }, response => { response.writeHead(302, { Location: "/other-local-path" }); response.end(); });
  });

  it("does not open the review without a registered controller", async () => {
    const f = await setup({ wired: false });
    expect(await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "workspace" })).toEqual({ status: "unavailable" });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.latestBudget()).toEqual(f.initialBudget);
  });

  it("reports an added conflict marker through the confirmed local Code entry without a model or diff in the response", async () => {
    const f = await setup({ local: true });
    f.write(file, [stagedLine, "<<<<<<< fixture", wholeLine].join("\n") + "\n");
    f.git("add", "--", file);
    f.write(file, [stagedLine, wholeLine, ">>>>>>> unstaged only"].join("\n") + "\n");
    const before = f.git("diff", "HEAD");
    expect(await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "workspace" })).toEqual({ status: "invalid-scope" });
    const review = await f.preview([file], "staged");
    expect(review.destination).toEqual({ provider: "local-rules", destinationId: "this-device", checkId: "conflict-markers" });
    expect(review.scope.baseRevision).toBe(f.baseRevision);
    expect(JSON.stringify(review)).not.toContain("<<<<<<< fixture");
    expect(f.latestBudget()).toEqual(f.initialBudget);
    const confirmed = await f.api.confirmReadOnlyReview(f.ticket(review.previewId));
    expect(confirmed).toEqual({
      status: "reviewed", coverage: review.coverage,
      findings: [{ path: file, line: 2, reasonCode: "unresolved-merge-marker", note: "这行可能留有未解决的合并冲突标记" }],
    });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.git("diff", "HEAD")).toBe(before);
  });

  it("declines an unexpected Git attributes object before a staged review", async () => {
    const f = await setup({ local: true });
    fs.mkdirSync(path.join(f.root, ".git", "info", "attributes"), { recursive: true });
    const answer = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged" });
    expect(answer.status).toBe("invalid-scope");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("declines a repository with indirect Git configuration in the local-only review", async () => {
    const f = await setup({ local: true });
    f.write("fixture-review.conf", "[core]\n\tabbrev = 8\n");
    f.git("config", "--local", "--add", "include.path", "../fixture-review.conf");
    const answer = await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths: [file], view: "staged" });
    expect(answer).toEqual({ status: "invalid-scope" });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("retires a local preview when the physical Git HEAD changes with the same files and run", async () => {
    const f = await setup({ local: true });
    const pending = await f.preview([file], "staged");
    f.advanceHead();
    expect(await f.api.confirmReadOnlyReview(f.ticket(pending.previewId))).toEqual({ status: "stale" });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("shows only approved path ranges, holds for confirmation, and consumes the exact ticket once", async () => {
    const f = await setup();
    const before = f.git("diff", "HEAD");
    const common = await f.preview();
    expect(common).toEqual({
      status: "preview", previewId: expect.any(String), expiresInMs: 60_000,
      scope: { workspaceRoot: f.root, baseRevision: f.baseRevision, view: "workspace", paths: [file] },
      destination: { provider: "offline-fixture", destinationId: "p21-local-review", modelId: "fixture-v1" },
      coverage: { partial: false, included: [{ path: file, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2 }] }], omitted: [] },
    });
    expect(JSON.stringify(common)).not.toMatch(/retry|waitMs|OUTSIDE_SELECTED_FILES|PARENT_HISTORY_SENTINEL/u);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.latestBudget()).toEqual(f.initialBudget);
    const ticket = f.ticket(common.previewId);
    const [first, second] = await Promise.all([f.api.confirmReadOnlyReview(ticket), f.api.confirmReadOnlyReview(ticket)]);
    expect(first).toEqual({ status: "reviewed", coverage: common.coverage, findings: [{ path: file, line: 1, reasonCode, note: hostNote }] });
    expect(second).toEqual({ status: "stale" });
    expect(f.send).toHaveBeenCalledOnce();
    const body = f.send.mock.calls[0][0];
    expect(body.files.map(value => value.path)).toEqual([file]);
    expect(JSON.stringify(body)).toContain(wholeLine);
    expect(JSON.stringify(body)).not.toMatch(/OUTSIDE_SELECTED_FILES|PARENT_HISTORY_SENTINEL|"tools"/u);
    expect(f.git("diff", "HEAD")).toBe(before);
    expect(f.latestBudget()).toMatchObject({ charged: 48, attempts: 1 });
    expect(JSON.stringify(f.prepared.runStore.get(f.runId))).not.toContain(wholeLine);
  });

  it.each(["note", "reasonCode"] as const)("never returns a short diff accidentally supplied as a %s", async field => {
    const f = await setup();
    const { previewId } = await f.preview();
    let echoed = "";
    f.send.mockImplementationOnce(async request => {
      echoed = request.files[0].patch.trim();
      expect(echoed.length > 0 && echoed.length <= 500).toBe(true);
      return { findings: [{ path: file, line: 1, [field]: echoed }], usage: { input: 40, output: 8 } };
    });
    const result = await f.api.confirmReadOnlyReview(f.ticket(previewId));
    // A failed test must report only the boolean, not the patch from the fixture.
    expect(JSON.stringify(result).includes(JSON.stringify(echoed))).toBe(false);
    expect(result.status).toBe("invalid-reply");
    expect(JSON.stringify(f.prepared.runStore.get(f.runId)).includes(JSON.stringify(echoed))).toBe(false);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.latestBudget()).toMatchObject({ charged: 48, attempts: 1 });
  });

  it("uses the staged view and discloses omitted binary or truncated paths before confirmation", async () => {
    const f = await setup();
    const staged = await f.preview([file], "staged");
    expect(staged.scope.view).toBe("staged");
    expect(await f.api.confirmReadOnlyReview(f.ticket(staged.previewId))).toMatchObject({ status: "reviewed" });
    expect(JSON.stringify(f.send.mock.calls[0][0])).toContain(stagedLine);
    expect(JSON.stringify(f.send.mock.calls[0][0])).not.toContain(wholeLine);
    const existing = await f.preview([file, image, large]);
    expect(existing.coverage).toEqual({
      partial: true, included: [{ path: file, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2 }] }],
      omitted: [{ path: image, reason: "binary" }, { path: large, reason: "truncated" }],
    });
    expect(await f.api.confirmReadOnlyReview(f.ticket(existing.previewId))).toMatchObject({ status: "reviewed", coverage: { partial: true } });
    expect(f.send.mock.calls[1][0].files.map(value => value.path)).toEqual([file]);
  });

  it("refuses empty or untracked scope without a model request", async () => {
    const f = await setup();
    for (const paths of [[], ["untracked.mjs"], [file, "untracked.mjs"]]) {
      expect(await f.api.previewReadOnlyReview({ sessionId: f.sessionId, paths, view: "workspace" })).toEqual({ status: "invalid-scope" });
    }
    expect(f.send).not.toHaveBeenCalled();
  });

  it("limits preview and confirmation to the currently active Code main frame", async () => {
    const f = await setup();
    const body = { sessionId: f.sessionId, paths: [file], view: "workspace" as const };
    f.setTarget("work");
    expect(await f.api.previewReadOnlyReview(body)).toEqual({ status: "forbidden" });
    f.setTarget("code", "different-session");
    expect(await f.api.previewReadOnlyReview(body)).toEqual({ status: "forbidden" });
    f.setTarget("code");
    const accepted = await f.preview();
    expect(await f.bridge(() => ({})).confirmReadOnlyReview(f.ticket(accepted.previewId))).toEqual({ status: "forbidden" });
    expect(f.send).not.toHaveBeenCalled();
    f.setTarget("code", f.sessionId, "different-page");
    expect(await f.api.confirmReadOnlyReview(f.ticket(accepted.previewId))).toEqual({ status: "stale" });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("retires the preview when the user switches away and back to the same Code session", async () => {
    const f = await setup();
    const { previewId } = await f.preview();
    f.setTarget("code", "another-session");
    f.setTarget("code");
    const confirmation = await f.api.confirmReadOnlyReview(f.ticket(previewId));
    expect(confirmation.status).toBe("stale");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.latestBudget()).toEqual(f.initialBudget);
  });

  it("stops an ongoing review when the user leaves the Code session", async () => {
    const f = await setup();
    const { previewId } = await f.preview();
    let started!: (signal: AbortSignal) => void;
    let finish!: (result: unknown) => void;
    const invoked = new Promise<AbortSignal>(resolve => { started = resolve; });
    f.send.mockImplementationOnce((_request, signal) => {
      started(signal);
      return new Promise(resolve => { finish = resolve; });
    });
    const ongoing = f.api.confirmReadOnlyReview(f.ticket(previewId));
    const signal = await invoked;
    f.setTarget("code", "another-session");
    f.setTarget("code");
    finish({ findings: [] });
    const settled = await ongoing;
    expect(signal.aborted).toBe(true);
    expect(settled).toEqual({ status: "stale" });
  });

  it.each(["write", "changeFixture", "changeBinding", "rebase", "revoke"] as const)("does not invoke a model when %s invalidates a pending preview", async change => {
    const f = await setup();
    const preview = await f.preview();
    if (change === "write") f.write(file, "export const retries = 7;\n" + wholeLine + "\n");
    else f[change]();
    expect(await f.api.confirmReadOnlyReview(f.ticket(preview.previewId))).toEqual({ status: "stale" });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("supersedes the unconfirmed preview when the user selects another scope, without a charge", async () => {
    const f = await setup();
    const first = await f.preview([file]);
    const second = await f.preview([other], "workspace");
    expect(second.scope.paths).toEqual([other]);
    expect(await f.api.confirmReadOnlyReview(f.ticket(first.previewId))).toEqual({ status: "stale" });
    expect(await f.api.cancelReadOnlyReview(f.ticket(second.previewId))).toEqual({ status: "cancelled" });
    expect(await f.api.confirmReadOnlyReview(f.ticket(second.previewId))).toEqual({ status: "stale" });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("expires the one-time preview with no charge or content after 60 seconds", async () => {
    const f = await setup();
    const { previewId } = await f.preview();
    f.advance(60_000);
    expect(await f.api.confirmReadOnlyReview(f.ticket(previewId))).toEqual({ status: "stale" });
    expect(f.latestBudget()).toEqual(f.initialBudget);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("cancels a running review without returning late findings or retrying", async () => {
    const f = await setup();
    const { previewId } = await f.preview();
    let started!: (signal: AbortSignal) => void;
    const invoked = new Promise<AbortSignal>(resolve => { started = resolve; });
    f.send.mockImplementationOnce((_request, signal) => {
      started(signal);
      return new Promise(() => {});
    });
    const result = f.api.confirmReadOnlyReview(f.ticket(previewId));
    const signal = await invoked;
    expect(await f.api.cancelReadOnlyReview(f.ticket(previewId))).toEqual({ status: "cancelled" });
    expect(signal.aborted).toBe(true);
    expect(await result).toEqual({ status: "cancelled" });
    expect(await f.api.confirmReadOnlyReview(f.ticket(previewId))).toEqual({ status: "stale" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.latestBudget()).toMatchObject({ attempts: 1 });
  });

  it.each(["file", "fixture", "page"] as const)("discards the completed finding if %s changes while the fixture runs", async changed => {
    const f = await setup();
    const { previewId } = await f.preview();
    f.send.mockImplementationOnce(async () => {
      if (changed === "file") f.write(file, "export const retries = 6;\n" + wholeLine + "\n");
      if (changed === "fixture") f.changeFixture();
      if (changed === "page") f.setTarget("code", f.sessionId, "reloaded");
      return { findings: [{ path: file, line: 1, reasonCode }], usage: { input: 40, output: 8 } };
    });
    expect(await f.api.confirmReadOnlyReview(f.ticket(previewId))).toEqual({ status: "stale" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.latestBudget()).toMatchObject({ charged: 48, attempts: 1 });
  });

  it("uses the parent ledger and sends nothing after normal per-task budget exhaustion", async () => {
    const f = await setup();
    const { previewId } = await f.preview();
    f.budget.reserve({ estimatedInput: 500_000, maxOutput: 8 }).settle({ input: 499_995, output: 5 });
    f.budget.reserve({ estimatedInput: 267_500, maxOutput: 8 }).settle({ input: 267_499, output: 1 });
    const before = f.latestBudget();
    expect(await f.api.confirmReadOnlyReview(f.ticket(previewId))).toEqual({ status: "budget" });
    expect(f.latestBudget()).toEqual(before);
    expect(f.send).not.toHaveBeenCalled();
  });
});

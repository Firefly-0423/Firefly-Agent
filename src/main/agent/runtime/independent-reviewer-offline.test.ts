import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import { initializeStorageContext } from "../../base/storage/storage-context";
import { createGitService } from "../../platform/git/git-service";
import {createWorkspaceBindingOwner} from "../../features/sessions/workspace-binding-owner";
import {selectFixtureWorkspace,captureFixtureWorkspace} from "../../features/sessions/retrieval-fixture-grants.test-support";
import { createTaskModelBudget, currentTaskModelBudget, runInTaskModelBudget, type TaskModelBudgetSnapshot } from "../../model/context/task-model-budget";
import { runWithUsageAttribution, currentUsageAttribution } from "../../base/storage/usage-attribution";
import type { ChatMessage } from "../../model/providers/types";
import { buildAgentRunOptions, type BuildOptionsDeps } from "./build-options";
import { prepareAgentLoopRun } from "./adapter/run-preparation";
import { openTaskModelBudget } from "./task-model-budget-owner";
import { createOfflineIndependentReviewer, type OfflineReviewerApproval, type OfflineReviewerRequest } from "./independent-reviewer-offline";

const fakeApp = vi.hoisted(() => ({ data: "" }));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => fakeApp.data, on: () => undefined } }));
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const entry = "settings.mjs", sibling = "sibling.mjs", image = "sample.bin";
const stagedLine = "export const retryLimit = 3;";
const workingLine = "export const waitMs = 150;";
const privateParent = "P21_PARENT_NOT_FOR_REVIEWER";
const oldChild = "P21_PRIOR_CHILD_NOT_FOR_REVIEWER";
let isolation: string, sequence = 0;
let cleanup: (() => Promise<void>) | undefined;
let network: ReturnType<typeof vi.fn>;

beforeAll(() => {
  isolation = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "p21-reviewer-offline-")));
  const profile = resolveRuntimeProfile({ isPackaged: false, env: {}, argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolation],
    productionAppData: path.join(os.tmpdir(), "synthetic-production-unopened") });
  fakeApp.data = initializeStorageContext(profile).dataRoot;
  fs.mkdirSync(fakeApp.data, { recursive: true });
});
beforeEach(() => {
  network = vi.fn(async () => { throw Error("Offline fixture prohibits network"); });
  vi.stubGlobal("fetch", network);
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fs.rmSync(isolation, { recursive: true, force: true }));

async function setup(input: {staged?: boolean; files?: string[]} = {}) {
  const id = ++sequence;
  const root = path.join(isolation, "repo-" + id);
  fs.mkdirSync(root);
  const git = (...args: string[]): string => execFileSync("git", [
    "-c", "core.autocrlf=false", "-c", "user.name=Offline Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: root, windowsHide: true, encoding: "utf8", env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  } });
  const write = (file: string, contents: string | Buffer) => fs.writeFileSync(path.join(root, file), contents);
  git("init", "--initial-branch=main", "--template=");
  write(entry, "export const retryLimit = 2;\nexport const waitMs = 100;\n");
  write(sibling, "export const displayName = 'Before';\n");
  write(image, Buffer.from([0, 1, 2, 3]));
  git("add", "--", entry, sibling, image);
  git("commit", "--no-gpg-sign", "-m", "Synthetic fixture base");
  const baseRevision = git("rev-parse", "HEAD").trim();
  write(entry, stagedLine + "\nexport const waitMs = 100;\n");
  git("add", "--", entry);
  write(entry, stagedLine + "\n" + workingLine + "\n");
  write(sibling, "export const displayName = 'PRIVATE_OTHER_PATH';\n");
  write(image, Buffer.from([0, 99, 88, 3]));
  write("new-untracked.mjs", "export const name = 'NEW_UNTRACKED';\n");
  const conversationId = "review-main-" + id, runId = "review-run-" + id;
  const owner=createWorkspaceBindingOwner();owner.created(conversationId,"code",false);
  let binding=selectFixtureWorkspace(owner,conversationId,fs.realpathSync.native(root),id+100,"Synthetic");
  const session = () => ({ id: conversationId, title: "Synthetic Code session", mode: "code" as const, workspaceBinding: captureFixtureWorkspace(owner,conversationId,"code")?.binding,
    schemaVersion: 1 as const, identityId: null, createdAt: 1, updatedAt: 1, messages: [] });
  const gitService = createGitService({ getSession: id => id === conversationId ? session() : null,
    resolveExecutable: async () => ({ command: "git", source: "system", version: "fixture" }) });
  cleanup = async () => { owner.dispose(); await gitService.dispose(); };
  const load = () => ({ provider: "OpenAI", model: "offline-review-fixture", baseUrl: "https://review-fixture.invalid/v1", apiKey: "",
    explicitTransport: "openai", contextWindowTokens: 128_000 });
  const dependencies = {
    captureWorkspaceBindingForRun: (id:string,mode:string) => captureFixtureWorkspace(owner,id,mode), loadModelSettings: load,
    chatRequestTimeoutMs: 2_000, normalizeChatMessages: (messages: ReadonlyArray<unknown>) => messages as ChatMessage[],
    toolRegistry: { getEnabled: () => [], getEnabledToolsForMode: () => [] },
    skillRegistry: { getEnabled: () => [], getEnabledForMode: () => [], getBody: () => null },
    loadGeneralSettings: () => ({}), loadUserProfile: () => ({ nickname: "Fixture" }),
    buildToolSystemPrompt: () => "", buildSoulSystemBasePrompt: () => "", buildModePrompt: () => "",
    buildEnvironmentContext: () => "", buildRelationshipContext: async () => "", buildAlwaysOnContext: async () => oldChild,
    buildToneInjection: () => "", resolveSlashActivation: () => "",
    buildAutoInjectedSkillContext: () => "", buildSkillCatalog: () => "",
  } as unknown as BuildOptionsDeps;
  const built = await buildAgentRunOptions({ mode: "code", executionMode: "code", sessionId: conversationId, messages: [
    { role: "user", content: privateParent }, { role: "assistant", content: oldChild }, { role: "user", content: "Review this fixture change." },
  ] }, dependencies);
  expect(built.boundRunWorkspace).toEqual({workspaceRoot:binding.workspaceRoot,boundAt:binding.boundAt});
  const controller = new AbortController();
  const options = { ...built.options, runId, conversationMode: "code" as const };
  const main = await prepareAgentLoopRun(options, controller.signal);
  const budget = openTaskModelBudget(main.runStore, runId, conversationId, options.settings.contextWindowTokens);
  const seal = () => budget;
  let approved: OfflineReviewerApproval | undefined = Object.freeze({
    runId, conversationId, workspaceRoot: binding.workspaceRoot, boundAt: binding.boundAt, baseRevision, staged: input.staged === true,
    files: Object.freeze(input.files ?? [entry]),
  });
  const send = vi.fn(async (_request: OfflineReviewerRequest, _signal: AbortSignal): Promise<unknown> => ({
    findings: [{ path: entry, line: 1, reasonCode: "boundary-condition" }], usage: { input: 20, output: 8 },
  }));
  const reviewer = createOfflineIndependentReviewer({
    git: gitService, binding: id => captureFixtureWorkspace(owner,id,"code")?.binding,
    approval: () => approved, sendFixture: send,
  });
  const prepare = (account = budget) => runInTaskModelBudget(account, () => reviewer.prepare({ ...built, options }, controller.signal));
  const execute = async (snapshot: Awaited<ReturnType<typeof prepare>>) => runWithUsageAttribution({ feature: "code", sessionId: conversationId },
    () => runInTaskModelBudget(seal(), () => reviewer.run(snapshot)));
  return { root, options, main, sent: send, controller, conversationId, runId, git, write, reviewer, seal, prepare, execute,
    changeBinding: () => { binding=selectFixtureWorkspace(owner,conversationId,binding.workspaceRoot,binding.boundAt+1,binding.displayName); }, revoke: () => { approved = undefined; } };
}

it.each([false, true])("uses real Code bindings and the authorized tracked diff only (staged=%s)", async staged => {
  const f = await setup({ staged });
  const changes = f.git("diff", "HEAD"), indexed = f.git("diff", "--cached", "HEAD");
  const snapshot = await f.prepare();
  expect(snapshot.coverage).toMatchObject({ included: [entry], omitted: [], partial: false });
  f.sent.mockImplementationOnce(async (_request, _signal) => {
    expect(currentUsageAttribution()).toMatchObject({ feature: "subagent", sessionId: f.conversationId });
    expect(currentTaskModelBudget()).toBeDefined();
    return { findings: [{ path: entry, line: 1, reasonCode: "boundary-condition" }], usage: { input: 20, output: 8 } };
  });
  const result = await f.execute(snapshot);
  expect(result).toMatchObject({ status: "reviewed", findings: [{ path: entry, line: 1, reasonCode: "boundary-condition" }] });
  expect(f.sent).toHaveBeenCalledOnce();
  const body = f.sent.mock.calls[0][0], recorded = JSON.stringify(body);
  expect(Object.hasOwn(body, "tools")).toBe(false);
  expect(body.maxOutputTokens).toBeGreaterThan(0);
  expect(recorded).toContain(stagedLine);
  if (staged) expect(recorded).not.toContain(workingLine);
  else expect(recorded).toContain(workingLine);
  for (const notAllowed of [privateParent, oldChild, "PRIVATE_OTHER_PATH", "NEW_UNTRACKED", "review-fixture.invalid"]) expect(recorded).not.toContain(notAllowed);
  expect(JSON.stringify(f.main.runStore.get(f.runId))).not.toContain("diff --git");
  expect(f.main.runStore.readTaskModelBudget(f.runId, f.conversationId)).toMatchObject({ attempts: 1, charged: 28 });
  expect(f.git("diff", "HEAD")).toBe(changes);
  expect(f.git("diff", "--cached", "HEAD")).toBe(indexed);
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: "stale" });
  expect(f.sent).toHaveBeenCalledOnce();
});

it.each([[], ["new-untracked.mjs"], [entry, "new-untracked.mjs"]])("declines ambiguous or untracked selections without a call (%j)", async (...files) => {
  // Vitest spreads table rows; the input must still be an explicit file list.
  const f = await setup({ files: files.filter(file => typeof file === "string") as string[] });
  await expect(f.prepare()).rejects.toThrow("OFFLINE_REVIEW_SCOPE");
  expect(f.sent).not.toHaveBeenCalled();
});

it("omits binary files and labels too-long changes without sending their unseen content", async () => {
  const f = await setup({ files: [entry, image, sibling] });
  f.write(sibling, Array.from({ length: 500 }, (_, i) => "LONG_TEXT_OMITTED_" + i).join("\n") + "\n");
  const snapshot = await f.prepare();
  expect(snapshot.coverage).toMatchObject({ included: [entry], partial: true,
    omitted: [{ path: image, reason: "binary" }, { path: sibling, reason: "truncated" }] });
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: "reviewed", coverage: { partial: true } });
  expect(JSON.stringify(f.sent.mock.calls[0][0])).not.toContain("LONG_TEXT_OMITTED_");
  expect(JSON.stringify(f.sent.mock.calls[0][0])).not.toContain("Binary files");
});

it.each(["edit", "rebind", "revoked", "cancelled"] as const)("does not call the reviewer on a stale intent before sending (%s)", async condition => {
  const f = await setup();
  const snapshot = await f.prepare();
  if (condition === "edit") f.write(entry, "export const retryLimit = 11;\n");
  if (condition === "rebind") f.changeBinding();
  if (condition === "revoked") f.revoke();
  if (condition === "cancelled") f.controller.abort();
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: condition === "cancelled" ? "cancelled" : "stale" });
  expect(f.sent).not.toHaveBeenCalled();
  expect(f.main.runStore.readTaskModelBudget(f.runId, f.conversationId)).toMatchObject({ attempts: 0, charged: 0 });
});

it("drops the old response after a change and never automatically repeats the fixture call", async () => {
  const f = await setup();
  const snapshot = await f.prepare();
  f.sent.mockImplementationOnce(async () => {
    f.write(entry, "export const retryLimit = 4;\n");
    return { findings: [{ path: entry, line: 1, reasonCode: "unexpected-result" }], usage: { input: 20, output: 8 } };
  });
  const result = await f.execute(snapshot);
  expect(result).toMatchObject({ status: "stale" });
  expect(JSON.stringify(result)).not.toContain("Old review must not show.");
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.main.runStore.readTaskModelBudget(f.runId, f.conversationId)).toMatchObject({ attempts: 1, charged: 28 });
});

it("can start with a parent budget but rejects no-budget and exhausted admission", async () => {
  const f = await setup();
  let saved: TaskModelBudgetSnapshot | undefined;
  const exhausted = createTaskModelBudget({ maxTotal: 600, maxPerRequest: 600, maxOutput: 500 }, {
    read: () => saved, persist: next => { saved = next; },
  });
  exhausted.reserve({ estimatedInput: 550, maxOutput: 50 });
  await expect(f.reviewer.run(await f.prepare())).resolves.toMatchObject({ status: "budget" });
  const next = await f.prepare(exhausted);
  await expect(runInTaskModelBudget(exhausted, () => f.reviewer.run(next))).resolves.toMatchObject({ status: "budget" });
  expect(saved).toMatchObject({ attempts: 1, charged: 600 });
  expect(f.sent).not.toHaveBeenCalled();
});

it("does not dispatch or publish tool actions produced by the offline reply", async () => {
  const f = await setup();
  const before = f.git("diff", "HEAD");
  const snapshot = await f.prepare();
  f.sent.mockResolvedValueOnce({ findings: [], toolCalls: [{ name: "write_file", arguments: { path: entry, content: "Fixture must not write" } }],
    usage: { input: 20, output: 8 } });
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: "invalid-reply" });
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.git("diff", "HEAD")).toBe(before);
});

it("rejects a finding outside the actual diff lines instead of attaching it to the file", async () => {
  const f = await setup();
  f.sent.mockResolvedValueOnce({ findings: [{ path: entry, line: 999, reasonCode: "boundary-condition" }] });
  await expect(f.execute(await f.prepare())).resolves.toMatchObject({ status: "invalid-reply" });
  expect(f.sent).toHaveBeenCalledOnce();
});

it("withholds the late answer after parent cancellation; the attempted reservation is not replayed", async () => {
  const f = await setup();
  const snapshot = await f.prepare();
  f.sent.mockImplementationOnce(async () => {
    f.controller.abort();
    return { findings: [{ path: entry, line: 1, reasonCode: "unexpected-result" }] };
  });
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: "cancelled" });
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.main.runStore.readTaskModelBudget(f.runId, f.conversationId)).toMatchObject({ attempts: 1 });
  await expect(f.execute(snapshot)).resolves.toMatchObject({ status: "stale" });
  expect(f.sent).toHaveBeenCalledOnce();
});

it("skipping a binary-only selection does not invoke or charge the model fixture", async () => {
  const f = await setup({ files: [image] });
  await expect(f.execute(await f.prepare())).resolves.toMatchObject({ status: "empty",
    coverage: { included: [], partial: true, omitted: [{ path: image, reason: "binary" }] } });
  expect(f.sent).not.toHaveBeenCalled();
  expect(f.main.runStore.readTaskModelBudget(f.runId, f.conversationId)).toMatchObject({ attempts: 0, charged: 0 });
});

it("an ordinary test request without a live Main read approval cannot prepare a snapshot", async () => {
  const f = await setup();
  f.revoke();
  await expect(f.prepare()).rejects.toThrow("OFFLINE_REVIEW_SCOPE");
  expect(f.sent).not.toHaveBeenCalled();
});

it("reports linked worktree .git file explicitly as unsupported without following external metadata", async () => {
  const f = await setup();
  const gitPath = path.join(f.root, ".git");
  fs.rmSync(gitPath, { recursive: true, force: true });
  fs.writeFileSync(gitPath, "gitdir: ../external-gitdir\n", "utf8");
  await expect(f.prepare()).rejects.toThrow("LOCAL_REVIEW_UNSUPPORTED_WORKTREE");
  expect(f.sent).not.toHaveBeenCalled();
});

it("does not initialize the offline reviewer on a production-profile descriptor", async () => {
  const storage = await import("../../base/storage/storage-context");
  const current = storage.getStorageContext();
  const profile = vi.spyOn(storage, "installedStorageContext").mockReturnValue({
    ...current, profile: { ...current.profile, kind: "production" },
  });
  const ignored = vi.fn();
  try {
    expect(() => createOfflineIndependentReviewer({ git: { diff: ignored }, binding: ignored, approval: ignored, sendFixture: ignored }))
      .toThrow("OFFLINE_REVIEW_DISABLED");
    expect(ignored).not.toHaveBeenCalled();
  } finally { profile.mockRestore(); }
});

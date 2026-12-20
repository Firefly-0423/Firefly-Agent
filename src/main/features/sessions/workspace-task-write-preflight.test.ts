import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ConversationWorkspaceBinding } from "../../../shared/chat-types";
import * as gitAuthority from "../../platform/git/task-write-leases";
import { preflightBoundWorktrees } from "./workspace-task-write-preflight";

vi.setConfig({ testTimeout: 15_000, hookTimeout: 30_000 });
const sessions = vi.hoisted(() => ({ getWorkspaceBinding: vi.fn(), getSessionKind: vi.fn() }));
vi.mock("./chats-store", () => sessions);

const executable = { source: "system" as const, version: "fixture", command: "git" };
type Binding = { mode: "chat" | "work" | "code"; temporary?: boolean; binding?: ConversationWorkspaceBinding };
const bound = new Map<string, Binding>();
const approved = { status: "disjoint", writeGranted: false, parallelWritesEnabled: false };
const blocked = (reason: string) => ({ status: "blocked", reason, writeGranted: false, parallelWritesEnabled: false });
let fixture: string, main: string, left: string, right: string, another: string;

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "core.hooksPath=" + path.join(fixture, "empty-hooks"), ...args], {
    encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, windowsHide: true, timeout: 5_000, stdio: "pipe",
  });
}
function initialize(root: string): void {
  fs.mkdirSync(root);
  git(root, "init", "--template=");
  for (const dir of ["src", "src/panel", "docs"]) {
    fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, dir, "calendar.txt"), "Ordinary local calendar fixture.\n");
  }
  git(root, "add", "--", "src", "docs");
  git(root, "-c", "user.name=Calendar Fixture", "-c", "user.email=fixture@invalid.example", "commit", "--no-gpg-sign", "-m", "Synthetic calendar draft");
}
function register(sessionId: string, root: string, mode: Binding["mode"] = "code", boundAt = 1): void {
  bound.set(sessionId, { mode, binding: { workspaceRoot: root, boundAt, displayName: "Fixture label" } });
}
const selection = (sessionId: string, ...relativeDirectories: string[]) => ({ sessionId, expectedBoundAt: 1, relativeDirectories });
const pair = (leftRelative = "src", rightRelative = "docs") => [selection("calendar-code", leftRelative), selection("calendar-work", rightRelative)] as const;

beforeAll(() => {
  fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "firefly-read-only-worktree-preflight-")));
  fs.mkdirSync(path.join(fixture, "empty-hooks"));
  main = path.join(fixture, "main");
  left = path.join(fixture, "first");
  right = path.join(fixture, "second");
  another = path.join(fixture, "different");
  initialize(main);
  git(main, "worktree", "add", "-b", "calendar-source", left);
  git(main, "worktree", "add", "-b", "calendar-documentation", right);
  const anotherRoot = path.join(fixture, "another-main");
  initialize(anotherRoot);
  git(anotherRoot, "worktree", "add", "-b", "other-calendar", another);
});
afterAll(() => fs.rmSync(fixture, { recursive: true, force: true }));

beforeEach(() => {
  bound.clear();
  register("calendar-code", left);
  register("calendar-work", right, "work");
  sessions.getWorkspaceBinding.mockImplementation((id: string) => bound.get(id)?.binding);
  sessions.getSessionKind.mockImplementation((id: string) => {
    const found = bound.get(id);
    return found ? { mode: found.mode, temporary: found.temporary === true } : null;
  });
});
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); });

it("observes two bound local worktrees with disjoint directories without granting writes or touching their data", async () => {
  const acquire = vi.spyOn(gitAuthority.repositoryTaskWriteLeases, "acquire");
  const makeScope = vi.spyOn(gitAuthority, "prepareGitDirectoryWriteScope");
  const states = [left, right].map(root => ({ git: git(root, "status", "--porcelain", "--untracked-files=all"),
    bits: [path.join(root, "src", "calendar.txt"), path.join(root, "docs", "calendar.txt")].map(name => fs.readFileSync(name, "utf8")) }));
  const result = await preflightBoundWorktrees(pair(), executable);
  expect(result).toEqual(approved);
  expect(Object.isFrozen(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(fixture);
  expect(acquire).not.toHaveBeenCalled();
  expect(makeScope).not.toHaveBeenCalled();
  expect([left, right].map(root => ({ git: git(root, "status", "--porcelain", "--untracked-files=all"),
    bits: [path.join(root, "src", "calendar.txt"), path.join(root, "docs", "calendar.txt")].map(name => fs.readFileSync(name, "utf8")) }))).toEqual(states);
});

it.each([["src", "src"], ["src", "src/panel"], ["src/panel", "src"]] as const)(
  "keeps %s and %s blocked even on independent worktrees of the same repository", async (a, b) => {
    expect(await preflightBoundWorktrees(pair(a, b), executable)).toEqual(blocked("directory_overlap"));
  },
);

it("does not treat a second binding to the same worktree as independent", async () => {
  register("calendar-work", left, "work");
  expect(await preflightBoundWorktrees(pair(), executable)).toEqual(blocked("worktree_overlap"));
});
it("requires two linked worktree roots from the same repository", async () => {
  register("calendar-work", another, "work");
  expect(await preflightBoundWorktrees(pair(), executable)).toEqual(blocked("different_repository"));
  register("calendar-work", main, "work");
  expect(await preflightBoundWorktrees(pair(), executable)).toEqual(blocked("worktree_unverified"));
});
it("does not infer a directory from the whole binding or inspect an unbound conversation", async () => {
  const probe = vi.spyOn(gitAuthority, "inspectGitWriteWorkspace");
  expect(await preflightBoundWorktrees([selection("calendar-code"), selection("calendar-work", "docs")], executable))
    .toEqual(blocked("selection_required"));
  expect(await preflightBoundWorktrees([selection("calendar-code", "src"), selection("absent-calendar", "docs")], executable))
    .toEqual(blocked("session_not_bound"));
  register("calendar-work", right, "chat");
  expect(await preflightBoundWorktrees(pair(), executable)).toEqual(blocked("session_not_bound"));
  expect(probe).not.toHaveBeenCalled();
});
it("returns a fixed reason when an explicit directory is missing or absolute, with no private path in the receipt", async () => {
  expect(await preflightBoundWorktrees(pair("src/unwritten", "docs"), executable)).toEqual(blocked("invalid_directories"));
  expect(await preflightBoundWorktrees(pair(path.join(left, "src"), "docs"), executable)).toEqual(blocked("invalid_directories"));
});
it("rejects an older selection before probing a worktree rebound before dispatch", async () => {
  const previous = pair();
  register("calendar-work", right, "work", 2);
  const probe = vi.spyOn(gitAuthority, "inspectGitWriteWorkspace");
  expect(await preflightBoundWorktrees(previous, executable)).toEqual(blocked("binding_changed"));
  expect(probe).not.toHaveBeenCalled();
});
it("does not report verified evidence from a prior binding generation after ordinary rebind", async () => {
  const checking = preflightBoundWorktrees(pair(), executable);
  register("calendar-work", right, "work", 2);
  expect(await checking).toEqual(blocked("binding_changed"));
});
it("cancels both before inspection and during a pending topology read without leaking reasons or granting writes", async () => {
  const before = new AbortController();
  before.abort(Error("Synthetic cancellation in " + fixture));
  const probe = vi.spyOn(gitAuthority, "inspectGitWriteWorkspace");
  expect(await preflightBoundWorktrees(pair(), executable, before.signal)).toEqual(blocked("cancelled"));
  expect(probe).not.toHaveBeenCalled();
  const during = new AbortController();
  const checking = preflightBoundWorktrees(pair(), executable, during.signal);
  during.abort(Error("Synthetic cancellation in " + fixture));
  expect(await checking).toEqual(blocked("cancelled"));
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectGitWriteWorkspace, prepareGitDirectoryWriteScope, RepositoryTaskWriteLeases, unboundTaskWriteWorkspace,
  type GitWriteWorkspace } from "./task-write-leases";

let fixture: string;
let primary: GitWriteWorkspace, left: GitWriteWorkspace, right: GitWriteWorkspace;
let first: string, second: string;
const executable = { source: "system" as const, version: "fixture", command: "git" };
function git(cwd: string, ...args: string[]) {
  execFileSync(executable.command, ["-c", "core.hooksPath=" + path.join(fixture, "empty-hooks"), ...args], {
    cwd, windowsHide: true, stdio: "pipe", timeout: 5_000,
  });
}
beforeAll(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-git-task-lock-"));
  const repo = path.join(fixture, "main");
  first = path.join(fixture, "left"); second = path.join(fixture, "right");
  fs.mkdirSync(repo); fs.mkdirSync(path.join(fixture, "empty-hooks"));
  git(repo, "init", "--template=");
  for (const rel of ["src/code", "src/code/nested", "docs"]) {
    fs.mkdirSync(path.join(repo, rel), { recursive: true });
    fs.writeFileSync(path.join(repo, rel, "fixture.txt"), "Seed ordinary project.\n");
  }
  git(repo, "add", "--", "src", "docs");
  git(repo, "-c", "user.name=Offline Fixture", "-c", "user.email=fixture@invalid.example", "commit", "--no-gpg-sign", "-m", "Fixture seed");
  git(repo, "worktree", "add", "-b", "left-case", first);
  git(repo, "worktree", "add", "-b", "right-case", second);
  [primary, left, right] = await Promise.all([repo, first, second].map(root => inspectGitWriteWorkspace(root, executable)));
}, 20_000);
afterAll(() => { if (fixture) fs.rmSync(fixture, { recursive: true, force: true }); });

it("observes two actual independent linked worktrees then permits only disjoint directories", async () => {
  const locks = new RepositoryTaskWriteLeases();
  const leftScope = prepareGitDirectoryWriteScope(left, ["src/code"]);
  const rightScope = prepareGitDirectoryWriteScope(right, ["docs"]);
  const leftLease = await locks.acquire(left, leftScope);
  try {
    const rightLease = await locks.acquire(right, rightScope, AbortSignal.timeout(1_000));
    try {
      const l = path.join(first, "src", "code", "fixture.txt"), r = path.join(second, "docs", "fixture.txt");
      leftLease.assertTarget(l); rightLease.assertTarget(r);
      expect(() => rightLease.assertTarget(path.join(second, "src", "code", "fixture.txt"))).toThrow(/GIT_TASK_WRITE_OUTSIDE_SCOPE/);
      fs.writeFileSync(l, "Only first candidate.\n"); fs.writeFileSync(r, "Only second candidate.\n");
      expect(fs.readFileSync(path.join(first, "docs", "fixture.txt"), "utf8")).toContain("Seed");
      expect(fs.readFileSync(path.join(second, "src", "code", "fixture.txt"), "utf8")).toContain("Seed");
    } finally { rightLease.release(); }
  } finally { leftLease.release(); }
  expect(() => leftLease.assertTarget(path.join(first, "src", "code", "fixture.txt"))).toThrow(/GIT_TASK_WRITE_NOT_HELD/);
});

it("never overlaps ancestor directories in one Git repository, even on two different worktrees", async () => {
  const locks = new RepositoryTaskWriteLeases();
  const one = await locks.acquire(left, prepareGitDirectoryWriteScope(left, ["src/code"]));
  const order: string[] = [];
  const pending = locks.acquire(right, prepareGitDirectoryWriteScope(right, ["src/code/nested"])).then(active => {
    order.push("second"); return active;
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  one.release();
  const two = await pending;
  expect(order).toEqual(["second"]);
  two.release();
});

it("falls back to an exclusive repository writer when no trusted directory scope is supplied", async () => {
  const locks = new RepositoryTaskWriteLeases();
  const one = await locks.acquire(primary);
  const abort = new AbortController();
  const waiting = locks.acquire(right, prepareGitDirectoryWriteScope(right, ["docs"]), abort.signal);
  const error = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  abort.abort();
  await error;
  expect(() => prepareGitDirectoryWriteScope(primary, ["docs"])).toThrow(/GIT_TASK_WORKTREE_UNVERIFIED/);
  one.release();
  const next = await locks.acquire(right, prepareGitDirectoryWriteScope(right, ["docs"]), AbortSignal.timeout(1_000));
  next.release();
});

it("does not admit two directory-scoped writers on the same physical worktree", async () => {
  const locks = new RepositoryTaskWriteLeases();
  const scopeOne = prepareGitDirectoryWriteScope(left, ["src/code"]);
  const scopeTwo = prepareGitDirectoryWriteScope(left, ["docs"]);
  const active = await locks.acquire(left, scopeOne);
  await expect(locks.acquire(left, scopeTwo, AbortSignal.timeout(25))).rejects.toBeDefined();
  active.release();
  const next = await locks.acquire(left, scopeTwo, AbortSignal.timeout(1_000));
  next.release();
});

it("does not consider an unbound task a different workspace from a running writer", async () => {
  const locks = new RepositoryTaskWriteLeases();
  const scope = prepareGitDirectoryWriteScope(left, ["src/code"]);
  const active = await locks.acquire(left, scope);
  const abort = new AbortController();
  const waiting = locks.acquire(unboundTaskWriteWorkspace(), undefined, abort.signal);
  let entered = false;
  void waiting.then(() => { entered = true; }, () => undefined);
  await Promise.resolve();
  expect(entered).toBe(false);
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  active.release();
});

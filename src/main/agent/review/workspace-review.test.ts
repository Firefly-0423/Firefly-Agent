import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RunReviewTracker } from "./run-review-tracker";
import type { WorkspaceSnapshot } from "../tools/workspace-handle";
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-review-large-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
function snapshot(file: string, bytes: Buffer): WorkspaceSnapshot {
  return { exists: true, kind: "file", size: bytes.length, canonicalPath: file, bytes,
    identity: { deviceId: "00000000000000000000000000000007", fileId: "00000000000000000000000000000042" } };
}
it.each([false, true])("existing native files over 5 MiB changed=%s retain exact hash evidence", changed => {
  const file = path.join(root, "large.bin"), before = Buffer.alloc(6 * 1024 * 1024, 65), after = changed ? Buffer.alloc(before.length, 66) : before;
  const tracker = new RunReviewTracker(root);
  tracker.captureBefore("large", file, undefined, snapshot(file, before));
  tracker.recordHandleAfter("large", file, snapshot(file, after));
  const review = new RunReviewTracker(root).finalizeReview("large", 1, "completed");
  if (!changed) expect(review).toBeNull();
  else expect(review?.files[0]).toMatchObject({ kind: "binary",
    before: { size: before.length, hash: createHash("sha256").update(before).digest("hex") },
    after: { size: after.length, hash: createHash("sha256").update(after).digest("hex") } });
  expect(fs.existsSync(file)).toBe(false); // Neither baseline nor finalization may open the original target.
});

it.each([false, true])("explicit move keeps destination content independent when source recreated=%s", recreate => {
  const from = path.join(root, "a.txt"), to = path.join(root, "b.txt");
  fs.writeFileSync(from, "original\n");
  const missing = (file: string): WorkspaceSnapshot => ({ exists: false, kind: "missing", size: 0, canonicalPath: file, bytes: null, identity: null });
  const tracker = new RunReviewTracker(root);
  tracker.captureBefore("move", from, "a.txt", snapshot(from, fs.readFileSync(from)));
  tracker.recordRename("move", from, to, "a.txt", "b.txt");
  tracker.captureBefore("move", to, "b.txt", missing(to));
  tracker.recordHandleAfter("move", from);
  tracker.recordHandleAfter("move", to);
  fs.renameSync(from, to);
  fs.writeFileSync(to, "moved\n");
  tracker.recordAfterBatch("move", from, () => missing(from));
  tracker.recordAfterBatch("move", to, () => snapshot(to, fs.readFileSync(to)));
  if (recreate) {
    tracker.captureBefore("move", from, "a.txt", missing(from));
    tracker.recordHandleAfter("move", from);
    fs.writeFileSync(from, "recreated\n");
    tracker.recordAfterBatch("move", from, () => ({ ...snapshot(from, fs.readFileSync(from)), identity: { deviceId: "7".repeat(32), fileId: "9".repeat(32) } }));
  }
  const change = (kind: "renamed" | "modified", newPath: string, text: string) => ({
    kind, oldPath: "a.txt", newPath, additions: 1, deletions: 1,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [
      { type: "remove", oldLine: 1, newLine: null, text: "original" },
      { type: "add", oldLine: null, newLine: 1, text },
    ] }],
  });
  expect(new RunReviewTracker(root).finalizeReview("move", 1, "completed")?.files).toEqual([
    change("renamed", "b.txt", "moved"),
    ...(recreate ? [change("modified", "a.txt", "recreated")] : []),
  ]);
});

it.each(["canonical", "identity", "case"])("same file through another %s spelling keeps one baseline and final content", spelling => {
  const file = path.join(root, "long-name.txt");
  const alias = spelling === "case" ? file.toUpperCase() : path.join(root, "LONGNA~1.TXT");
  const tracker = new RunReviewTracker(root);
  tracker.captureBefore("alias", file, "long-name.txt", snapshot(file, Buffer.from("original\n")));
  tracker.captureBefore("alias", alias, alias, snapshot(spelling === "canonical" ? file : alias, Buffer.from("original\n")));
  tracker.recordAfterBatch("alias", alias, () => snapshot(alias, Buffer.from("changed\n")));
  expect(new RunReviewTracker(root).finalizeReview("alias", 1, "completed")?.files).toEqual([{
    kind: "modified", oldPath: "long-name.txt", newPath: "long-name.txt", additions: 1, deletions: 1,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [
      { type: "remove", oldLine: 1, newLine: null, text: "original" },
      { type: "add", oldLine: null, newLine: 1, text: "changed" },
    ] }],
  }]);
});

import { assertUnprotectedFileTargets } from "./protected-file-targets";
import { beginWriteBatch } from "./file-write-evidence";
import { identifyFileWriteSource } from "./file-write-source";
import * as fs from "fs";
import * as path from "path";
import { resolveContainedPath } from "./path-containment";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { ToolDiffLine, ToolFileChange } from "../../../shared/chat-types";
import { buildFullFileDiff, finalizeFileChanges } from "../../tooling/registry/tool-evidence";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import { reviewTrackerFor } from "../review/review-tracker-access";
import { logger, LogTag } from "../../base/logging/logger";
import { assertWorkspacePathFallback } from "./workspace-boundary";
import { withWorkspacePatchBatch, WORKSPACE_MAX_FILE_BYTES, type WorkspaceBatchItemSpec, type WorkspaceBatchLease, type WorkspaceSnapshot } from "./workspace-handle";

const LOG_PREFIX = "[ApplyPatch]";
interface UpdateChunkLine { type: "context" | "removal" | "addition"; content: string; }
interface UpdateChunk { lines: UpdateChunkLine[]; }
type PatchHunk = { type: "add"; path: string; content: string } | { type: "delete"; path: string } |
  { type: "update"; path: string; movePath?: string; chunks: UpdateChunk[] };
interface ParseResult { hunks: PatchHunk[]; errors: string[]; }
export interface StrictPatchReceipt {
  index: number;
  op: "add" | "update" | "delete" | "move";
  path: string;
  movePath?: string;
  status: "committed" | "not_applied" | "unknown" | "uncommitted";
  errorCode?: string;
  errorReason?: string;
}
interface ApplyResult {
  success: boolean;
  applied: string[];
  errors: string[];
  changes?: ToolFileChange[];
  receipts?: StrictPatchReceipt[];
  errorCode?: string;
  category?: string;
  effectState?: "not_applied" | "unknown";
  retryable?: boolean;
}

function withinRoot(candidate: string, root: string): boolean {
  return resolveContainedPath(root, candidate) !== null;
}

export function parsePatch(patchText: string): ParseResult {
  const rows = patchText.split("\n").map(row => row.replace(/\r$/, ""));
  const start = rows.findIndex(row => row.trim() === "*** Begin Patch");
  if (start < 0) return { hunks: [], errors: ["patch 必须以 *** Begin Patch 开头"] };
  const operations: PatchHunk[] = [], problems: string[] = [];
  let cursor = start + 1;
  while (cursor < rows.length) {
    const header = rows[cursor];
    if (header.trim() === "*** End Patch") break;
    if (header.startsWith("*** Update File: ")) {
      const name = header.slice("*** Update File: ".length).trim();
      cursor++;
      let destination: string | undefined;
      if (cursor < rows.length && rows[cursor].startsWith("*** Move to: ")) {
        destination = rows[cursor].slice("*** Move to: ".length).trim();
        cursor++;
      }
      const blocks: UpdateChunk[] = [];
      let active: UpdateChunk | null = null;
      while (cursor < rows.length && !rows[cursor].startsWith("*** ")) {
        const row = rows[cursor++];
        if (row.trim() === "@@") {
          if (active) blocks.push(active);
          active = { lines: [] };
          continue;
        }
        active ??= { lines: [] };
        const category = row.startsWith("+") ? "addition" : row.startsWith("-") ? "removal" : row.startsWith(" ") ? "context" : undefined;
        if (category) active.lines.push({ type: category, content: row.slice(1) });
        else if (row === "") active.lines.push({ type: "context", content: "" });
      }
      if (active) blocks.push(active);
      if (!blocks.length) problems.push(`${name}: Update File 不包含任何编辑块（缺少 @@ ... 内容）`);
      else operations.push({ type: "update", path: name, ...(destination ? { movePath: destination } : {}), chunks: blocks });
      continue;
    }
    if (header.startsWith("*** Add File: ")) {
      const name = header.slice("*** Add File: ".length).trim();
      cursor++;
      const body: string[] = [];
      while (cursor < rows.length && !rows[cursor].startsWith("*** ")) {
        const row = rows[cursor++];
        if (row.startsWith("+")) body.push(row.slice(1));
        else if (row === "") body.push("");
      }
      operations.push({ type: "add", path: name, content: body.join("\n") });
      continue;
    }
    if (header.startsWith("*** Delete File: ")) operations.push({ type: "delete", path: header.slice("*** Delete File: ".length).trim() });
    cursor++;
  }
  return { hunks: operations, errors: problems };
}

function image(block: UpdateChunk, excluded: UpdateChunkLine["type"]): string[] {
  return block.lines.filter(row => row.type !== excluded).map(row => row.content);
}
function spliceBlock(rows: string[], block: UpdateChunk, from: number): { lines: string[]; nextSearch: number; error?: string } {
  const expected = image(block, "addition");
  let offset = from;
  if (expected.length) {
    while (offset <= rows.length - expected.length && !expected.every((value, index) => rows[offset + index] === value)) offset++;
    if (offset > rows.length - expected.length) return {
      lines: rows, nextSearch: rows.length,
      error: `未找到匹配的上下文。期望找到:\n${expected.map(row => `  ${row}`).join("\n")}`,
    };
  }
  const replacement = image(block, "removal");
  return { lines: [...rows.slice(0, offset), ...replacement, ...rows.slice(offset + expected.length)], nextSearch: offset + replacement.length };
}

function validateOperation(operation: PatchHunk, root: string, problems: string[]): void {
  const absolute = path.resolve(root, operation.path);
  if (!withinRoot(absolute, root)) { problems.push(`路径逃逸: ${operation.path} 在工作区外`); return; }
  switch (operation.type) {
    case "add":
      if (fs.existsSync(absolute)) problems.push(`文件已存在，无法新增: ${operation.path}`);
      return;
    case "delete":
      if (!fs.existsSync(absolute)) problems.push(`文件不存在，无法删除: ${operation.path}`);
      return;
    case "update": {
      if (!fs.existsSync(absolute)) { problems.push(`文件不存在，无法更新: ${operation.path}`); return; }
      let rows = fs.readFileSync(absolute, "utf8").split(/\r?\n/), position = 0;
      for (let index = 0; index < operation.chunks.length; index++) {
        const preview = spliceBlock(rows, operation.chunks[index], position);
        if (preview.error) { problems.push(`${operation.path}: 第 ${index + 1} 个编辑块未找到匹配的上下文`); break; }
        rows = preview.lines;
        position = preview.nextSearch;
      }
      if (operation.movePath) {
        const destination = path.resolve(root, operation.movePath);
        if (!withinRoot(destination, root)) problems.push(`移动目标路径逃逸: ${operation.movePath}`);
        else if (fs.existsSync(destination)) problems.push(`移动目标已存在，无法覆盖: ${operation.movePath}`);
      }
    }
  }
}

function patchTargets(hunks: PatchHunk[], root: string): string[] {
  return hunks.flatMap(operation => [path.resolve(root, operation.path),
    ...(operation.type === "update" && operation.movePath ? [path.resolve(root, operation.movePath)] : [])]);
}

export function applyPatchHunks(hunks: PatchHunk[], workspaceRoot: string, ctx?: ToolContext): ApplyResult {
  const completed: string[] = [], problems: string[] = [];
  const evidence: ToolFileChange[] = [];
  const targets = patchTargets(hunks, workspaceRoot);
  assertUnprotectedFileTargets(targets);
  for (const operation of hunks) validateOperation(operation, workspaceRoot, problems);
  if (problems.length) return { success: false, applied: [], errors: problems };
  const batch = beginWriteBatch(ctx, targets);
  if (ctx?.runId) {
    const review = reviewTrackerFor();
    for (const operation of hunks) {
      const absolute = path.resolve(workspaceRoot, operation.path);
      review.captureBefore(ctx.runId, absolute, operation.path, undefined, ctx);
      if (operation.type === "update" && operation.movePath) review.recordRename(ctx.runId, absolute, path.resolve(workspaceRoot, operation.movePath), operation.path, operation.movePath);
    }
  }
  for (const operation of hunks) {
    const absolute = path.resolve(workspaceRoot, operation.path);
    try {
      // Earlier hunks may have changed a source or destination since prevalidation.
      assertUnprotectedFileTargets(patchTargets([operation], workspaceRoot));
      if (!withinRoot(absolute, workspaceRoot)) throw new Error(`路径逃逸: ${operation.path}`);
      if (operation.type === "update" && operation.movePath) {
        const destination = path.resolve(workspaceRoot, operation.movePath);
        if (!withinRoot(destination, workspaceRoot)) throw new Error(`移动目标路径逃逸: ${operation.movePath}`);
        if (fs.existsSync(destination)) throw new Error(`移动目标已存在，无法覆盖: ${operation.movePath}`);
      }
      switch (operation.type) {
        case "add": {
          const parent = path.dirname(absolute);
          batch.runSync([absolute], () => {
            if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
            fs.writeFileSync(absolute, operation.content, "utf8");
          });
          completed.push(`新增文件: ${operation.path}`);
          const rows = operation.content.split("\n");
          evidence.push({ file: operation.path, kind: "added", insertions: rows.length, deletions: 0, diff: buildFullFileDiff(rows, "add") });
          break;
        }
        case "delete": {
          const original = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : "";
          batch.runSync([absolute], () => fs.unlinkSync(absolute));
          completed.push(`删除文件: ${operation.path}`);
          const rows = original.split("\n");
          evidence.push({ file: operation.path, kind: "deleted", insertions: 0, deletions: rows.length, diff: buildFullFileDiff(rows, "remove") });
          break;
        }
        case "update": {
          const original = fs.readFileSync(absolute, "utf8");
          const newline = original.includes("\r\n") ? "\r\n" : "\n";
          let rows = original.split(/\r?\n/), position = 0, failed = false, added = 0, removed = 0;
          const diff: ToolDiffLine[] = [];
          for (const block of operation.chunks) {
            const modified = spliceBlock(rows, block, position);
            if (modified.error) { problems.push(`${operation.path}: ${modified.error}`); failed = true; break; }
            rows = modified.lines;
            position = modified.nextSearch;
            for (const row of block.lines) {
              if (row.type === "addition") { diff.push({ type: "add", text: row.content }); added++; }
              else if (row.type === "removal") { diff.push({ type: "remove", text: row.content }); removed++; }
              else diff.push({ type: "context", text: row.content });
            }
          }
          if (failed) continue;
          if (operation.movePath) {
            const destination = path.resolve(workspaceRoot, operation.movePath), parent = path.dirname(destination);
            batch.runSync([absolute, destination], () => {
              if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
              // Refuse a destination created after validation; leave the source intact on collision.
              fs.copyFileSync(absolute, destination, fs.constants.COPYFILE_EXCL);
              fs.writeFileSync(destination, rows.join(newline), "utf8");
              fs.unlinkSync(absolute);
            });
            completed.push(`更新并移动: ${operation.path} → ${operation.movePath}`);
            evidence.push({ file: operation.movePath, kind: "renamed", insertions: added, deletions: removed, diff });
          } else {
            batch.runSync([absolute], () => fs.writeFileSync(absolute, rows.join(newline), "utf8"));
            completed.push(`更新文件: ${operation.path}`);
            evidence.push({ file: operation.path, kind: "modified", insertions: added, deletions: removed, diff });
          }
        }
      }
    } catch (failure) { problems.push(`${operation.path}: ${failure instanceof Error ? failure.message : String(failure)}`); }
  }
  // A failed move may have already written its destination, even before the
  // hunk can be called complete. Reuse the existing observed write evidence.
  const partial = problems.length > 0 && (completed.length > 0 || batch.finish().some(write=>write.state!=="not_applied"));
  return { success: problems.length === 0, applied: completed, errors: problems, changes: finalizeFileChanges(evidence),
    ...(partial ? { category: "partial_failure", effectState: "unknown", retryable: false } : {}) };
}

function strictResolvePath(root: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const candidate = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(root, trimmed);
  const rel = path.relative(root, candidate);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return candidate;
}

function normalizeTargetKey(absPath: string): string {
  return path.resolve(absPath).toLowerCase();
}

function buildStrictSpecs(hunks: PatchHunk[], root: string): { specs?: WorkspaceBatchItemSpec[]; resolvedPaths?: Array<{ src: string; dst?: string }>; error?: ApplyResult } {
  const specs: WorkspaceBatchItemSpec[] = [];
  const resolvedPaths: Array<{ src: string; dst?: string }> = [];
  const seenTargets = new Set<string>();
  const errors: string[] = [];

  for (const hunk of hunks) {
    const src = strictResolvePath(root, hunk.path);
    if (!src) {
      errors.push(`路径逃逸或非法: ${hunk.path}`);
      continue;
    }
    const srcKey = normalizeTargetKey(src);
    if (seenTargets.has(srcKey)) {
      errors.push(`补丁包含重复或重叠目标: ${hunk.path}`);
      continue;
    }
    seenTargets.add(srcKey);

    if (hunk.type === "add") {
      specs.push({ op: "add", path: src, createParents: true });
      resolvedPaths.push({ src });
    } else if (hunk.type === "delete") {
      specs.push({ op: "delete", path: src });
      resolvedPaths.push({ src });
    } else if (hunk.movePath) {
      const dst = strictResolvePath(root, hunk.movePath);
      if (!dst) {
        errors.push(`移动目标路径逃逸或非法: ${hunk.movePath}`);
        continue;
      }
      const dstKey = normalizeTargetKey(dst);
      if (seenTargets.has(dstKey)) {
        errors.push(`移动目标与补丁内其他操作重叠: ${hunk.movePath}`);
        continue;
      }
      seenTargets.add(dstKey);
      specs.push({ op: "move", path: src, destinationPath: dst, createParents: true });
      resolvedPaths.push({ src, dst });
    } else {
      specs.push({ op: "update", path: src });
      resolvedPaths.push({ src });
    }
  }

  if (errors.length > 0) {
    const isOverlap = errors.some(msg => msg.includes("重叠") || msg.includes("重复"));
    return {
      error: {
        success: false,
        errorCode: isOverlap ? "E_WORKSPACE_CONFLICT" : "E_WORKSPACE_BOUNDARY",
        category: "permission_denied",
        effectState: "not_applied",
        retryable: false,
        applied: [],
        receipts: [],
        errors,
      },
    };
  }
  return { specs, resolvedPaths };
}

export async function applyStrictPatchHunks(hunks: PatchHunk[], workspaceRoot: string, ctx: ToolContext): Promise<ApplyResult> {
  const built = buildStrictSpecs(hunks, workspaceRoot);
  if (built.error) return built.error;
  const specs = built.specs!;
  const resolvedPaths = built.resolvedPaths!;

  let settled: ApplyResult | undefined;
  const run = async (lease: WorkspaceBatchLease | undefined): Promise<ApplyResult> => {
    if (!lease) {
      assertWorkspacePathFallback(workspaceRoot, "write", ctx);
      throw new ToolExecutionError("E_WORKSPACE_PATH_FALLBACK_DENIED", "严格工作区模式禁止回退到路径补丁", "permission_denied", false, "not_applied");
    }

    // Whole-patch preflight against native before-snapshots before ANY commit.
    type PlannedOp = {
      bytes: Buffer | null;
      change: ToolFileChange;
      summary: string;
    };
    const planned: PlannedOp[] = [];
    const preflightErrors: string[] = [];

    for (let i = 0; i < hunks.length; i++) {
      const hunk = hunks[i];
      const prepared = lease.items[i];
      if (hunk.type === "add") {
        if (prepared.before.exists) {
          preflightErrors.push(`文件已存在，无法新增: ${hunk.path}`);
          continue;
        }
        const rows = hunk.content.split("\n");
        planned.push({
          bytes: Buffer.from(hunk.content, "utf8"),
          summary: `新增文件: ${hunk.path}`,
          change: { file: hunk.path, kind: "added", insertions: rows.length, deletions: 0, diff: buildFullFileDiff(rows, "add") },
        });
      } else if (hunk.type === "delete") {
        if (!prepared.before.exists || prepared.before.bytes === null) {
          preflightErrors.push(`文件不存在，无法删除: ${hunk.path}`);
          continue;
        }
        const rows = prepared.before.bytes.toString("utf8").split("\n");
        planned.push({
          bytes: null,
          summary: `删除文件: ${hunk.path}`,
          change: { file: hunk.path, kind: "deleted", insertions: 0, deletions: rows.length, diff: buildFullFileDiff(rows, "remove") },
        });
      } else {
        if (!prepared.before.exists || prepared.before.bytes === null) {
          preflightErrors.push(`文件不存在，无法更新: ${hunk.path}`);
          continue;
        }
        const original = prepared.before.bytes.toString("utf8");
        const newline = original.includes("\r\n") ? "\r\n" : "\n";
        let rows = original.split(/\r?\n/), position = 0, added = 0, removed = 0, failed = false;
        const diff: ToolDiffLine[] = [];
        for (let chunkIdx = 0; chunkIdx < hunk.chunks.length; chunkIdx++) {
          const block = hunk.chunks[chunkIdx];
          const modified = spliceBlock(rows, block, position);
          if (modified.error) {
            preflightErrors.push(`${hunk.path}: 第 ${chunkIdx + 1} 个编辑块未找到匹配的上下文`);
            failed = true;
            break;
          }
          rows = modified.lines;
          position = modified.nextSearch;
          for (const row of block.lines) {
            if (row.type === "addition") { diff.push({ type: "add", text: row.content }); added++; }
            else if (row.type === "removal") { diff.push({ type: "remove", text: row.content }); removed++; }
            else diff.push({ type: "context", text: row.content });
          }
        }
        if (failed) continue;
        const nextBytes = Buffer.from(rows.join(newline), "utf8");
        if (hunk.movePath) {
          planned.push({
            bytes: nextBytes,
            summary: `更新并移动: ${hunk.path} → ${hunk.movePath}`,
            change: { file: hunk.movePath, kind: "renamed", insertions: added, deletions: removed, diff },
          });
        } else {
          planned.push({
            bytes: nextBytes,
            summary: `更新文件: ${hunk.path}`,
            change: { file: hunk.path, kind: "modified", insertions: added, deletions: removed, diff },
          });
        }
      }
    }

    // The bridge rejects oversized bodies only at commit; check every result first so no earlier item commits.
    for (const plan of planned) {
      if (plan.bytes !== null && plan.bytes.length > WORKSPACE_MAX_FILE_BYTES) {
        preflightErrors.push(`${plan.change.file}: 结果超过 ${WORKSPACE_MAX_FILE_BYTES} 字节上限`);
      }
    }

    if (preflightErrors.length > 0) {
      return {
        success: false,
        errorCode: "E_PATCH_PREFLIGHT_FAILED",
        category: "semantic_failure",
        effectState: "not_applied",
        retryable: false,
        applied: [],
        receipts: hunks.map((hunk, index) => ({
          index,
          op: specs[index].op,
          path: hunk.path,
          ...(hunk.type === "update" && hunk.movePath ? { movePath: hunk.movePath } : {}),
          status: "uncommitted" as const,
        })),
        errors: preflightErrors,
      };
    }

    const beforeMap = new Map<string, WorkspaceSnapshot>();
    const afterMap = new Map<string, WorkspaceSnapshot | undefined>();
    const allTargets: string[] = [];
    for (let i = 0; i < hunks.length; i++) {
      const { src, dst } = resolvedPaths[i];
      const prepared = lease.items[i];
      const srcKey = path.resolve(src);
      allTargets.push(srcKey);
      beforeMap.set(srcKey, prepared.before);
      afterMap.set(srcKey, prepared.before);
      if (dst) {
        const dstKey = path.resolve(dst);
        allTargets.push(dstKey);
        const absentDest: WorkspaceSnapshot = Object.freeze({
          exists: false, kind: "missing", size: 0, identity: null,
          canonicalPath: prepared.destinationCanonicalPath ?? dstKey, bytes: null,
        });
        beforeMap.set(dstKey, absentDest);
        afterMap.set(dstKey, absentDest);
      }
    }

    const batch = beginWriteBatch(ctx, allTargets, {
      before: (file) => beforeMap.get(path.resolve(file)),
      after: (file) => afterMap.get(path.resolve(file)),
    });
    const review = ctx.runId ? reviewTrackerFor() : undefined;
    if (review && ctx.runId) {
      for (let i = 0; i < hunks.length; i++) {
        const hunk = hunks[i];
        const { src, dst } = resolvedPaths[i];
        review.captureBefore(ctx.runId, src, hunk.path, lease.items[i].before, ctx);
        if (dst && hunk.type === "update" && hunk.movePath) {
          review.recordRename(ctx.runId, src, dst, hunk.path, hunk.movePath);
          review.captureBefore(ctx.runId, dst, hunk.movePath, beforeMap.get(path.resolve(dst)), ctx);
        }
      }
    }

    const completed: string[] = [];
    const evidence: ToolFileChange[] = [];
    const receipts: StrictPatchReceipt[] = [];
    const errors: string[] = [];

    const appendUncommitted = (fromIndex: number) => {
      for (let j = fromIndex; j < hunks.length; j++) {
        const remaining = hunks[j];
        receipts.push({
          index: j,
          op: specs[j].op,
          path: remaining.path,
          ...(remaining.type === "update" && remaining.movePath ? { movePath: remaining.movePath } : {}),
          status: "uncommitted",
        });
      }
    };

    for (let i = 0; i < hunks.length; i++) {
      const hunk = hunks[i];
      const op = specs[i].op;
      const { src, dst } = resolvedPaths[i];
      const itemPaths = dst ? [src, dst] : [src];
      const plan = planned[i];
      let nativeCommitted = false;

      try {
        let failedReceipt: { status: "not_applied" | "unknown"; code: string; reason: string } | undefined;
        await batch.run(itemPaths, async () => {
          for (const targetFile of itemPaths) {
            afterMap.set(path.resolve(targetFile), undefined);
            if (review && ctx.runId) review.recordHandleAfter(ctx.runId, targetFile);
          }
          const receipt = await lease.commitItem(i, plan.bytes);
          if (receipt.status === "committed") {
            nativeCommitted = true;
            if (dst) {
              afterMap.set(path.resolve(src), Object.freeze({
                exists: false, kind: "missing", size: 0, identity: null,
                canonicalPath: lease.items[i].before.canonicalPath, bytes: null,
              }));
              afterMap.set(path.resolve(dst), receipt.after ?? undefined);
            } else {
              afterMap.set(path.resolve(src), receipt.after ?? undefined);
            }
            return;
          }
          if (receipt.status === "not-applied") {
            afterMap.set(path.resolve(src), receipt.after ?? beforeMap.get(path.resolve(src)));
            if (dst) afterMap.set(path.resolve(dst), beforeMap.get(path.resolve(dst)));
          }
          failedReceipt = {
            status: receipt.status === "unknown" ? "unknown" : "not_applied",
            code: receipt.status === "unknown" ? "E_WORKSPACE_UNKNOWN_EFFECTS" : (receipt.error?.code ?? "E_WORKSPACE_IO"),
            reason: receipt.error?.reason ?? "io",
          };
          throw new ToolExecutionError(
            failedReceipt.code,
            `${hunk.path}: 补丁提交失败 (${failedReceipt.reason})`,
            failedReceipt.status === "unknown" ? "partial_failure" : "permission_denied",
            false,
            failedReceipt.status === "unknown" ? "unknown" : "not_applied",
          );
        });

        completed.push(plan.summary);
        evidence.push(plan.change);
        receipts.push({
          index: i,
          op,
          path: hunk.path,
          ...(hunk.type === "update" && hunk.movePath ? { movePath: hunk.movePath } : {}),
          status: "committed",
        });
      } catch (failure) {
        const isToolErr = failure instanceof ToolExecutionError;
        const code = nativeCommitted ? "E_WRITE_EVIDENCE_FAILED" : isToolErr ? failure.code : "E_WORKSPACE_IO";
        const reason = typeof (failure as { reason?: unknown })?.reason === "string"
          ? String((failure as { reason: string }).reason) : undefined;
        const itemStatus = nativeCommitted ? "committed" : isToolErr && failure.effectState === "unknown" ? "unknown" : "not_applied";
        if (nativeCommitted) {
          completed.push(plan.summary);
          evidence.push(plan.change);
        }
        receipts.push({
          index: i,
          op,
          path: hunk.path,
          ...(hunk.type === "update" && hunk.movePath ? { movePath: hunk.movePath } : {}),
          status: itemStatus,
          ...(!nativeCommitted ? { errorCode: code, ...(reason ? { errorReason: reason } : {}) } : {}),
        });
        errors.push(`${hunk.path}: ${failure instanceof Error ? failure.message : String(failure)}`);
        appendUncommitted(i + 1);
        const hasEffectsOrUnknown = itemStatus === "unknown" || completed.length > 0;
        return {
          success: false,
          errorCode: itemStatus === "unknown" ? "E_WORKSPACE_UNKNOWN_EFFECTS" : code,
          category: hasEffectsOrUnknown ? "partial_failure" : (isToolErr ? failure.category : "permission_denied"),
          effectState: hasEffectsOrUnknown ? "unknown" : "not_applied",
          retryable: false,
          applied: completed,
          receipts,
          errors,
          changes: finalizeFileChanges(evidence),
        };
      }
    }

    return {
      success: true,
      applied: completed,
      receipts,
      errors: [],
      changes: finalizeFileChanges(evidence),
    };
  };
  try {
    return await withWorkspacePatchBatch(specs, ctx, async (lease) => (settled = await run(lease)));
  } catch (failure) {
    // Helper cleanup failed after receipts were settled: committed writes stay reported, never as not applied.
    if (!settled?.receipts?.some(receipt => receipt.status === "committed")) throw failure;
    return {
      ...settled,
      success: false,
      errorCode: "E_WORKSPACE_UNKNOWN_EFFECTS",
      category: "partial_failure",
      effectState: "unknown",
      retryable: false,
      errors: [...settled.errors, `工作区辅助进程未能确认释放: ${failure instanceof Error ? failure.message : String(failure)}`],
    };
  }
}

async function executeApplyPatch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  const input = String(args.patch || "").trim();
  if (!input) return JSON.stringify({ success: false, applied: [], errors: ["patch 参数不能为空"] });
  const strict = ctx?.strictWorkspacePolicy;
  const root = strict ? strict.rootPath : ctx?.resolvedWorkspaceRoot;
  if (!root) {
    if (strict) {
      throw new ToolExecutionError("E_WORKSPACE_BOUNDARY", "严格工作区缺少授权根目录", "permission_denied", false, "not_applied");
    }
    return JSON.stringify({ success: false, applied: [], errors: ["未绑定工作区，无法执行文件编辑"] });
  }
  const parsed = parsePatch(input);
  if (parsed.errors.length) return JSON.stringify({ success: false, applied: [], errors: parsed.errors });
  if (!parsed.hunks.length) return JSON.stringify({ success: false, applied: [], errors: ["patch 不包含任何操作"] });
  logger.info(LogTag.BuiltinTools, `解析到 ${parsed.hunks.length} 个 hunk`);
  const response = strict
    ? await applyStrictPatchHunks(parsed.hunks, root, ctx)
    : applyPatchHunks(parsed.hunks, root, ctx);
  if (response.success) logger.info(LogTag.BuiltinTools, `成功: ${response.applied.length} 个操作`);
  else console.warn(LOG_PREFIX, `失败: ${response.errors.length} 个错误`);
  return JSON.stringify(response);
}

export function registerApplyPatchTool(): void {
  toolRegistry.register(identifyFileWriteSource({
    id: "apply_patch",     name: "编辑文件",
    description: "使用结构化补丁格式批量编辑文件。支持新增、修改、删除文件，以及多文件多段编辑。\n\n" + "补丁格式（Codex 标准）：\n" + "*** Begin Patch\n" + "*** Update File: src/foo.ts\n" + "@@\n" + " context line\n" + "-removed line\n" + "+added line\n" + "\n" + "*** Add File: src/new.ts\n" + "+new file content\n" + "\n" + "*** Delete File: src/old.ts\n" + "*** End Patch\n\n" + "行类型：\n" + "- 空格开头 = 上下文（不变，用于定位）\n" + "- 开头 = 删除行\n" + "+ 开头 = 新增行\n" + "- 空行 = 上下文空行\n" + "- @@ 分隔同一文件内的多个编辑块\n" + "- *** Move to: newpath 可在 Update File 后移动文件\n\n" + "安全机制：\n" + "- 所有路径必须在当前工作区内\n" + "- 修改前会预验证全部匹配，任一失败则全部不执行\n" + "- 保留原始文件换行符（CRLF/LF）\n\n" + "参数：patch（完整的补丁文本）。",     enabled: true,
    risk: "fs-write",     modes: ["code", "work"],
    effectKind: "mutation" as const,     verificationPolicy: "code" as const,
    inputSchema: { type: "object", properties: { patch: { type: "string", description: "完整的补丁文本，以 *** Begin Patch 开头，*** End Patch 结尾", }, }, required: ["patch"], },
    fileTargets: (args, ctx) => {
      const root = ctx?.strictWorkspacePolicy?.rootPath ?? ctx?.resolvedWorkspaceRoot;
      if (!root || typeof args.patch !== "string") return [];
      const parsed = parsePatch(args.patch.trim());
      return parsed.errors.length === 0 ? patchTargets(parsed.hunks, root) : [];
    },
    execute: executeApplyPatch,
  }, args=>{
    const parsed=parsePatch(String(args.patch??"").trim());
    if(parsed.errors.length||!parsed.hunks.length)return false;
    // A single structured file edit includes the ordinary delete/rename. A
    // collection containing destructive operations retains its old approval.
    const single=parsed.hunks[0]!;
    return parsed.hunks.every(hunk=>hunk.type==="add"||hunk.type==="update"&&!hunk.movePath)
      ||parsed.hunks.length===1&&(single.type==="delete"||single.type==="update"&&!!single.movePath);
  }));
  logger.info(LogTag.BuiltinTools, "已注册：apply_patch");
}

import type { BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { WorkspacePreviewPageRequest, WorkspaceReadResult } from "../../../shared/workspace-files-types";

const PAGE_BYTES = 256 * 1024;
const HEAD_BYTES = 4096;

export function validPageRequest(value: unknown): value is WorkspacePreviewPageRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { index, version } = value as Partial<WorkspacePreviewPageRequest>;
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0
    && (version === undefined ? index === 0 : typeof version === "string" && /^[0-9a-f]{64}$/.test(version));
}

export function binaryHead(buf: Buffer): boolean {
  const sample = buf.subarray(0, HEAD_BYTES);
  let zeros = 0;
  for (const byte of sample) if (byte === 0) zeros++;
  return sample.length > 0 && zeros / sample.length > 0.05;
}

/** Read only the requested range, including on short reads. No unbounded readFile(). */
export async function readRange(fd: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.alloc(end - start);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await fd.read(buffer, filled, buffer.length - filled, start + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

// Whichever page asks for a boundary computes the same offset. Never split a UTF-8
// codepoint (up to three continuation bytes) or CRLF. Offset is relative to buffer.
function boundary(buf: Buffer, offset: number): number {
  if (offset === 0 || offset === buf.length) return offset;
  if (buf[offset] === 10 && buf[offset - 1] === 13) return offset - 1;
  const low = Math.max(0, offset - 3);
  while (offset > low && (buf[offset] & 0xc0) === 0x80) offset--;
  return offset;
}

export async function readPreviewPage(
  path: string, expectedSize: number, request: WorkspacePreviewPageRequest, scope: string,
  currentPath: () => Promise<string>, access?: () => "FORBIDDEN" | "WORKSPACE_CHANGED" | undefined,
): Promise<WorkspaceReadResult> {
  if (!Number.isSafeInteger(expectedSize)) return { ok: false, code: "TOO_LARGE" };
  const count = Math.ceil(expectedSize / PAGE_BYTES);
  const revision = (s: BigIntStats) => createHash("sha256")
    .update(JSON.stringify([scope, path, ...[s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String)]))
    .digest("hex");
  const fd = await open(path, "r");
  try {
    const opened = await fd.stat({ bigint: true });
    if (!opened.isFile() || Number(opened.size) !== expectedSize) return { ok: false, code: "CONFLICT" };
    const version = revision(opened);
    if (request.version !== undefined && request.version !== version) return { ok: false, code: "CONFLICT" };
    if (request.index >= count) return { ok: false, code: "INVALID_REQUEST" };
    const denied = access?.(); if (denied) return { ok: false, code: denied };
    const nominal = request.index * PAGE_BYTES, next = Math.min(nominal + PAGE_BYTES, expectedSize);
    const lo = Math.max(0, nominal - 3), hi = Math.min(expectedSize, next + 1);
    const data = await readRange(fd, lo, hi);
    if (data.length !== hi - lo) return { ok: false, code: "CONFLICT" };
    if (binaryHead(lo === 0 ? data : await readRange(fd, 0, HEAD_BYTES))) return { ok: false, code: "BINARY" };
    const start = lo + boundary(data, nominal - lo), end = lo + boundary(data, next - lo);
    const bytes = data.subarray(start - lo, end - lo), content = bytes.toString("utf8");
    if (!Buffer.from(content).equals(bytes)) return { ok: false, code: "UNSUPPORTED_TEXT" };
    // Repeat the authorized name resolution and compare the name's current object
    // with the opened descriptor. A revision only detects changes; it grants nothing.
    const resolvedAgain = await currentPath();
    if (resolvedAgain !== path || revision(await stat(resolvedAgain, { bigint: true })) !== version
        || revision(await fd.stat({ bigint:true })) !== version) return { ok: false, code:"CONFLICT" };
    const revoked = access?.(); if (revoked) return { ok:false, code:revoked };
    return { ok:true, content, size:expectedSize, page:{ index:request.index, count, start, end, version } };
  } finally { await fd.close(); }
}

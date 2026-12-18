/** The new byte-range protocol does not reuse the legacy Unicode-code-point paging limit. */
export const ARTIFACT_PAGE_BYTES = 4_096;
export const ARTIFACT_INLINE_BYTES = 4_096;
export const ARTIFACT_TURN_BYTES = 16_384;

export type ArtifactReader = {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
};

export type ArtifactTextPage = {
  content: string;
  byteOffset: number;
  nextByteOffset: number | null;
  totalBytes: number;
};

export class ArtifactRangeError extends Error {
  constructor(readonly code: "ARTIFACT_RANGE" | "ARTIFACT_UTF8_OFFSET" | "ARTIFACT_UTF8_INVALID" | "ARTIFACT_RANGE_TOO_SHORT" | "ARTIFACT_CONTENT_CHANGED") {
    super(code);
  }
}

export function validateArtifactRange(totalBytes: number, offset: number, length: number): void {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes
      || !Number.isSafeInteger(length) || length < 1 || length > ARTIFACT_PAGE_BYTES) throw new ArtifactRangeError("ARTIFACT_RANGE");
}

function utf8Continuation(byte: number): boolean { return (byte & 0xc0) === 0x80; }

/** Position reads only. A single lookahead byte determines whether the page end
 * splits a code point, and the decoder rejects corruption rather than hiding it. */
export async function readArtifactTextRange(reader: ArtifactReader, totalBytes: number, offset: number, length: number): Promise<ArtifactTextPage> {
  validateArtifactRange(totalBytes, offset, length);
  if (offset === totalBytes) return { content: "", byteOffset: offset, nextByteOffset: null, totalBytes };
  const wanted = Math.min(totalBytes - offset, length + 1);
  const raw = Buffer.alloc(wanted);
  let filled = 0;
  while (filled < wanted) {
    const { bytesRead } = await reader.read(raw, filled, wanted - filled, offset + filled);
    if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > wanted - filled) throw new ArtifactRangeError("ARTIFACT_CONTENT_CHANGED");
    filled += bytesRead;
  }
  if (utf8Continuation(raw[0])) throw new ArtifactRangeError("ARTIFACT_UTF8_OFFSET");
  let end = Math.min(length, wanted);
  if (end < wanted && utf8Continuation(raw[end])) {
    let continuation = 0;
    while (end > 0 && utf8Continuation(raw[end])) {
      if (++continuation > 3) throw new ArtifactRangeError("ARTIFACT_UTF8_INVALID");
      --end;
    }
    if ((raw[end] & 0xc0) !== 0xc0) throw new ArtifactRangeError("ARTIFACT_UTF8_INVALID");
  }
  if (!end) throw new ArtifactRangeError("ARTIFACT_RANGE_TOO_SHORT");
  let content: string;
  try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.subarray(0, end)); }
  catch { throw new ArtifactRangeError("ARTIFACT_UTF8_INVALID"); }
  const next = offset + end;
  return { content, byteOffset: offset, nextByteOffset: next < totalBytes ? next : null, totalBytes };
}

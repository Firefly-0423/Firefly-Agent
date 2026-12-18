import { withPublicGetResponse } from "../../platform/security/public-egress-fetch";

/** GET only. Each hop resolves once, validates every answer, then pins the connector
 * to those answers while retaining the URL hostname for Host and TLS verification.
 * Source: https://github.com/nodejs/undici/blob/v7.30.1/docs/docs/api/Connector.md
 */
export async function withPublicResponse<T>(
  input: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  return withPublicGetResponse(input, init, consume);
}

/** Budget applies to the decoded fetch body (including compressed responses).
 * Keep at most maxBytes, probe one byte past the limit, then cancel immediately.
 */
export async function readResponseBytes(
  response: Response, maxBytes: number, truncate = false, onChunk?: () => void,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!response.body) return { bytes: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let page: Buffer | undefined;
  let pageUsed = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { bytes: Buffer.concat(chunks, total), truncated: false };
      onChunk?.();
      const keep = Math.min(value.byteLength, maxBytes - total);
      // Coalesce tiny chunks so per-Buffer overhead cannot overwhelm the byte budget.
      let offset = 0;
      while (offset < keep) {
        if (!page || pageUsed === page.length) {
          page = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total));
          pageUsed = 0;
          chunks.push(page);
        }
        const count = Math.min(keep - offset, page.length - pageUsed);
        page.set(value.subarray(offset, offset + count), pageUsed);
        offset += count;
        pageUsed += count;
        total += count;
      }
      if (keep < value.byteLength) {
        if (!truncate) throw new Error(`文件过大：超过上限 ${maxBytes} 字节，已中止`);
        return { bytes: Buffer.concat(chunks, total), truncated: true };
      }
    }
  } finally {
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
}

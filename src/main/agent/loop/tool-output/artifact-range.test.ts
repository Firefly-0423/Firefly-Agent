import { describe, expect, it, vi } from "vitest";
import { readArtifactTextRange } from "./artifact-range";

function fixture(content: string | Buffer) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const read = vi.fn(async (into: Buffer, offset: number, length: number, position: number) => ({
    bytesRead: bytes.copy(into, offset, position, Math.min(position + length, bytes.length)),
  }));
  return { bytes, read };
}

describe("bounded UTF-8 artifact reads", () => {
  it("stops before a split Chinese character and returns the precise next byte for another page", async () => {
    const source = fixture("x".repeat(4094) + "你😀尾" + "t".repeat(8000));
    const page = await readArtifactTextRange(source, source.bytes.length, 0, 4096);
    expect(page).toMatchObject({ content: "x".repeat(4094), byteOffset: 0, nextByteOffset: 4094, totalBytes: source.bytes.length });
    const next = await readArtifactTextRange(source, source.bytes.length, page.nextByteOffset!, 7);
    expect(next).toMatchObject({ content: "你😀", byteOffset: 4094, nextByteOffset: 4101, totalBytes: source.bytes.length });
    expect(source.read.mock.calls.every(([, , length]) => length <= 4099)).toBe(true);
  });

  it("does not read the history or tail on an independent mid-file range", async () => {
    const source = fixture("a".repeat(40000) + "工作" + "z".repeat(50000));
    const page = await readArtifactTextRange(source, source.bytes.length, 40000, 6);
    expect(page.content).toBe("工作");
    expect(source.read.mock.calls.every(([, , length, position]) => position >= 40000 && length <= 9)).toBe(true);
  });

  it("rejects an interior byte offset and invalid UTF-8 rather than returning replacement characters", async () => {
    const unicode = fixture("测试");
    await expect(readArtifactTextRange(unicode, unicode.bytes.length, 1, 8)).rejects.toThrow("ARTIFACT_UTF8_OFFSET");
    const malformed = fixture(Buffer.from([0x61, 0xE0, 0x00, 0xFF]));
    await expect(readArtifactTextRange(malformed, malformed.bytes.length, 0, 8)).rejects.toThrow("ARTIFACT_UTF8_INVALID");
  });

  it("can return an empty EOF page without performing file I/O", async () => {
    const source = fixture("A你");
    expect(await readArtifactTextRange(source, source.bytes.length, 4, 32)).toEqual({
      content: "", byteOffset: 4, nextByteOffset: null, totalBytes: 4,
    });
    expect(source.read).not.toHaveBeenCalled();
  });
});

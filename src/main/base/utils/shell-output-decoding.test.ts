import { describe, expect, it } from "vitest";
import { decodeShellOutputBytes, decodeTruncatedShellOutputBytes } from "./shell-output-decoding";

const cp936 = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // the two characters zhong-wen in CP936

describe("shell output decoding", () => {
  it.each([
    { name: "empty", bytes: Buffer.alloc(0), expected: "" },
    { name: "ASCII", bytes: Buffer.from("hello"), expected: "hello" },
    { name: "UTF-8", bytes: Buffer.from("中文"), expected: "中文" },
    { name: "CP936", bytes: cp936, expected: "中文" },
  ])("decodes $name bytes", ({ bytes, expected }) => {
    expect(decodeShellOutputBytes(bytes)).toBe(expected);
  });

  it.each([
    { name: "a UTF-8 character cut after one byte", bytes: Buffer.from("ab中").subarray(0, 3), expected: "ab" },
    { name: "a UTF-8 character cut after two bytes", bytes: Buffer.from("ab中").subarray(0, 4), expected: "ab" },
    { name: "whole UTF-8 text", bytes: Buffer.from("ab中"), expected: "ab中" },
    { name: "CP936 text", bytes: cp936, expected: "中文" },
    { name: "ASCII text", bytes: Buffer.from("hello"), expected: "hello" },
    { name: "CP936 text cut at a character boundary", bytes: Buffer.concat([Buffer.from("prefix"), cp936]).subarray(0, 8), expected: "prefix中" },
    { name: "a trailing byte that is not a UTF-8 lead", bytes: Buffer.concat([Buffer.from("ab"), Buffer.from([0xb0])]), expected: "ab�" },
  ])("truncated output keeps $name without falling back to CP936", ({ bytes, expected }) => {
    expect(decodeTruncatedShellOutputBytes(bytes)).toBe(expected);
  });
});

import { markdownToSpeechText } from "./tts-text";

export type TtsSegmentGranularity = "sentence" | "paragraph" | "whole";

export interface TtsSegmenterOptions {
  granularity?: TtsSegmentGranularity;
  minSegmentChars?: number;
  maxSegmentChars?: number;
}

const DEFAULT_MIN_SEGMENT_CHARS = 6;
const DEFAULT_MAX_SEGMENT_CHARS = 280;

const CJK_SENTENCE_END = new Set(["。", "！", "？", "；", "…"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const TRAILING_CLOSERS = new Set([
  "”",
  "’",
  '"',
  "'",
  ")",
  "）",
  "]",
  "】",
  "》",
  "」",
  "』",
  "。",
  "！",
  "？",
  ".",
  "!",
  "?",
  "…",
]);
const CLAUSE_BREAKS = new Set(["，", ",", "、", "：", ":", "；", ";", " ", "\t", "\n"]);

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "vs",
  "etc",
  "eg",
  "ie",
  "e.g",
  "i.e",
  "fig",
  "no",
  "vol",
  "al",
  "u.s",
  "u.k",
]);

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_/-]/.test(ch);
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAbbreviationBeforeDot(text: string, dotIndex: number): boolean {
  let start = dotIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(text[start]!)) {
    start -= 1;
  }
  const token = text.slice(start + 1, dotIndex).toLowerCase();
  if (!token) return false;
  if (ABBREVIATIONS.has(token)) return true;
  // Single-letter initials like "J." or "A." or "U.S."
  if (/^[a-z]$/.test(token)) return true;
  return false;
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.includes("|", 1);
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  return /^\|[\s:-]+(?:\|[\s:-]+)*\|?$/.test(trimmed) && trimmed.includes("-");
}

function parseTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => markdownToSpeechText(cell.trim()));
}

function summarizeTableLines(lines: string[]): string {
  const rows = lines
    .filter((line) => !isTableSeparatorLine(line))
    .map(parseTableCells)
    .filter((cells) => cells.some((c) => c.length > 0));

  if (rows.length === 0) return "";
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const hasHeader = lines.length >= 2 && isTableSeparatorLine(lines[1]!);
  const header = hasHeader ? rows[0]! : null;
  const dataRows = hasHeader ? rows.slice(1) : rows;

  if (dataRows.length > 4 || colCount > 4) {
    return "表格内容较长，请查看屏幕。";
  }

  if (dataRows.length === 0 && header) {
    return `表格标题：${header.filter(Boolean).join("，")}。`;
  }

  const summaries = dataRows.map((row) => {
    if (header) {
      const pairs = row
        .map((val, idx) => {
          const h = header[idx] ?? "";
          if (!val) return "";
          return h ? `${h}为${val}` : val;
        })
        .filter(Boolean);
      return pairs.join("，");
    }
    return row.filter(Boolean).join("，");
  }).filter(Boolean);

  if (summaries.length === 0) return "";
  return `表格内容：${summaries.join("；")}。`;
}

interface MarkdownFence {
  quoteDepth: number;
  marker: string;
  markerLength: number;
  rest: string;
  /** Whitespace columns to strip from later lines before fence matching (list container indent). */
  contentIndent: number;
}

function parseMarkdownFence(line: string): MarkdownFence | null {
  const match = /^([ \t]{0,3}(?:>[ \t]?)*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (match) {
    return {
      quoteDepth: (match[1]!.match(/>/g) ?? []).length,
      marker: match[2]![0]!,
      markerLength: match[2]!.length,
      rest: match[3]!,
      contentIndent: 0,
    };
  }
  // A fence may also open inside a list item, after the list marker and its indent; the
  // following lines are then indented to the same container column, which the close check
  // must strip before matching.
  const listMatch = /^([ \t]{0,3}(?:>[ \t]?)*(?:[-*+]|\d{1,9}[.)])[ \t]+)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!listMatch) return null;
  const fence = {
    quoteDepth: (listMatch[1]!.match(/>/g) ?? []).length,
    marker: listMatch[2]![0]!,
    markerLength: listMatch[2]!.length,
    rest: listMatch[3]!,
    contentIndent: listMatch[1]!.length,
  };
  // A backtick fence's info string may not contain a backtick, so `- ```code``` ` is inline
  // code in a list item, not an opening fence.
  if (fence.marker === "`" && fence.rest.includes("`")) return null;
  return fence;
}

/** Remove up to `indent` columns of leading list-container whitespace from a line. */
function stripFenceIndent(line: string, indent: number): string {
  if (indent <= 0) return line;
  let i = 0;
  let columns = 0;
  while (i < line.length && columns < indent && (line[i] === " " || line[i] === "\t")) {
    columns += line[i] === "\t" ? 4 : 1;
    i += 1;
  }
  return line.slice(i);
}

function isMarkdownFenceClose(fence: MarkdownFence, open: MarkdownFence): boolean {
  return fence.quoteDepth === open.quoteDepth &&
    fence.marker === open.marker &&
    fence.markerLength >= open.markerLength &&
    fence.rest.trim() === "";
}

function replaceFencedCodeBlocks(text: string): string {
  const lines = text.split("\n");
  const output: string[] = [];

  for (let i = 0; i < lines.length;) {
    const open = parseMarkdownFence(lines[i]!);
    if (!open) {
      output.push(lines[i]!);
      i += 1;
      continue;
    }

    let closeIndex = i + 1;
    while (closeIndex < lines.length) {
      const close = parseMarkdownFence(stripFenceIndent(lines[closeIndex]!, open.contentIndent));
      if (close && isMarkdownFenceClose(close, open)) break;
      closeIndex += 1;
    }
    if (closeIndex === lines.length) {
      output.push(lines[i]!);
      i += 1;
      continue;
    }

    output.push("", "代码片段请查看屏幕。", "");
    i = closeIndex + 1;
  }

  return output.join("\n");
}

/**
 * Convert a complete markdown chunk (with closed blocks) to speech-friendly text,
 * replacing fenced code blocks, display math, and tables per §4.
 */
export function convertMarkdownBlockForSpeech(markdown: string): string {
  if (!markdown) return "";
  let text = markdown.replace(/\r\n?/g, "\n");

  // HTML comments are never spoken, including one the stream has not closed yet.
  text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  // A tag the stream never closed is dropped with its attributes.
  text = text.replace(/<\/?[A-Za-z][\w-]*(?:\s[^>]*)?$/, "");

  // Replace fenced code blocks, including fences inside blockquotes, with a short spoken prompt.
  text = replaceFencedCodeBlocks(text);
  // Handle single-line fenced code blocks like ```code```
  text = text.replace(/```[^`\n]*```/g, "代码片段请查看屏幕。");

  // Replace display math blocks $$...$$
  text = text.replace(/\$\$[\s\S]*?\$\$/g, "\n公式请查看屏幕。\n");

  // Summarize markdown tables line by line
  const lines = text.split("\n");
  const outLines: string[] = [];
  let idx = 0;
  while (idx < lines.length) {
    if (isTableLine(lines[idx]!)) {
      const tableLines: string[] = [];
      while (idx < lines.length && isTableLine(lines[idx]!)) {
        tableLines.push(lines[idx]!);
        idx += 1;
      }
      const hasSeparator = tableLines.some(isTableSeparatorLine);
      if (hasSeparator || tableLines.length >= 2) {
        const summary = summarizeTableLines(tableLines);
        if (summary) outLines.push(summary);
      } else {
        outLines.push(...tableLines);
      }
      continue;
    }
    outLines.push(lines[idx]!);
    idx += 1;
  }

  return markdownToSpeechText(outLines.join("\n"));
}

function splitLongSpeechSegment(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const parts: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    let splitAt = -1;
    const minSearch = Math.max(1, Math.floor(maxChars * 0.4));
    for (let i = maxChars; i >= minSearch; i -= 1) {
      if (CLAUSE_BREAKS.has(remaining[i]!)) {
        splitAt = i + 1;
        break;
      }
    }
    if (splitAt <= 0) {
      splitAt = maxChars;
    }
    const head = remaining.slice(0, splitAt).trim();
    if (head) parts.push(head);
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

/** Index of the `>` that closes a tag, skipping quoted attribute values; -1 while it is still open. */
function findTagEnd(raw: string, from: number): number {
  let quote: string | null = null;
  for (let j = from; j < raw.length; j += 1) {
    const ch = raw[j]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return j;
    } else if (ch === "\n" && raw[j + 1] === "\n") {
      // A blank line ends any real tag; treat the "<" as plain text instead of waiting forever.
      return j - 1;
    }
  }
  return -1;
}

/**
 * Find the next stable split offset in `raw` (relative to index 0).
 * Returns -1 if no stable boundary is available yet (unless `isFinal` is true).
 */
function findStableSplitIndex(
  raw: string,
  granularity: TtsSegmentGranularity,
  minSegmentChars: number,
  isFinal: boolean,
): number {
  const len = raw.length;
  if (len === 0) return -1;
  if (granularity === "whole") {
    return isFinal ? len : -1;
  }

  let i = 0;
  let inFence: MarkdownFence | null = null;
  let inMath = false;
  let inInlineCode = false;
  let inTable = false;

  while (i < len) {
    const atLineStart = i === 0 || raw[i - 1] === "\n";

    // Handle fenced code block start/end at line start
    if (atLineStart && !inMath && !inInlineCode) {
      const lineEnd = raw.indexOf("\n", i);
      const line = lineEnd === -1 ? raw.slice(i) : raw.slice(i, lineEnd);
      const fence = parseMarkdownFence(inFence ? stripFenceIndent(line, inFence.contentIndent) : line);
      if (fence) {
        if (!inFence) {
          inFence = fence;
          if (lineEnd === -1) return isFinal ? len : -1;
          i = lineEnd + 1;
          continue;
        }
        if (isMarkdownFenceClose(fence, inFence)) {
          inFence = null;
          if (lineEnd === -1) return isFinal ? len : -1;
          i = lineEnd + 1;
          const converted = convertMarkdownBlockForSpeech(raw.slice(0, i));
          if (granularity === "sentence" && converted.length >= minSegmentChars) {
            return i;
          }
          continue;
        }
      }
      if (inFence) {
        if (lineEnd === -1) return isFinal ? len : -1;
        i = lineEnd + 1;
        continue;
      }

      // Track markdown tables. A partial line starting with "|" may still become a table's
      // header row once its next "|" arrives, so wait instead of splitting it as prose.
      if (lineEnd === -1 && !isFinal && line.trimStart().startsWith("|")) {
        return -1;
      }
      if (isTableLine(line)) {
        inTable = true;
        if (lineEnd === -1) return isFinal ? len : -1;
        i = lineEnd + 1;
        continue;
      } else if (inTable) {
        // The next row may still be arriving: a partial line that could become a table row
        // keeps the table open, so the result never depends on where a delta ended.
        if (lineEnd === -1 && !isFinal && (line.trim() === "" || line.trimStart().startsWith("|"))) {
          return -1;
        }
        inTable = false;
        const candidateEnd = i;
        const converted = convertMarkdownBlockForSpeech(raw.slice(0, candidateEnd));
        if (converted.length >= minSegmentChars || (granularity === "paragraph" && converted.length > 0)) {
          return candidateEnd;
        }
      }
    }

    if (inFence) {
      i += 1;
      continue;
    }

    // Never split inside an HTML comment; wait for it to close.
    if (!inMath && !inInlineCode && raw.startsWith("<!--", i)) {
      const close = raw.indexOf("-->", i + 4);
      if (close === -1) return isFinal ? len : -1;
      i = close + 3;
      continue;
    }

    // Same for an HTML tag: its attributes are not visible text, so never split inside one.
    if (!inMath && !inInlineCode && raw[i] === "<") {
      const opening = /^<\/?[A-Za-z][\w-]*/.exec(raw.slice(i, i + 64));
      const mayStillBeTag = !isFinal && /^<\/?[A-Za-z]?[\w-]*$/.test(raw.slice(i));
      if (mayStillBeTag) return -1;
      if (opening) {
        const close = findTagEnd(raw, i + opening[0].length);
        if (close === -1) return isFinal ? len : -1;
        i = close + 1;
        continue;
      }
    }

    // Handle display math $$...$$
    if (!inInlineCode && raw[i] === "$" && raw[i + 1] === "$") {
      inMath = !inMath;
      i += 2;
      continue;
    }
    if (inMath) {
      i += 1;
      continue;
    }

    // Handle inline code `...`
    if (raw[i] === "`") {
      inInlineCode = !inInlineCode;
      i += 1;
      continue;
    }
    if (inInlineCode) {
      i += 1;
      continue;
    }

    // A bare URL is removed whole by the converter (https?://\S+): skip to its end so
    // punctuation inside it (e.g. a "；" in a query) never splits it and leaks the rest.
    if (raw.startsWith("http://", i) || raw.startsWith("https://", i)) {
      let end = i;
      while (end < len && !/\s/.test(raw[end]!)) end += 1;
      if (end >= len && !isFinal) return -1;
      i = end;
      continue;
    }

    // Handle markdown links/images [label](url) or ![alt](url)
    if (raw[i] === "[" || (raw[i] === "!" && raw[i + 1] === "[")) {
      const bracketStart = raw[i] === "!" ? i + 1 : i;
      const closeBracket = raw.indexOf("]", bracketStart + 1);
      if (closeBracket === -1) {
        return isFinal ? len : -1;
      }
      // Whether this is a link depends on the character after "]": wait for it.
      if (closeBracket + 1 >= len && !isFinal) {
        return -1;
      }
      if (raw[closeBracket + 1] === "(") {
        const closeParen = raw.indexOf(")", closeBracket + 2);
        if (closeParen === -1) {
          return isFinal ? len : -1;
        }
        i = closeParen + 1;
        continue;
      }
      if (raw[closeBracket + 1] === "[") {
        const closeRef = raw.indexOf("]", closeBracket + 2);
        if (closeRef === -1) {
          return isFinal ? len : -1;
        }
        i = closeRef + 1;
        continue;
      }
    }

    // Paragraph boundary: \n\n (or \n followed by whitespace and \n)
    if (raw[i] === "\n") {
      let j = i + 1;
      while (j < len && (raw[j] === " " || raw[j] === "\t")) j += 1;
      if (j < len && raw[j] === "\n") {
        while (j < len && (raw[j] === "\n" || raw[j] === " " || raw[j] === "\t")) j += 1;
        // Wait for at least one non-whitespace char after paragraph break unless final
        if (j < len || isFinal) {
          const converted = convertMarkdownBlockForSpeech(raw.slice(0, j));
          if (granularity === "paragraph") {
            if (converted.length > 0) return j;
          } else if (converted.length >= minSegmentChars) {
            return j;
          }
        }
        i = j;
        continue;
      }
    }

    // Sentence boundary
    if (granularity === "sentence") {
      const ch = raw[i]!;
      const isCjkEnd = CJK_SENTENCE_END.has(ch);
      const isAsciiEnd = ASCII_SENTENCE_END.has(ch);

      if (isCjkEnd || isAsciiEnd) {
        // For ASCII '.', reject decimals, abbreviations, domains, paths, ellipses
        if (ch === ".") {
          const prev = i > 0 ? raw[i - 1]! : "";
          const next = i + 1 < len ? raw[i + 1]! : "";
          if (isDigit(prev) && (isDigit(next) || (!isFinal && i + 1 >= len))) {
            i += 1;
            continue;
          }
          if (next === "." || prev === ".") {
            i += 1;
            continue;
          }
          if (next && isWordChar(next)) {
            i += 1;
            continue;
          }
          if (isAbbreviationBeforeDot(raw, i)) {
            i += 1;
            continue;
          }
        }

        // Advance past trailing closers/quotes/repeated punctuation
        let end = i + 1;
        while (end < len && TRAILING_CLOSERS.has(raw[end]!)) {
          end += 1;
        }

        // Require at least one char after the boundary (unless final) so delta
        // chunking never splits before a closing quote or second digit/char.
        if (end < len || isFinal) {
          // For ASCII sentence punctuation, next char after closers must be whitespace or end
          const after = end < len ? raw[end]! : "";
          if (!isAsciiEnd || !after || /\s/.test(after)) {
            const converted = convertMarkdownBlockForSpeech(raw.slice(0, end));
            if (converted.length >= minSegmentChars) {
              return end;
            }
          }
        }
        i = end;
        continue;
      }
    }

    i += 1;
  }

  return isFinal ? len : -1;
}

/**
 * Streaming, delta-boundary-invariant Markdown-to-speech segmenter.
 */
export class TtsSegmenter {
  private readonly granularity: TtsSegmentGranularity;
  private readonly minSegmentChars: number;
  private readonly maxSegmentChars: number;
  private rawBuffer = "";
  private finished = false;
  private pendingCr = false;

  constructor(options: TtsSegmenterOptions = {}) {
    this.granularity = options.granularity ?? "sentence";
    this.minSegmentChars = options.minSegmentChars ?? DEFAULT_MIN_SEGMENT_CHARS;
    this.maxSegmentChars = options.maxSegmentChars ?? DEFAULT_MAX_SEGMENT_CHARS;
  }

  push(delta: string): string[] {
    if (this.finished || !delta) return [];
    // A CR at the end of a delta may be the first half of a CRLF split across deltas: hold it
    // until the next delta shows whether a LF follows, so one CRLF stays one line break.
    let text = this.pendingCr ? "\r" + delta : delta;
    this.pendingCr = text.endsWith("\r");
    if (this.pendingCr) text = text.slice(0, -1);
    this.rawBuffer += text.replace(/\r\n?/g, "\n");
    return this.drain(false);
  }

  finish(): string[] {
    if (this.finished) return [];
    this.finished = true;
    if (this.pendingCr) {
      this.pendingCr = false;
      this.rawBuffer += "\n";
    }
    return this.drain(true);
  }

  reset(): void {
    this.rawBuffer = "";
    this.finished = false;
    this.pendingCr = false;
  }

  private drain(isFinal: boolean): string[] {
    const emitted: string[] = [];

    while (this.rawBuffer.length > 0) {
      const splitIdx = findStableSplitIndex(
        this.rawBuffer,
        this.granularity,
        this.minSegmentChars,
        isFinal,
      );
      if (splitIdx <= 0) break;

      const chunk = this.rawBuffer.slice(0, splitIdx);
      this.rawBuffer = this.rawBuffer.slice(splitIdx);

      const converted = convertMarkdownBlockForSpeech(chunk);
      if (!converted) continue;

      const parts = splitLongSpeechSegment(converted, this.maxSegmentChars);
      for (const part of parts) {
        if (part) emitted.push(part);
      }
    }

    return emitted;
  }
}

export function segmentMarkdownForSpeech(
  markdown: string,
  options: TtsSegmenterOptions = {},
): string[] {
  const segmenter = new TtsSegmenter(options);
  return [...segmenter.push(markdown), ...segmenter.finish()];
}

import { describe, expect, it } from "vitest";
import { segmentMarkdownForSpeech, TtsSegmenter } from "./tts-segmenter";

function streamWithChunkSize(text: string, chunkSize: number, granularity: "sentence" | "paragraph" | "whole" = "sentence"): string[] {
  const seg = new TtsSegmenter({ granularity });
  const out: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    out.push(...seg.push(text.slice(i, i + chunkSize)));
  }
  out.push(...seg.finish());
  return out;
}

describe("TtsSegmenter", () => {
  it("produces identical segments regardless of delta boundaries for mixed Chinese/English text", () => {
    const md = [
      "你好，流萤！今天我们来测试 v1.2.0 的语音合成效果，圆周率约等于 3.14。",
      "Please check e.g. [the docs](https://example.com/a.b?x=1) for details.",
      "最后一句没有标点",
    ].join(" ");

    const whole = segmentMarkdownForSpeech(md, { granularity: "sentence" });
    const by1 = streamWithChunkSize(md, 1, "sentence");
    const by3 = streamWithChunkSize(md, 3, "sentence");
    const by7 = streamWithChunkSize(md, 7, "sentence");

    expect(by1).toEqual(whole);
    expect(by3).toEqual(whole);
    expect(by7).toEqual(whole);
    expect(whole).toEqual([
      "你好，流萤！",
      "今天我们来测试 v1.2.0 的语音合成效果，圆周率约等于 3.14。",
      "Please check e.g. the docs for details.",
      "最后一句没有标点",
    ]);
  });

  it("merges tiny intermediate fragments into the following sentence", () => {
    const seg = new TtsSegmenter({ granularity: "sentence" });
    expect(seg.push("好。")).toEqual([]);
    const second = seg.push("我来帮你检查一下这段代码。下一句在这里。");
    expect(second).toEqual(["好。我来帮你检查一下这段代码。"]);
    expect(seg.finish()).toEqual(["下一句在这里。"]);
  });

  it("emits the last sentence without punctuation exactly once on finish", () => {
    const seg = new TtsSegmenter({ granularity: "sentence" });
    expect(seg.push("第一句已经结束了。")).toEqual([]);
    expect(seg.push("最后一句没有标点")).toEqual(["第一句已经结束了。"]);
    expect(seg.finish()).toEqual(["最后一句没有标点"]);
    expect(seg.finish()).toEqual([]);
  });

  it("never splits inside unclosed fenced code blocks or links", () => {
    const seg = new TtsSegmenter({ granularity: "sentence" });
    expect(seg.push("先看这段代码：\n```ts\nconst a = 1.0;\nconsole.log('hi!');\n")).toEqual([]);
    expect(seg.push("```\n代码之后还有一段说明。请看 [文档")).toEqual([
      "先看这段代码：\n代码片段请查看屏幕。",
      "代码之后还有一段说明。",
    ]);
    expect(seg.push("说明](https://example.com/a.b?x=1)。下一句")).toEqual([
      "请看 文档说明。",
    ]);
    expect(seg.finish()).toEqual(["下一句"]);
  });

  it("keeps quoted fenced code out of speech while preserving the surrounding sentences", () => {
    const md = '引用代码如下：\n> ~~~js\n> const secret = "private_value. another_secret.";\n> ~~~\n引用结束，这是正常的正文。';
    const whole = segmentMarkdownForSpeech(md);
    expect(whole).toEqual([
      "引用代码如下：\n代码片段请查看屏幕。",
      "引用结束，这是正常的正文。",
    ]);
    expect(whole.join("")).not.toMatch(/private_value|another_secret|const secret/);

    for (const chunk of [1, 2, 7, md.length]) {
      expect(streamWithChunkSize(md, chunk), `chunk ${chunk}`).toEqual(whole);
    }

    const seg = new TtsSegmenter({ granularity: "sentence" });
    expect(seg.push('引用代码如下：\n> ~~~js\n> const secret = "private_value. another_secret.";')).toEqual([]);
    expect(seg.push("\n> ~~~\n引用结束，这是正常的正文。")).toEqual([whole[0]]);
    expect(seg.finish()).toEqual([whole[1]]);
  });

  it("never splits inside a fenced code block inside a list item", () => {
    const md = '代码如下：\n- ~~~js\n  const secret = "private_value. another_secret.";\n  ~~~\n正常的正文。';
    const whole = segmentMarkdownForSpeech(md);
    expect(whole).toEqual([
      "代码如下：\n代码片段请查看屏幕。",
      "正常的正文。",
    ]);
    expect(whole.join("")).not.toMatch(/private_value|another_secret|const secret/);

    for (const chunk of [1, 2, 7, md.length]) {
      expect(streamWithChunkSize(md, chunk), `chunk ${chunk}`).toEqual(whole);
    }
  });

  it("keeps fenced code in a nested list item out of speech", () => {
    const md = '1. 第一步：\n   - ~~~python\n     x = "a. b"\n     ~~~\n后续正文。';
    const whole = segmentMarkdownForSpeech(md);
    expect(whole.join("")).not.toMatch(/x = |"a\. b"/);
    expect(whole.join("")).toContain("后续正文。");

    for (const chunk of [1, 2, 7, md.length]) {
      expect(streamWithChunkSize(md, chunk), `chunk ${chunk}`).toEqual(whole);
    }
  });

  it("summarizes small tables and prompts for large tables", () => {
    const smallTable = [
      "| 名称 | 状态 |",
      "|---|---|",
      "| 模块A | 完成 |",
      "| 模块B | 进行中 |",
    ].join("\n");
    expect(segmentMarkdownForSpeech(smallTable)).toEqual([
      "表格内容：名称为模块A，状态为完成；名称为模块B，状态为进行中。",
    ]);

    const largeTable = [
      "| C1 | C2 | C3 | C4 | C5 |",
      "|---|---|---|---|---|",
      "| 1 | 2 | 3 | 4 | 5 |",
    ].join("\n");
    expect(segmentMarkdownForSpeech(largeTable)).toEqual([
      "表格内容较长，请查看屏幕。",
    ]);
  });

  it("never speaks an HTML comment, even one with sentence punctuation or one left unclosed", () => {
    const md = "<!-- internal secret. must not speak. -->\n正常的可见正文。";
    for (const chunk of [1, 3, md.length]) {
      const out = streamWithChunkSize(md, chunk);
      expect(out, `chunk ${chunk}`).toEqual(["正常的可见正文。"]);
    }
    const unclosed = segmentMarkdownForSpeech("先说一句可见的话。<!-- hidden note. still hidden");
    expect(unclosed).toEqual(["先说一句可见的话。"]);
    expect(unclosed.join("")).not.toContain("hidden");
  });

  it("reads a link label with sentence punctuation the same whether streamed or whole, never its target", () => {
    const md = "请阅读 [这是第一句话。第二句话](/private/internal) 然后继续。";
    const whole = segmentMarkdownForSpeech(md);
    for (const chunk of [1, 2, 3]) {
      const out = streamWithChunkSize(md, chunk);
      expect(out, `chunk ${chunk}`).toEqual(whole);
      expect(out.join(""), `chunk ${chunk}`).not.toMatch(/private|\]|\[/);
    }
  });

  it("never speaks HTML attribute text, whatever the delta boundaries", () => {
    const md = '<span title="internal secret. must not speak.">正常可见正文。</span>后面还有一句话。';
    const whole = segmentMarkdownForSpeech(md);
    expect(whole.join("")).toBe("正常可见正文。后面还有一句话。");
    for (const chunk of [1, 4, 9]) {
      const out = streamWithChunkSize(md, chunk);
      expect(out, `chunk ${chunk}`).toEqual(whole);
      expect(out.join(""), `chunk ${chunk}`).not.toMatch(/secret|must not|<|title=/);
    }
    // Plain "<" comparisons are still read.
    expect(segmentMarkdownForSpeech("如果 a < b 就返回。").join("")).toContain("a < b");
    // A tag left open at the end is dropped, not read.
    expect(segmentMarkdownForSpeech('可见的句子。<a href="x. y. z').join("")).toBe("可见的句子。");
  });

  it("reads a table the same whether it arrives whole or one character at a time", () => {
    const table = [
      "| Name | Description |",
      "|---|---|",
      "| Item | Hello world. This is a test. |",
      "",
      "表格之后的一句话。",
    ].join("\n");
    const whole = segmentMarkdownForSpeech(table);
    expect(whole[0]).toBe("表格内容：Name为Item，Description为Hello world. This is a test.。");
    for (const chunk of [1, 2, 5]) {
      expect(streamWithChunkSize(table, chunk), `chunk ${chunk}`).toEqual(whole);
    }
  });

  it("reads a table whose header cell has sentence punctuation the same whether streamed or whole", () => {
    const table = ["| Sentence. Next | Description |", "|---|---|", "| Item | Value |"].join("\n");
    const whole = segmentMarkdownForSpeech(table);
    expect(whole).toEqual(["表格内容：Sentence. Next为Item，Description为Value。"]);
    for (const chunk of [1, 2, 3, 11]) {
      expect(streamWithChunkSize(table, chunk), `chunk ${chunk}`).toEqual(whole);
    }
    // A line that starts with "|" but never becomes a table is still read once it is complete.
    const notTable = "| 不是表格。就是一句话\n下一句。";
    expect(streamWithChunkSize(notTable, 1)).toEqual(segmentMarkdownForSpeech(notTable));
  });

  it("treats a CRLF split across two deltas as one line break", () => {
    const table = ["| 名称 | 状态 |", "|---|---|", "| 模块A | 完成 |"].join("\r\n");
    const whole = segmentMarkdownForSpeech(table);
    expect(whole).toEqual(["表格内容：名称为模块A，状态为完成。"]);
    for (const chunk of [1, 2, 3]) {
      expect(streamWithChunkSize(table, chunk), `chunk ${chunk}`).toEqual(whole);
    }
    // A lone CR at the very end still counts as a line break once the stream finishes.
    const seg = new TtsSegmenter({ granularity: "paragraph" });
    expect([...seg.push("第一段。\r"), ...seg.push("\r"), ...seg.push("\n第二段。\r"), ...seg.finish()]).toEqual(["第一段。", "第二段。"]);
  });

  it("never splits inside a bare URL, so its query text is never spoken, whatever the delta boundaries", () => {
    const md = "详细信息请查看 https://example.com/path?q=hello；token=SECRET 然后继续。下一句。";
    const whole = segmentMarkdownForSpeech(md);
    expect(whole).toEqual(["详细信息请查看 然后继续。", "下一句。"]);
    for (const chunk of [1, 3, 7, md.length]) {
      const out = streamWithChunkSize(md, chunk);
      expect(out, `chunk ${chunk}`).toEqual(whole);
      expect(out.join(""), `chunk ${chunk}`).not.toMatch(/SECRET|token|example|https?:/);
    }
    // A URL still arriving at the end of the stream is held, then dropped when the stream finishes.
    expect(streamWithChunkSize("先看这里。https://example.com/a。b", 2)).toEqual(["先看这里。"]);
  });

  it("supports paragraph and whole-message granularities", () => {
    const md = "第一段第一句。第一段第二句。\n\n第二段在这里。\n\n第三段";
    expect(streamWithChunkSize(md, 4, "paragraph")).toEqual([
      "第一段第一句。第一段第二句。",
      "第二段在这里。",
      "第三段",
    ]);

    const segWhole = new TtsSegmenter({ granularity: "whole" });
    expect(segWhole.push("第一段第一句。\n\n第二段在这里。")).toEqual([]);
    expect(segWhole.finish()).toEqual(["第一段第一句。\n第二段在这里。"]);
  });
});

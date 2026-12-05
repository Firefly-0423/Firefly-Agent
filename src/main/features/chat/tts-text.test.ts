import { describe, expect, it } from "vitest";
import { markdownToSpeechText } from "./tts-text";

describe("markdownToSpeechText", () => {
  it("strips fenced code blocks and keeps readable prose", () => {
    const md = [
      "# 标题",
      "",
      "这里有一段说明：",
      "```ts",
      "const secret = 'not spoken';",
      "console.log(secret);",
      "```",
      "继续后面的内容。",
    ].join("\n");

    expect(markdownToSpeechText(md)).toBe("标题\n这里有一段说明：\n继续后面的内容。");
  });

  it("reads link and image labels without URLs", () => {
    const md = "请查看 [文档说明](https://example.com/secret?token=123) 和 ![示例图片](https://example.com/a.png)。";
    expect(markdownToSpeechText(md)).toBe("请查看 文档说明 和 示例图片。");
  });

  it("strips HTML tags, comments, bare URLs, and inline formatting", () => {
    const md = "<!-- internal-marker -->**加粗**和`行内代码`<span>隐藏</span> https://example.com/path";
    expect(markdownToSpeechText(md)).toBe("加粗和行内代码隐藏");
  });
});

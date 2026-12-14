import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

vi.mock("@ant-design/x", () => ({
  Bubble: { List: () => null }, Think: () => null, ThoughtChain: () => null,
  CodeHighlighter: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("code", { "data-highlighted": true }, children),
}));
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (asset: string) => asset }));
vi.mock("./MermaidBlock", () => ({
  MermaidBlock: ({ streaming }: { streaming?: boolean }) =>
    React.createElement("div", { "data-chart": streaming ? "pending" : "ready" }),
}));
vi.mock("./SvgCardBlock", () => ({ SvgCardBlock: () => null }));
import { FileLinkContext, MessageStreamingContext } from "./message-contexts";
import { StreamdownMessageContent } from "./StreamdownMessageContent";

function display(content: string, streaming = false, workspaceRoot?: string, blockInlineImages = false) {
  return renderToStaticMarkup(React.createElement(FileLinkContext.Provider,
    { value: { workspaceRoot, openFile: vi.fn() } },
    React.createElement(MessageStreamingContext.Provider, { value: streaming },
      React.createElement(StreamdownMessageContent, { streaming, content, blockInlineImages }))));
}

test("renders prose and tables with unprefixed utilities and no table toolbar", () => {
  const html = display("| Key | Value |\n| --- | --- |\n| Queue | Ready |");
  expect(html).not.toContain("<button");
  expect(html).toContain("space-y-4");
  expect(html).not.toContain("sd:space-y-4");
});

test("supports inline and block math during streaming and after completion", () => {
  const live = display("Inline $x+1$ then display:\n\n$$y=2x$$", true);
  expect(live).toContain("katex");
  expect(live).toMatch(/<p><span class="katex">/);
  expect(live).not.toContain("data-sd-animate");
  const settled = display("$x+1$\n\n[Guide][destination]\n\n[destination]: https://docs.invalid");
  expect(settled).toContain("katex");
  expect(settled).toContain('href="https://docs.invalid/"');
});

test.each(["Read this", "Cost: \\$12", "`$SHELL`", "```sh\necho $SHELL\n```"])(
  "resolves whole-document references when dollars are not math: %s", (prefix) => {
    const html = display(prefix + "\n\n[Guide][destination]\n\n[destination]: https://docs.invalid");
    expect(html).toContain('href="https://docs.invalid/"');
  });

test("preserves both GFM checkbox states", () => {
  const html = display("- [x] Reviewed\n- [ ] Published");
  expect(html).toMatch(/type="checkbox"[^>]*checked/);
  expect(html.match(/type="checkbox"/g)).toHaveLength(2);
});

test("renders unclosed code and mermaid fences as plain text until closed", () => {
  const unclosedCode = display("~~~ts\nconst answer = 42;", true);
  expect(unclosedCode).toContain("ff-code-plain");
  expect(unclosedCode).not.toContain("data-highlighted");
  expect(unclosedCode).toContain("const answer = 42;");
  expect(display("~~~ts\nconst answer = 42;\n~~~", true)).toContain("data-highlighted");

  const unclosedMermaid = display("~~~mermaid\ngraph LR\nQueue-->Worker", true);
  expect(unclosedMermaid).toContain("ff-code-plain");
  expect(unclosedMermaid).not.toContain('data-chart=');
  expect(display("~~~mermaid\ngraph LR\nQueue-->Worker\n~~~", true)).toContain('data-chart="ready"');
});

test("keeps workspace navigation usable and removes executable link or script content", () => {
  const file = display("[Open source](file:///D:/Studio/lib/main.ts#L8)", false, "D:/Studio");
  expect(file).toContain("ff-file-link");
  expect(file).not.toContain("is-plain");
  const hostile = display("[Run](javascript:alert(9))\n\n<script>alert(9)</script>");
  expect(hostile).not.toMatch(/href="javascript:/i);
  expect(hostile).not.toContain("<script");
});

test.each([
  ["built-in sticker path in Markdown", "![Fixture illustration](/stickers/happy.png)"],
  ["sticker scheme in Markdown", "![Fixture illustration](local-sticker:///fixture.png)"],
  ["inline bitmap", "![Fixture illustration](data:image/png;base64,AA==)"],
  ["inline object URL", "![Fixture illustration](blob:https://images.example.invalid/fixture)"],
  ["responsive image markup", '<picture><source srcset="https://images.example.invalid/fixture.png 2x"><img src="https://images.example.invalid/fixture.png" alt="Fixture illustration"></picture>'],
])("chat keeps alternative text but emits no automatic image for %s", (_kind, markdown) => {
  const html = display(markdown, false, undefined, true);
  expect(html).toContain("Fixture illustration");
  expect(html).not.toMatch(/<img\b|<source\b|\bsrcset=|rel="preload"[^>]*as="image"/i);
});

test("chat image policy leaves ordinary, reference, and workspace file links clickable", () => {
  const html = display("[Manual](https://docs.example.invalid/guide)\n\n[More][ref]\n\n[File](file:///D:/Studio/lib/main.ts#L8)\n\n[ref]: https://docs.example.invalid/reference", false, "D:/Studio", true);
  expect(html).toContain('href="https://docs.example.invalid/guide"');
  expect(html).toContain('href="https://docs.example.invalid/reference"');
  expect(html).toMatch(/<button[^>]*ff-file-link/);
});

test("standalone Markdown preview keeps its existing image rendering", () => {
  const html = display("![Local fixture](/docs/images/fixture.png)");
  expect(html).toMatch(/<img\b[^>]*alt="Local fixture"[^>]*src="\/docs\/images\/fixture.png"/);
});

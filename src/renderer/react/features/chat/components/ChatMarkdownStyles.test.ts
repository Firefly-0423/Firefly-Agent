// @vitest-environment jsdom
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { withTypeScale } from "../../../../../test-utils/type-scale";

const directory = dirname(fileURLToPath(import.meta.url));
afterEach(() => { document.head.replaceChildren(); document.body.replaceChildren(); });
function mount(markup: string, uiFontSize?: number) {
  const style = document.createElement("style");
  style.textContent = ".text-sm { font-size: 14px; }\n" +
    withTypeScale(readFileSync(resolve(directory, "ChatMessageList.css"), "utf8")
      .replace(/var\(--ff-chat-font-size,\s*([^)]+)\)/g, "$1"), uiFontSize);
  document.head.append(style);
  document.body.innerHTML = markup;
}
const css = (selector: string) => getComputedStyle(document.querySelector(selector)!);

test("Tailwind can discover JavaScript utilities in the installed Streamdown distribution", () => {
  const stylesheet = resolve(directory, "StreamdownMessageContent.css");
  const source = /@source\s+"([^"]+)"/.exec(readFileSync(stylesheet, "utf8"))?.[1];
  expect(source).toBeDefined();
  const distribution = resolve(dirname(stylesheet), source!.replace(/\/\*\.js$/, ""));
  expect(existsSync(distribution)).toBe(true);
  expect(readdirSync(distribution).filter(name => name.endsWith(".js")).length).toBeGreaterThan(0);
});

test("aligns reasoning and sets the heading, table and separator rhythm", () => {
  mount('<section class="ff-message-reasoning"><div class="ant-think-content"></div></section>' +
    '<article class="ff-message ff-message--assistant"><div class="ff-message-markdown">' +
    '<h2>Notes</h2><hr data-streamdown="horizontal-rule"><table data-streamdown="table"><tbody><tr><td class="text-sm">Value</td></tr></tbody></table></div></article>');
  expect(css(".ant-think-content").paddingInlineStart).toBe("26px");
  expect(css("h2").fontSize).toBe("18px");
  expect(css("td").fontSize).toBe("13px");
  expect(css("hr").borderTopWidth).toBe("0px");
  expect(css("hr").height).toBe("1px");
  expect(css("hr").backgroundImage).toBe("none");
  // jsdom cannot resolve the theme variable inside color-mix; require the visible theme-coloured line in the real CSS.
  expect(readFileSync(resolve(directory, "ChatMessageList.css"), "utf8")).toMatch(
    /\.ff-message-markdown hr\[data-streamdown="horizontal-rule"\]\s*\{[^}]*background-color:\s*color-mix\(in srgb, var\(--ff-border\) 55%, transparent\);/,
  );
});

test.each([[12, "16.5px", "13.5px", "12px"], [16, "22px", "18px", "16px"], [20, "27.5px", "22.5px", "20px"]] as const)(
  "preserves the redesigned heading hierarchy at UI font size %i",
  (uiFontSize, h1, h2, h3) => {
    mount('<article class="ff-message ff-message--assistant"><div class="ff-message-markdown">' +
      '<h1>Title</h1><h2>Heading</h2><h3>Subheading</h3></div></article>', uiFontSize);
    expect([css("h1").fontSize, css("h2").fontSize, css("h3").fontSize]).toEqual([h1, h2, h3]);
  },
);

test("styles file chips, formula blocks and task lists without disabled-control fading", () => {
  mount('<div class="ff-message-markdown"><button class="ff-file-link">source</button>' +
    '<p><span class="katex">formula</span></p><ul data-streamdown="unordered-list">' +
    '<li id="ordinary" data-streamdown="list-item">item</li><li id="task" data-streamdown="list-item">' +
    '<input type="checkbox" checked disabled></li></ul></div>');
  expect(css(".ff-file-link").borderTopWidth).toBe("0px");
  expect(css(".ff-file-link").backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(css(".ff-file-link").fontWeight).toBe("600");
  expect(css("p").fontSize).toBe("16.24px");
  expect(css("p").marginBottom).toBe("18px");
  expect(css("ul").listStylePosition).toBe("outside");
  expect(css("ul").paddingInlineStart).toBe("22px");
  expect(css("#ordinary").marginTop).toBe("4px");
  expect(css("input").appearance).toBe("none");
  expect(css("input").opacity).toBe("1");
  expect(css("#task").listStyleType).toBe("none");
});

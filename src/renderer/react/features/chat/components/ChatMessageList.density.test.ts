import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./ChatMessageList.css", import.meta.url), "utf8");
const rule = (selector: string): string => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

describe("message density", () => {
  it("leaves 8px above and below each message instead of the library's 16px", () => {
    expect(rule(".ff-message-list .ant-bubble-list .ant-bubble.ff-message.ff-message")).toContain("padding-block: 8px;");
  });

  it("keeps the tool timeline rows tight", () => {
    expect(rule(".ff-tool-executions__chain .ant-thought-chain-item")).toContain("padding-block: 2px;");
    expect(rule(".ff-tool-executions")).toContain("padding: 1px 2px 2px;");
  });

  it("sets file-name chips in the body font one step below the step title, from the type scale", () => {
    const chip = rule(".ff-tool-executions__detail");
    expect(chip).toContain("font: 400 var(--ff-fs-ui)/1.4 var(--rb-font-sans, sans-serif);");
    expect(chip).not.toMatch(/font-family:[^;]*mono|--rb-font-mono|\d+px\s*\//);
    expect(rule(".ff-tool-executions__chain .ant-thought-chain-item-title")).toContain("font-size: var(--ff-fs-ui);");
  });
});

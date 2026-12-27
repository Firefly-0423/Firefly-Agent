import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./ChatMessageList.css", import.meta.url), "utf8");
const rule = (selector: string): string => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

describe("message density", () => {
  it("leaves balanced vertical spacing around each message while avatars mark each turn", () => {
    expect(rule(".ff-message-list .ant-bubble-list .ant-bubble.ff-message.ff-message")).toMatch(/padding-block:\s*\d+px;/);
  });

  it("keeps the tool timeline rows tight", () => {
    expect(rule(".ff-tool-executions__chain .ant-thought-chain-node")).toContain("padding-block: 4px;");
    expect(rule(".ff-tool-executions")).toContain("padding: 1px 2px 2px;");
  });

  it("sets file names in the same UI font and type-scale size as the step title", () => {
    const chip = rule(".ff-tool-executions__detail");
    expect(chip).toContain("font: 400 var(--ff-fs-ui)/1.4 var(--rb-font-sans, sans-serif);");
    expect(chip).not.toMatch(/font-family:[^;]*mono|--rb-font-mono|\d+px\s*\//);
    expect(rule(".ff-tool-executions__chain .ant-thought-chain-node-title")).toContain("font-size: var(--ff-fs-ui);");
  });

  it("keeps titles and targets on one line and bounds expanded output", () => {
    expect(rule(".ff-tool-executions__chain .ant-thought-chain-node-header")).toContain("flex-direction: row;");
    expect(rule(".ff-tool-executions__expanded")).toContain("max-width: min(100%, 56ch);");
    expect(rule(".ff-tool-executions__counts")).toContain("font-variant-numeric: tabular-nums;");
    expect(rule(".ff-message-reasoning__preview")).toContain("text-overflow: ellipsis;");
  });
});

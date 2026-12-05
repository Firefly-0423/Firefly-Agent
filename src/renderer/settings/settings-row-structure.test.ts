import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

// 流萤设置 / 连接手机 / 子代理 三页与「常规」页同一套结构：页标题 + 副标题，分组标题，一张卡（.settings-list）里一行一项（.setting-row）。
const page = new JSDOM(readFileSync(resolve(__dirname, "index.html"), "utf8")).window.document;

const OLD_CARDS = ".agent-settings-grid, .agent-setting-card, .agent-setting-subgroup, .channels-card, .channels-card__header, .channels-card__body, .channels-overview, .channels-app-card";

/** 每个页面的控件 id：必须各自落在某张 .settings-list 直属的 .setting-row 里。 */
const PAGES: Array<{ panel: string; ids: string[] }> = [
  {
    panel: "firefly-panel",
    ids: [
      "sticker-enabled", "sticker-size", "sticker-threshold", "sticker-threshold-val", "open-sticker-manager-btn", "add-sticker-btn",
      "embedding-bgem3-status", "embedding-dimensions-input", "reranker-standard-status",
    ],
  },
  {
    panel: "channels-panel",
    ids: [
      "channels-overview-summary", "channels-app-status", "channels-app-pair", "channels-rate-user", "channels-rate-channel", "channels-sticker-enabled",
      "channels-mirror-desktop", "channels-tool-sandbox-off", "channels-tool-sandbox-all",
      "channels-wechat-enabled", "channels-wechat-status", "channels-wechat-login", "channels-wechat-restart", "channels-wechat-qr", "channels-wechat-feedback", "channels-wechat-senders",
      "channels-feishu-enabled", "channels-feishu-app-id", "channels-feishu-app-secret", "channels-feishu-app-secret-reveal", "channels-feishu-save", "channels-feishu-feedback", "channels-feishu-senders",
      "channels-qq-enabled", "channels-qq-listen-mode", "channels-qq-custom-host", "channels-qq-port", "channels-qq-url", "channels-qq-url-copy", "channels-qq-token", "channels-qq-token-generate",
      "channels-qq-token-copy", "channels-qq-private-allowlist", "channels-qq-group-allowlist", "channels-qq-save", "channels-qq-test", "channels-qq-feedback",
      "channels-qqbot-enabled", "channels-qqbot-app-id", "channels-qqbot-app-secret", "channels-qqbot-allow-any-private", "channels-qqbot-user-allowlist", "channels-qqbot-group-allowlist",
      "channels-qqbot-save", "channels-qqbot-test", "channels-qqbot-feedback",
      "channels-context-source", "channels-context-target", "channels-context-bind", "channels-context-feedback", "channels-context-bindings-list",
      "channels-log-details", "channels-log-refresh", "channels-log-clear", "channels-log-list",
    ],
  },
];

describe.each(PAGES)("$panel 使用常规页的行结构", ({ panel: id, ids }) => {
  const panel = page.getElementById(id)!;

  it("has a page title and subtitle, and no card with its own title or nested card remains", () => {
    expect(panel.querySelector(".panel-heading h1")?.textContent?.trim()).not.toBe("");
    expect(panel.querySelector(".panel-heading p")?.textContent?.trim()).not.toBe("");
    expect(panel.querySelectorAll(OLD_CARDS)).toHaveLength(0);
    for (const list of panel.querySelectorAll(".settings-list")) expect(list.parentElement?.closest(".settings-list"), "settings-list inside settings-list").toBeNull();
  });

  it("puts every section heading directly before one card of rows, and only rows inside a card", () => {
    const headings = [...panel.querySelectorAll(".settings-group-title")];
    expect(headings.length).toBeGreaterThan(0);
    for (const heading of headings) {
      const anchor = heading.closest("summary") ?? heading;
      expect(anchor.nextElementSibling?.classList.contains("settings-list"), heading.textContent ?? "").toBe(true);
    }
    for (const list of panel.querySelectorAll(".settings-list")) {
      expect(list.children.length).toBeGreaterThan(0);
      for (const child of list.children) expect(child.classList.contains("setting-row"), `${child.tagName}.${child.className} in a card`).toBe(true);
    }
  });

  it.each(ids)("keeps #%s inside a setting row of a section card", (controlId) => {
    const control = page.getElementById(controlId);
    expect(control, controlId).not.toBeNull();
    const row = control!.closest(".setting-row");
    expect(row?.parentElement?.classList.contains("settings-list"), controlId).toBe(true);
    expect(panel.contains(row)).toBe(true);
  });
});

describe("subagents-panel 使用常规页的页标题，行由路由面板按同一结构生成", () => {
  const panel = page.getElementById("subagents-panel")!;
  it("has a page title and subtitle, and a single host for the role rows that is not a card itself", () => {
    expect(panel.querySelector(".panel-heading h1")?.textContent?.trim()).not.toBe("");
    expect(panel.querySelector(".panel-heading p")?.textContent?.trim()).not.toBe("");
    const host = panel.querySelector("#agent-routing-panel")!;
    expect(host.classList.contains("settings-list")).toBe(false);
    expect(panel.querySelectorAll(OLD_CARDS)).toHaveLength(0);
  });
});

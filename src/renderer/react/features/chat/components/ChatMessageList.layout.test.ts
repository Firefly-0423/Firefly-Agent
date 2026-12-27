import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(resolve(__dirname, "ChatMessageList.css"), "utf8");

describe("chat reading width", () => {
  it("uses one responsive reading width for the run activity", () => {
    expect(stylesheet).toContain("--ff-message-reading-width: 100%");
    // 阅读宽度由 react-root.css 的 --ff-reading-width 决定，随窗口宽度自动调节，不再写死 770px
    expect(stylesheet).toMatch(/\.ff-message-list \.ant-bubble-list \{[^}]*max-width: var\(--ff-reading-width\);[^}]*margin-inline: auto;/);
    const root = readFileSync(resolve(__dirname, "../../../styles/react-root.css"), "utf8");
    expect(root).toMatch(/--ff-reading-width: clamp\(\d+px, \d+%, \d+px\);/);
    // 对话区按新版设计收敛为 820px 舒适阅读列，保留 responsive clamp。
    const cap = Number(/--ff-reading-width: clamp\(\d+px, \d+%, (\d+)px\);/.exec(root)![1]);
    expect(cap).toBe(820);
    expect(stylesheet).toMatch(/\.ff-message--activity \{[\s\S]*width: var\(--ff-message-reading-width\)/);
  });

  it("keeps the chat column a fixed width while the right pane is open, so dragging the separator does not resize it", () => {
    const root = readFileSync(resolve(__dirname, "../../../styles/react-root.css"), "utf8");
    expect(root).toMatch(/\.ff-page-dock\.has-inspector \{[^}]*--ff-reading-width: clamp\(\d+px, 100%, \d+px\);/);
    const page = readFileSync(resolve(__dirname, "../pages/ChatPage.tsx"), "utf8");
    expect(page).toContain('" has-inspector"');
  });

  it("renders assistant answers as borderless text using the full chat width", () => {
    expect(stylesheet).toMatch(
      /\.ff-message--assistant \.ant-bubble-content \{[\s\S]*padding: 0[\s\S]*background: transparent[\s\S]*box-shadow: none/,
    );
    expect(stylesheet).toMatch(
      /\.ff-message--assistant \.ant-bubble-body \{[\s\S]*width: calc\(100% - 38px - var\(--ff-avatar-gap\)\)[\s\S]*max-width: calc\(100% - 38px - var\(--ff-avatar-gap\)\)/,
    );
    // 气泡开关已删除：不再存在按 dataset 切换的样式
    expect(stylesheet).not.toContain("data-assistant-bubble");
  });
});

describe("scrollbar beside the overview cards", () => {
  it("hides the conversation's thumb until the pointer is over it, so it does not read as a divider", () => {
    expect(stylesheet).toMatch(/\.ff-message-list::-webkit-scrollbar-thumb \{ background-color: transparent; \}/);
    expect(stylesheet).toMatch(/\.ff-message-list:hover::-webkit-scrollbar-thumb \{ background-color: var\(--ff-scroll-thumb\); \}/);
  });
});

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function musicPage(): Document {
  const html = readFileSync(path.resolve(__dirname, "..", "index.html"), "utf8");
  return new DOMParser().parseFromString(html, "text/html");
}

describe("音乐工具入口", () => {
  it("把音乐授权设置放在音乐详情，不在外接服务另设工具开关", () => {
    const page = musicPage();
    expect(page.querySelector("#music-panel #plugin-music-enabled")).not.toBeNull();
    expect(page.querySelector("#plugins-panel #plugin-music-enabled")).toBeNull();
  });

  it("仍可从卡片进入 QQ Music 的状态与控制面板", () => {
    const page = musicPage();
    expect(page.querySelector("#plugins-panel #music-platform-qq")).not.toBeNull();
    expect(page.getElementById("music-panel")).not.toBeNull();
  });
});

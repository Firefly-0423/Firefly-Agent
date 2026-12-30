// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modalState } from "../shared/modal-state";

function installApi(api: Record<string, unknown> | undefined): void {
  Object.defineProperty(window, "memoryPanel", { configurable: true, value: api });
}

const text = (id: string) => document.getElementById(id)?.textContent ?? "";

async function mountPage() {
  vi.resetModules();
  document.body.innerHTML = fs.readFileSync("src/renderer/settings/index.html", "utf8");
  return await import("./panel");
}

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  for (const id of ["ff-modal-overlay", "ff-html-modal-overlay", "ff-input-modal-overlay"]) {
    document.getElementById(id)?.remove();
  }
  modalState.ffOverlay = null;
  modalState.ffHtmlOverlay = null;
  modalState.ffInputOverlay = null;
  modalState.blockingQueue = [];
  modalState.blockingActive = false;
  delete (window as unknown as Record<string, unknown>).memoryPanel;
});

describe("knowledge settings page", () => {
  it("renders imported documents as text and keeps a per-document delete control", async () => {
    const panel = await mountPage();
    installApi({
      getData: async () => ({
        importedDocs: [{ importId: "doc-1", fileName: "<img src=x>.txt", chunkCount: 2, lastImportedAt: 1000 }],
      }),
    });
    await panel.loadKnowledgePanel();
    expect(document.getElementById("embedding-dimensions-input")?.getAttribute("placeholder")).toBe("留空自动探测");
    const docs = document.getElementById("knowledge-imported-list")!;
    expect(docs.textContent).toContain("<img src=x>.txt");
    expect(docs.querySelector("img")).toBeNull();
    expect(docs.querySelector('[data-import-id="doc-1"]')).not.toBeNull();
  });

  it("shows the empty state when no documents have been imported", async () => {
    const panel = await mountPage();
    installApi({ getData: async () => ({ importedDocs: [] }) });
    await panel.loadKnowledgePanel();
    expect(text("knowledge-imported-list")).toContain("暂无已索引文档");
  });

  it("shows unavailable feedback when the bridge or payload is missing", async () => {
    const panel = await mountPage();
    installApi(undefined);
    await panel.loadKnowledgePanel();
    expect(text("knowledge-imported-list")).toContain("文档索引接口不可用");

    installApi({ getData: async () => ({}) });
    await panel.loadKnowledgePanel();
    expect(text("knowledge-imported-list")).toContain("文档索引接口不可用");
  });

  it("shows failure feedback when reading imported documents rejects", async () => {
    const panel = await mountPage();
    installApi({ getData: async () => { throw new Error("disk error"); } });
    await panel.loadKnowledgePanel();
    expect(text("knowledge-imported-list")).toContain("文档索引读取失败，请重试");
  });
});

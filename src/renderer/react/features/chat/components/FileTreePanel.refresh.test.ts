// @vitest-environment jsdom
import React, { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileEntry, WorkspaceListResult, WorkspaceReadResult } from "../../../../../shared/workspace-files-types";

vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("./ChatMessageList", () => ({
  MarkdownContent: ({ content }: { content: string }) => createElement("article", null, content),
}));
const highlight = vi.hoisted(() => ({ codeToTokens: vi.fn() }));
vi.mock("shiki", () => ({ createHighlighter: async () => highlight }));

import { FilePreviewContent, FileTreePanel } from "./FileTreePanel";
import { applyUiColors } from "../../../../ui/colors";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const file = (relPath: string): WorkspaceFileEntry => ({ name: relPath.split("/").at(-1)!, relPath, isDir: false });
const directory = (relPath: string): WorkspaceFileEntry => ({ ...file(relPath), isDir: true });
const listing = (...entries: WorkspaceFileEntry[]): WorkspaceListResult => ({ ok: true, entries });
const content = (text: string): WorkspaceReadResult => ({ ok: true, content: text, size: text.length });
let host: HTMLDivElement;
let root: Root;
let list: ReturnType<typeof vi.fn<(session: string, relPath: string) => Promise<WorkspaceListResult>>>;
let read: ReturnType<typeof vi.fn<(session: string, relPath: string) => Promise<WorkspaceReadResult>>>;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addListener() {}, removeListener() {} });
  list = vi.fn(async () => listing());
  read = vi.fn(async () => content("initial"));
  window.workspaceFiles = { list, read };
  highlight.codeToTokens.mockReset().mockImplementation((text: string) => ({
    tokens: text.split("\n").map((line) => [{ content: line, offset: 0, color: "#123456" }]),
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.workspaceFiles;
  delete window.review;
  applyUiColors(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function renderTree(props: Partial<ComponentProps<typeof FileTreePanel>> & { refreshRevision?: number | string } = {}) {
  await act(async () => root.render(createElement(FileTreePanel, {
    sessionId: "session-1", workspaceRoot: "/workspace", onOpenFile: vi.fn(), ...props,
  })));
}
async function renderPreview(props: Partial<ComponentProps<typeof FilePreviewContent>> & { refreshRevision?: number | string } = {}) {
  await act(async () => root.render(createElement(FilePreviewContent, {
    sessionId: "session-1", relPath: "notes.md", ...props,
  })));
}
function button(label: string) {
  const result = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(result, `expected ${label} button`).not.toBeNull();
  return result!;
}
async function expand(name: string) {
  const title = [...host.querySelectorAll<HTMLElement>(".ant-tree-title")].find((node) => node.textContent === name);
  expect(title, `directory ${name}`).toBeDefined();
  await act(async () => title!.click());
}

describe("workspace file refresh", () => {
  it("does not revive the first root request during StrictMode effect replay", async () => {
    const stale = deferred<WorkspaceListResult>();
    list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(listing(file("current.txt")));
    await act(async () => root.render(createElement(React.StrictMode, null,
      createElement(FileTreePanel, { sessionId: "session-1", workspaceRoot: "/workspace", onOpenFile: vi.fn() }))));
    expect(host.textContent).toContain("current.txt");
    await act(async () => stale.resolve(listing(file("stale.txt"))));
    expect(host.textContent).toContain("current.txt");
    expect(host.textContent).not.toContain("stale.txt");
  });

  it("keeps directory refresh visible but disabled while a request is pending", async () => {
    const pending = deferred<WorkspaceListResult>();
    list.mockReturnValueOnce(pending.promise);
    await renderTree();
    expect(button("fileTree.refresh").disabled).toBe(true);
    expect(host.textContent).toContain("fileTree.loading");
    await act(async () => pending.resolve(listing()));
    expect(button("fileTree.refresh").disabled).toBe(false);
  });

  it("re-reads the root when refreshRevision changes and replaces deleted entries", async () => {
    list.mockResolvedValueOnce(listing(file("old.txt"))).mockResolvedValueOnce(listing(file("new.txt")));
    await renderTree({ refreshRevision: 0 });
    expect(host.textContent).toContain("old.txt");
    await renderTree({ refreshRevision: 1 });
    expect(host.textContent).toContain("new.txt");
    expect(host.textContent).not.toContain("old.txt");
  });

  it("refreshes expanded descendants and clears their antd loaded cache", async () => {
    let fresh = false;
    list.mockImplementation(async (_session, path) => path === ""
      ? listing(directory("src"))
      : listing(file(fresh ? "src/new.txt" : "src/old.txt")));
    await renderTree({ refreshRevision: 0 });
    await expand("src");
    expect(host.textContent).toContain("old.txt");
    fresh = true;
    await renderTree({ refreshRevision: 1 });
    expect(host.textContent).toContain("new.txt");
    expect(host.textContent).not.toContain("old.txt");
  });

  it.each([listing(), { ok: false, code: "LIST_FAILED" } satisfies WorkspaceListResult])(
    "keeps manual refresh usable after an empty or failed directory read (%j)", async (initial) => {
      list.mockResolvedValueOnce(initial).mockResolvedValueOnce(listing(file("recovered.txt")));
      await renderTree();
      const refresh = button("fileTree.refresh");
      expect(refresh.disabled).toBe(false);
      await act(async () => refresh.click());
      expect(host.textContent).toContain("recovered.txt");
    },
  );

  it("does not query an unbound workspace and explains its disabled refresh", async () => {
    await renderTree({ workspaceRoot: undefined });
    expect(host.textContent).toContain("fileTree.errNoWorkspace");
    expect(host.textContent).toContain("fileTree.noWorkspaceHint");
    expect(button("fileTree.refresh").disabled).toBe(true);
    expect(list).not.toHaveBeenCalled();
  });

  it("triggers the workspace bind action from the unbound empty-state button", async () => {
    const onChooseWorkspace = vi.fn();
    await renderTree({ workspaceRoot: undefined, onChooseWorkspace });
    const chooseBtn = host.querySelector<HTMLButtonElement>('[data-workspace-choose="true"]');
    expect(chooseBtn).not.toBeNull();
    expect(chooseBtn!.textContent).toBe("workspace.chooseFolder");
    await act(async () => chooseBtn!.click());
    expect(onChooseWorkspace).toHaveBeenCalledTimes(1);
  });

  it("discards a late old-session directory expansion and its truncation flag", async () => {
    const oldChildren = deferred<WorkspaceListResult>();
    list.mockImplementation(async (session, path) => {
      if (path === "") return listing(directory("src"));
      return session === "session-1" ? oldChildren.promise : listing(file("src/current.txt"));
    });
    await renderTree();
    await expand("src");
    await renderTree({ sessionId: "session-2" });
    await expand("src");
    expect(host.textContent).toContain("current.txt");
    await act(async () => oldChildren.resolve({ ok: true, entries: [file("src/stale.txt")], truncated: true }));
    expect(host.textContent).toContain("current.txt");
    expect(host.textContent).not.toContain("stale.txt");
    expect(host.textContent).not.toContain("fileTree.truncated");
  });

  it("discards a late root response from an older refresh revision", async () => {
    const stale = deferred<WorkspaceListResult>();
    list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(listing(file("current.txt")));
    await renderTree({ refreshRevision: 0 });
    await renderTree({ refreshRevision: 1 });
    await act(async () => stale.resolve({ ok: true, entries: [file("stale.txt")], truncated: true }));
    expect(host.textContent).toContain("current.txt");
    expect(host.textContent).not.toContain("stale.txt");
    expect(host.textContent).not.toContain("fileTree.truncated");
  });
});

describe("file preview refresh", () => {
  it("adapts low-contrast syntax to live dark and light colors without rereading the file", async () => {
    highlight.codeToTokens.mockReturnValue({ tokens: [[{ content: "console.log", offset: 0, color: "#24292e" }]] });
    applyUiColors({ enabled: true, background: "#121212", foreground: "#ffffff" });
    await renderPreview({ relPath: "app.ts" });
    const token = () => host.querySelector<HTMLElement>(".ff-file-preview__text span")!;
    expect(token().style.color).toBe("rgb(255, 255, 255)");
    await act(async () => applyUiColors({ enabled: true, background: "#ffffff", foreground: "#0d0d0d" }));
    expect(token().style.color).toBe("rgb(36, 41, 46)");
    await act(async () => applyUiColors(undefined));
    expect(token().style.color).toBe("rgb(36, 41, 46)");
    expect(read).toHaveBeenCalledOnce();
    expect(highlight.codeToTokens).toHaveBeenCalledOnce();
  });

  it("retains readable syntax accents and falls back only when their contrast is low", async () => {
    highlight.codeToTokens.mockReturnValue({ tokens: [[{ content: "literal", offset: 0, color: "#ffcc00" }]] });
    applyUiColors({ enabled: true, background: "#121212", foreground: "#ffffff" });
    await renderPreview({ relPath: "app.ts" });
    const token = () => host.querySelector<HTMLElement>(".ff-file-preview__text span")!;
    expect(token().style.color).toBe("rgb(255, 204, 0)");
    await act(async () => applyUiColors({ enabled: true, background: "#ffffff", foreground: "#0d0d0d" }));
    expect(token().style.color).toBe("rgb(13, 13, 13)");
    await act(async () => applyUiColors(undefined));
    expect(token().style.color).toBe("rgb(255, 204, 0)");
    expect(read).toHaveBeenCalledOnce();
  });

  it("disconnects the custom-color observer when a preview is closed", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    await renderPreview({ relPath: "app.ts" });
    expect(observe).toHaveBeenCalledWith(document.documentElement, { attributes: true, attributeFilter: ["data-ui-colors"] });
    await act(async () => root.unmount());
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("keeps preview refresh visible but disabled while a read is pending", async () => {
    const pending = deferred<WorkspaceReadResult>();
    read.mockReturnValueOnce(pending.promise);
    await renderPreview();
    expect(button("fileTree.refreshPreview").disabled).toBe(true);
    expect(host.textContent).toContain("fileTree.previewLoading");
    await act(async () => pending.resolve(content("")));
    expect(button("fileTree.refreshPreview").disabled).toBe(false);
    expect(host.querySelector("article")?.textContent).toBe("");
  });

  it("shows every line in a bounded plain-text page, copies only that page and jumps to the tail", async () => {
    const version = "a".repeat(64), size = 2*1024*1024+9;
    const first = "x\n".repeat(6000) + "PAGE-ONE-END";
    const page = (index: number, text: string) => ({
      ok: true as const, size, content:text, page:{index,count:9,start:index*262144,end:Math.min((index+1)*262144,size),version}
    });
    read.mockResolvedValueOnce(page(0,first)).mockResolvedValueOnce(page(8,"TAIL ONLY"));
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:copy}});
    await renderPreview();
    expect(host.querySelector("pre")?.textContent).toBe(first);
    expect(host.querySelector("article")).toBeNull();
    expect(highlight.codeToTokens).not.toHaveBeenCalled();
    expect(button("fileTree.pagePrevious").disabled).toBe(true);
    await act(async () => button("fileTree.pageLast").click());
    expect(read).toHaveBeenLastCalledWith("session-1","notes.md",{index:8,version});
    expect(button("fileTree.pageNext").disabled).toBe(true);
    expect(host.querySelector("pre")?.textContent).toBe("TAIL ONLY");
    await act(async () => button("fileTree.copyPage").click());
    expect(copy).toHaveBeenCalledWith("TAIL ONLY");
  });

  it.each([true, false])("preserves the changed-file diff and returns to the loaded page (inline=%s)", async (inline) => {
    const runId = inline ? "large-file-inline-diff" : "large-file-tab-diff";
    const change = { file: "notes.md", kind:"modified" as const, insertions:1, deletions:0, diff:[{type:"add" as const,text:"capped evidence"}] };
    const get = vi.fn(async () => ({
      runId, startedAt:0, endedAt:1, status:"completed" as const,
      files:[{kind:"modified" as const,oldPath:"notes.md",newPath:"notes.md",additions:1,deletions:0,
        hunks:[{oldStart:8,oldLines:0,newStart:8,newLines:1,lines:[{type:"add" as const,oldLine:null,newLine:8,text:"SNAPSHOT-DIFF"}]}]}],
    }));
    window.review = {get,restore:vi.fn()};
    const page = {ok:true as const,content:"paged data",size:2_000_000,page:{index:0,count:8,start:0,end:262144,version:"a".repeat(64)}};
    read.mockResolvedValue(page);
    if (inline) {
      await renderTree({ inlinePreview:true, changedFiles:[{relPath:"notes.md",change,runId}] });
      await act(async()=>host.querySelector<HTMLButtonElement>(".ff-file-tree__changed-row")!.click());
    } else {
      await renderPreview({diffChange:{change,runId},initialShowDiff:true});
    }
    expect(host.querySelector(".ff-workspace-change-diff")?.textContent).toContain("SNAPSHOT-DIFF");
    expect(host.querySelector(".ff-workspace-change-diff")?.textContent).not.toContain("capped evidence");
    expect(host.querySelector("pre")?.textContent ?? "").not.toContain("paged data");
    const toggle = () => host.querySelector<HTMLButtonElement>(".ff-file-preview button[aria-pressed]")!;
    expect(toggle().textContent).toContain("fileTree.hideChanges");
    await act(async()=>toggle().click());
    expect(host.querySelector("pre")?.textContent).toBe("paged data");
    expect(button("fileTree.pageNext").disabled).toBe(false);
    expect(host.querySelector(".ff-workspace-change-diff")).toBeNull();
    await act(async()=>toggle().click());
    expect(host.querySelector(".ff-workspace-change-diff")?.textContent).toContain("SNAPSHOT-DIFF");
    expect(read.mock.calls).toEqual([["session-1","notes.md",{index:0}]]);
    expect(get).toHaveBeenCalledOnce();
  });

  it("uses a preview-only conflict message and reloads from the first page", async () => {
    const page = {ok:true as const,content:"first",size:2_000_000,page:{index:0,count:8,start:0,end:262144,version:"b".repeat(64)}};
    read.mockResolvedValueOnce(page).mockResolvedValueOnce({ok:false,code:"CONFLICT"}).mockResolvedValueOnce({...page,content:"replacement"});
    await renderPreview();
    await act(async()=>button("fileTree.pageNext").click());
    expect(host.textContent).toContain("fileTree.previewConflict");
    expect(host.textContent).not.toContain("fileTree.errConflict");
    expect(host.querySelector("pre")).toBeNull();
    await act(async()=>button("fileTree.refreshPreview").click());
    expect(read).toHaveBeenLastCalledWith("session-1","notes.md",{index:0});
    expect(host.querySelector("pre")?.textContent).toBe("replacement");
  });

  it("ignores a late page from an old workspace and starts its replacement at the beginning", async () => {
    const late = deferred<WorkspaceReadResult>();
    const page = {ok:true as const,content:"first",size:2_000_000,page:{index:0,count:8,start:0,end:262144,version:"b".repeat(64)}};
    read.mockResolvedValueOnce(page).mockReturnValueOnce(late.promise).mockResolvedValueOnce(content("replacement"));
    await renderPreview({workspaceRoot:"A"});
    await act(async()=>button("fileTree.pageNext").click());
    await renderPreview({workspaceRoot:"B"});
    expect(read).toHaveBeenLastCalledWith("session-1","notes.md",{index:0});
    await act(async()=>late.resolve({...page,content:"stale page"}));
    expect(host.textContent).toContain("replacement");
    expect(host.textContent).not.toContain("stale page");
  });

  it("discards a read from the previous session", async () => {
    const stale = deferred<WorkspaceReadResult>();
    read.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(content("current session"));
    await renderPreview();
    await renderPreview({ sessionId: "session-2" });
    await act(async () => stale.resolve(content("old session")));
    expect(host.textContent).toContain("current session");
    expect(host.textContent).not.toContain("old session");
  });

  it("refreshes read content and highlighting without resetting the selected Markdown view", async () => {
    read.mockResolvedValueOnce(content("# Before")).mockResolvedValueOnce(content("# After"));
    await renderPreview({ refreshRevision: 0 });
    await act(async () => button("fileTree.viewSource").click());
    await renderPreview({ refreshRevision: 1 });
    expect(host.querySelector(".ff-file-preview__code")?.textContent).toContain("# After");
    expect(host.querySelector("article")).toBeNull();
    expect(host.querySelector(".ff-file-preview__text span")?.getAttribute("style")).toContain("rgb(18, 52, 86)");
  });

  it("keeps its refresh button and chosen view after a read failure", async () => {
    read.mockResolvedValueOnce(content("# Before"))
      .mockResolvedValueOnce({ ok: false, code: "NOT_FOUND" })
      .mockResolvedValueOnce(content("# Recovered"));
    await renderPreview();
    await act(async () => button("fileTree.viewSource").click());
    await act(async () => button("fileTree.refreshPreview").click());
    expect(host.textContent).toContain("fileTree.errNotFound");
    expect(button("fileTree.refreshPreview").disabled).toBe(false);
    await act(async () => button("fileTree.refreshPreview").click());
    expect(host.querySelector(".ff-file-preview__code")?.textContent).toContain("# Recovered");
  });

  it("ignores late read content from an older revision", async () => {
    const stale = deferred<WorkspaceReadResult>();
    read.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(content("current"));
    await renderPreview({ refreshRevision: "old" });
    await renderPreview({ refreshRevision: "new" });
    await act(async () => stale.resolve(content("stale")));
    expect(host.textContent).toContain("current");
    expect(host.textContent).not.toContain("stale");
  });

  it("ignores late highlighting from an older read after refresh", async () => {
    const stale = deferred<{ tokens: { content: string; offset: number }[][] }>();
    highlight.codeToTokens.mockReturnValueOnce(stale.promise);
    read.mockResolvedValueOnce(content("old"));
    await renderPreview({ refreshRevision: 0 });
    await act(async () => button("fileTree.viewSource").click());
    read.mockResolvedValueOnce(content("current"));
    await renderPreview({ refreshRevision: 1 });
    await act(async () => stale.resolve({ tokens: [[{ content: "stale highlight", offset: 0 }]] }));
    expect(host.textContent).toContain("current");
    expect(host.textContent).not.toContain("stale highlight");
  });
});

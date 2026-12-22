import fs from "node:fs";
import * as fsp from "fs/promises";
import type { ToolContext } from "../../../tooling/registry/tool-context";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("fs/promises", async (load) => {
  const original = await load<typeof import("fs/promises")>();
  return { ...original, opendir: vi.fn(original.opendir), readdir: vi.fn(original.readdir),
    lstat: vi.fn(original.lstat), open: vi.fn(original.open), readFile: vi.fn(original.readFile) };
});
vi.mock("../../rag/index", () => ({ searchMemory: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => "" }, shell: { openExternal: vi.fn() } }));

import { toolRegistry } from "../../../tooling/registry/tool-registry";
import { registerObsidianTools, unregisterObsidianTools } from "./obsidian-tools";
import { policyFor } from "../../../platform/permission/permission-policy";

const roots: string[] = [];
function context(root: string, allows = (_candidate: string) => true, signal?: AbortSignal, isCurrent = () => true): ToolContext {
  const localRetrieval = {
    current: isCurrent, workspaceRoot: () => root, assertCandidate: (_id: string, absolute: string) => allows(absolute),
    document: () => undefined, listDocuments: () => [], queryDocuments: async () => "",
  };
  return { userQuery: "read synthetic notes", mode:"work", resolvedWorkspaceRoot:root, localRetrieval, signal };
}
function vault(): string {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"knowledge-tools-"));
  roots.push(root);
  fs.mkdirSync(path.join(root,".obsidian"));
  return root;
}
it("keeps knowledge mutations behind the existing approval policy", () => {
  registerObsidianTools();
  const edit = toolRegistry.getById("obsidian_edit")!;
  expect(policyFor("read-only", edit.risk ?? "safe")).toBe("deny");
  expect(policyFor("per-action", edit.risk ?? "safe")).toBe("ask");
});
afterEach(() => {
  unregisterObsidianTools();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const root of roots.splice(0)) {
    expect(path.dirname(path.resolve(root))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(root)).toMatch(/^knowledge-tools-/);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("runs knowledge reads against each bound initialized Work workspace", async () => {
  registerObsidianTools();
  const read = toolRegistry.getById("obsidian_read_file")!;
  expect(read.modes).toEqual(["work"]);
  const results = await Promise.all(["first", "second"].map(async (content) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-tools-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, ".obsidian"));
    fs.writeFileSync(path.join(root, "note.md"), content);
    return read.execute({ path: "note.md" }, context(root));
  }));
  expect(results[0]).toContain("first");
  expect(results[0]).not.toContain("second");
  expect(results[1]).toContain("second");
});

it("rejects uninitialized Work workspaces without creating progress", async () => {
  registerObsidianTools();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-tools-"));
  roots.push(root);
  await expect(toolRegistry.getById("obsidian_list_files")!.execute({}, context(root))).rejects.toThrow("KNOWLEDGE_WORKSPACE_REQUIRED");
  expect(fs.readdirSync(root)).toEqual([]);
});

it("edits notes through obsidian_edit: create, then replace a section with or without its children using the returned hash", async () => {
  registerObsidianTools();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-tools-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".obsidian"));
  const edit = toolRegistry.getById("obsidian_edit")!, context = { userQuery: "edit", mode: "work" as const, resolvedWorkspaceRoot: root };
  const created = await edit.execute({ operation: "create", path: "plan.md", content: "# Plan\ntop\n## Step\nchild\n" }, context) as string;
  expect(created).toContain("操作成功 [create]\n文件: plan.md\n");
  expect(fs.readFileSync(path.join(root, "plan.md"), "utf8")).toBe("# Plan\ntop\n## Step\nchild\n");
  const hash = /contentHash: (.+)$/.exec(created)![1];
  const kept = await edit.execute({ operation: "replace_section", path: "plan.md", headingPath: ["Plan"], content: "# Plan\nnew top\n", expectedContentHash: hash }, context) as string;
  expect(kept).toContain("操作成功 [replace_section]");
  expect(fs.readFileSync(path.join(root, "plan.md"), "utf8")).toBe("# Plan\nnew top\n## Step\nchild\n");
  const replaced = await edit.execute({ operation: "replace_section", path: "plan.md", headingPath: ["Plan"], content: "# Plan\nonly\n", includeChildren: true, expectedContentHash: /contentHash: (.+)$/.exec(kept)![1] }, context) as string;
  expect(replaced).toContain("操作成功 [replace_section]");
  expect(fs.readFileSync(path.join(root, "plan.md"), "utf8")).toBe("# Plan\nonly\n");
});
it("refuses obsidian_edit with a stale content hash and leaves the note unchanged", async () => {
  registerObsidianTools();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-tools-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".obsidian"));
  fs.writeFileSync(path.join(root, "note.md"), "original");
  await expect(toolRegistry.getById("obsidian_edit")!.execute({ operation: "append", path: "note.md", content: "more", expectedContentHash: "stale" },
    { userQuery: "edit", mode: "work", resolvedWorkspaceRoot: root })).rejects.toThrow("CONTENT_CONFLICT");
  expect(fs.readFileSync(path.join(root, "note.md"), "utf8")).toBe("original");
});

it("keeps the canonical trailing contentHash separate from an explicitly incomplete preview", async () => {
  registerObsidianTools();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-tools-")); roots.push(root);
  fs.mkdirSync(path.join(root, ".obsidian"));
  fs.writeFileSync(path.join(root, "book.md"), "First line\n" + "萤".repeat(6000) + "\nLAST LINE");
  const ctx = context(root);
  const read = toolRegistry.getById("obsidian_read_file")!;
  const detail = await read.execute({ path: "book.md" }, ctx);
  const brief = await read.execute({ path: "book.md", response_format: "concise" }, ctx);
  expect(brief.length).toBeLessThan(2000); expect(brief).toContain("First line");
  expect(brief).not.toContain("LAST LINE"); expect(brief).toContain("detailed");
  expect(brief.match(/contentHash: ([a-f0-9]+)$/)?.[1]).toBe(detail.match(/contentHash: ([a-f0-9]+)$/)?.[1]);
});
it("does not probe the workspace or open files without the current Work lease", async () => {
  registerObsidianTools();
  const root=vault(), marker=vi.spyOn(fs,"existsSync"), dir=vi.mocked(fsp.opendir), direct=vi.spyOn(fsp,"readFile");
  await expect(toolRegistry.getById("obsidian_list_files")!.execute({}, {
     userQuery:"read", mode:"work", resolvedWorkspaceRoot:root
  })).rejects.toThrow("RETRIEVAL_SCOPE_UNAVAILABLE");
  expect(marker.mock.calls.some(([p])=>String(p).startsWith(root))).toBe(false);
  expect(dir).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
});
it("authorizes each child's directory and note before filesystem access, while listing and searching ordinary admitted notes",async () => {
  registerObsidianTools();
  const root=vault(),privateDir=path.join(root,"drafts"),privateNote=path.join(root,"archived.md");
  fs.mkdirSync(privateDir);fs.writeFileSync(path.join(privateDir,"note.md"),"kept in drafts");
  fs.writeFileSync(privateNote,"retired copy");
  fs.writeFileSync(path.join(root,"current.md"),"# Reference\nadmitted body");
  const opendir=vi.mocked(fsp.opendir),readdir=vi.mocked(fsp.readdir),lstat=vi.mocked(fsp.lstat);
  const open=vi.mocked(fsp.open),readFile=vi.spyOn(fsp,"readFile");
  const ctx=context(root,p=>p!==privateDir&&p!==privateNote);
  const listing=String(await toolRegistry.getById("obsidian_list_files")!.execute({},ctx));
  expect(listing).toContain("current.md");expect(listing).not.toContain("archived.md");
  const result=String(await toolRegistry.getById("obsidian_search")!.execute({query:"Reference"},ctx));
  expect(result).toContain("current.md");expect(result).toContain("标题匹配");
  for(const spy of [opendir,readdir,lstat,open,readFile]) {
    expect(spy.mock.calls.some(([f])=>String(f)===privateNote||String(f)===privateDir||String(f).startsWith(privateDir+path.sep))).toBe(false);
  }
  expect(open.mock.calls.map(([f])=>String(f))).toEqual([path.join(root,"current.md")]);
});
it("bounds aggregate search bytes and marks a partial scan instead of a definitive no-match",async () => {
  registerObsidianTools();
  const root=vault();
  for(let i=0;i<6;i++)fs.writeFileSync(path.join(root,"note-"+i+".md"),Buffer.alloc(1024*1024,65));
  const open=vi.mocked(fsp.open);
  const result=String(await toolRegistry.getById("obsidian_search")!.execute({query:"absent phrase",limit:20},context(root)));
  expect(result).toContain("结果不完整");
  expect(open.mock.calls.filter(([f])=>String(f).startsWith(root)).length).toBe(4);
});
it("cancels before opening notes and does not render a scoped section after the work is cancelled",async () => {
  registerObsidianTools();
  const root=vault(),signal=new AbortController();
  fs.writeFileSync(path.join(root,"note.md"),"# Reference\nbody");
  signal.abort();
  const open=vi.mocked(fsp.open),read=vi.spyOn(fsp,"readFile");
  await expect(toolRegistry.getById("obsidian_read_section")!.execute({path:"note.md",headingPath:["Reference"]},context(root,undefined,signal.signal))).rejects.toThrow("OBSIDIAN_READ_ABORTED");
  expect(open).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();
});
it("closes an admitted handle without reading body bytes if the live lease ends while open is pending", async () => {
  registerObsidianTools();
  const root=vault();
  fs.writeFileSync(path.join(root,"note.md"),"# Reference\nordinary text");
  let current=true;
  const open=vi.mocked(fsp.open);
  const realOpen=open.getMockImplementation()!;
  const readBytes=vi.fn(), closed=vi.fn();
  open.mockImplementationOnce(async (...args) => {
    const handle=await realOpen(...args);
    const original=handle.close.bind(handle);
    handle.read=readBytes;
    handle.close=async()=>{closed();await original();};
    current=false;
    return handle;
  });
  await expect(toolRegistry.getById("obsidian_read_file")!.execute({path:"note.md"},context(root,undefined,undefined,()=>current)))
    .rejects.toThrow("RETRIEVAL_SCOPE_UNAVAILABLE");
  expect(open).toHaveBeenCalledTimes(1);
  expect(readBytes).not.toHaveBeenCalled();
  expect(closed).toHaveBeenCalledTimes(1);
});
it("refuses a too-large exact read without returning a partial canonical content hash",async()=>{
  registerObsidianTools();
  const root=vault();fs.writeFileSync(path.join(root,"large.md"),Buffer.alloc(1024*1024+1,65));
  await expect(toolRegistry.getById("obsidian_read_file")!.execute({path:"large.md"},context(root)))
    .rejects.toThrow("OBSIDIAN_READ_LIMIT");
  expect(vi.mocked(fsp.open)).not.toHaveBeenCalled();
});

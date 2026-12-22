import { expect, it, vi, describe } from "vitest";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLspTool, registerLspTool } from "./lsp-tool";

const context = { mode: "code" as const, userQuery: "Inspect the symbol", resolvedWorkspaceRoot: path.join(os.tmpdir(), "semantic-project") };
describe("Code semantic-query adapter", () => {
  it("publishes read-only metadata and delegates the full normalized query with trusted context", async () => {
    const result = { serverId: "semantic-server-73", operation: "hover" as const, workspaceRoot: context.resolvedWorkspaceRoot, items: [{ contents: "distance: number" }], message: "Symbol information" };
    const manager = { execute: vi.fn(async () => result) };
    const tool = createLspTool(manager);
    expect(tool).toMatchObject({ id: "lsp", modes: ["code"], risk: "fs-read", effectKind: "read", verificationPolicy: "none", needsContext: true });
    expect(JSON.parse(await tool.execute({ operation: "hover", filePath: "src/geometry.ts", line: 7, character: 3 }, context))).toEqual(result);
    expect(manager.execute).toHaveBeenCalledWith({
      operation: "hover", filePath: "src/geometry.ts", line: 7, character: 3, item: undefined, query: undefined,
    }, { resolvedWorkspaceRoot: path.join(os.tmpdir(), "semantic-project") });
  });
  it("rejects non-Code contexts and executable arguments before contacting a language server", async () => {
    const manager = { execute: vi.fn() };
    const tool = createLspTool(manager);
    await expect(tool.execute({ operation: "workspaceSymbol", query: "Geometry" }, { ...context, mode: "work" })).rejects.toThrow("Code 模式");
    await expect(tool.execute({ operation: "hover", command: "untrusted-server.exe" }, context)).rejects.toThrow("不支持的 LSP 参数");
    expect(manager.execute).not.toHaveBeenCalled();
  });
  it("passes an opaque hierarchy item unchanged for a follow-up query", async () => {
    const manager = { execute: vi.fn(async () => ({ serverId: "semantic-server-73", operation: "incomingCalls" as const, workspaceRoot: context.resolvedWorkspaceRoot, items: [], message: "" })) };
    const item = { name: "distance", uri: pathToFileURL(path.join(context.resolvedWorkspaceRoot, "src/geometry.ts")).href, range: {}, selectionRange: {} };
    await createLspTool(manager).execute({ operation: "incomingCalls", filePath: "src/geometry.ts", item }, context);
    expect(manager.execute).toHaveBeenCalledWith(expect.objectContaining({ operation: "incomingCalls", item }), expect.any(Object));
  });
  it("registers one public semantic-query tool", () => {
    const register = vi.fn();
    registerLspTool({ execute: vi.fn() }, { register });
    expect(register.mock.calls.map(([entry]) => entry.id)).toEqual(["lsp"]);
  });
});

it("rechecks the bound Code scope after the LSP response and hides out-of-scope result locations",async()=>{
 let live=true;const root=context.resolvedWorkspaceRoot;
 const owner={current:()=>live,workspaceRoot:()=>live?root:undefined,assertCandidate:(_id:string,f:string)=>f===root||f===path.join(root,"ok.ts")};
 const manager={execute:vi.fn(async()=>({operation:"workspaceSymbol" as const,workspaceRoot:root,serverId:"fixture",message:"offline",items:[{location:{uri:"file:///C:/outside.ts"}}]}))};
 const tool=createLspTool(manager);
 expect(JSON.parse(await tool.execute({operation:"workspaceSymbol",query:"find"},{...context,localRetrieval:owner} as never)).items).toEqual([]);
 manager.execute.mockImplementationOnce(async()=>{live=false;return {operation:"workspaceSymbol",workspaceRoot:root,serverId:"fixture",message:"outside",items:[]};});
 await expect(tool.execute({operation:"workspaceSymbol",query:"find"},{...context,localRetrieval:owner} as never)).rejects.toThrow();
});

import fs from "node:fs";
import { promises as af } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunLocalRetrieval } from "../runtime/run-local-retrieval";
import { dispatchToolCall } from "../loop/tool-dispatcher";
import { ExecutionLedger } from "../loop/execution-ledger";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { registerSearchTextTool } from "./search-code-tools";

// Public test documents only. The clock projection emulates equal timestamps. It
// never alters actual file bytes, realpath, owner authority, sizes, nlink or inode.
const state = vi.hoisted(() => ({ times: new Map<string,{ctimeNs:bigint;mtimeNs:bigint}>(), unreadable: "", opened: [] as string[] }));
vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  async function lstat(p: Parameters<typeof real.lstat>[0], options?: Parameters<typeof real.lstat>[1]) {
    const stat = await real.lstat(p, options);
    const pinned = state.times.get(String(p));
    return pinned && typeof stat.ino === "bigint" ? Object.assign(Object.create(stat), pinned) : stat;
  }
  const open: typeof real.open = async (p,...a) => {
    state.opened.push(String(p));
    if (state.unreadable === String(p)) throw Object.assign(Error("synthetic read error"), { code: "EIO" });
    const handle = await real.open(p, ...a);
    const original = handle.stat.bind(handle);
    // Use the same synthetic clock view for the real open handle and the path.
    vi.spyOn(handle, "stat").mockImplementation((async (opt?: fs.StatOptions) => {
      const current = await original(opt);
      const pin = state.times.get(String(p));
      return pin && typeof current.ino === "bigint" ? Object.assign(Object.create(current), pin) : current;
    }) as typeof handle.stat);
    return handle;
  };
  return { ...real, lstat, open };
});

describe("governed read search: real host permission and current content", () => {
  let root: string, current: boolean, callId = 0;
  beforeEach(async () => {
    root = await af.mkdtemp(path.join(os.tmpdir(),"ff-governed-read-"));
    state.unreadable=""; current=true; callId=0; state.times.clear(); state.opened.length=0;
    const original = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opt?: fs.StatSyncOptions) => {
      const current = original(p, opt), pin = state.times.get(String(p));
      return pin && current && typeof current.ino === "bigint" ? Object.assign(Object.create(current), pin) : current;
    }) as typeof fs.lstatSync);
    registerSearchTextTool({ native:"off" }); // real governed Node matcher, no external process
  });
  afterEach(async () => {
    vi.restoreAllMocks(); state.times.clear(); state.opened.length=0;toolRegistry.unregister("search_text");
    if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith("ff-governed-read-"))throw Error("fixture guard");
    await af.rm(root,{recursive:true,force:true});
  });
  function own() {
    const binding={workspaceRoot:root,boundAt:1,bindingId:"fixture-grant-1"};
    const access=createRunLocalRetrieval({session:"fixture-work",mode:"work",workspace:binding,
      liveWorkspace:()=>current?binding:undefined,currentMode:()=>"work",available:id=>id==="search_text",documents:()=>[]});
    return {tools:[toolRegistry.getById("search_text")!],state:{uncertainEffects:[],todoItems:[]},executionLedger:new ExecutionLedger(),
      toolContext:{mode:"work" as const,userQuery:"Search the test material",resolvedWorkspaceRoot:root,runId:"fixture-run",conversationId:"fixture-work",localRetrieval:access}};
  }
  async function query(ctx:ReturnType<typeof own>,needle:string) {
    const r=await dispatchToolCall({id:"q"+(++callId),name:"search_text",arguments:JSON.stringify({query:needle,response_format:"concise",maxMatches:5})},ctx);
    expect(r.outcome,r.message).toBe("success");return JSON.parse(r.output!);
  }
  function pin(...files:string[]) {for(const file of files){const s=fs.lstatSync(file,{bigint:true});state.times.set(file,{ctimeNs:s.ctimeNs,mtimeNs:s.mtimeNs});}}
  it("opens the authorized ordinary document and does not attempt to open a protected fixture",async()=>{
    const yes=path.join(root,"notes.md"), no=path.join(root,".env");await af.writeFile(yes,"copper token");await af.writeFile(no,"public test token");
    const ctx=own(),out=await query(ctx,"token");expect(out.matches.map((x:{path:string})=>x.path)).toEqual(["notes.md"]);
    expect(state.opened).toContain(yes);expect(state.opened).not.toContain(no);
    current=false;state.opened.length=0;
    const lost=await dispatchToolCall({id:"after-withdrawal",name:"search_text",arguments:'{"query":"token"}'},ctx);
    expect(lost.outcome).not.toBe("success");expect(state.opened).toEqual([]);expect(lost.output??"").not.toContain("copper token");
  });
  it("reports the actual new matching text after an ordinary equal-length edit",async()=>{
    const p=path.join(root,"public.md"),ctx=own();await af.writeFile(p,"BLUE paint");pin(p,root);
    expect((await query(ctx,"paint")).matches[0].preview).toBe("BLUE paint");await af.writeFile(p,"GOLD paint");
    expect((await query(ctx,"paint")).matches[0].preview).toBe("GOLD paint");
  });
  it("finds newly added eligible ordinary files even when directory timestamps stay unchanged",async()=>{
    const ctx=own();await af.writeFile(path.join(root,"readme.md"),"design notes");pin(root);
    expect((await query(ctx,"amber-flower")).totalMatches).toBe(0);
    await af.writeFile(path.join(root,"daisy.md"),"amber-flower");expect((await query(ctx,"amber-flower")).matches.map((x:{path:string})=>x.path)).toEqual(["daisy.md"]);
  });
  it("uses the current exclusion rule for an ordinary document that remains in the granted workspace",async()=>{
    const ctx=own();await af.writeFile(path.join(root,"daisy.md"),"amber-flower");pin(root);
    expect((await query(ctx,"amber-flower")).matches).toHaveLength(1);await af.writeFile(path.join(root,".gitignore"),"daisy.md\n");
    const out=await query(ctx,"amber-flower");expect(out.matches).toEqual([]);expect(out.totalMatches).toBe(0);
  });

  it("rechecks a prior ordinary miss and includes a changed result in lookahead counts", async () => {
    const first = path.join(root, "a.md"), second = path.join(root, "b.md");
    await af.writeFile(first, "amber"); await af.writeFile(second, "cedar");
    pin(root, first, second);
    const ctx = own();
    async function limited() {
      const result = await dispatchToolCall({ id: "count-" + (++callId), name: "search_text",
        arguments: JSON.stringify({ query: "amber", maxMatches: 1 }) }, ctx);
      expect(result.outcome, result.message).toBe("success");
      return JSON.parse(result.output!);
    }
    expect(await limited()).toMatchObject({ totalMatches: 1, returnedMatches: 1, truncated: false });
    await af.writeFile(second, "amber");
    expect(await limited()).toMatchObject({ totalMatches: 2, returnedMatches: 1, truncated: true });
    await af.unlink(first);
    expect((await limited()).matches.map((m: {path: string}) => m.path)).toEqual(["b.md"]);
  });

  it("rescans an empty prior match after removing or changing a normal exclusion rule", async () => {
    const rule = path.join(root, ".gitignore"), doc = path.join(root, "daisy.md");
    await af.writeFile(doc, "amber"); await af.writeFile(rule, "daisy.md");
    const ctx = own(); pin(root, rule, doc);
    expect((await query(ctx, "amber")).matches).toEqual([]);
    await af.writeFile(rule, "other.md");
    expect((await query(ctx, "amber")).matches.map((m: {path: string}) => m.path)).toEqual(["daisy.md"]);
    await af.writeFile(rule, "daisy.md");
    expect((await query(ctx, "amber")).matches).toEqual([]);
    await af.unlink(rule);
    expect((await query(ctx, "amber")).matches.map((m: {path: string}) => m.path)).toEqual(["daisy.md"]);
  });

  it("marks a read failure on eligible ordinary material as incomplete, not an exhaustive miss", async () => {
    const ordinary = path.join(root, "notes.md");
    await af.writeFile(ordinary, "notes");
    state.unreadable = ordinary;
    const ctx = own(), out = await query(ctx, "absent");
    expect(state.opened).toContain(ordinary);
    expect(out).toMatchObject({ matches: [], scanLimited: true, truncated: true });
  });


  it("withholds counts for a changed ordinary source contributing only the lookahead", async () => {
    const a = path.join(root, "a.md"), b = path.join(root, "b.md");
    await af.writeFile(a, "amber"); await af.writeFile(b, "amber"); pin(a, b, root);
    registerSearchTextTool({ native: "off", onBackend: () => fs.writeFileSync(b, "cedar") });
    const ctx = own();
    const changed = await dispatchToolCall({ id: "lookahead-updated", name: "search_text",
      arguments: JSON.stringify({ query: "amber", paths: ["a.md", "b.md"], maxMatches: 1 }) }, ctx);
    if (changed.outcome === "failure") {
      expect(changed.message + changed.output).toMatch(/SEARCH_NOT_AUTHORIZED|RETRIEVAL_SCOPE_UNAVAILABLE/);
      return;
    }
    const corpus = JSON.parse(changed.output!);
    expect(corpus.matches ?? []).toEqual([]);
    expect(corpus.totalMatches ?? 0).toBe(0);
    expect(changed.outcome === "failure" || corpus.scanLimited === true).toBe(true);
  });

  it("observes rules created after collecting an ordinarily authorized workspace file", async () => {
    await af.writeFile(path.join(root, "note.md"), "amber"); pin(root);
    registerSearchTextTool({ native: "off", onBackend: () => fs.writeFileSync(path.join(root, ".gitignore"), "note.md") });
    const ctx = own();
    const result = await dispatchToolCall({ id: "new-rule", name: "search_text",
      arguments: JSON.stringify({ query: "amber" }) }, ctx);
    if (result.outcome === "failure") {
      expect(result.message + result.output).toMatch(/SEARCH_NOT_AUTHORIZED|RETRIEVAL_SCOPE_UNAVAILABLE/);
      return;
    }
    const corpus = JSON.parse(result.output!);
    expect(corpus.matches ?? []).toEqual([]); expect(corpus.totalMatches ?? 0).toBe(0);
    expect(result.outcome === "failure" || corpus.scanLimited === true).toBe(true);
  });

  it("includes publication re-reads in the shared byte budget", async () => {
    await af.writeFile(path.join(root, "n.md"), "amber");
    registerSearchTextTool({ native: "off", limits: { bytes: 5 } });
    const ctx = own(), out = await query(ctx, "amber");
    expect(out).toMatchObject({ truncated: true, scanLimited: true, matches: [], totalMatches: 0 });
  });

});

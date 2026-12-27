import fs from "node:fs";
import { promises as af } from "node:fs";
import { createHash } from "node:crypto";
import type { PendingChatAttachment } from "../../../shared/chat-types";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {fixtureWorkspace,fixtureAttachments} from "../../features/sessions/retrieval-fixture-grants.test-support";
import { createRunLocalRetrieval } from "../runtime/run-local-retrieval";
import { dispatchToolCall } from "../loop/tool-dispatcher";
import { ExecutionLedger } from "../loop/execution-ledger";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import { registerSearchCodeTool, registerSearchTextTool } from "./search-code-tools";

// Public test documents only. The clock projection emulates equal timestamps. It
// never alters actual file bytes, realpath, owner authority, sizes, nlink or inode.
const state = vi.hoisted(() => ({ times: new Map<string,{ctimeNs:bigint;mtimeNs:bigint}>(), requireDeferred: false, eagerBoundary: false, lstats: [] as string[], unreadable: "", opened: [] as string[], reads: [] as {file: string; bytes: number}[], payloads: [] as string[][], matcherKeys: [] as string[][], afterRead: undefined as undefined | ((file: string) => void) }));
vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  async function lstat(p: Parameters<typeof real.lstat>[0], options?: Parameters<typeof real.lstat>[1]) {
    state.lstats.push(String(p));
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
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation((async (...args: unknown[]) => {
      const result = await Reflect.apply(read, handle, args);
      state.reads.push({ file: String(p), bytes: result.bytesRead });
      state.afterRead?.(String(p));
      return result;
    }) as typeof handle.read);
    return handle;
  };
  return { ...real, lstat, open };
});

vi.mock("./text-search-backend", async importOriginal => {
  const real = await importOriginal<typeof import("./text-search-backend")>();
  const matchAuthorizedText: typeof real.matchAuthorizedText = (...args) => {
    const source = args[0] as unknown as Array<{text: string}> | (() => Array<{text: string}>);
    const record = (docs: Array<{text: string}>) => {
      state.payloads.push(docs.map(d => d.text)); state.matcherKeys.push(...docs.map(d => Object.keys(d).sort()));
      return docs;
    };
    if (typeof source === "function") args[0] = (() => record(source())) as typeof args[0];
    else if (state.requireDeferred) { state.eagerBoundary = true; throw Error("Fixture stopped before any matcher handoff."); }
    else record(source);
    return real.matchAuthorizedText(...args);
  };
  return { ...real, matchAuthorizedText };
});

describe("governed read search: real host permission and current content", () => {
  let root: string, current: boolean, callId = 0;
  beforeEach(async () => {
    root = await af.mkdtemp(path.join(os.tmpdir(),"ff-governed-read-"));
    state.requireDeferred=false; state.eagerBoundary=false; state.lstats.length=0; state.afterRead=undefined; state.reads.length=0; state.payloads.length=0; state.matcherKeys.length=0; state.unreadable=""; current=true; callId=0; state.times.clear(); state.opened.length=0;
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
  function own(documents: () => PendingChatAttachment[] = () => [], mode: "work" | "code" = "work", id = "search_text", observed=false) {
    const binding={workspaceRoot:root,boundAt:1,bindingId:"fixture-grant-1"};
    const access=createRunLocalRetrieval({session:"fixture-work",mode,observeLocalReads:observed,workspaceAuthority:fixtureWorkspace("fixture-work",mode,binding.workspaceRoot),
      workspaceCurrent:()=>current,currentMode:()=>mode,available:tool=>tool===id,attachmentGrant:fixtureAttachments("fixture-work",documents)});
    return {...(observed?{checkPermission:async(tool:string)=>tool===id}:{}),tools:[toolRegistry.getById(id)!],state:{uncertainEffects:[],todoItems:[]},executionLedger:new ExecutionLedger(),
      toolContext:{mode,userQuery:"Search the test material",resolvedWorkspaceRoot:root,runId:"fixture-run",conversationId:"fixture-work",localRetrieval:access}};
  }
  async function query(ctx:ReturnType<typeof own>,needle:string) {
    const r=await dispatchToolCall({id:"q"+(++callId),name:"search_text",arguments:JSON.stringify({query:needle,response_format:"concise",maxMatches:5})},ctx);
    expect(r.outcome,r.message).toBe("success");return JSON.parse(r.output!);
  }
  function pin(...files:string[]) {for(const file of files){const s=fs.lstatSync(file,{bigint:true});state.times.set(file,{ctimeNs:s.ctimeNs,mtimeNs:s.mtimeNs});}}
  it("a host-granted search reads matching bytes and ordinary ignore rules only once per invocation",async()=>{
    const isolate=await af.mkdtemp(path.join(os.tmpdir(),"ff-governed-profile-"));
    try{
      const testRoot=path.join(isolate,"test"),production=path.join(isolate,"unused");
      await af.mkdir(testRoot);await af.mkdir(production);
      const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile"),{initializeStorageContext}=await import("../../base/storage/storage-context");
      const profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+testRoot],env:{},isPackaged:false,productionAppData:production}));
      for(const dir of [profile.dataRoot,profile.sessionRoot,profile.logsRoot])await af.mkdir(dir,{recursive:true});
      const file=path.join(root,"note.md"),rules=path.join(root,".gitignore");await af.writeFile(rules,"# public test\n");await af.writeFile(file,"BLUE paint");
      const ctx=own(undefined,"work","search_text",true);
      expect((await query(ctx,"paint")).matches).toEqual([expect.objectContaining({preview:"BLUE paint"})]);
      expect([file,rules].map(target=>state.opened.filter(p=>p===target).length)).toEqual([1,1]);
      await af.writeFile(file,"GOLD paint");state.opened.length=0;
      expect((await query(ctx,"paint")).matches).toEqual([expect.objectContaining({preview:"GOLD paint"})]);
      expect([file,rules].map(target=>state.opened.filter(p=>p===target).length)).toEqual([1,1]);
    }finally{await af.rm(isolate,{recursive:true,force:true});}
  });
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


  function selectedDoc(file: string, bytes: string): PendingChatAttachment {
    return { kind: "document", filePath: file, name: path.basename(file), readScope: {
      path: file, name: path.basename(file), endLine: 1, totalLines: 2, partialAccepted: true,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    } };
  }

  it.each(["note.md", "*.md", "nested/"])("keeps an explicitly selected document projection distinct from workspace exclusion: %s", async rule => {
    const file = path.join(root, "nested", "note.md"), bytes = "amber front\ncopper back";
    await af.mkdir(path.dirname(file));
    await af.writeFile(file, bytes); await af.writeFile(path.join(root, ".gitignore"), rule);
    let documents = [selectedDoc(file, bytes)];
    const ctx = own(() => documents);
    expect((await query(ctx, "amber")).matches).toHaveLength(1);
    expect(state.reads.some(e => e.file === file && e.bytes > 0)).toBe(true);
    expect(state.payloads.flat()).toContain("amber front");
    expect(state.payloads.flat().join(" ")).not.toContain("copper back");
    const scopeOnly = await dispatchToolCall({ id: "explicit-path", name: "search_text",
      arguments: JSON.stringify({ query: "amber", paths: ["nested/note.md"] }) }, ctx);
    expect(scopeOnly.outcome).toBe("success");
    expect(JSON.parse(scopeOnly.output!).matches).toEqual([]);
    documents = [];
    // Inspect the genuine owner's verdict directly. Do not attempt a read after withdrawal.
    expect(ctx.toolContext.localRetrieval.assertCandidate("search_text", file)).toBe(false);
    await af.unlink(path.join(root, ".gitignore"));
    // Only after the real original issuer has denied that path: an ordinary broad
    // search under the same lease must still make no content attempt for it.
    state.opened.length = 0; state.reads.length = 0;
    const fromOld = await dispatchToolCall({ id: "original-scope", name: "search_text",
      arguments: '{"query":"amber"}' }, ctx);
    // The subsequent search can use the still-authorized directory, but never the withdrawn path.
    expect(fromOld.outcome,fromOld.message).toBe("success");
    expect(()=>ctx.toolContext.localRetrieval.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(fromOld.output ?? "").not.toContain("amber front");
    expect(state.opened).not.toContain(file); expect(state.reads.some(e => e.file === file)).toBe(false);
    const fresh = own();
    expect(fresh.toolContext.localRetrieval.assertCandidate("search_text", file)).toBe(true);
    expect((await query(fresh, "amber")).matches).toHaveLength(1);
    expect(state.opened).toContain(file);
  });

  it("returns the typed denial on the first call observing an attachment withdrawal",async()=>{
    const file=path.join(root,"note.md"),bytes="amber front\ncopper back";await af.writeFile(file,bytes);
    let documents=[selectedDoc(file,bytes)];const ctx=own(()=>documents);documents=[];
    const first=await dispatchToolCall({id:"first-observed-withdrawal",name:"search_text",arguments:'{"query":"amber"}'},ctx);
    expect(first).toMatchObject({outcome:"not_executed",category:"permission_denied",retryDecision:"no_retry",rawResult:{errorCode:"MEMORY_ATTACHMENT_DENIED",effectState:"not_applied",toolExecuted:false}});
    expect(()=>ctx.toolContext.localRetrieval.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(state.opened).toEqual([]);expect(state.payloads).toEqual([]);
  });
  it("denies a real selected attachment withdrawn while awaiting approval without reading the workspace",async()=>{
    const file=path.join(root,"note.md"),bytes="amber front\ncopper back";
    await af.writeFile(file,bytes);await af.writeFile(path.join(root,"ordinary.md"),"ordinary public note");
    let documents=[selectedDoc(file,bytes)];
    const ctx=own(()=>documents),starts=vi.fn();
    const approve=vi.fn(async()=>{
      await Promise.resolve();
      documents=[];
      // The workspace remains live, but the explicit attachment cannot be promoted.
      expect(ctx.toolContext.localRetrieval.current("search_text")).toBe(true);
      return true;
    });
    const result=await dispatchToolCall({id:"withdrawn-during-approval",name:"search_text",arguments:'{"query":"amber"}'},
      {...ctx,checkPermission:approve,onExecutionStarted:starts});
    expect(approve).toHaveBeenCalledOnce();
    expect(result).toMatchObject({outcome:"not_executed",category:"permission_denied",retryDecision:"no_retry",rawResult:{errorCode:"MEMORY_ATTACHMENT_DENIED",effectState:"not_applied",toolExecuted:false}});
    expect(result.output??"").not.toContain("amber front");
    expect(()=>ctx.toolContext.localRetrieval.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(starts).not.toHaveBeenCalled();expect(state.opened).toEqual([]);expect(state.reads).toEqual([]);expect(state.payloads).toEqual([]);
    const prior=await dispatchToolCall({id:"withdrawn-during-approval",name:"search_text",arguments:'{"query":"ordinary"}'},ctx);
    expect(prior.outcome).not.toBe("success");expect(state.opened).toEqual([]);
    const explicit=await dispatchToolCall({id:"new-explicit-withdrawn",name:"search_text",arguments:JSON.stringify({query:"amber",paths:[file]})},ctx);
    expect(explicit).toMatchObject({outcome:"not_executed",category:"permission_denied",rawResult:{errorCode:"MEMORY_ATTACHMENT_DENIED"}});
    expect(state.opened).toEqual([]);
    const ordinary=await dispatchToolCall({id:"new-ordinary",name:"search_text",arguments:'{"query":"ordinary"}'},ctx);
    expect(ordinary.outcome,ordinary.message).toBe("success");expect(JSON.parse(ordinary.output!).matches.map((m:{path:string})=>m.path)).toEqual(["ordinary.md"]);
    expect(state.opened).toContain(path.join(root,"ordinary.md"));expect(state.opened).not.toContain(file);
    await af.writeFile(path.join(root,".gitignore"),"ordinary.md");
    // A fresh search still obeys current ordinary exclusion rules.
    const ignored=await dispatchToolCall({id:"new-after-ignore",name:"search_text",arguments:'{"query":"ordinary"}'},ctx);
    expect(ignored.outcome,ignored.message).toBe("success");expect(JSON.parse(ignored.output!).matches).toEqual([]);
  });
  it("does not derive a new workspace view from an incomplete selection or retired workspace",async()=>{
    const sibling=path.join(root,"ordinary.md");await af.writeFile(sibling,"ordinary public");
    for(const missing of [true,false]){
      const file=path.join(root,missing?"missing.md":"selected.md"),bytes="amber front\ncopper back";
      if(!missing)await af.writeFile(file,bytes);
      let documents=[selectedDoc(file,bytes)];const ctx=own(()=>documents);
      documents=[];expect(()=>ctx.toolContext.localRetrieval.listDocuments("search_text")).toThrow("MEMORY_ATTACHMENT_DENIED");
      if(!missing)current=false;
      state.opened.length=0;state.payloads.length=0;
      const result=await dispatchToolCall({id:"invalid-source",name:"search_text",arguments:'{"query":"ordinary"}'},ctx);
      expect(result.outcome).not.toBe("success");expect(state.opened).toEqual([]);expect(state.payloads).toEqual([]);
    }
  });
  it("does not translate an unexpected target exception or an attachment error on an unowned tool",async()=>{
    const ctx=own(),unexpected=new Error("unexpected synthetic target callback failure");
    const {ContextError}=await import("../../model/context/context-contracts");
    for(const error of [unexpected,new ContextError("MEMORY_ATTACHMENT_DENIED")]){
      const execute=vi.fn(async()=>"must not run"),definition={...ctx.tools[0],fileTargets(){throw error;},execute};
      const toolContext=error===unexpected?ctx.toolContext:{...ctx.toolContext,localRetrieval:undefined};
      await expect(dispatchToolCall({id:"target-fault",name:"search_text",arguments:'{"query":"anything"}'},{...ctx,toolContext,tools:[definition]})).rejects.toBe(error);
      expect(execute).not.toHaveBeenCalled();
    }
    expect(state.opened).toEqual([]);expect(state.payloads).toEqual([]);
  });

  it("applies a true external selection to that one document, without loading the external parent's rules", async () => {
    const ext = await af.mkdtemp(path.join(os.tmpdir(), "ff-selected-only-"));
    try {
      const file = path.join(ext, "public.md"), rule = path.join(ext, ".gitignore"), bytes = "amber front\ncopper back";
      await af.writeFile(file, bytes); await af.writeFile(rule, "public.md");
      const ctx = own(() => [selectedDoc(file, bytes)]);
      const out = await query(ctx, "amber");
      expect(out.matches.map((m: {path: string}) => m.path)).toEqual(["public.md"]);
      expect(state.opened).not.toContain(rule); expect(state.reads.some(e => e.file === file)).toBe(true);
      expect(state.payloads.flat().join(" ")).not.toContain("copper back");
    } finally {
      if (path.dirname(ext) !== path.resolve(os.tmpdir()) || !path.basename(ext).startsWith("ff-selected-only-")) throw Error("fixture scope");
      await af.rm(ext, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "withdraw"] as const)("stops after a legitimate in-flight read on %s", async reason => {
    const file = path.join(root, "long.md"); await af.writeFile(file, "amber" + ".".repeat(130000));
    const signal = new AbortController(), ctx = own();
    state.afterRead = (p: string) => { if (p === file) {
      if (reason === "cancel") signal.abort(); else current = false;
    }};
    const result = await dispatchToolCall({ id: "interrupted", name: "search_text", arguments: '{"query":"amber"}' },
      { ...ctx, toolContext: { ...ctx.toolContext, signal: signal.signal } });
    expect(state.reads.filter(e => e.file === file)).toHaveLength(1);
    expect(state.payloads.flat()).toEqual([]);
    expect(result.outcome).not.toBe("success");
    expect(result.output ?? "").not.toContain("amber");
  });

  it("uses the real code-mode owner and distinct ID for the legacy workspace-only search", async () => {
    await af.writeFile(path.join(root, "entry.ts"), "const amber = 3");
    registerSearchCodeTool({ native: "off" });
    const ctx = own(() => [], "code", "search_code");
    try {
      const result = await dispatchToolCall({ id: "code-query", name: "search_code", arguments: '{"query":"amber"}' }, ctx);
      expect(result.outcome, result.message).toBe("success");
      expect(JSON.parse(result.output!).matches[0].path).toBe("entry.ts");
      expect(ctx.toolContext.localRetrieval.current("search_text")).toBe(false);
    } finally { toolRegistry.unregister("search_code"); }
  });

  it("distinguishes unreadable rules from a missing rule and keeps unaffected sibling evidence", async () => {
    await af.mkdir(path.join(root, "nested"));
    const rule = path.join(root, "nested", ".gitignore"), candidate = path.join(root, "nested", "chapter.md");
    await af.writeFile(rule, "missing.md"); await af.writeFile(candidate, "amber");
    await af.writeFile(path.join(root, "index.md"), "amber"); state.unreadable = rule;
    const out = await query(own(), "amber");
    expect(out).toMatchObject({ truncated: true, scanLimited: true });
    expect(out.matches.map((m: {path: string}) => m.path)).toEqual(["index.md"]);
    expect(state.opened).not.toContain(candidate);
  });

  it("passes only approved text, not host path or receipt fields, into the matcher", async () => {
    await af.writeFile(path.join(root, "note.md"), "amber front");
    expect((await query(own(), "amber")).matches).toHaveLength(1);
    expect(state.matcherKeys).toEqual([["text"]]);
  });

  it("makes a normal Code search over real DOCX, PDF, notes and source without a model", async () => {
    const zip = new (require("jszip"))();
    zip.file("word/document.xml", '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>amber doc</w:t></w:r></w:p></w:body></w:document>');
    await af.writeFile(path.join(root, "manual.docx"), await zip.generateAsync({ type: "nodebuffer" }));
    const Pdf = require("pdfkit"), pdf = new Pdf(), chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
      pdf.on("end", () => resolve(Buffer.concat(chunks))); pdf.on("error", reject);
    });
    pdf.text("amber pdf"); pdf.end(); await af.writeFile(path.join(root, "manual.pdf"), await done);
    await af.writeFile(path.join(root, "note.md"), "amber note"); await af.writeFile(path.join(root, "source.ts"), "// amber note");
    const out = await query(own(() => [], "code"), "amber");
    expect(out.matches.map((m: {path: string}) => m.path).sort()).toEqual(["manual.docx", "manual.pdf", "note.md", "source.ts"]);
  });


  it("a workspace-only alias cannot retire the independent exact selection of search_text", async () => {
    const file = path.join(root, "paper.md"), bytes = "amber front\ncopper back";
    await af.writeFile(file, bytes); const doc = selectedDoc(file, bytes);
    const binding = {workspaceRoot: root, boundAt: 1, bindingId: "separate-read-ids"};
    const lease = createRunLocalRetrieval({session:"code-ids", mode:"code",workspaceAuthority:fixtureWorkspace("code-ids","code",root),
      currentMode:()=>"code",available:()=>true,attachmentGrant:fixtureAttachments("code-ids",()=>[doc])});
    expect(lease.assertCandidate("search_code", file)).toBe(false);
    expect(lease.assertCandidate("search_text", file)).toBe(true);
  });


  it.each(process.platform === "win32" ? ["node", "native", "regex"] : ["node", "regex"])(
    "checks the real selected-source grant at matcher dispatch without submitting a withdrawn projection: %s", async backend => {
    const attachment = path.join(root, "selected.md"), sibling = path.join(root, "sibling.md");
    const body = "ordinary permitted fixture\nsecond line";
    await af.writeFile(attachment, body); await af.writeFile(sibling, "amber");
    let docs = [selectedDoc(attachment, body)];
    const ctx = own(() => docs);
    state.requireDeferred = true;
    const chosen: string[] = [], appRoot = path.resolve(__dirname, "../../../..");
    registerSearchTextTool({ native: backend === "native" ? "auto" : "off",
      application: {isPackaged: false, getAppPath: () => appRoot, resources: appRoot},
      onBackend: value => { chosen.push(value); docs = []; } });
    ctx.tools = [toolRegistry.getById("search_text")!];
    const argumentsJson = JSON.stringify({query: "amber", ...(backend === "regex" ? {mode:"regex"} : {})});
    const interrupted = await dispatchToolCall({ id: "selection-change", name:"search_text", arguments:argumentsJson }, ctx);
    // On a pre-fix eager API the test stops before handing any body to the backend.
    expect(state.eagerBoundary).toBe(false);
    expect(state.reads.some(e => e.file === attachment)).toBe(true);
    expect(state.payloads.flat()).not.toContain("ordinary permitted fixture");
    expect(interrupted.outcome).not.toBe("success");
    expect(ctx.toolContext.localRetrieval.current("search_text")).toBe(true);
    const again = await dispatchToolCall({id:"remaining-workspace",name:"search_text",arguments:argumentsJson},ctx);
    expect(again.outcome,again.message).toBe("success");
    expect(JSON.parse(again.output!).matches.map((m: {path: string})=>m.path)).toEqual(["sibling.md"]);
    expect(chosen).toEqual([backend === "native" ? "native" : "async-node", backend === "native" ? "native" : "async-node"]);
  });

  it.each([false, true])("never combines conflicting observations of a shared rule: changed=%s", async changed => {
    const rule = path.join(root, ".gitignore");
    await af.writeFile(rule, "ghost.md");
    for (const name of ["first.md","other.md"]) await af.writeFile(path.join(root,name), "amber");
    pin(root,rule);
    let seen = false;
    registerSearchTextTool({native:"off",onScanWork(n){if(n && !seen){seen=true;if(changed)fs.writeFileSync(rule,"first.md")}}});
    const ctx=own();
    const result=await dispatchToolCall({id:"shared-rules",name:"search_text",arguments:JSON.stringify({query:"amber",paths:["first.md","other.md"]})},ctx);
    expect(seen).toBe(true);
    if(!changed){expect(result.outcome).toBe("success");expect(JSON.parse(result.output!).matches).toHaveLength(2);return;}
    expect(result.output??"").not.toContain("first.md");
    if(result.outcome==="success")expect(JSON.parse(result.output!)).toMatchObject({scanLimited:true, matches:[],totalMatches:0});
    else expect(result.output+result.message).toMatch(/SEARCH_NOT_AUTHORIZED|RETRIEVAL_SCOPE_UNAVAILABLE/);
  });

  it("reuses no admitted-file state across two real dispatcher tool IDs in one Code owner",async()=>{
    const exact=path.join(root,"selected.md"),raw="amber excerpt\nanother line";await af.writeFile(exact,raw);
    await af.writeFile(path.join(root,"common.ts"),"// amber");
    const binding={workspaceRoot:root,boundAt:1,bindingId:"two-dispatches"},doc=selectedDoc(exact,raw);
    const lease=createRunLocalRetrieval({session:"two-ids",mode:"code",currentMode:()=>"code",workspaceAuthority:fixtureWorkspace("two-ids","code",root),
      available:()=>true,attachmentGrant:fixtureAttachments("two-ids",()=>[doc])});
    registerSearchCodeTool({native:"off"});const base=own(()=>[doc],"code");
    const ctx={...base,tools:[toolRegistry.getById("search_text")!,toolRegistry.getById("search_code")!],
      toolContext:{...base.toolContext,localRetrieval:lease}};
    try {
      for(const [name,want] of [["search_text",["common.ts","selected.md"]],["search_code",["common.ts"]]] as const) {
        const r=await dispatchToolCall({id:"pair-"+name,name,arguments:'{"query":"amber"}'},ctx);
        expect(r.outcome,r.message).toBe("success");expect(JSON.parse(r.output!).matches.map((m:{path:string})=>m.path).sort()).toEqual(want);
      }
    } finally {toolRegistry.unregister("search_code");}
  });

  it.each([false,true])("counts rule opens and missing-rule probes against the same work cap: present=%s",async present=>{
    const file=path.join(root,"only.md"),rule=path.join(root,".gitignore");
    await af.writeFile(file,"amber");if(present)await af.writeFile(rule,"#");
    registerSearchTextTool({native:"off",limits:{files:1,entries:present?2:1,bytes:256}});
    const ctx=own(),r=await dispatchToolCall({id:"tight-work",name:"search_text",arguments:'{"query":"amber","paths":["only.md"]}'},ctx);
    expect(r.outcome).toBe("success");expect(JSON.parse(r.output!)).toMatchObject({scanLimited:true,matches:[],totalMatches:0});
    if(present)expect(state.opened.length).toBeLessThanOrEqual(2);
    else {expect(state.lstats).not.toContain(rule);expect(state.opened).toEqual([]);}
    state.opened.length=0;
    registerSearchTextTool({native:"off",limits:{files:1,entries:128,bytes:256}});
    const allowed=await query(own(),"amber");expect(allowed.matches).toHaveLength(1);
    expect(state.opened.filter(p=>p===file)).toHaveLength(2);
    if(present)expect(state.opened.filter(p=>p===rule)).toHaveLength(2);
  });

  if (process.platform === "win32") {
    it.each(["stable-allowed", "stable-exclusion", "changed-after-exclusion"] as const)(
      "uses one rule observation for actual Windows directory aliases: %s", async scenario => {
        const original = path.join(root, "Books"), alias = path.join(root, "BOOKS");
        await af.mkdir(original); const st = await af.lstat(original, {bigint:true});
        const alternate = await af.lstat(alias, {bigint:true}).catch(() => undefined);
        if (!alternate) {
          // Filesystem already distinguishes case here: two real folders must not be
          // combined simply because Windows normalizes their names. Do not change OS settings.
          await af.mkdir(alias); await af.writeFile(path.join(original,"one.md"),"amber"); await af.writeFile(path.join(alias,"two.md"),"amber");
          const distinct=await af.lstat(alias,{bigint:true});expect([distinct.dev, distinct.ino]).not.toEqual([st.dev,st.ino]);
          const r=await dispatchToolCall({id:"distinct-folded-names",name:"search_text",arguments:JSON.stringify({query:"amber",paths:["Books/one.md","BOOKS/two.md"]})},own());
          expect(r.outcome).not.toBe("success"); return;
        }
        expect([alternate.dev, alternate.ino]).toEqual([st.dev, st.ino]); expect(st.ino).not.toBe(0n);
        expect(await af.realpath(alias)).toBe(await af.realpath(original));
        if (process.env.FIREFLY_RUNTIME_PROFILE === "smoke") {
          console.info("[synthetic-rule-alias]", scenario, "same existing directory",
            String(st.dev) + ":" + String(st.ino), String(alternate.dev) + ":" + String(alternate.ino));
        }
        const rule=path.join(original,".gitignore"), alternateRule=path.join(alias,".gitignore");
        const first=path.join(original,"first.md"), second=path.join(alias,"other.md");
        await af.writeFile(first,"amber");await af.writeFile(second,"amber");
        await af.writeFile(rule,scenario==="stable-allowed"?"ghost.md":"first.md");
        pin(root,original,alias,rule,alternateRule);
        let firstRuleObserved = false;
        state.afterRead = (file: string) => {
          if (file === rule && !firstRuleObserved) {
            firstRuleObserved=true;
            if (scenario==="changed-after-exclusion") fs.writeFileSync(rule,"ghost.md");
          }
        };
        const got=await dispatchToolCall({id:"cased-starts",name:"search_text",arguments:JSON.stringify({query:"amber",paths:["Books/first.md","BOOKS/other.md"]})},own());
        expect(firstRuleObserved).toBe(true);
        if(scenario==="changed-after-exclusion"){
          expect(got.output ?? "").not.toContain("other.md");
          if(got.outcome==="success")expect(JSON.parse(got.output!)).toMatchObject({matches:[],totalMatches:0,scanLimited:true});
          else expect(got.output+got.message).toMatch(/SEARCH_NOT_AUTHORIZED|RETRIEVAL_SCOPE_UNAVAILABLE/);
        } else {
          expect(got.outcome,got.message).toBe("success");
          const out=JSON.parse(got.output!); expect(out.matches.map((m:{path:string})=>path.posix.basename(m.path)).sort()).toEqual(
            scenario==="stable-allowed"?["first.md","other.md"]:["other.md"]);
          expect(out.truncated).toBe(false);
        }
      });
  }

});

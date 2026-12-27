import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { authorizedSearch, searchTargets } from "./authorized-text-search";
import type { PendingChatAttachment } from "../../../shared/chat-types";
import type { SearchHostOptions } from "./text-search-backend";
import type { ToolContext } from "../../tooling/registry/tool-context";
let dir: string, doc: PendingChatAttachment | undefined, active: boolean, root: string | undefined;
const appRoot = path.resolve(__dirname, "../../../..");
const mkContext = () =>
  ({
    userQuery: "local fixture",
    mode: "work",
    localRetrieval: {
      current: () => active,
      workspaceRoot: () => root,
      listDocuments: () => (doc ? [doc] : []),
      document: (_id: string, p: string) => (doc && p === doc.filePath ? doc : undefined),
      assertCandidate: (_id: string, p: string) =>
        active && !!((root && (p === root || p.startsWith(root + path.sep))) || doc?.filePath === p),
    },
  }) as ToolContext;
const options = (backend: "native" | "async-node", onBackend: (x: string) => void = () => {}): SearchHostOptions => ({
  native: backend === "native" ? "auto" : "off",
  onBackend,
  application: { isPackaged: false, resources: path.join(appRoot, "resources"), getAppPath: () => appRoot },
});
const run = (args: Record<string, unknown>, h: SearchHostOptions, ctx = mkContext()) =>
  authorizedSearch("search_text", args, ctx, h).then((x) => JSON.parse(x));
function put(name: string, text: string | Buffer) {
  return fs.writeFile(path.join(dir, name), text);
}
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ff-p31-search-"));
  root = dir;
  doc = undefined;
  active = true;
});
afterEach(async () => {
  if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith("ff-p31-search-"))
    throw Error("fixture");
  await fs.rm(dir, { recursive: true });
});
async function office() {
  const zip = new (require("jszip"))();
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>visible office</w:t></w:r></w:p><w:p><w:r><w:t>hidden tail</w:t></w:r></w:p></w:body></w:document>',
  );
  return zip.generateAsync({ type: "nodebuffer" }) as Promise<Buffer>;
}
async function makePdf() {
  const PDF = require("pdfkit"),
    d = new PDF({ autoFirstPage: true });
  const out: Buffer[] = [];
  return new Promise<Buffer>((res, rej) => {
    d.on("data", (b: Buffer) => out.push(b));
    d.on("end", () => res(Buffer.concat(out)));
    d.on("error", rej);
    d.text("visible pdf");
    d.end();
  });
}
for (const backend of process.platform === "win32" ? (["native", "async-node"] as const) : (["async-node"] as const)) {
  describe(backend, () => {
    it("searches code, markdown/vault, real DOCX/PDF; excludes denied file and ignored output via the same scope", async () => {
      await put("source.ts", "before\nvisible code");
      await put("notes.md", "visible note");
      await put("guide.docx", await office());
      await put("guide.pdf", await makePdf());
      await put(".env", "visible denied");
      await put(".gitignore", "ignored.md\n");
      await put("ignored.md", "visible ignored");
      const used: string[] = [];
      const r = await run(
        { query: "visible", contextLines: 0 },
        options(backend, (x) => used.push(x)),
      );
      expect(used).toEqual([backend]);
      expect(r.matches.map((m: { path: string }) => m.path).sort()).toEqual([
        "guide.docx",
        "guide.pdf",
        "notes.md",
        "source.ts",
      ]);
    });
    it("only an exact selected document when no root; hash and endLine constrain previews and surrounding lines", async () => {
      const data = await office();
      const file = path.join(dir, "guide.docx");
      await fs.writeFile(file, data);
      await put("unselected.md", "visible other");
      root = undefined;
      doc = {
        filePath: file,
        name: "guide.docx",
        kind: "document",
        readScope: {
          name: "guide.docx",
          path: file,
          partialAccepted: true,
          sha256: createHash("sha256").update(data).digest("hex"),
          endLine: 1,
          totalLines: 2,
        },
      };
      const r = await run({ query: "visible", contextLines: 5 }, options(backend));
      expect(r.matches).toHaveLength(1);
      expect(r.matches[0].after).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("hidden tail");
      expect((await run({ query: "hidden" }, options(backend))).matches).toEqual([]);
      doc.readScope!.sha256 = "wrong";
      expect((await run({ query: "visible" }, options(backend))).matches).toEqual([]);
    });
    it("revocation after authorized materialization suppresses all results and counts", async () => {
      await put("a.md", "visible");
      const r = await run(
        { query: "visible" },
        options(backend, () => {
          active = false;
        }),
      );
      expect(r).toMatchObject({ errorCode: "SEARCH_NOT_AUTHORIZED", totalMatches: 0, matches: [] });
    });
    it("reports bounded scans instead of reporting no match as exhaustive", async () => {
      await put("a.md", "some source text");
      const r = await run({ query: "text" }, { ...options(backend), limits: { bytes: 4 } });
      expect(r).toMatchObject({ truncated: true, scanLimited: true, matches: [] });
    });
  });
}
it("unavailable packaged helper or a binary from inside the active workspace stays on the async backend", async () => {
  const used: string[] = [];
  await put("local.md", "visible");
  const h: SearchHostOptions = {
    native: "auto",
    onBackend: (x) => used.push(x),
    application: { isPackaged: true, resources: dir, getAppPath: () => dir },
  };
  await run({ query: "visible" }, h);
  expect(used).toEqual(["async-node"]);
  if (process.platform === "win32") {
    await fs.mkdir(path.join(dir, "bin"));
    await fs.copyFile(
      path.join(appRoot, "native/target/text-search-stage/firefly-text-search.exe"),
      path.join(dir, "bin/firefly-text-search.exe"),
    );
    await run({ query: "visible" }, h);
    expect(used).toEqual(["async-node", "async-node"]);
  }
});
it("does not expose stale content when a file changes after capture but before return", async () => {
  const p = path.join(dir, "note.md");
  await fs.writeFile(p, "visible");
  const r = await run(
    { query: "visible" },
    options("async-node", () => writeFileSync(p, "now changed")),
  );
  expect(r).toMatchObject({ errorCode: "SEARCH_NOT_AUTHORIZED", matches: [], totalMatches: 0 });
});
it("marks oversized files as a partial scan while continuing to valid smaller files", async () => {
  await put("large.md", Buffer.alloc(1024 * 1024 + 1, 97));
  await put("small.md", "visible");
  const r = await run({ query: "visible" }, options("async-node"));
  expect(r).toMatchObject({ scanLimited: true, truncated: true });
  expect(r.matches[0].path).toBe("small.md");
});
it("honors host cancellation and timeout without returning partial context", async () => {
  await put("note.md", "visible");
  const controller = new AbortController();
  const ctx = { ...mkContext(), signal: controller.signal };
  const r = await run(
    { query: "visible", mode: "regex" },
    options("async-node", () => controller.abort()),
    ctx,
  );
  expect(r).toMatchObject({ errorCode: "SEARCH_CANCELLED", matches: [] });
  await put("large.md", "visible\n".repeat(100000));
  const r2 = await run({ query: "visible" }, { ...options("async-node"), limits: { timeoutMs: 1 } });
  expect(r2).toMatchObject({ errorCode: "SEARCH_TIMEOUT", matches: [] });
});
it.runIf(process.platform === "win32")(
  "uses packaged Windows resources and reports exactly the same UTF-16 locations as the fallback",
  async () => {
    const work = path.join(dir, "workspace"),
      resources = path.join(dir, "synthetic-resources"),
      bin = path.join(resources, "bin");
    await fs.mkdir(work);
    await fs.mkdir(bin, { recursive: true });
    root = work;
    await fs.copyFile(
      path.join(appRoot, "native/target/text-search-stage/firefly-text-search.exe"),
      path.join(bin, "firefly-text-search.exe"),
    );
    await fs.writeFile(path.join(work, "note.md"), "🍃流萤 Needle\n🪷needle");
    const used: string[] = [];
    const h: SearchHostOptions = {
      application: {
        isPackaged: true,
        resources,
        getAppPath: () => {
          throw Error("not a dev build");
        },
      },
      onBackend: (x) => used.push(x),
    };
    const a = await run({ query: "needle", contextLines: 0 }, h),
      b = await run(
        { query: "needle", contextLines: 0 },
        options("async-node", (x) => used.push(x)),
      );
    expect(used).toEqual(["native", "async-node"]);
    expect(a.matches).toEqual(b.matches);
    expect(a.matches.map((x: { column: number }) => x.column)).toEqual([6, 3]);
  },
);
it("declares the same external selected file plus workspace root to the governance layer as it actually searches", async () => {
  const w = path.join(dir, "workspace"),
    f = path.join(dir, "outside.md");
  await fs.mkdir(w);
  await fs.writeFile(f, "visible outside");
  root = w;
  doc = { filePath: f, name: "outside.md", kind: "document" };
  const ctx = mkContext();
  expect(searchTargets("search_text", {}, ctx)).toEqual([w, f]);
  expect(
    (await run({ query: "visible" }, options("async-node"), ctx)).matches.map((x: { path: string }) => x.path),
  ).toEqual(["outside.md"]);
});
it("reuses the bounded same-lease search corpus only while all watched identities, allowances and limits match", async () => {
  const ctx = mkContext(),
    transitions: string[] = [];
  const h: SearchHostOptions = { ...options("async-node"), onCorpus: (x) => transitions.push(x) };
  await put("cached.md", "first");
  expect((await run({ query: "first" }, h, ctx)).matches).toHaveLength(1);
  expect((await run({ query: "first" }, h, ctx)).matches).toHaveLength(1);
  expect(transitions).toEqual(["materialized", "revalidated"]);
  await put("cached.md", "second");
  expect((await run({ query: "first" }, h, ctx)).matches).toEqual([]);
  await put("other.md", "second");
  expect((await run({ query: "second" }, h, ctx)).matches).toHaveLength(2);
  await put(".gitignore", "other.md");
  expect((await run({ query: "second" }, h, ctx)).matches).toHaveLength(1);
  active = false;
  expect((await run({ query: "second" }, h, ctx)).matches).toEqual([]);
  active = true;
  expect((await run({ query: "second" }, h, ctx)).matches).toHaveLength(1);
  expect(transitions.at(-1)).toBe("materialized");
  expect((await run({ query: "second" }, { ...h, limits: { bytes: 1 } }, ctx)).matches).toEqual([]);
});
it("cannot turn a cached candidate into a returned result after revocation, or reuse it across owners", async () => {
  const f = path.join(dir, "note.md");
  await fs.writeFile(f, "unique title");
  const c = mkContext(),
    other = mkContext();
  const live = c as unknown as { localRetrieval: { assertCandidate: (i: string, p: string) => boolean } };
  const original = live.localRetrieval.assertCandidate;
  let enabled = true;
  live.localRetrieval.assertCandidate = (i, p) => original(i, p) && (p !== f || enabled);
  const steps: string[] = [],
    h: SearchHostOptions = { ...options("async-node"), onCorpus: (s) => steps.push(s) };
  expect((await run({ query: "unique" }, h, c)).matches).toHaveLength(1);
  enabled = false;
  expect(await run({ query: "unique" }, h, c)).toMatchObject({
    errorCode: "SEARCH_NOT_AUTHORIZED",
    matches: [],
    totalMatches: 0,
  });
  expect((await run({ query: "unique" }, h, other)).matches).toHaveLength(1);
  expect(steps).toEqual(["materialized", "revalidated", "materialized"]);
});
it("repeated queries can reuse only hit coordinates; changes, scopes and final source checks still win", async () => {
  const ctx = mkContext(),
    calls: string[] = [],
    h: SearchHostOptions = {
      ...options("async-node", (v) => calls.push(v)),
      onHitCache: () => calls.push("coordinates"),
    };
  await put("r.txt", "🥝foo");
  const a = await run({ query: "foo", response_format: "concise" }, h, ctx);
  const b = await run({ query: "foo", response_format: "detailed" }, h, ctx);
  expect(a.matches[0].column).toBe(3);
  expect(b.matches[0].after).toEqual([]);
  expect(calls).toEqual(["async-node", "coordinates"]);
  await put("r.txt", "changed");
  expect((await run({ query: "foo" }, h, ctx)).matches).toEqual([]);
  expect(calls.at(-1)).toBe("async-node");
});
it("skips a subtree rather than silently discard unprocessed exclusion rules", async () => {
  const sub = path.join(dir, "docs");
  await fs.mkdir(sub);
  await fs.writeFile(path.join(sub, ".gitignore"), "# fixture\n".repeat(257) + "hidden.md");
  await fs.writeFile(path.join(sub, "hidden.md"), "needle");
  await put("ok.md", "needle");
  const out = await run({ query: "needle" }, options("async-node"));
  expect(out.matches.map((x: { path: string }) => x.path)).toEqual(["ok.md"]);
  expect(out).toMatchObject({ truncated: true, scanLimited: true });
});
it("explicit workspace starts cannot jump over ancestor exclusions or mirrored dirs", async () => {
  await fs.mkdir(path.join(dir, "docs"));
  await fs.mkdir(path.join(dir, "node_modules"));
  await put(".gitignore", "docs/hidden.md\n");
  await put("docs/hidden.md", "needle");
  await put("node_modules/file.md", "needle");
  const out = await run({ query: "needle", paths: ["docs/hidden.md", "node_modules/file.md"] }, options("async-node"));
  expect(out.matches).toEqual([]);
});
it("bounds overlapping cold document materialization, fully drains it and keeps every admitted result", async () => {
  const sample = await office();
  for (let i = 0; i < 5; i++) await put("case" + i + ".docx", sample);
  const events: number[] = [];
  const out = await run({ query: "visible" }, { ...options("async-node"), onScanWork: (n) => events.push(n) });
  expect(Math.max(...events)).toBeGreaterThan(1);
  expect(Math.max(...events)).toBeLessThanOrEqual(3);
  expect(events.at(-1)).toBe(0);
  expect(out.matches.map((m: { path: string }) => m.path).sort()).toEqual(
    Array.from({ length: 5 }, (_, i) => "case" + i + ".docx"),
  );
});

it("reuses coordinates through the real dispatcher only under the same live workspace grant", async()=>{
 const {dispatchToolCall}=await import("../loop/tool-dispatcher");
 const {createWorkspaceBindingOwner,directoryKey}=await import("../../features/sessions/workspace-binding-owner");
 const {createRunLocalRetrieval}=await import("../runtime/run-local-retrieval");
 await put("record.txt","local quarterly note");
 const session="search-fixture",bindingOwner=createWorkspaceBindingOwner(),key=directoryKey(dir);
 if(!key)throw Error("test workspace identity unavailable");
 bindingOwner.created(session,"work",false);
 let mode:"work"|"chat"="work";
 const initial=bindingOwner.begin(session)!;
 const first=initial.newBinding({workspaceRoot:dir,boundAt:1});expect(initial.publish(first,{root:dir,key})).toBe(true);
 const originalScope=bindingOwner.scope(session)!;
 const owner=()=>{const scope=bindingOwner.scope(session)!;if(!scope.binding)throw Error("test workspace not admitted");
  return createRunLocalRetrieval({mode:"work",session,currentMode:()=>mode,workspaceAuthority:{binding:scope.binding,directoryCurrent:scope.directoryCurrent,observedDirectoryKey:scope.observedDirectoryKey},available:()=>true});};
 try{
 const events:string[]=[];
 const host={...options("async-node",value=>events.push(value)),onHitCache:()=>events.push("coordinates")};
 const context:ToolContext={mode:"work",userQuery:"quarterly",resolvedWorkspaceRoot:dir,localRetrieval:owner()};
 const config={toolContext:context,tools:[{id:"search_text",name:"Search",enabled:true,description:"Search local text",inputSchema:{type:"object" as const,properties:{}},needsContext:true,execute:(args:Record<string,unknown>,current?:ToolContext)=>authorizedSearch("search_text",args,current,host)}],state:{uncertainEffects:[],todoItems:[]}};
 const search=(id:string)=>dispatchToolCall({id,name:"search_text",arguments:JSON.stringify({query:"quarterly"})},config);
 for(const id of ["first","warm"])expect(JSON.parse((await search(id)).output!).matches[0].path).toBe("record.txt");
 expect(events).toEqual(["async-node","coordinates"]);
 const pending=bindingOwner.begin(session)!;expect(originalScope.directoryCurrent()).toBe(false);
 const stale=await search("old-scope");
 expect(stale.category).toBe("permission_denied");expect(stale.output).toBeUndefined();expect(events).toHaveLength(2);
 const next=pending.newBinding({workspaceRoot:dir,boundAt:2});expect(next.bindingId).not.toBe(first.bindingId);
 expect(pending.publish(next,{root:dir,key})).toBe(true);expect(originalScope.directoryCurrent()).toBe(false);
 context.localRetrieval=owner();
 expect((await search("new-scope")).outcome).toBe("success");
 expect(events).toEqual(["async-node","coordinates","async-node"]);
 mode="chat";
 expect((await search("wrong-mode")).category).toBe("permission_denied");
 expect(events).toHaveLength(3);
 }finally{bindingOwner.dispose();}
});

for(const backend of process.platform==="win32"?(["native","async-node"] as const):(["async-node"] as const)){
 it("H3 "+backend+" real search rejects explicit managed lesson and physical alias, retains public sibling",async()=>{
   const folder=path.join(dir,".firefly");await fs.mkdir(folder);
   await fs.writeFile(path.join(folder,"learned-rules.md"),"h3needle H3_PRIVATE_RULE");
   await fs.writeFile(path.join(folder,"notes.md"),"h3needle H3_PUBLIC_NOTE");
   await fs.symlink(folder,path.join(dir,"linked-firefly"),process.platform==="win32"?"junction":"dir");
   for(const location of [".firefly/learned-rules.md","linked-firefly/learned-rules.md"]){
    const used:string[]=[];
    const result=await run({query:"h3needle",paths:[location]},options(backend,x=>used.push(x)));
    expect(result.matches).toEqual([]);expect(result.totalMatches).toBe(0);expect(result.rejectedPaths).toEqual([location]);expect(JSON.stringify(result)).not.toContain("H3_PRIVATE_RULE");expect(used).toEqual([backend]);
   }
   const used:string[]=[];
   const allowed=await run({query:"h3needle",paths:[".firefly/notes.md"]},options(backend,x=>used.push(x)));
   expect(JSON.stringify(allowed)).toContain("H3_PUBLIC_NOTE");expect(used).toEqual([backend]);
 });
}

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import { tmpdir } from "node:os";
import { join, resolve, sep, dirname } from "node:path";
import { createHash } from "node:crypto";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ToolContext } from "../../tooling/registry/tool-context";

const fixture = vi.hoisted(() => ({ root: "", tools: new Map<string, ToolDefinition>(), fail: "" }));
vi.mock("../../tooling/registry/tool-registry", () => ({ toolRegistry: {
  register: (value: ToolDefinition) => fixture.tools.set(value.id, value),
  getById: (id: string) => fixture.tools.get(id), getEnabledTools: () => [...fixture.tools.values()],
} }));
vi.mock("electron", () => ({ app: { getPath: () => fixture.root } }));
vi.mock("../../model/vision/vision-captioner", () => ({ captionImage: vi.fn() }));
vi.mock("fs", async original => {
  const actual = await original<typeof import("fs")>();
  const intercept = (method: "mkdirSync" | "writeFileSync" | "statSync") => (...args: unknown[]) => {
    if (fixture.fail === method) { fixture.fail = ""; throw new Error("Injected " + method + " failure"); }
    return (actual[method] as (...values: unknown[]) => unknown)(...args);
  };
  return { ...actual, mkdirSync: intercept("mkdirSync"), writeFileSync: intercept("writeFileSync"), statSync: intercept("statSync") };
});
import "./fs-tools";
import { getWorkspaceExecutionCoordinator } from "../../tooling/execution/execution-coordinator";
import { beginWriteBatch } from "./file-write-evidence";
import * as workspaceHandle from "./workspace-handle";
import { reviewTrackerFor } from "../review/review-tracker-access";
import { inspectWorkReadFile } from "../../features/sessions/work-read-scope";

const tool = (id: string) => fixture.tools.get(id)!;
it("requests code verification when writing a TypeScript ES module", () => {
  expect(tool("write_file").verificationPolicyResolver?.({ path: "src/module.mts" })).toBe("code");
});
const read = async (path: string, args = {}, context?: ToolContext) => JSON.parse(await tool("read_file").execute({ path, ...args }, context));
const write = async (path: string, content: string, args = {}, context?: ToolContext) => JSON.parse(await tool("write_file").execute({ path, content, ...args }, context));
const prepare = (text: string, name = "observations.txt") => { const file = join(fixture.root, name); fs.writeFileSync(file, text); return file; };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const records = (count: number) => Array.from({ length: count }, (_, n) => "record-" + (n + 73)).join("\n");
const baselines = (run: string) => {
  const before = join(fixture.root, "firefly-runs/reviews", run, "before");
  return fs.existsSync(before) ? fs.readdirSync(before).map(name => join(before, name)) : [];
};
beforeEach(() => { fixture.root = fs.mkdtempSync(join(tmpdir(), "filesystem-contract-73-")); });
afterEach(() => {
  fixture.fail = "";
  const target = resolve(fixture.root);
  if (target.startsWith(resolve(tmpdir()) + sep)) fs.rmSync(target, { recursive: true, force: true });
});

describe("observable filesystem read contracts", () => {
  it("allows ordinary files but rejects or hides protected entries in actual structured tools", async () => {
    const hidden = prepare("synthetic marker", ".env");
    const publicFile = prepare("ordinary text");
    await expect(read(hidden)).rejects.toMatchObject({ code: "E_PROTECTED_TARGET", category: "permission_denied" });
    await expect(write(hidden, "new sample")).rejects.toMatchObject({ code: "E_PROTECTED_TARGET", effectState: "not_applied" });
    await expect(read(publicFile)).resolves.toMatchObject({ content: expect.stringContaining("ordinary text") });
    const listing = await tool("list_dir").execute({ path: fixture.root, showHidden: true });
    expect(listing).toContain("observations.txt");
    expect(listing).not.toContain(".env");
    expect(fs.readFileSync(hidden, "utf8")).toBe("synthetic marker");
  });

  it("advertises concurrent text and directory reads but does not classify vision reads as safe", () => {
    expect(tool("read_file").isConcurrencySafe?.({ path: "E:\\workspace\\observations.txt" })).toBe(true);
    expect(tool("list_dir").isConcurrencySafe?.({ path: "E:\\workspace" })).toBe(true);
    expect(tool("read_image").isConcurrencySafe).toBeUndefined();
  });
  it("returns the complete numbered content, pagination facts and actual byte identity", async () => {
    const text = "north\neast\ncentre\nwest\nsouth";
    const path = prepare(text);
    expect(await read(path)).toEqual({
      path, canonicalPath: fs.realpathSync(path), startLine: 1, endLine: 5, totalLines: 5, sha256: hash(text),
      content: "    1 | north\n    2 | east\n    3 | centre\n    4 | west\n    5 | south", truncated: false,
    });
  });
  it("honors both the starting line and the requested page length", async () => {
    const path = prepare("north\neast\ncentre\nwest\nsouth");
    const tail = await read(path, { startLine: 3 });
    expect(tail).toMatchObject({ startLine: 3, endLine: 5 });
    expect(tail.content).toContain("centre");
    expect(tail.content).not.toContain("    1 | north");
    expect(await read(path, { startLine: 2, maxLines: 2 })).toMatchObject({ startLine: 2, endLine: 3, totalLines: 5 });
  });
  it("counts an empty file as one line and recognizes CRLF boundaries", async () => {
    expect(await read(prepare("", "empty.txt"))).toMatchObject({ totalLines: 1, startLine: 1 });
    expect((await read(prepare("north\r\ncentre\r\nsouth", "crlf.txt"))).totalLines).toBe(3);
  });
  it("diagnoses missing files, relative paths and directories", async () => {
    expect((await read(join(fixture.root, "absent.txt"))).error).toContain("文件不存在");
    expect((await read("unbound/observations.txt")).error).toContain("绝对路径");
    expect((await read(fixture.root)).error).toContain("不是文件");
  });
  it("uses the Main document selection when reading an attachment in its broader workspace", async () => {
    const file=prepare("north\ncentre\nsouth");
    const readScope={...inspectWorkReadFile(file),endLine:2,partialAccepted:true};
    const {fixtureWorkspace,fixtureAttachments}=await import("../../features/sessions/retrieval-fixture-grants.test-support");
    const {createRunLocalRetrieval}=await import("../runtime/run-local-retrieval");
    const localRetrieval=createRunLocalRetrieval({session:"selected-read",mode:"work",currentMode:()=>"work",available:id=>id==="read_file",
      workspaceAuthority:fixtureWorkspace("selected-read","work",fixture.root),
      attachmentGrant:fixtureAttachments("selected-read",()=>[{kind:"document",name:readScope.name,filePath:file,readScope}])});
    const row=await read(file,{},{mode:"work",userQuery:"Read chosen lines",localRetrieval});
    expect(row).toMatchObject({startLine:1,endLine:2,content:"    1 | north\n    2 | centre",scopeLimited:true});
    expect((await read(file,{startLine:3},{mode:"work",userQuery:"Read chosen lines",localRetrieval})).errorCode).toBe("OUTSIDE_CONFIRMED_RANGE");
  });
  it.each(["work", "code"] as const)("enforces the %s user-confirmed content version and line range", async (mode) => {
    const path = prepare("north\ncentre\nsouth\nlast");
    const confirmed = { ...inspectWorkReadFile(path), endLine: 2, partialAccepted: true };
    const context = { mode, userQuery: "Read approved lines", workReadScopes: [confirmed] };
    const limited = await read(path, { maxLines: 500 }, context);
    expect(limited).toMatchObject({ startLine: 1, endLine: 2, scopeLimited: true });
    expect(limited.content).not.toContain("south");
    expect(await read(path, { startLine: 3 }, context)).toMatchObject({ success: false, errorCode: "OUTSIDE_CONFIRMED_RANGE" });
    fs.writeFileSync(path, "updated\ncentre\nsouth\nlast");
    expect(await read(path, {}, context)).toMatchObject({ success: false, errorCode: "FILE_CHANGED" });
  });
});

describe("document reads", () => {
  it.each(["work", "code"] as const)("returns %s numbered Word text within the confirmed scope", async (mode) => {
    const JSZip = require("jszip"), archive = new JSZip();
    archive.file("word/document.xml", '<w:document xmlns:w="w"><w:body>' + ["标题", "第一段", "第二段"].map(line => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join("") + "</w:body></w:document>");
    const location = join(fixture.root, "报告.docx");
    fs.writeFileSync(location, await archive.generateAsync({ type: "nodebuffer" }));
    const whole = await read(location);
    expect(whole).toMatchObject({ startLine: 1, endLine: 3, totalLines: 3, extractedText: true });
    expect(whole.content).toBe("    1 | 标题\n    2 | 第一段\n    3 | 第二段");
    const { inspectWorkReadDocument } = await import("../../features/sessions/work-read-scope");
    const confirmed = { ...(await inspectWorkReadDocument(location)), endLine: 2, partialAccepted: true };
    const limited = await read(location, {}, { mode, userQuery: "Read approved lines", workReadScopes: [confirmed] });
    expect(limited).toMatchObject({ endLine: 2, scopeLimited: true });
  });

  it("reports damaged and legacy documents instead of returning binary noise", async () => {
    const damaged = join(fixture.root, "broken.xlsx"), legacy = join(fixture.root, "old.ppt");
    fs.writeFileSync(damaged, "not a zip");
    fs.writeFileSync(legacy, "x");
    expect(await read(damaged)).toMatchObject({ success: false, errorCode: "DOCUMENT_UNREADABLE" });
    expect(await read(legacy)).toMatchObject({ success: false, errorCode: "UNSUPPORTED_FORMAT", error: expect.stringContaining(".pptx") });
  });
});

describe("filesystem writes and append behavior", () => {
  it("resolves a plain relative filename against the desktop fallback", async () => {
    const target = join(fixture.root, "journal.md");
    expect(await write("journal.md", "# Observations")).toMatchObject({ success: true, path: target });
    expect(fs.readFileSync(target, "utf8")).toBe("# Observations");
  });
  it("creates missing parent directories for relative filenames", async () => {
    expect((await write("notes/journal.md", "Night observation")).success).toBe(true);
    expect(fs.existsSync(join(fixture.root, "notes/journal.md"))).toBe(true);
  });
  it("prefers the trusted workspace root for relative output", async () => {
    const root = join(fixture.root, "bound-project");
    fs.mkdirSync(root);
    expect(await write("notes/journal.txt", "Night observation", {}, { userQuery: "", resolvedWorkspaceRoot: root }))
      .toMatchObject({ success: true, path: join(root, "notes/journal.txt") });
  });
  it("rejects traversal with typed failure metadata and no escaped file", async () => {
    await expect(tool("write_file").execute({ path: "../outside-contract-73.txt", content: "Must not escape" })).rejects.toMatchObject({
      name: "ToolExecutionError", code: "E_PATH_NOT_ABSOLUTE", category: "invalid_arguments", effectState: "not_applied",
    });
    expect(fs.existsSync(join(dirname(fixture.root), "outside-contract-73.txt"))).toBe(false);
  });
  it("allows zero-byte output with stat-backed size and exact diff evidence", async () => {
    const path = join(fixture.root, "new/empty.txt");
    expect(await write(path, "")).toEqual({
      success: true, tool: "write_file", path, append: false, exists: true, sizeBytes: 0, writtenBytes: 0,
      changes: [{ file: path, kind: "added", insertions: 0, deletions: 0, diff: [] }],
    });
    expect(fs.existsSync(path)).toBe(true);
  });
  it.each([
    ["mkdirSync", { code: "E_CREATE_PARENT_FAILED", category: "permission_denied" }],
    ["writeFileSync", { code: "E_WRITE_FILE_FAILED", effectState: "unknown" }],
    ["statSync", { code: "E_WRITE_EVIDENCE_FAILED", effectState: "unknown" }],
  ] as const)("propagates typed %s failure facts", async (method, expected) => {
    fixture.fail = method;
    await expect(tool("write_file").execute({ path: join(fixture.root, "new/record.txt"), content: "Observation" })).rejects.toMatchObject(expected);
  });
  it("blocks a severe whole-file shrink before touching the original bytes", async () => {
    const original = records(100);
    const path = prepare(original);
    await expect(tool("write_file").execute({ path, content: "truncated record" })).rejects.toMatchObject({
      code: "E_OVERWRITE_DROP_BLOCKED", category: "runtime_safety", retryable: false, effectState: "not_applied",
    });
    expect(fs.readFileSync(path, "utf8")).toBe(original);
  });
  it("allows substantial compression of a small file", async () => {
    const path = prepare(records(10));
    expect((await write(path, "north\nsouth")).success).toBe(true);
    expect(fs.readFileSync(path, "utf8")).toBe("north\nsouth");
  });
  it("reports every removed row before the added rows when overwriting", async () => {
    const path = prepare("earlier north\nearlier south");
    const result = await write(path, "later north\nlater centre\nlater south");
    expect(result.changes[0]).toEqual({ file: path, kind: "modified", insertions: 3, deletions: 2, diff: [
      { type: "remove", text: "earlier north" }, { type: "remove", text: "earlier south" },
      { type: "add", text: "later north" }, { type: "add", text: "later centre" }, { type: "add", text: "later south" },
    ] });
  });
  it("appends to a large file without shrink rejection and supplies a missing newline", async () => {
    const original = records(60);
    const path = prepare(original);
    expect((await write(path, "final observation", { append: true })).success).toBe(true);
    expect(fs.readFileSync(path, "utf8")).toBe(original + "\nfinal observation");
  });
  it("does not duplicate an existing terminal newline", async () => {
    const path = prepare("first observation\n");
    await write(path, "second observation", { append: true });
    expect(fs.readFileSync(path, "utf8")).toBe("first observation\nsecond observation");
  });
  it("creates an added file when appending to an absent target", async () => {
    const path = join(fixture.root, "append-new.txt");
    const result = await write(path, "first observation", { append: true });
    expect(result.success).toBe(true);
    expect(result.changes[0].kind).toBe("added");
    expect(fs.readFileSync(path, "utf8")).toBe("first observation");
  });
});

describe("write-ahead review snapshots", () => {
  it("reports handle write evidence failure with unknown effects after native commit succeeds", async () => {
    const location = join(fixture.root, "committed.txt");
    const before: workspaceHandle.WorkspaceSnapshot = { exists: false, kind: "missing", size: 0, identity: null, canonicalPath: location, bytes: null };
    const commit = vi.fn(async (bytes: Buffer) => ({ exists: true, kind: "file" as const, size: bytes.length,
      identity: { deviceId: "1".repeat(32), fileId: "2".repeat(32) }, canonicalPath: location, bytes }));
    const bridgeSpy = vi.spyOn(workspaceHandle, "withWorkspaceWrite").mockImplementation(async (_file, _ctx, _parents, run) => run({ before, commit }));
    const settleSpy = vi.spyOn(reviewTrackerFor(), "recordAfterBatch").mockImplementation(() => { throw new Error("ENOSPC evidence"); });
    try {
      await expect(write(location, "committed", {}, { userQuery: "", runId: "handle-evidence-failure" })).rejects.toMatchObject({
        code: "E_WRITE_EVIDENCE_FAILED", category: "partial_failure", effectState: "unknown", retryable: false,
      });
      expect(commit).toHaveBeenCalledExactlyOnceWith(Buffer.from("committed"), "replace");
      expect(settleSpy).toHaveBeenCalledOnce();
      expect(fs.existsSync(location)).toBe(false);
    } finally { bridgeSpy.mockRestore(); settleSpy.mockRestore(); }
  });

  it("captures original text before an overwrite", async () => {
    const path = prepare("earlier observation\nsecond observation\n");
    expect((await write(path, "revised observation", {}, { userQuery: "", runId: "text-review-73" })).success).toBe(true);
    const files = baselines("text-review-73");
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(files[0], "utf8")).toBe("earlier observation\nsecond observation\n");
  });
  it("captures absence once per run even when the file is later rewritten", async () => {
    const path = join(fixture.root, "new-review.md");
    const context = { userQuery: "", runId: "absent-review-73" };
    await write(path, "first observation", {}, context);
    expect(baselines(context.runId)).toHaveLength(1);
    expect(baselines(context.runId)[0]).toMatch(/\.absent$/);
    await write(path, "second observation", {}, context);
    expect(baselines(context.runId)).toHaveLength(1);
  });
  it("creates no review directory without a run id", async () => {
    await write(join(fixture.root, "no-review.md"), "untracked observation");
    expect(fs.existsSync(join(fixture.root, "firefly-runs"))).toBe(false);
  });
});

describe("coordinated reads and trusted versions", () => {
  function identity(coordinator: ReturnType<typeof getWorkspaceExecutionCoordinator>, agentId: string) {
    return { workspaceId: coordinator.workspaceId, parentRunId: "parent-73", groupId: "fs-group-73", agentId, childRunId: "child-" + agentId, toolCallId: "call-" + agentId };
  }
  it("queues a reader until the writer settles and hashes the final bytes", async () => {
    const path = prepare("earlier bytes");
    const old = await read(path);
    const coordinator = getWorkspaceExecutionCoordinator(fixture.root);
    let release!: () => void;
    let notify!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const began = new Promise<void>(resolve => { notify = resolve; });
    const owner = identity(coordinator, "writer-73");
    const writer = coordinator.runLeaf(owner, "exclusive", undefined, async permit => {
      const batch = beginWriteBatch({ userQuery: "", execution: { coordinator, scope: owner, permit } }, [path]);
      await batch.run([path], async () => {
        fs.writeFileSync(path, "intermediate bytes");
        notify();
        await gate;
        fs.writeFileSync(path, "final bytes");
      });
    });
    await began;
    let entered = false;
    const reader = coordinator.runLeaf(identity(coordinator, "reader-91"), "shared", undefined, async () => { entered = true; return read(path); });
    await Promise.resolve();
    expect(entered).toBe(false);
    release();
    await writer;
    const current = await reader;
    expect(current.sha256).toBe(hash("final bytes"));
    expect(old.sha256).toBe(hash("earlier bytes"));
    expect(current.canonicalPath).toBe(fs.realpathSync(path));
    await coordinator.closeGroup(owner.groupId);
  });
  it("records no invalid write claim and permits another agent to write", async () => {
    const coordinator = getWorkspaceExecutionCoordinator(fixture.root);
    const invalid = identity(coordinator, "invalid-73");
    await coordinator.runLeaf(invalid, "exclusive", undefined, async permit => {
      await expect(tool("write_file").execute({ path: "../outside.txt", content: "invalid" },
        { userQuery: "", resolvedWorkspaceRoot: fixture.root, execution: { coordinator, scope: invalid, permit } })).rejects.toMatchObject({ code: "E_PATH_NOT_ABSOLUTE" });
    });
    expect(coordinator.getWriteEvidence({ childRunId: invalid.childRunId })).toEqual([]);
    const valid = identity(coordinator, "valid-91");
    await coordinator.runLeaf(valid, "exclusive", undefined, async permit => {
      await write("accepted.txt", "actual bytes", {}, { userQuery: "", resolvedWorkspaceRoot: fixture.root, execution: { coordinator, scope: valid, permit } });
    });
    expect(coordinator.getWriteEvidence({ childRunId: valid.childRunId })[0]).toMatchObject({ state: "applied", after: { sha256: hash("actual bytes") } });
    await coordinator.closeGroup(valid.groupId);
  });
});

describe("P2-3 local file ACI", () => {
  it("bounds concise reads on rows and long lines without claiming a complete clipped observation", async () => {
    const text = Array.from({ length: 40 }, (_, i) => "row" + i + ":" + "萤".repeat(275) + " END").join("\n");
    const file = prepare(text);
    const detailed = await read(file, { response_format: "detailed" });
    expect(detailed).toEqual(await read(file));
    const page = await read(file, { response_format: "concise" });
    expect(page).toMatchObject({ startLine: 1, endLine: 12, totalLines: 40, sha256: detailed.sha256, truncated: true });
    expect(page.content).toContain("row0:");
    expect(page.content).not.toContain(" END");
    expect(page.content.length).toBeLessThan(3200);
    const exact = await read(prepare("first\nsecond"), { response_format: "concise", startLine: 2 });
    expect(exact).toMatchObject({ startLine: 2, endLine: 2, truncated: false, content: "    2 | second" });
  });
  it("preserves a user-confirmed line range during concise presentation", async () => {
    const file = prepare("first\nsecond\noutside-observation");
    const confirmed = { ...inspectWorkReadFile(file), endLine: 2, partialAccepted: true };
    const result = await read(file, { response_format: "concise" }, { mode: "work", userQuery: "", workReadScopes: [confirmed] });
    expect(result).toMatchObject({ endLine: 2, scopeLimited: true });
    expect(result.content).not.toContain("outside-observation");
  });
  it("lists bounded names only in concise mode and preserves the original detailed listing", async () => {
    for (let i = 0; i < 25; i++) prepare("x", "item" + String(i).padStart(2, "0") + ".txt");
    prepare("synthetic", ".env");
    const listing = (format?: string) => tool("list_dir").execute({ path: fixture.root, showHidden: true, ...(format ? { response_format: format } : {}) });
    const detailed = await listing("detailed"), concise = await listing("concise");
    expect(detailed).toBe(await listing());
    expect(detailed).toContain("item24.txt  1B");
    expect(concise).toContain("count: 25");
    expect(concise).toContain("item19.txt");
    expect(concise).not.toMatch(/item20|\.env|1B/);
    expect(concise).toContain("20");
  });
  it.each(["read_file", "list_dir"])("%s validates format before filesystem work, with a parseable repair example", async id => {
    const result = JSON.parse(await tool(id).execute({ path: fixture.root, response_format: "csv" }));
    expect(result).toMatchObject({ success: false, errorCode: "INVALID_RESPONSE_FORMAT", retryable: false,
      cause: expect.stringMatching(/concise.*detailed/), example: { name: id, arguments: { path: expect.any(String), response_format: "concise" } } });
    expect(tool(id).inputSchema.properties.response_format).toMatchObject({ enum: ["concise", "detailed"] });
  });
  it.each(["read_file", "list_dir", "read_image"])("%s rejects ambiguous paths with safe local examples", async id => {
    const cases = ["relative/marker", join(fixture.root, "x") + sep + ".." + sep + "marker"];
    if (process.platform === "win32") cases.push("C:marker", "\\marker", "/marker");
    for (const candidate of cases) {
      const result = JSON.parse(await tool(id).execute({ path: candidate }));
      expect(result).toMatchObject({ success: false, errorCode: "INVALID_PATH", cause: expect.stringContaining("绝对路径"),
        example: { name: id, arguments: { path: expect.any(String) } } });
      expect(result.cause).not.toContain("marker");
      expect(tool(id).fileTargets?.({ path: candidate })).toEqual([]);
    }
  });
  it.each(["concise", "detailed"])("presentation %s cannot grant access to a protected path", async response_format => {
    const hidden = prepare("synthetic", ".env");
    for (const id of ["read_file", "list_dir"]) {
      await expect(tool(id).execute({ path: hidden, response_format })).rejects.toMatchObject({ code: "E_PROTECTED_TARGET" });
    }
  });
});

it("does not reinterpret ambiguous writer targets as work-relative filenames; ordinary relative files remain supported", async () => {
  const cases = ["", "docs/../output.txt", "a/../../output.txt"];
  if (process.platform === "win32") cases.push("D:report.md", "\\report.md");
  for (const candidate of cases) {
    const context = { userQuery: "", resolvedWorkspaceRoot: fixture.root };
    expect(tool("write_file").fileTargets?.({ path: candidate }, context)).toEqual([]);
    await expect(tool("write_file").execute({ path: candidate, content: "local fixture" }, context))
      .rejects.toMatchObject({ code: "E_PATH_NOT_ABSOLUTE", effectState: "not_applied" });
  }
  expect(fs.readdirSync(fixture.root)).toEqual([]);
});


it("ordinary structured read/write/list cannot access managed project lessons, but sibling notes remain normal",async()=>{
 const folder=join(fixture.root,".firefly");fs.mkdirSync(folder);
 const rule=join(folder,"learned-rules.md"),note=join(folder,"notes.md");
 fs.writeFileSync(rule,"H3_INTERNAL_LESSON");fs.writeFileSync(note,"H3_PUBLIC_NOTE");
 const alias=join(fixture.root,"linked-firefly");fs.symlinkSync(folder,alias,process.platform==="win32"?"junction":"dir");
 for(const candidate of [rule,join(alias,"learned-rules.md")]){
   await expect(read(candidate)).rejects.toMatchObject({code:"E_PROTECTED_TARGET",category:"permission_denied"});
   await expect(write(candidate,"forged lesson")).rejects.toMatchObject({code:"E_PROTECTED_TARGET",effectState:"not_applied"});
 }
 const listing=await tool("list_dir").execute({path:folder,showHidden:true});
 expect(listing).toContain("notes.md");expect(listing).not.toContain("learned-rules.md");
 expect((await read(note)).content).toContain("H3_PUBLIC_NOTE");
 expect(fs.readFileSync(rule,"utf8")).toBe("H3_INTERNAL_LESSON");
});

import fs from "node:fs";
import { vi, afterEach, beforeEach, describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirectory, readFile } from "./workspace-files-ipc";
let parent: string;
let root: string;
beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), "preview-contract-"));
    root = join(parent, "workspace");
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, "lib", "entry.ts"), "export const answer = 17;\n");
    writeFileSync(join(root, "guide.md"), "# Usage\n");
    writeFileSync(join(root, ".private"), "hidden");
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));
describe("workspace file preview contract", () => {
    it("lists directories before visible files and returns portable relative paths", async () => {
        const listing = await listDirectory(root, "");
        expect(listing).toEqual({ ok: true, entries: [{ name: "lib", relPath: "lib", isDir: true }, { name: "guide.md", relPath: "guide.md", isDir: false }], truncated: false });
        const nested = await listDirectory(root, "lib");
        expect(nested).toEqual({ ok: true, entries: [{ name: "entry.ts", relPath: "lib/entry.ts", isDir: false }], truncated: false });
        expect(await readFile(root, "lib/entry.ts")).toMatchObject({ ok: true, content: "export const answer = 17;\n" });
    });
    it("rejects traversal, injected absolute paths and nonexistent directories", async () => {
        expect(await listDirectory(root, "../")).toEqual({ ok: false, code: "OUT_OF_ROOT" });
        expect(await listDirectory(root, "not-present")).toEqual({ ok: false, code: "NOT_FOUND" });
        const absolute = await listDirectory(root, "C:/Windows");
        expect(absolute.ok).toEqual(false);
        if (!absolute.ok)
            expect(["OUT_OF_ROOT", "NOT_FOUND"]).toContain(absolute.code);
    });
    it("rejects directories, binary content and files one byte over the preview limit", async () => {
        writeFileSync(join(root, "data.bin"), Buffer.alloc(8192));
        writeFileSync(join(root, "over-limit.txt"), "s".repeat(1024 * 1024 + 1));
        expect(await readFile(root, "lib")).toEqual({ ok: false, code: "IS_DIRECTORY" });
        expect(await readFile(root, "data.bin")).toEqual({ ok: false, code: "BINARY" });
        expect(await readFile(root, "over-limit.txt")).toEqual({ ok: false, code: "TOO_LARGE" });
    });
    it("pages the complete UTF-8 text without splitting emoji or CRLF; never reads the whole file", async () => {
        const n = 256 * 1024, name = "long.txt", filename = join(root, name);
        const data = Buffer.alloc(n * 8 + 12, 97);
        Buffer.from("😀").copy(data, n - 3);
        data.write("\r\n", n * 2 - 1);
        data.write("TAIL-MARKER!", data.length - 12);
        writeFileSync(filename, data);
        const whole = vi.spyOn(fs.promises, "readFile");
        try {
            let offset = 0, version: string | undefined;
            for (let index = 0; index < 9; index++) {
                const result = await readFile(root, name, undefined, { index, version });
                expect(result.ok).toBe(true);
                if (!result.ok) throw new Error(result.code);
                expect(result.editVersion).toBeUndefined();
                expect(result.page).toMatchObject({ index, count: 9, start: offset });
                const page = result.page!;
                expect(Buffer.from(result.content).equals(data.subarray(page.start, page.end))).toBe(true);
                expect(result.content.endsWith("\r")).toBe(false);
                expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(n + 3);
                version ??= page.version;
                expect(page.version).toBe(version);
                offset = page.end;
            }
            expect(offset).toBe(data.length);
            expect(whole).not.toHaveBeenCalled();
        } finally { whole.mockRestore(); }
    });
    it("keeps the 1 MiB editable boundary and ordinary full-read cap", async () => {
        writeFileSync(join(root,"limit.txt"), "x".repeat(1024*1024));
        expect(await readFile(root, "limit.txt", undefined, {index:0})).toMatchObject({ok:true, editVersion:expect.any(String)});
        writeFileSync(join(root,"limit.txt"), "x".repeat(1024*1024+1));
        expect(await readFile(root, "limit.txt", undefined, {index:0})).toMatchObject({ok:true, page:{count:5}});
        expect(await readFile(root, "limit.txt")).toEqual({ok:false,code:"TOO_LARGE"});
    });
    it("checks each page's bounds, authorization and file revision, including shrink", async () => {
        const name = "changed.txt", filename = join(root,name);
        writeFileSync(filename, "y".repeat(1024*1024+7));
        const initial = await readFile(root, name, undefined, {index:0});
        expect(initial.ok).toBe(true);
        if (!initial.ok || !initial.page) throw Error("no preview");
        const version = initial.page.version;
        for (const invalid of [{index:-1,version}, {index:0.5,version}, {index:999,version}, {index:1}])
            expect(await readFile(root,name,undefined,invalid)).toMatchObject({ok:false,code:"INVALID_REQUEST"});
        expect(await readFile(root,name,()=>"WORKSPACE_CHANGED",{index:1,version})).toEqual({ok:false,code:"WORKSPACE_CHANGED"});
        writeFileSync(filename, "changed".repeat(200_000));
        expect(await readFile(root,name,undefined,{index:1,version})).toEqual({ok:false,code:"CONFLICT"});
        writeFileSync(filename, "small");
        expect(await readFile(root,name,undefined,{index:1,version})).toEqual({ok:false,code:"CONFLICT"});
        writeFileSync(filename, Buffer.alloc(1024*1024+1));
        expect(await readFile(root,name,undefined,{index:0})).toEqual({ok:false,code:"BINARY"});
    });
    it("rejects a symbolic link escaping the bound root when links are available", async () => {
        const outside = join(parent, "outside.txt");
        const alias = join(root, "linked.txt");
        writeFileSync(outside, "outside the binding");
        try {
            symlinkSync(outside, alias);
        }
        catch (error) {
            if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
                throw error;
        }
        if (existsSync(alias))
            expect(await readFile(root, "linked.txt")).toEqual({ ok: false, code: "OUT_OF_ROOT" });
    });
});

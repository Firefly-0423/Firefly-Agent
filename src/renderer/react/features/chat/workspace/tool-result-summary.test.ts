import { describe, expect, it } from "vitest";
import { toolResultDetail, toolResultSummary } from "./tool-result-summary";

describe("toolResultSummary", () => {
  it.each([
    ["list_dir", '{"entries":["a","b"]}', "listed", 2],
    ["list_dir", '{"entries":[]}', "listed", 0],
    ["list_dir", "dir: /work\ncount: 12 (其中图片 2 张)\n\n[F] private.txt", "listed", 12],
    ["list_dir", "dir: /empty\ncount: 0\n", "listed", 0],
    ["read_file", '{"path":"a","content":"bytes"}', "read", 1],
    ["read_file", "plain file content", "read", 1],
    ["apply_patch", '{"ok":true,"files":["a","b"]}', "changed", 2],
    ["apply_patch", '{"success":true,"changes":[{"file":"a"},{"file":"a"},{"file":"b"}]}', "changed", 2],
    ["run_shell", '{"exitCode":0,"stdout":"private output"}', "command", undefined],
    ["plugin.tool", '{"private":"secret"}', "completed", undefined],
    ["plugin.tool", '{"error":"business data","exitCode":2,"ok":false}', "completed", undefined],
    ["list_dir", '{"entries":', "completed", undefined],
    ["list_dir", '{"entries":12}', "completed", undefined],
    ["list_dir", '{"success":false,"entries":["a"]}', "error", undefined],
    ["run_command", '{"exitCode":2}', "error", undefined],
    ["run_shell", '{"success":true,"noMatch":true,"exitCode":1,"stdout":""}', "command", undefined],
  ])("%s returns %s as a readable descriptor without result bytes", (name, result, kind, count) => {
    expect(toolResultSummary({ name, result, status: "success" })).toEqual({ key: `workspace.resultSummary.${kind}`, ...(count === undefined ? {} : { count }) });
  });
  it.each(["running", "error"] as const)("%s never claims the tool completed", status => {
    expect(toolResultSummary({ name: "read_file", result: '{"secret":true}', status })).toEqual({ key: `workspace.resultSummary.${status}` });
  });
});

describe("toolResultDetail", () => {
  it("extracts readable entry names, file paths, or exit codes without returning raw JSON", () => {
    expect(toolResultDetail({ name: "list_dir", result: '{"entries":["a.md","b.md","c.md","d.md"]}', status: "success" })).toBe("a.md, b.md, c.md …");
    expect(toolResultDetail({ name: "read_file", result: '{"path":"notes/plan.md","content":"hello"}', status: "success" })).toBe("notes/plan.md");
    expect(toolResultDetail({ name: "apply_patch", result: '{"changes":[{"file":"a.ts"},{"file":"b.ts"}]}', status: "success" })).toBe("a.ts, b.ts");
    expect(toolResultDetail({ name: "run_shell", result: '{"exitCode":0,"stdout":"ok"}', status: "success" })).toBe("exit 0");
    expect(toolResultDetail({ name: "plugin.tool", result: '{"private":"secret"}', status: "success" })).toBeUndefined();
  });
});

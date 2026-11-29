import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildInterpreterArgv, POWERSHELL_UTF8_PREAMBLE as preamble } from "./windows";
import { powershellPreamblePositions } from "./powershell-preamble";

// Each pair is the exact prefix and suffix of the original user text.
// A named-block case lists the text between block starts: every block gets the preamble, since which ones run depends
// on pipeline input.
const cases: { name: string; prefix: string; rest: string; separator?: string; blocks?: string[] }[] = [
  { name: "ordinary command", prefix: "", rest: "Write-Output hi" },
  { name: "comments without a header retain position zero", prefix: "", rest: "\n# comment\n<# block #>\nWrite-Output hi" },
  { name: "requires without a header retains position zero", prefix: "", rest: "#requires -Version 5\nWrite-Output hi" },
  { name: "using namespace", prefix: "using namespace System.Text\n", rest: "[StringBuilder]::new()" },
  { name: "using terminated by EOF needs a separator", prefix: "using namespace System.Text", rest: "", separator: "\n" },
  { name: "using with EOF line comment needs a separator", prefix: "using namespace System.Text # tail", rest: "", separator: "\n" },
  { name: "several mixed-case using statements and comments", prefix: "#requires -Version 5\n\nUsInG namespace System.Text; <# comment #>\nusing namespace System.IO # tail\n", rest: "Write-Output hi" },
  { name: "module and assembly", prefix: "using module 'a.psm1'\nusing assembly 'a.dll'\n", rest: "Write-Output hi" },
  { name: "unquoted module and assembly paths", prefix: "using module .\\a.psm1\nusing assembly ./a.dll\n", rest: "'hi'" },
  { name: "attributes and nested defaults", prefix: "[CmdletBinding()]\n[OutputType([string])]\nparam($x = ((')')), $y = \"using param # `\" )\", $z = 'it''s )')\n", rest: "$x" },
  { name: "single quoted here-string default", prefix: "param($x = @'\n) using # param\n'@\n)\n", rest: "$x" },
  { name: "double quoted here-string default", prefix: 'param($x = @"\n) using # param\n"@\n)\n', rest: "$x" },
  { name: "param without attributes and normal statement", prefix: "param($x='p'); ", rest: "$x" },
  { name: "header only", prefix: "param()", rest: "" },
  { name: "header with trailing comment", prefix: "param() ", rest: "# tail" },
  { name: "line continuation", prefix: "using namespace `\r\nSystem.Text\r\nparam($x = `\n'p')\n", rest: "$x" },
  { name: "nested comments and scriptblock defaults", prefix: "<# outer <# inner #> outer #>\nparam($x = @{ a = { param($y) $y } }, $y = @(1, (2)))\n", rest: "$x" },
  { name: "using module specification", prefix: "using module @{ ModuleName = 'Example'; RequiredVersion = '1.0' }\n", rest: "'ok'" },
  { name: "every named block after param", prefix: "", rest: "", blocks: ["param()\nend {", " 'e' }\nbegin {", " 'b' }\nprocess {", " 'p' }"] },
  { name: "dynamicparam begin and end", prefix: "", rest: "", blocks: ["begin {", "}\ndynamicparam {", " }\nend {", "}"] },
  { name: "process and end", prefix: "", rest: "", blocks: ["end {", "} process {", " 'p' }"] },
  { name: "end only", prefix: "end {", rest: " 'e' }" },
  { name: "clean only", prefix: "clean {", rest: " 'c' }" },
  { name: "nested blocks and comments do not count as top level blocks", prefix: "", rest: "", blocks: ["begin {", " & { process { 'nested' } }; '# end {' } end {", "}"] },
  { name: "identifier usingFoo", prefix: "", rest: "usingFoo hi" },
  { name: "quoted keywords", prefix: "", rest: "'using namespace X; param()'" },
  ...["param($x", "[CmdletBinding()] nonsense", "using nonsense X\n'x'", "using namespace X\nparam($x = 'unterminated)", "param() begin {", "param() begin {} garbage", "using namespace\n'x'", "<# missing", "param($x = @'\nmissing)", "param([)]", "param() begin {} begin {}", "param`X()", "using`X namespace Y\n'hi'"].map((rest) => ({ name: `uncertain header falls back: ${rest}`, prefix: "", rest })),
];

describe("PowerShell preamble insertion", () => {
  it.each(cases)("$name preserves the full command and inserts at the legal boundary", ({ prefix, rest, separator = "", blocks }) => {
    const parts = blocks ?? [prefix, rest];
    const command = parts.join("");
    const positions = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("").length);
    expect(powershellPreamblePositions(command)).toEqual(positions);
    const expected = blocks ? parts.join(preamble) : prefix + separator + preamble + rest;
    for (const kind of ["powershell5", "powershell7"] as const) {
      const result = buildInterpreterArgv(kind, command);
      expect(result).toEqual({ ok: true, argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", expected] });
      if (!result.ok) throw new Error(result.code);
      expect(result.argv[4].split(separator + preamble).join("")).toBe(command);
    }
  });
});

describe("real Windows PowerShell 5.1", () => {
  // Windows PowerShell 5.1 is a Windows system component and is unavailable on other hosts.
  it.skipIf(process.platform !== "win32").each([
    { command: "Write-Error x", code: 1, stdout: "" },
    { command: "cmd /c exit 3", code: 1, stdout: "" },
    { command: "throw 'x'", code: 1, stdout: "" },
    { command: "exit 7", code: 7, stdout: "" },
    { command: "using namespace System.Text\n[StringBuilder]::new('sb').ToString()", code: 0, stdout: "sb\r\n" },
    { command: "[CmdletBinding()] param($x='p')\n$x", code: 0, stdout: "p\r\n" },
    { command: "begin { 'b' } process { 'p' } end { 'e' }", code: 0, stdout: "b\r\ne\r\n" },
    { command: "param()", code: 0, stdout: "" },
    { command: "param() # tail", code: 0, stdout: "" },
    { command: "param($x = @'\n) using # param\n'@\n)\n$x", code: 0, stdout: ") using # param\r\n" },
    { command: "end { 'e' } begin { 'b' }", code: 0, stdout: "b\r\ne\r\n" },
    { command: "using namespace System.Text", code: 0, stdout: "" },
    { command: "using namespace System.Text # tail", code: 0, stdout: "" },
  ])("$command retains exit $code and identical stdout", ({ command, code, stdout }) => {
    const built = buildInterpreterArgv("powershell5", command);
    if (!built.ok) throw new Error(built.code);
    const executable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const run = (argv: readonly string[]) => {
      const result = spawnSync(executable, [...argv], { windowsHide: true, timeout: 15_000 });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      return { code: result.status, stdout: result.stdout };
    };
    const original = run(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]);
    expect(original).toEqual({ code, stdout: Buffer.from(stdout) });
    expect(run(built.argv)).toEqual(original);
  });

  it.skipIf(process.platform !== "win32").each([
    { name: "a plain command", command: "Write-Output '中文'" },
    { name: "an end block after a process block that is skipped without pipeline input", command: "process { 'p' } end { Write-Output '中文' }" },
  ])("prints Chinese as exact UTF-8 bytes for $name (Windows PowerShell requires Windows)", ({ command }) => {
    const built = buildInterpreterArgv("powershell5", command);
    if (!built.ok) throw new Error(built.code);
    const result = spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", [...built.argv], { windowsHide: true, timeout: 15_000 });
    expect({ error: result.error, signal: result.signal, code: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      error: undefined, signal: null, code: 0, stdout: Buffer.from("中文\r\n", "utf8"), stderr: Buffer.alloc(0),
    });
  });
});

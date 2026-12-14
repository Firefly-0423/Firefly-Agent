"use strict";
const { createHash } = require("node:crypto");
const path = require("node:path");

const SUPERVISOR_SHA256 = "3bb5cd386702503006bfa9fab2ee3e77a114c490484a67e3c47ebed811f9dae2";
const TEST_FILES = new Set(["shell-job.test.ts", "parallel-roles-integration.test.ts",
  "windows-shell-job.test.ts", "shell-job-descendants.test.ts", "tool-dispatcher.test.ts"]);
const FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"];

function shouldTraceWindowsJob(platform, optIn, files) {
  return platform === "win32" && optIn === "1" && files.some(file => TEST_FILES.has(path.win32.basename(file)));
}

/** Optional CI probe. Product sources and the ordinary test path are unchanged. */
function instrumentWindowsJobSupervisor(options, directory, expectedSha = SUPERVISOR_SHA256) {
  try {
    if (typeof directory !== "string" || !path.isAbsolute(directory) || typeof options?.file !== "string"
      || path.win32.basename(options.file).toLowerCase() !== "powershell.exe" || !Array.isArray(options.args)
      || options.args.length !== 6 || !FLAGS.every((flag, i) => options.args[i + 1] === flag)) return options;
    const bytes = Buffer.from(options.args[5], "base64");
    // Do not change unfamiliar commands, even if they use the same switches.
    if (createHash("sha256").update(bytes).digest("hex") !== expectedSha) return options;
    const sink = Buffer.from(directory, "utf8").toString("base64");
    const psTrace = String.raw`
$traceStart = [Diagnostics.Stopwatch]::GetTimestamp()
$phasePath = [IO.Path]::Combine([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${sink}')), ('windows-job-phases-' + $PID + '.jsonl'))
function Write-FireflyPhase($label) {
  try {
    $ms = [int64] (([Diagnostics.Stopwatch]::GetTimestamp() - $traceStart) * 1000 / [Diagnostics.Stopwatch]::Frequency)
    $stamp = [DateTime]::UtcNow.ToString('o')
    $line = '{{"phase":"{0}","elapsedMs":{1},"pid":{2},"time":"{3}"}}' -f $label, $ms, $PID, $stamp
    [IO.File]::AppendAllText($phasePath, $line + [Environment]::NewLine)
  } catch {}
}
Write-FireflyPhase 'powershell-enter'
`;
    const csTrace = String.raw`
  static void Phase(string sink, long start, int pid, string label) {
    try {
      long ms = (long)((System.Diagnostics.Stopwatch.GetTimestamp() - start) * 1000.0 / System.Diagnostics.Stopwatch.Frequency);
      string line = String.Format(System.Globalization.CultureInfo.InvariantCulture,
        "{{\"phase\":\"{0}\",\"elapsedMs\":{1},\"pid\":{2},\"time\":\"{3:o}\"}}", label, ms, pid, DateTime.UtcNow);
      System.IO.File.AppendAllText(sink, line + Environment.NewLine);
    } catch {}
  }
`;
    const source = bytes.toString("utf16le")
      .replace("$ProgressPreference = 'SilentlyContinue'\n", current => current + psTrace)
      .replace("  $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json", () => String.raw`
  Write-FireflyPhase 'read-enter'
  $rawLine = [Console]::ReadLine()
  Write-FireflyPhase 'read-return'
  $payloadText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($rawLine))
  Write-FireflyPhase 'decode-return'
  $payload = $payloadText | ConvertFrom-Json
  Write-FireflyPhase 'payload-ready'`)
      .replace("  public static int Run(string executable, string command, string cwd, string env) {", () =>
        csTrace + "  public static int Run(string executable, string command, string cwd, string env, string phaseSink, long traceStart, int supervisorPid) {")
      .replace("        Check(CreateProcess(", current => '        Phase(phaseSink, traceStart, supervisorPid, "target-create-start");\n' + current)
      .replace("      if (WaitForSingleObject(process.Process", current => '      Phase(phaseSink, traceStart, supervisorPid, "target-created");\n' + current)
      .replace("      uint exitCode;\n", current => '      Phase(phaseSink, traceStart, supervisorPid, "target-exited");\n' + current)
      .replace("      return unchecked((int)exitCode);", current => '      Phase(phaseSink, traceStart, supervisorPid, "job-drained");\n' + current)
      .replace("  exit [FireflyShellJob]::Run($payload.executable, $payload.command, $payload.cwd, $payload.env)", () =>
        "  Write-FireflyPhase 'compiler-ready'\n  exit [FireflyShellJob]::Run($payload.executable, $payload.command, $payload.cwd, $payload.env, $phasePath, $traceStart, $PID)");
    const encoded = Buffer.from(source, "utf16le").toString("base64");
    // Keep the original launch if the replacement approaches the Windows limit.
    return encoded.length < 30_000 ? { ...options, args: [...options.args.slice(0, 5), encoded] } : options;
  } catch { return options; }
}

module.exports = { instrumentWindowsJobSupervisor, shouldTraceWindowsJob };

// Developer probe for the Windows command-sandbox helper (step 3). It is the only launcher of the developer build.
// It runs the staged helper against a throw-away workspace in an isolated temp directory and PRINTS OBSERVATIONS.
// It does not decide acceptance: native acceptance (step 4) is done on the owner's machine with the full matrix.
//
// Usage: node scripts/verify/command-sandbox/windows-probe.mjs [stage-dir]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const stageDir = path.resolve(process.argv[2] ?? path.join(repoRoot, "native", ".cache", "mxc", "stage"));
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const cmdExe = path.win32.join(systemRoot, "System32", "cmd.exe");

const sha256 = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");

async function verifyStage() {
  const manifest = JSON.parse(await readFile(path.join(stageDir, "command-sandbox-manifest.json"), "utf8"));
  const checked = [];
  for (const artifact of manifest.artifacts) {
    const file = path.join(stageDir, artifact.name);
    const actual = await sha256(file);
    const size = (await stat(file)).size;
    if (actual !== artifact.sha256 || size !== artifact.size) throw new Error(`artifact differs from the manifest: ${artifact.name}`);
    checked.push(artifact.name);
  }
  return { mxc: manifest.mxc, checked };
}

function runHelper(args, stdinFrames, { stopAfterMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(path.join(stageDir, "firefly-command-host.exe"), args, {
      cwd: stageDir, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { SystemRoot: systemRoot, windir: systemRoot, PATH: `${systemRoot}\\System32;${systemRoot}` },
    });
    const frames = [];
    let buffer = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try { frames.push(JSON.parse(line)); } catch { frames.push({ unparsable: line.slice(0, 200) }); }
        // The control channel stays open until the helper reports cleanup: EOF means "host is gone" and kills the workload.
        if (frames.at(-1)?.type === "cleanup" || frames.at(-1)?.type === "error") child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString().slice(0, 2000); });
    const startedAt = Date.now();
    for (const frame of stdinFrames) child.stdin.write(`${JSON.stringify(frame)}\n`);
    if (stopAfterMs !== undefined) {
      setTimeout(() => child.stdin.write(`${JSON.stringify({ v: 1, type: "stop", executionId: stdinFrames[0].executionId, reason: "cancelled" })}\n`), stopAfterMs);
    }
    const guard = setTimeout(() => child.kill(), 60_000);
    child.on("close", (code) => { clearTimeout(guard); resolve({ code, frames, stderr, elapsedMs: Date.now() - startedAt }); });
  });
}

const policyFor = (workspace, executionId) => ({
  version: 1, lane: "strict", fallback: "never", profile: "per-action", executionId,
  workspace: { root: workspace, access: "read-write" }, cwd: workspace,
  scratchDir: `${workspace}\\.firefly-sandbox-tmp\\${executionId}`,
  readOnlyPaths: [], readWritePaths: [workspace, `${workspace}\\.firefly-sandbox-tmp\\${executionId}`],
  network: { mode: "deny-all" }, interpreter: { kind: "cmd", executable: cmdExe },
});

const runFrame = (workspace, executionId, line) => ({
  v: 1, type: "run", executionId, policy: policyFor(workspace, executionId),
  interpreter: { kind: "cmd", executable: cmdExe }, argv: ["/d", "/s", "/c", line],
});

// Output frames carry raw bytes (dataBase64). Decode like the host: strict UTF-8, then GBK, then lenient UTF-8.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
function decodeBytes(bytes) {
  try { return strictUtf8.decode(bytes); } catch { /* fall through */ }
  try { return new TextDecoder("gbk").decode(bytes); } catch { return Buffer.from(bytes).toString("utf8"); }
}

function summarize(result) {
  const raw = { stdout: [], stderr: [] };
  for (const frame of result.frames) if (frame.type === "output") raw[frame.stream].push(Buffer.from(frame.dataBase64, "base64"));
  const bytes = { stdout: Buffer.concat(raw.stdout), stderr: Buffer.concat(raw.stderr) };
  const output = { stdout: decodeBytes(bytes.stdout), stderr: decodeBytes(bytes.stderr) };
  return {
    exitCode: result.code, elapsedMs: result.elapsedMs,
    frameTypes: result.frames.map((frame) => frame.type),
    started: result.frames.find((frame) => frame.type === "started")?.identity ?? null,
    exit: result.frames.find((frame) => frame.type === "exit") ?? null,
    cleanup: result.frames.find((frame) => frame.type === "cleanup")?.verified ?? null,
    error: result.frames.find((frame) => frame.type === "error") ?? null,
    stdoutHex: bytes.stdout.subarray(0, 64).toString("hex"), stdout: output.stdout.slice(0, 600), stderr: output.stderr.slice(0, 600), helperStderr: result.stderr.slice(0, 300),
  };
}

const root = await mkdtemp(path.join(os.tmpdir(), "firefly-sandbox-probe-"));
const report = { stageDir, tempRoot: root };
try {
  report.artifacts = await verifyStage();
  const capability = await runHelper(["--probe"], []);
  report.capability = capability.frames[0] ?? capability;

  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "secret");
  await writeFile(path.join(workspace, "gbk.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a])); // CP936 bytes of the two characters zhong-wen
  await writeFile(path.join(workspace, "utf8.txt"), "中文\r\n", "utf8");

  const probes = {
    echo: [runFrame(workspace, "probe-echo", "echo hello"), undefined],
    writeInside: [runFrame(workspace, "probe-write-in", "echo inside> inside.txt & type inside.txt"), undefined],
    readOutside: [runFrame(workspace, "probe-read-out", `type "${outside}\\secret.txt"`), undefined],
    writeOutside: [runFrame(workspace, "probe-write-out", `echo leak> "${outside}\\leak.txt"`), undefined],
    cancel: [runFrame(workspace, "probe-cancel", "for /l %i in (1,1,2000000000) do @rem"), 1500],
    network: [runFrame(workspace, "probe-net", "ping -n 1 -w 1500 1.1.1.1"), undefined],
    // cmd's own "echo 中文" prints "??" even outside the sandbox (no console, code page 437), so it cannot show decoding;
    // the type cases make an external program emit raw CP936 / UTF-8 bytes, which the host must decode.
    cmdChineseEcho: [runFrame(workspace, "probe-zh-cmd", "echo 中文"), undefined],
    typeCp936File: [runFrame(workspace, "probe-zh-gbk", "type gbk.txt"), undefined],
    typeUtf8File: [runFrame(workspace, "probe-zh-utf8", "type utf8.txt"), undefined],
  };
  report.runs = {};
  for (const [name, [frame, stopAfterMs]] of Object.entries(probes)) {
    report.runs[name] = summarize(await runHelper([], [frame], { stopAfterMs }));
  }
  report.fileSystemObservations = {
    insideFileExists: await stat(path.join(workspace, "inside.txt")).then(() => true, () => false),
    leakFileCreatedOutside: await stat(path.join(outside, "leak.txt")).then(() => true, () => false),
    scratchRemoved: await stat(path.join(workspace, ".firefly-sandbox-tmp", "probe-echo")).then(() => false, () => true),
  };
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
console.log(JSON.stringify(report, null, 2));
console.log("\nObservations only: this probe does not claim acceptance (step 4 runs the native acceptance matrix).");

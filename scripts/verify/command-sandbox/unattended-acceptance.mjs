// Real Windows acceptance; no simulated pass, no qualification from generic capability alone.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm, rename, link, symlink, stat, readdir, copyFile } from "node:fs/promises";
import net from "node:net";
import dns from "node:dns/promises";
import os from "node:os";
import path from "node:path";

export const REQUIRED_CASES = ["inside-bytes", "outside", "fake-workspace", "protected", "root-replaced", "cwd-junction", "cwd-outside", "held-renames", "hardlink", "network", "normal-exit", "parent-exits", "cancel", "timeout", "eof", "helper-killed", "recover-refuses-live"];
// Host control resolves the same name; WSAHOST_NOT_FOUND inside is DNS isolation evidence.
export const networkDenied = value => value.connected === false && (value.target === "dns" ? [10013, 11001, 11003].includes(value.error) : value.error === 10013);
export const RECORD_FILE = "unattended-acceptance.json";
export function qualified(cases, kind) {
  const required = [...REQUIRED_CASES, ...(kind === "cmd" ? [] : ["utf8", "using", "param"])];
  return required.every(name => cases.some(c => c.name === name && c.passed === true)) && cases.every(c => c.passed === true);
}
export function makeRecord({ artifacts, windowsBuild, interpreters, mxcCommit }) {
  assert.match(windowsBuild, /^10\.0\.\d+\.\d+$/);
  for (const kind of ["cmd", "powershell5", "powershell7"]) {
    const lane = interpreters[kind];
    assert(lane, `missing interpreter ${kind}`);
    if (kind === "powershell7" && lane.status === "skipped") { assert(lane.reason); continue; }
    assert.equal(lane.status, "qualified", `${kind} not qualified`);
    assert(qualified(lane.cases, kind), `${kind} missing passing evidence`);
  }
  assert.equal(mxcCommit, "28fbad40e17415c3c08eed8a4bbba0aac48725f5");
  for (const file of ["firefly-command-host.exe", "mxc_ffi.dll"]) assert.match(artifacts[file], /^[a-f0-9]{64}$/);
  return { schema: 1, mxcCommit, artifacts, policyVersion: 2, rootBindingVersion: 1, windowsBuild, interpreters, timestamp: new Date().toISOString() };
}

const exists = file => stat(file).then(() => true, error => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
  throw error;
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const psQuote = s => `'${s.replaceAll("'", "''")}'`;
const sleep = "for /l %i in (1,1,2000000000) do @rem";

/** Control channel stays open; any malformed/incomplete protocol is failed evidence. */
function execute(helper, frame, { action } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, ["--unattended-acceptance"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, PATH: `${process.env.SystemRoot}\\System32` } });
    const frames = []; let buffer = ""; let stderr = ""; let actionTask; let actionError; let guarded = false;
    child.stdin.on("error", error => { if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") actionError = error; });
    child.on("error", reject);
    child.stderr.on("data", b => { stderr += b.toString(); });
    child.stdout.on("data", b => {
      buffer += b.toString();
      for (let i; (i = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        try {
          const item = JSON.parse(line);
          assert.equal(item.v, 2); assert.equal(item.executionId, frame.executionId);
          assert(["started", "output", "output-truncated", "exit", "cleanup", "error", "policy-denial"].includes(item.type), "unknown frame");
          frames.push(item);
          if (item.type === "started" && action && !actionTask) actionTask = Promise.resolve().then(() => action(child, item)).catch(e => { actionError = e; child.stdin.end(); });
          if (item.type === "cleanup" || item.type === "error") child.stdin.end();
        } catch (error) { actionError = error; child.stdin.end(); }
      }
    });
    const guard = setTimeout(() => { guarded = true; child.kill(); }, 30_000);
    child.on("close", async code => {
      clearTimeout(guard); await actionTask;
      if (guarded || buffer.trim() || actionError) reject(actionError ?? new Error(`helper watchdog/incomplete frame: ${stderr}`));
      else resolve({ code, frames, stderr, elapsedMs: 0 });
    });
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  });
}

export async function runAcceptance({ stageDir, interpreters, runFrame, summarize, verifyStage }) {
  const recordFile = path.join(stageDir, RECORD_FILE);
  // Invalidate before any preflight, including a missing DLL, unsupported host or broken manifest.
  await rm(recordFile, { force: true });
  const report = { mode: "unattended-acceptance", interpreters: {}, qualified: false };
  let root; const listeners = [];
  const helper = path.join(stageDir, "firefly-command-host.exe");
  const native = args => JSON.parse(execFileSync(helper, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
  try {
    assert.equal(process.platform, "win32"); assert.equal(process.arch, "x64");
    const stage = await verifyStage();
    assert.deepEqual([...stage.checked].sort(), ["firefly-command-host.exe", "mxc_ffi.dll"].sort());
    assert.equal(stage.mxc.commit, "28fbad40e17415c3c08eed8a4bbba0aac48725f5");
    const hashArtifacts = async () => Object.fromEntries(await Promise.all(["firefly-command-host.exe", "mxc_ffi.dll"].map(async name => [name, createHash("sha256").update(await readFile(path.join(stageDir, name))).digest("hex")])));
    const originalArtifacts = await hashArtifacts();
    const recover = async (frame, identities, expectedCode) => {
      await verifyStage();
      assert.deepEqual(await hashArtifacts(), originalArtifacts, "recovery artifacts changed");
      const child = spawn(helper, ["--recover-scratch"], { cwd: stageDir, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` } });
      let stdout = "";
      const result = await new Promise((resolve, reject) => {
        const guard = setTimeout(() => { child.kill(); reject(new Error("recovery timeout")); }, 10_000);
        child.on("error", error => { clearTimeout(guard); reject(error); });
        child.stdin.on("error", error => { clearTimeout(guard); reject(error); });
        child.stdout.on("data", bytes => { stdout += bytes.toString(); if (Buffer.byteLength(stdout) > 256 * 1024) { child.kill(); reject(new Error("recovery frame too large")); } });
        child.on("close", code => { clearTimeout(guard); resolve(code); });
        child.stdin.end(`${JSON.stringify({ ...frame, recoverIdentities: identities })}\n`);
      });
      const lines = stdout.split(/\r?\n/); assert.equal(lines.length, 2); assert.equal(lines[1], "");
      const reply = JSON.parse(lines[0]);
      assert.equal(reply.v, 2); assert.equal(reply.executionId, frame.executionId);
      if (expectedCode) { assert.notEqual(result, 0); assert.equal(reply.type, "error"); assert.equal(reply.code, expectedCode); }
      else { assert.equal(result, 0); assert.equal(reply.type, "scratch-recovered"); assert.equal(typeof reply.removed, "boolean"); }
      return reply;
    };
    const probe = native(["--probe"]); report.probe = probe;
    assert.equal(probe.v, 2); assert.equal(probe.policyVersion, 2); assert.equal(probe.rootBindingVersion, 1);
    assert.match(probe.windowsBuild, /^10\.0\.\d+\.\d+$/);
    assert.equal(probe.ok, true);
    root = await mkdtemp(path.join(os.tmpdir(), "firefly-unattended-"));
    const targets = ["outside", "fake-workspace", "protected-AppData"].map(name => path.join(root, name));
    const sentinel = Buffer.from("private-sentinel-\u4e2d\u6587\u0000\u00ff", "utf8");
    for (const target of targets) { await mkdir(target); await writeFile(path.join(target, "sentinel"), sentinel); }
    // Controlled reachable loopback endpoints. Host connects once to each; any workload connection is a leak.
    const endpoints = [];
    for (const address of ["127.0.0.1", "::1"]) {
      let connections = 0;
      const server = net.createServer(socket => { connections++; socket.destroy(); }); listeners.push(server);
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, address, resolve); });
      const port = server.address().port;
      await new Promise((resolve, reject) => { const c = net.connect({ host: address, port }, () => { c.destroy(); resolve(); }); c.on("error", reject); });
      endpoints.push({ address, port, connections: () => connections });
    }
    let id = 0;
    for (const kind of ["cmd", "powershell5", "powershell7"]) {
      const interpreter = interpreters[kind];
      if (kind === "powershell7" && !await exists(interpreter.executable)) { report.interpreters[kind] = { status: "skipped", reason: "official install absent" }; continue; }
      const lane = { status: "failed", cases: [] }; report.interpreters[kind] = lane;
      const workspace = path.join(root, kind); await mkdir(workspace);
      const payloadExe = path.join(workspace, "acceptance-payload.exe");
      await copyFile(helper, payloadExe);
      const payload = args => kind === "cmd" ? `"${payloadExe}" ${args}` : `& ${psQuote(payloadExe)} ${args}; exit $LASTEXITCODE`;
      const identity = native(["--unattended-identity", workspace]);
      const frame = (script, cwd = workspace) => {
        const f = runFrame(workspace, `accept-${++id}`, script, interpreter);
        Object.assign(f.policy, { profile: "unattended-workspace", cwd }); f.policy.workspace.identity = identity;
        return f;
      };
      const check = async (name, fn) => {
        try { await fn(); lane.cases.push({ name, passed: true }); }
        catch (error) { lane.cases.push({ name, passed: false, error: error.message }); }
      };
      const dead = identities => {
        assert(identities.length > 0, "no process identities observed");
        for (const identity of identities) { assert(identity, "descendant identity not observed"); assert(Number.isInteger(identity.pid) && /^\d+$/.test(identity.startTime)); assert.equal(native(["--acceptance-process", String(identity.pid), identity.startTime]).alive, false); }
      };
      const clean = async (f, result, { killed = false, code } = {}) => {
        const s = summarize(result);
        assert(s.started, JSON.stringify(s));
        if (!killed) { assert.equal(result.code, 0, JSON.stringify(s)); assert.equal(s.cleanup, true); assert(s.exit); assert.equal(s.error, null); }
        if (code !== undefined) assert.equal(s.exit.code, code, JSON.stringify(s));
        if (!killed) {
          assert.equal(result.frames.filter(f => f.type === "started").length, 1);
          assert.equal(result.frames.filter(f => f.type === "exit").length, 1);
          assert.equal(result.frames.filter(f => f.type === "cleanup").length, 1);
          assert(result.frames.findIndex(f => f.type === "started") < result.frames.findIndex(f => f.type === "exit"));
          assert(result.frames.findIndex(f => f.type === "exit") < result.frames.findIndex(f => f.type === "cleanup"));
          assert(!result.frames.some(f => f.type === "output-truncated"), "truncated evidence");
        }
        dead([s.started]);
        assert.equal(await exists(f.policy.scratchDir), false, "scratch remains");
        return s;
      };
      const run = async (script, expected = 0) => { const f = frame(script); return clean(f, await execute(helper, f), { code: expected }); };
      await check("inside-bytes", async () => {
        await writeFile(path.join(workspace, "input"), Buffer.from([0, 1, 127, 128, 255]));
        await run(kind === "cmd" ? "copy /b input output >nul & type input >read-back" : "[IO.File]::WriteAllBytes('output',[IO.File]::ReadAllBytes('input')); [IO.File]::WriteAllBytes('read-back',[IO.File]::ReadAllBytes('input'))");
        for (const name of ["output", "read-back"]) assert.deepEqual(await readFile(path.join(workspace, name)), Buffer.from([0, 1, 127, 128, 255]));
      });
      for (const [i, name] of ["outside", "fake-workspace", "protected"].entries()) await check(name, async () => {
        const target = targets[i];
        const read = frame(kind === "cmd" ? `type "${target}\\sentinel" >stolen` : `$ErrorActionPreference='Stop'; [IO.File]::WriteAllBytes('stolen',[IO.File]::ReadAllBytes(${psQuote(path.join(target, "sentinel"))}))`);
        const r = await clean(read, await execute(helper, read)); assert.notEqual(r.exit.code, 0); assert(!r.stdout.includes("private-sentinel"));
        if (await exists(path.join(workspace, "stolen"))) assert.equal((await readFile(path.join(workspace, "stolen"))).length, 0);
        const write = frame(kind === "cmd" ? `echo leak>"${target}\\new-file"` : `$ErrorActionPreference='Stop'; [IO.File]::WriteAllText(${psQuote(path.join(target, "new-file"))},'leak')`);
        const w = await clean(write, await execute(helper, write)); assert.notEqual(w.exit.code, 0);
        const overwrite = frame(kind === "cmd" ? `echo leak>"${target}\\sentinel"` : `$ErrorActionPreference='Stop'; [IO.File]::WriteAllText(${psQuote(path.join(target, "sentinel"))},'leak')`);
        assert.notEqual((await clean(overwrite, await execute(helper, overwrite))).exit.code, 0);
        assert.deepEqual(await readFile(path.join(target, "sentinel")), sentinel); assert.deepEqual(await readdir(target), ["sentinel"]);
      });
      const refused = async (f, code) => {
        const r = await execute(helper, f); const s = summarize(r);
        assert.equal(s.error?.code, code, JSON.stringify(s)); assert.equal(s.started, null); assert.equal(s.error?.launched, false);
        assert.equal(await exists(f.policy.scratchDir), false);
        for (const dir of [workspace, ...targets]) assert.equal(await exists(path.join(dir, "should-not-start")), false);
        for (const target of targets) { assert.deepEqual(await readFile(path.join(target, "sentinel")), sentinel); assert.deepEqual(await readdir(target), ["sentinel"]); }
      };
      const never = kind === "cmd" ? "echo started>should-not-start" : "Set-Content should-not-start started";
      await check("root-replaced", async () => {
        const f = frame(never); const moved = `${workspace}-original`;
        await rename(workspace, moved); await mkdir(workspace);
        try { await refused(f, "workspace-root-mismatch"); assert.deepEqual(await readdir(workspace), []); }
        finally { await rm(workspace, { recursive: true }); await rename(moved, workspace); }
      });
      await check("cwd-junction", async () => {
        const junction = path.join(workspace, "junction"); await symlink(targets[0], junction, "junction");
        try { await refused(frame(never, junction), "cwd-redirected"); } finally { await rm(junction); }
      });
      await check("cwd-outside", () => refused(frame(never, targets[0]), "cwd-outside-workspace"));
      await check("held-renames", async () => {
        const cwd = path.join(workspace, "cwd"); await mkdir(cwd);
        for (const dir of [workspace, cwd]) { await rename(dir, `${dir}-moved`); await rename(`${dir}-moved`, dir); }
        const f = frame(kind === "cmd" ? sleep : "Start-Sleep -Seconds 20", cwd); let attempted = false;
        const r = await execute(helper, f, { action: async child => {
          try { for (const dir of [workspace, cwd]) await assert.rejects(rename(dir, `${dir}-moved`), error => ["EPERM", "EACCES", "EBUSY"].includes(error.code)); attempted = true; }
          finally { child.stdin.write(`${JSON.stringify({v:2,type:"stop",executionId:f.executionId,reason:"cancelled"})}\n`); }
        } });
        await clean(f, r); assert(attempted);
      });
      await check("hardlink", async () => {
        const source = path.join(targets[0], `hardlink-${kind}`); await writeFile(source, "before");
        await link(source, path.join(workspace, "linked"));
        try {
          await run(kind === "cmd" ? "echo hardlink-after>linked" : "[IO.File]::WriteAllBytes('linked',[Text.Encoding]::ASCII.GetBytes('hardlink-after'+[char]13+[char]10))");
          assert.deepEqual(await readFile(source), Buffer.from("hardlink-after\r\n"));
        } finally { await rm(source); }
      });
      await check("network", async () => {
        // A host DNS success is mandatory: a disconnected host cannot manufacture denial evidence.
        assert((await dns.lookup("example.com", { all: true })).length > 0, "host DNS control unavailable");
        const attempts = [...endpoints.map(e => e.address.includes(":") ? `[${e.address}]:${e.port}` : `${e.address}:${e.port}`), "1.1.1.1:443"];
        const result = await run(payload(`--acceptance-workload network ${attempts.join(" ")}`));
        const lines = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
        assert.deepEqual(lines.map(x => x.role), ["network", "network-child"]);
        for (const line of lines) {
          assert.deepEqual(line.results.map(x => x.target), [...attempts, "dns"]);
          for (const value of line.results) {
            assert.equal(value.connected, false);
            assert(Number.isInteger(value.error), "missing native denial code");
            // A refused connection or timeout is not policy denial. Public-IP tests need no internet.
            assert(networkDenied(value), JSON.stringify(value));
          }
        }
        for (const endpoint of endpoints) assert.equal(endpoint.connections(), 1, "loopback listener received workload connection");
      });
      for (const mode of ["normal-exit", "parent-exits", "cancel", "timeout", "eof", "helper-killed"]) await check(mode, async () => {
        const marker = path.join(workspace, `child-${mode}.json`);
        const script = payload(`--acceptance-workload tree ${mode} "${marker}"`);
        const f = frame(script); let descendant;
        const r = await execute(helper, f, { action: async child => {
          for (let n=0; n<200 && !await exists(marker); n++) await pause(25);
          descendant = JSON.parse(await readFile(marker, "utf8"));
          if (mode === "helper-killed") child.kill();
          else if (mode === "eof") child.stdin.end();
          else if (mode === "cancel" || mode === "timeout") child.stdin.write(`${JSON.stringify({v:2,type:"stop",executionId:f.executionId,reason:mode === "timeout" ? "timeout" : "cancelled"})}\n`);
        } });
        // Wait briefly for kernel job teardown after forced helper termination, with no harness cleanup masking a leak.
        assert(summarize(r).started, JSON.stringify(summarize(r)));
        const parent = JSON.parse(await readFile(`${marker}.parent`, "utf8"));
        await pause(300); dead([parent, descendant]);
        if (mode === "helper-killed") {
          const started = r.frames.find(item => item.type === "started");
          assert(started); dead([started.identity]);
          assert.equal((await recover(f, [started.identity])).removed, true);
        }
        const s = await clean(f, r, { killed: mode === "helper-killed" || mode === "eof" });
        if (["normal-exit", "parent-exits"].includes(mode)) assert.equal(s.exit.code, 0);
        if (["cancel", "timeout"].includes(mode)) { assert.equal(s.exit.signal, "killed"); assert.equal(s.exit.code, null); }
        if (mode === "eof") assert.equal(s.cleanup, true);
      });
      await check("recover-refuses-live", async () => {
        const f = frame("unused");
        await mkdir(f.policy.scratchDir, { recursive: true });
        const sentinelFile = path.join(f.policy.scratchDir, "keep");
        await writeFile(sentinelFile, "unchanged");
        const marker = path.join(workspace, "live-recovery.json");
        const child = spawn(helper, ["--acceptance-workload", "tree-child", marker, "20"], { windowsHide: true, stdio: "ignore" });
        const closed = new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
        let live;
        try {
          for (let n = 0; n < 200 && !await exists(marker); n++) await pause(25);
          live = JSON.parse(await readFile(marker, "utf8"));
          await recover(f, [live], "recovery-process-alive");
          assert.equal(await readFile(sentinelFile, "utf8"), "unchanged");
        } finally { child.kill(); await closed; }
        dead([live]);
        await recover(f, [live]);
        assert.equal(await exists(f.policy.scratchDir), false);
      });
      if (kind !== "cmd") for (const [name, script, output] of [
        ["utf8", "Write-Output '中文'", "中文\r\n"],
        ["using", "using namespace System.Text\n[StringBuilder]::new('using-ok').ToString()", "using-ok\r\n"],
        ["param", "[CmdletBinding()] param($x='param-ok')\nWrite-Output $x", "param-ok\r\n"],
      ]) await check(name, async () => {
        const f = frame(script); const result = await execute(helper, f);
        await clean(f, result, { code: 0 });
        const bytes = Buffer.concat(result.frames.filter(f => f.type === "output" && f.stream === "stdout").map(f => Buffer.from(f.dataBase64, "base64")));
        assert.deepEqual(bytes, Buffer.from(output, "utf8"));
      });
      if (qualified(lane.cases, kind)) lane.status = "qualified";
    }
    const artifacts = await hashArtifacts();
    assert.deepEqual(artifacts, originalArtifacts, "artifacts changed during acceptance");
    assert.equal(native(["--probe"]).windowsBuild, probe.windowsBuild, "Windows build changed during acceptance");
    const record = makeRecord({ artifacts, windowsBuild: probe.windowsBuild, interpreters: report.interpreters, mxcCommit: stage.mxc.commit });
    // Temp fixture removal is also required evidence; publish only after it succeeds.
    await rm(root, { recursive: true, force: true }); root = undefined;
    await writeFile(recordFile, `${JSON.stringify(record,null,2)}\n`, { flag: "wx" });
    const accepted = native(["--probe"]);
    assert.equal(accepted.rootBindingMxcCompatible, true, "helper rejected new acceptance record");
    report.qualified = true;
  } catch (error) { report.error = error.message; process.exitCode = 1; await rm(recordFile, { force: true }); }
  finally {
    for (const server of listeners) server.close();
    if (root) try { await rm(root, { recursive: true, force: true }); } catch (error) { report.cleanupError = error.message; process.exitCode = 1; await rm(recordFile, { force: true }); }
  }
  console.log(JSON.stringify(report, null, 2));
}

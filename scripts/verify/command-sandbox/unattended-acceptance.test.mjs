import test from "node:test";
import assert from "node:assert/strict";
import { REQUIRED_CASES, qualified, makeRecord, runAcceptance, RECORD_FILE } from "./unattended-acceptance.mjs";
import { mkdtemp, writeFile, access, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cases = kind => [...REQUIRED_CASES, ...(kind === "cmd" ? [] : ["utf8", "using", "param"])].map(name => ({ name, passed: true }));
const input = () => ({
  artifacts: { "firefly-command-host.exe": "a".repeat(64), "mxc_ffi.dll": "b".repeat(64) },
  windowsBuild: "10.0.26100.1234", mxcCommit: "28fbad40e17415c3c08eed8a4bbba0aac48725f5",
  interpreters: { cmd: { status: "qualified", cases: cases("cmd") }, powershell5: { status: "qualified", cases: cases("powershell5") }, powershell7: { status: "skipped", reason: "official install absent" } },
});
test("complete matrix produces versioned qualification, skipped PS7 stays skipped", () => {
  const record = makeRecord(input());
  assert.equal(record.schema, 1); assert.equal(record.policyVersion, 2); assert.equal(record.rootBindingVersion, 1);
  assert.equal(record.interpreters.powershell7.status, "skipped"); assert(Number.isFinite(Date.parse(record.timestamp)));
});
for (const name of REQUIRED_CASES) test(`missing or failed ${name} cannot qualify`, () => {
  for (const missing of [true, false]) {
    const data = input();
    if (missing) data.interpreters.cmd.cases = data.interpreters.cmd.cases.filter(c => c.name !== name);
    else data.interpreters.cmd.cases.find(c => c.name === name).passed = false;
    assert.equal(qualified(data.interpreters.cmd.cases, "cmd"), false);
    assert.throws(() => makeRecord(data));
  }
});
for (const name of ["utf8", "using", "param"]) test(`PowerShell requires ${name}`, () => {
  const data = input(); data.interpreters.powershell5.cases = data.interpreters.powershell5.cases.filter(c => c.name !== name);
  assert.throws(() => makeRecord(data));
});
test("missing required interpreter, skipped PS5 and malformed binding evidence cannot qualify", () => {
  for (const mutate of [
    d => delete d.interpreters.cmd,
    d => { d.interpreters.powershell5.status = "skipped"; },
    d => { d.windowsBuild = "26100"; },
    d => { d.artifacts["mxc_ffi.dll"] = "bad"; },
    d => { d.mxcCommit = "other"; },
  ]) { const data = input(); mutate(data); assert.throws(() => makeRecord(data)); }
});

test("preflight failure deletes a stale acceptance and returns nonzero", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "unattended-record-test-"));
  const priorExit = process.exitCode;
  const log = console.log;
  let report;
  try {
    await writeFile(path.join(dir, RECORD_FILE), JSON.stringify(makeRecord(input())));
    console.log = text => { report = JSON.parse(text); };
    await runAcceptance({ stageDir: dir, verifyStage: async () => { throw new Error("missing evidence"); } });
    assert.equal(process.exitCode, 1); assert.equal(report.qualified, false);
    await assert.rejects(access(path.join(dir, RECORD_FILE)), { code: "ENOENT" });
  } finally {
    process.exitCode = priorExit; console.log = log;
    await rm(dir, { recursive: true, force: true });
  }
});


test("DNS accepts isolation errors after host control; TCP accepts only WSAEACCES", async () => {
  const { networkDenied } = await import("./unattended-acceptance.mjs");
  for (const target of ["dns", "127.0.0.1:80", "[::1]:80", "1.1.1.1:443"]) {
    for (const error of [10013, 11001, 11003, 10060, 10061, undefined]) {
      assert.equal(networkDenied({ target, connected: false, error }), target === "dns" ? [10013, 11001, 11003].includes(error) : error === 10013);
      assert.equal(networkDenied({ target, connected: true, error }), false);
    }
  }
});

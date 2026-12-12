import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { prepareDirectControlProcess } from "./direct-control-process";

function helper(code: string) {
  return spawn(process.execPath, ["-e", code], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

const fixture = `
const rl = require('node:readline').createInterface({input: process.stdin});
let first = true;
rl.on('line', line => {
  if (first) {
    first = false;
    const request = JSON.parse(line);
    if (request.hwnd !== '123' || request.key !== '2') process.exit(3);
    console.log('{"state":"ready"}');
  } else {
    if (line !== 'invoke') process.exit(4);
    console.log('{"state":"delivered"}');
    rl.close();
  }
});
`;

describe("supervised helper wire protocol", () => {
  it("requires ready, then emits invoke only once and waits for a terminal receipt", async () => {
    const proc = helper(fixture);
    const prepared = await prepareDirectControlProcess(proc, { hwnd: "123", key: "2" });
    expect(prepared).not.toBeNull();
    if (!prepared) return;
    try {
      await expect(prepared.invoke()).resolves.toEqual({ state: "delivered" });
      await expect(prepared.invoke()).resolves.toMatchObject({ state: "rejected-not-delivered" });
    } finally {
      await prepared.close();
    }
  });

  it("treats malformed receipts after invoke as unknown, never as safe to retry", async () => {
    const proc = helper(fixture.replace('{"state":"delivered"}', '{"state":"delivered","extra":"bad"}'));
    const prepared = await prepareDirectControlProcess(proc, { hwnd: "123", key: "2" });
    if (!prepared) throw new Error("helper was not prepared");
    try {
      await expect(prepared.invoke()).resolves.toEqual({ state: "unknown", reason: "protocol-error" });
    } finally {
      await prepared.close();
    }
  });

  it("stops before invocation on abort", async () => {
    const controller = new AbortController();
    const proc = helper(fixture);
    const prepared = await prepareDirectControlProcess(proc, { hwnd: "123", key: "2" }, { signal: controller.signal });
    if (!prepared) throw new Error("helper was not prepared");
    controller.abort();
    await expect(prepared.invoke()).resolves.toMatchObject({ state: "rejected-not-delivered" });
    await prepared.close();
  });
});

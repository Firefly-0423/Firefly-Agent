import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCuaComputerUseDriver, createCuaDriverForTesting } from "./cua-driver";
import type { ComputerUseDriver, DriverResult } from "./driver";
import { validateCatalog } from "./cua-protocol";
import mapping from "./cua-v0.73.1.json";
import { getMcpServerStates } from "../../agent/mcp/mcp-adapter";
import { toolRegistry } from "../../tooling/registry/tool-registry";

vi.mock("../../base/logging/logger", () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() }, LogTag: { MCP: "mcp" } }));

function confirmed<T>(result: DriverResult<T>): T {
  expect(result.state).toBe("confirmed");
  if (result.state !== "confirmed") throw Error("Expected confirmation");
  return result.value;
}
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; });
async function fixture(mode = "normal") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "firefly-cua-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, "wire.jsonl");
  const driver = createCuaDriverForTesting({ command: process.execPath,
    args: [path.join(__dirname, "fixtures/server.cjs"), mode, log] });
  cleanup.push(() => driver.close());
  const messages = async (): Promise<Record<string, any>[]> => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { driver, messages, log };
}
async function session(driver: ComputerUseDriver) {
  const windows = confirmed(await driver.listWindows());
  return confirmed(await driver.open({ windowRef: windows[0].windowRef }));
}

describe("private Cua stdio lifecycle and projection", () => {
  it("starts on demand, handshakes and discovers both pages without publishing MCP tools", async () => {
    const beforeServers = getMcpServerStates();
    const beforeTools = toolRegistry.getAllTools();
    const { driver, messages, log } = await fixture();
    expect(existsSync(log)).toBe(false);
    expect(confirmed(await driver.probe())).toEqual({ capabilities: ["listApplications", "listWindows", "observe"],
      limitations: ["safety-not-validated", "text-only"] });
    const target = await session(driver);
    await driver.observe(target);
    const wire = await messages();
    expect(wire.slice(0, 4).map(m => m.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(wire.filter(m => m.method === "tools/list").map(m => m.params)).toEqual([undefined, { cursor: "page-2" }]);
    expect(wire.filter(m => m.method === "tools/call").map(m => m.params)).toEqual([
      { name: "list_windows", arguments: {} },
      { name: "get_window_state", arguments: { pid: 42, window_id: 73, include_screenshot: false,
        include_accessibility_tree: true, tree_format: "elements", max_elements: 250, max_depth: 12 } },
    ]);
    expect(getMcpServerStates()).toEqual(beforeServers);
    expect(toolRegistry.getAllTools()).toEqual(beforeTools);
    expect(Object.keys(driver)).not.toContain("unknown_dangerous_tool");
    expect(await driver.close()).toMatchObject({ processExited: true, processTreeReaped: false });
  });

  it.each(["critical-schema", "wrong-version", "cursor-cycle"])("refuses %s during discovery, with no tool calls", async mode => {
    const { driver, messages } = await fixture(mode);
    expect(await driver.probe()).toEqual({ state: "unknown", reason: "protocol-error" });
    expect((await messages()).filter(m => m.method === "tools/call")).toEqual([]);
    expect(await driver.close()).toMatchObject({ processExited: true });
  });
  it("hides optional mismatches and ignores unknown tools in the maintained schema map", async () => {
    const tools = structuredClone(mapping.tools);
    tools.find(t => t.name === "click")!.inputSchema = { type: "object" } as never;
    tools.push({ name: "unknown_dangerous_tool", critical: false, inputSchema: { type: "object" } as never });
    expect(validateCatalog(tools)).toEqual(mapping.tools.filter(t => t.name !== "click").map(t => t.name));
    const { driver } = await fixture("optional-schema");
    expect(confirmed(await driver.probe()).capabilities).toEqual(["listApplications", "listWindows", "observe"]);
  });
  it.each(["title", "description"])("treats an added schema property named %s as a mismatch", field => {
    const tools = structuredClone(mapping.tools);
    (tools[0].inputSchema.properties as Record<string, unknown>)[field] = { type: "string" };
    expect(() => validateCatalog(tools)).toThrow("protocol-error");
  });
  it.each(["oversized", "mixed", "resource", "wrong-target", "crash", "tool-change"])("invalidates the session on %s and leaks no raw content", async mode => {
    const { driver } = await fixture(mode);
    const target = await session(driver);
    const result = await driver.observe(target);
    expect(result.state).toBe("unknown");
    expect(JSON.stringify(result)).not.toMatch(/image-secret|raw-secret|native-secret|file:\/\/\/secret/);
    expect(await driver.observe(target)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
    expect(await driver.close()).toMatchObject({ processExited: true });
  });
  it.each(["size-below", "size-at", "size-above"])("enforces the wire byte ceiling at %s", async mode => {
    const { driver } = await fixture(mode);
    const target = await session(driver);
    const result = await driver.observe(target);
    expect(result.state).toBe(mode === "size-above" ? "unknown" : "confirmed");
    expect(JSON.stringify(result)).not.toContain("padding");
  });
  it("removes vanished window references and revokes their active session", async () => {
    const { driver } = await fixture("removed-window");
    const windows = confirmed(await driver.listWindows());
    const target = confirmed(await driver.open({ windowRef: windows[0].windowRef }));
    expect(confirmed(await driver.listWindows())).toEqual([]);
    expect(await driver.observe(target)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
    expect(await driver.open({ windowRef: windows[0].windowRef })).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
  });
  it("drops password nodes and all values and native metadata", async () => {
    const { driver } = await fixture("password");
    const target = await session(driver);
    const observation = confirmed(await driver.observe(target));
    expect(observation.nodes).toHaveLength(1);
    expect(observation.nodes[0]).toMatchObject({ role: "Button", name: "OK" });
    expect(JSON.stringify(observation)).not.toMatch(/password-secret|s00000001|pid|window_id|element_token/);
  });
  it.each(["abort", "cancel", "emergencyStop"] as const)("%s revokes in-flight observation and ignores a delayed success", async method => {
    const { driver, messages } = await fixture("late");
    const target = await session(driver);
    const controller = new AbortController();
    const pending = driver.observe(target, controller.signal);
    await vi.waitFor(async () => expect((await messages()).filter(m => m.params?.name === "get_window_state")).toHaveLength(1));
    if (method === "abort") controller.abort();
    else await driver[method]();
    expect((await pending).state).toBe("unknown");
    expect(await driver.observe(target)).toEqual({ state: "rejected-not-delivered", reason: "stale-reference" });
    if (method !== "emergencyStop") {
      await vi.waitFor(async () => expect((await messages()).some(m => m.method === "notifications/cancelled")).toBe(true));
      await vi.waitFor(async () => expect((await messages()).some(m => m.event === "late-sent")).toBe(true));
    }
    expect(await driver.close()).toMatchObject({ processExited: true });
    const fresh = await session(driver);
    expect(fresh.generation).toBeGreaterThan(target.generation);
    expect(confirmed(await driver.observe(fresh)).nodes).toHaveLength(1);
  });
  it("cancels an unfinished handshake without publishing or leaving a usable session", async () => {
    const { driver, messages } = await fixture("handshake-stall");
    const pending = driver.probe();
    await vi.waitFor(async () => expect((await messages()).some(m => m.method === "initialize")).toBe(true));
    await driver.cancel();
    expect((await pending).state).toBe("unknown");
    expect(await driver.close()).toMatchObject({ processExited: true });
  });
  it("keeps all native input and screenshot calls disabled even with a current snapshot and permit", async () => {
    const { driver, messages } = await fixture();
    const target = await session(driver);
    const observation = confirmed(await driver.observe(target));
    const action = { ...target, snapshotId: observation.snapshotId, elementRef: observation.nodes[0].elementRef!,
      permit: { id: "arbitrary", generation: target.generation } };
    for (const result of [await driver.click(action), await driver.typeText({ ...action, text: "secret" }),
      await driver.pressKey({ ...action, key: "return" }), await driver.scroll({ ...action, direction: "down", amount: 1 })]) {
      expect(result).toEqual({ state: "rejected-not-delivered", reason: "safety-not-validated" });
    }
    expect(await driver.captureWindow(target)).toEqual({ state: "rejected-not-delivered", reason: "unsupported" });
    expect((await messages()).filter(m => m.method === "tools/call").map(m => m.params.name))
      .toEqual(["list_windows", "get_window_state"]);
  });
  it("retains failed cleanup ownership and refuses a replacement until process exit is verified", async () => {
    const { driver, messages } = await fixture();
    confirmed(await driver.probe());
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      expect(await driver.close()).toMatchObject({ processExited: false });
      expect(await driver.probe()).toEqual({ state: "unknown", reason: "unavailable" });
      expect((await messages()).filter(m => m.method === "initialize")).toHaveLength(1);
    } finally { kill.mockRestore(); }
    expect(await driver.close()).toMatchObject({ processExited: true });
    confirmed(await driver.probe());
  });
});

const resources = path.resolve(__dirname, "../../../../resources");
const binary = path.join(resources, "bin/cua-driver/cua-driver.exe");
const skipReason = process.platform !== "win32" ? "requires Windows x64" : process.arch !== "x64"
  ? "requires x64" : !existsSync(binary) ? "bundled cua-driver.exe absent; run prepare-cua-driver.mjs" : undefined;
describe("bundled Cua 0.73.1", () => {
  it.skipIf(!!skipReason)(`handshakes in private text mode and closes${skipReason ? ` (skip: ${skipReason})` : ""}`, async () => {
    const driver = createCuaComputerUseDriver({ resourcesDirectory: resources, manifestPath: path.resolve(__dirname, "../../../../vendor/cua-driver-manifest.json") });
    cleanup.push(() => driver.close());
    expect(confirmed(await driver.probe()).capabilities).toEqual(["listApplications", "listWindows", "observe"]);
    expect(await driver.close()).toMatchObject({ processExited: true, processTreeReaped: false });
  }, 20_000);
});

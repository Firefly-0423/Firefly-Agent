import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";

const host = vi.hoisted(() => ({
  level: "read-only" as AgentFileAccessLevel, executable: "",
  locate: vi.fn(), status: vi.fn(), install: vi.fn(), initialize: vi.fn(), reset: vi.fn(), wrap: vi.fn(),
}));
vi.mock("../../base/logging/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }, LogTag: { Runtime: "runtime" } }));
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => host.level }));
vi.mock("@anthropic-ai/sandbox-runtime", () => ({
  get VENDORED_SRT_WIN_EXE() { return host.executable; },
  resolveSrtWin: host.locate, checkWindowsSandboxStatusAsync: host.status, installWindowsSandboxAsync: host.install,
  SandboxManager: { initialize: host.initialize, reset: host.reset, wrapWithSandboxArgv: host.wrap },
}));

let sandbox: typeof import("./sandbox-exec");
let savedPlatform: PropertyDescriptor | undefined, savedSetting: string | undefined;
const roots: string[] = [];
const workspace = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenda-sandbox-")); roots.push(root); return root; };
const healthy = { user: { provisioned: true, sid: "S-1-5-21-84" }, wfp: { state: "active" } };
const wrapped = { argv: ["calendar-srt.exe", "--srt-win", "--", "cmd.exe", "/c", "echo calendar"], env: { FIREFLY_SANDBOX: "1" } };
beforeEach(async () => {
  savedPlatform = Object.getOwnPropertyDescriptor(process, "platform"); savedSetting = process.env.FIREFLY_SRT;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  delete process.env.FIREFLY_SRT;
  vi.resetModules(); vi.resetAllMocks();
  host.level = "read-only";
  host.executable = ["D:", "calendar-app", "app.asar", "vendor", "srt-win.exe"].join(path.sep);
  host.locate.mockImplementation(({ path: executable }: { path: string }) => ({ exe: executable, prependArgs: ["--srt-win"] }));
  host.status.mockResolvedValue(healthy); host.install.mockResolvedValue(healthy);
  host.initialize.mockResolvedValue(undefined); host.reset.mockResolvedValue(undefined); host.wrap.mockResolvedValue(wrapped);
  sandbox = await import("./sandbox-exec");
});
afterEach(() => {
  if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
  if (savedSetting === undefined) delete process.env.FIREFLY_SRT; else process.env.FIREFLY_SRT = savedSetting;
  roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("Windows sandbox session grants", () => {
  it.each(["read-only", "per-action"] as const)("%s grants the trusted workspace rather than cwd or an ancestor project", async (level) => {
    const outer = workspace();
    fs.writeFileSync(path.join(outer, "package.json"), "{}");
    const root = path.join(outer, "bound");
    const cwd = path.join(root, "sub");
    fs.mkdirSync(cwd, { recursive: true });
    await sandbox.initSandbox();
    expect(await sandbox.wrapWithSandbox("echo test", cwd, undefined, level, root)).toMatchObject({ ok: true });
    const filesystem = host.initialize.mock.calls[0][0].filesystem;
    if (level === "per-action") expect(filesystem.allowWrite).toEqual([root]);
    else expect(filesystem.allowWrite).toEqual([]);
    expect(host.wrap.mock.calls[0][4]).toBe(cwd);
  });

  it.each([
    ["read-only", { allowWrite: [], denyRead: [], denyWrite: [] }],
    ["per-action", { allowWrite: ["E:\\calendar-workspace"], denyRead: [], denyWrite: [] }],
    ["full", { allowWrite: [], denyRead: [], denyWrite: [], disabled: true }],
  ] as const)("resolves %s access without unrelated home or app grants", (level, expected) => {
    expect(sandbox.resolveSandboxSessionFilesystem(level, "E:\\calendar-workspace")).toEqual(expected);
  });

  it("keeps the trusted permission snapshot even when live settings have become full", async () => {
    const root = workspace(); await sandbox.initSandbox(); host.level = "full";
    expect(await sandbox.wrapWithSandbox("echo calendar", root, undefined, "read-only")).toMatchObject({ ok: true });
    expect(host.initialize).toHaveBeenCalledWith(expect.objectContaining({ filesystem: { allowWrite: [], denyRead: [], denyWrite: [] } }));
    expect(host.wrap).toHaveBeenCalledWith("echo calendar", undefined, { filesystem: { denyRead: [], denyWrite: [] } }, undefined, root, undefined);
  });
});

describe("Sandbox startup and explicit disable", () => {
  it.each(["linux", "0", "false"])("skips sandbox loading for disabled setting or platform %s", async (setting) => {
    if (setting === "linux") Object.defineProperty(process, "platform", { configurable: true, value: "linux" }); else process.env.FIREFLY_SRT = setting;
    await sandbox.initSandbox();
    expect(sandbox.isSandboxReady()).toEqual(false); expect(host.locate).not.toHaveBeenCalled();
    await expect(sandbox.wrapWithSandbox("echo calendar", workspace())).resolves.toMatchObject({ ok: false, reason: "disabled" });
  });

  it("keeps startup status failure distinct from disable and fails closed on wrapping", async () => {
    host.status.mockRejectedValue(Error("Calendar sandbox status unavailable"));
    await sandbox.initSandbox();
    expect(sandbox.isSandboxReady()).toEqual(true);
    await expect(sandbox.wrapWithSandbox("echo calendar", workspace())).resolves.toMatchObject({ ok: false, reason: "not_ready" });
  });

  it("does not install at startup, probes only once and unpacks the vendored executable path", async () => {
    host.status.mockResolvedValue({ user: { provisioned: false }, wfp: { state: "absent" } });
    await sandbox.initSandbox(); await sandbox.initSandbox();
    expect(host.install).not.toHaveBeenCalled(); expect(sandbox.isSandboxReady()).toEqual(true);
    expect(host.status).toHaveBeenCalledTimes(1);
    expect(host.locate).toHaveBeenCalledWith({ path: ["D:", "calendar-app", "app.asar.unpacked", "vendor", "srt-win.exe"].join(path.sep) });
  });
});

describe("Command wrapping and session reuse", () => {
  it.each(["read-only", "per-action"] as const)("initializes %s grants and passes only the per-call filesystem policy", async (level) => {
    host.level = level; await sandbox.initSandbox(); const root = workspace();
    const result = await sandbox.wrapWithSandbox("echo calendar", root);
    expect(result).toEqual({ ok: true, ...wrapped });
    expect(host.initialize).toHaveBeenCalledWith(expect.objectContaining({
      filesystem: { allowWrite: level === "read-only" ? [] : [root], denyRead: [], denyWrite: [] },
      windows: { srtWin: { path: expect.stringContaining("app.asar.unpacked") } },
    }));
    expect(host.wrap).toHaveBeenCalledWith("echo calendar", undefined, { filesystem: level === "per-action" ? { disabled: true } : { denyRead: [], denyWrite: [] } }, undefined, root, undefined);
    expect(sandbox.isSandboxReady()).toEqual(true);
  });

  it("bypasses sandbox work entirely for full access and forwards an explicitly selected shell otherwise", async () => {
    host.level = "full"; await sandbox.initSandbox();
    expect(await sandbox.wrapWithSandbox("echo calendar", workspace())).toEqual({ ok: false, reason: "disabled", detail: "full level" });
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    host.level = "read-only";
    const root = workspace(), bash = "D:\\Calendar Tools\\Git\\bin\\bash.exe";
    expect((await sandbox.wrapWithSandbox("ls -l", root, bash)).ok).toEqual(true);
    expect(host.wrap).toHaveBeenCalledWith("ls -l", bash, expect.anything(), undefined, root, undefined);
  });

  it("reuses the same workspace session and reinitializes on workspace or permission changes", async () => {
    await sandbox.initSandbox(); const first = workspace(), second = workspace();
    await sandbox.wrapWithSandbox("echo morning", first); await sandbox.wrapWithSandbox("echo evening", first);
    expect(host.initialize).toHaveBeenCalledTimes(1); expect(host.status).toHaveBeenCalledTimes(2); expect(host.wrap).toHaveBeenCalledTimes(2);
    await sandbox.wrapWithSandbox("echo next", second);
    expect(host.reset).toHaveBeenCalledTimes(1); expect(host.initialize).toHaveBeenCalledTimes(2);
    host.level = "per-action"; await sandbox.wrapWithSandbox("echo per-action", second);
    expect(host.reset).toHaveBeenCalledTimes(2); expect(host.initialize).toHaveBeenCalledTimes(3);
    expect(host.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ filesystem: { allowWrite: [second], denyRead: [], denyWrite: [] } }));
  });
});

describe("Fail-closed wrapping and retry budgets", () => {
  it("refuses commands before initialization and reports wrapping errors or an empty argv", async () => {
    const root = workspace();
    expect(await sandbox.wrapWithSandbox("echo calendar", root)).toMatchObject({ ok: false, reason: "not_ready" });
    expect(host.wrap).not.toHaveBeenCalled();
    await sandbox.initSandbox();
    host.wrap.mockRejectedValueOnce(Error("Calendar wrapping failed"));
    expect(await sandbox.wrapWithSandbox("echo calendar", root)).toEqual({ ok: false, reason: "wrap_failed", detail: "Calendar wrapping failed" });
    host.wrap.mockResolvedValueOnce({ argv: [], env: {} });
    expect(await sandbox.wrapWithSandbox("echo calendar", root)).toEqual({ ok: false, reason: "wrap_failed", detail: "empty argv" });
  });

  it("stops after three readiness failures and restores the budget for another workspace", async () => {
    await sandbox.initSandbox(); host.status.mockRejectedValue(Error("Calendar WFP query failed")); const root = workspace();
    for (let attempt = 0; attempt < 3; attempt++) expect(await sandbox.wrapWithSandbox("echo retry-" + attempt, root)).toMatchObject({ ok: false, reason: "not_ready" });
    expect(host.status).toHaveBeenCalledTimes(4);
    expect(await sandbox.wrapWithSandbox("echo exhausted", root)).toMatchObject({ ok: false, reason: "not_ready" });
    expect(host.status).toHaveBeenCalledTimes(4); expect(sandbox.isSandboxReady()).toEqual(true);
    host.status.mockResolvedValue(healthy);
    expect((await sandbox.wrapWithSandbox("echo recovered", workspace())).ok).toEqual(true);
    expect(host.status).toHaveBeenCalledTimes(5); expect(host.initialize).toHaveBeenCalledTimes(1);
  });

  it.each([1, 4])("waits for user-managed installation after %s requests without consuming the error budget", async (requests) => {
    host.status.mockResolvedValue({ user: { provisioned: false }, wfp: { state: "absent" } }); await sandbox.initSandbox();
    const root = workspace();
    for (let attempt = 0; attempt < requests; attempt++) {
      expect(await sandbox.wrapWithSandbox("echo install", root)).toMatchObject({ ok: false, reason: "not_ready", setupRequired: "not_provisioned" });
    }
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    // The next status reflects installation completed externally by the user.
    host.status.mockResolvedValue(healthy);
    expect((await sandbox.wrapWithSandbox("echo installed", root)).ok).toEqual(true);
    expect(host.install).not.toHaveBeenCalled(); expect(host.initialize).toHaveBeenCalledTimes(1);
  });

  it("asks for manual repair if the sandbox account exists but credentials are absent", async () => {
    await sandbox.initSandbox();
    host.status.mockResolvedValue({ user: { provisioned: true, credPresent: false, sid: "S-1-5-21-84" }, wfp: { state: "active" } });
    expect(await sandbox.wrapWithSandbox("echo repair", workspace())).toMatchObject({ ok: false, reason: "not_ready", setupRequired: "not_provisioned" });
    expect(host.install).not.toHaveBeenCalled(); expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
  });

  it.each([2, 4, undefined])("leaves setup marker %s mismatching the required release for manual resolution", async markerVersion => {
    await sandbox.initSandbox();
    host.status.mockResolvedValue({ user: { ...healthy.user, credPresent: true, setupVersion: 3, markerVersion }, wfp: healthy.wfp });
    const root = workspace();
    expect(await sandbox.wrapWithSandbox("echo migration", root)).toMatchObject({ ok: false, reason: "not_ready", setupRequired: "reinstall_required" });
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    host.status.mockResolvedValue({ user: { ...healthy.user, credPresent: true, setupVersion: 3, markerVersion: 3 }, wfp: healthy.wfp });
    expect((await sandbox.wrapWithSandbox("echo user migrated", root)).ok).toEqual(true);
    expect(host.install).not.toHaveBeenCalled();
  });

  it.each(["reinstall_required", "not_provisioned"] as const)("reports the vendor's typed %s if status changes during initialize, then permits a fresh attempt after manual setup", async (code) => {
    await sandbox.initSandbox();
    const root = workspace();
    for (let n = 0; n < 4; n++) {
      host.initialize.mockRejectedValueOnce(Object.assign(new Error("synthetic vendor failure"), { code }));
      expect(await sandbox.wrapWithSandbox("echo migration", root)).toMatchObject({ ok: false, reason: "not_ready", setupRequired: code });
    }
    expect(host.install).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    expect((await sandbox.wrapWithSandbox("echo user resolved", root)).ok).toEqual(true);
    expect(host.initialize).toHaveBeenCalledTimes(5);
  });

  it("returns not-ready to each workspace while waiting for user-managed installation", async () => {
    await sandbox.initSandbox();
    host.status.mockResolvedValue({ user: { provisioned: false }, wfp: { state: "active" } });
    const first = sandbox.wrapWithSandbox("echo one", workspace());
    const second = sandbox.wrapWithSandbox("echo two", workspace());
    expect(await Promise.all([first, second])).toEqual([
      expect.objectContaining({ ok: false, reason: "not_ready", setupRequired: "not_provisioned" }),
      expect.objectContaining({ ok: false, reason: "not_ready", setupRequired: "not_provisioned" }),
    ]);
    expect(host.install).not.toHaveBeenCalled();
    expect(host.initialize).not.toHaveBeenCalled();
    expect(host.wrap).not.toHaveBeenCalled();
  });
});

describe("Sandbox shutdown cleanup", () => {
  it("does nothing before readiness and releases an initialized session", async () => {
    await sandbox.resetSandbox(); expect(host.reset).not.toHaveBeenCalled();
    await sandbox.initSandbox(); await sandbox.wrapWithSandbox("echo calendar", workspace());
    await sandbox.resetSandbox(); expect(host.reset).toHaveBeenCalledTimes(1);
  });
  it("absorbs reset errors during shutdown and keeps subsequent wrapping usable", async () => {
    const next = workspace();
    await sandbox.initSandbox(); await sandbox.wrapWithSandbox("echo calendar", workspace());
    host.reset.mockRejectedValueOnce(Error("Calendar sandbox cleanup failed"));
    await expect(sandbox.resetSandbox()).resolves.toBeUndefined();
    expect(sandbox.isSandboxReady()).toBe(true);
    host.level = "per-action";
    expect(await sandbox.wrapWithSandbox("echo reinit", next)).toEqual({ ok: true, ...wrapped });
    expect(host.reset).toHaveBeenCalledTimes(2);
    expect(host.initialize).toHaveBeenCalledTimes(2);
    expect(host.initialize).toHaveBeenLastCalledWith(expect.objectContaining({
      filesystem: expect.objectContaining({ allowWrite: [next] }),
    }));
  });
});

// 回归基线：冻结旧版（SRT）按权限档位的文件系统映射，后续严格沙箱的改动不能悄悄改变它。
describe("Legacy permission-level contract baseline", () => {
  it.each([
    {
      level: "read-only" as const,
      session: (_root: string) => ({ allowWrite: [] as string[], denyRead: [], denyWrite: [] }),
      perExec: { filesystem: { denyRead: [], denyWrite: [] } },
    },
    {
      level: "per-action" as const,
      session: (root: string) => ({ allowWrite: [root], denyRead: [], denyWrite: [] }),
      perExec: { filesystem: { disabled: true } },
    },
  ])("$level maps to its session grants and per-call policy", async ({ level, session, perExec }) => {
    const root = workspace(); await sandbox.initSandbox();
    expect(await sandbox.wrapWithSandbox("echo baseline", root, undefined, level, root)).toEqual({ ok: true, ...wrapped });
    expect(host.initialize.mock.calls.map((call) => call[0].filesystem)).toEqual([session(root)]);
    expect(host.wrap.mock.calls).toEqual([["echo baseline", undefined, perExec, undefined, root, undefined]]);
  });

  it("full never touches the sandbox runtime and reports the direct lane", async () => {
    await sandbox.initSandbox();
    expect(sandbox.resolveSandboxSessionFilesystem("full", "E:\\root")).toEqual({ allowWrite: [], denyRead: [], denyWrite: [], disabled: true });
    expect(await sandbox.wrapWithSandbox("echo baseline", workspace(), undefined, "full")).toEqual({ ok: false, reason: "disabled", detail: "full level" });
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
  });

  it.each(["0", "false"])("FIREFLY_SRT=%s keeps wrapping disabled for every restricted level", async (setting) => {
    process.env.FIREFLY_SRT = setting; await sandbox.initSandbox();
    for (const level of ["read-only", "per-action"] as const) {
      expect(await sandbox.wrapWithSandbox("echo baseline", workspace(), undefined, level)).toMatchObject({ ok: false, reason: "disabled" });
    }
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
  });
});

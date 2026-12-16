import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { AgentFileAccessLevel } from "../../platform/permission/permission-policy";

const host = vi.hoisted(() => ({
  home: "", data: "", level: "read-only" as AgentFileAccessLevel, executable: "",
  locate: vi.fn(), status: vi.fn(), install: vi.fn(), initialize: vi.fn(), reset: vi.fn(), wrap: vi.fn(),
  deps: vi.fn(), depsAsync: vi.fn(),
}));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => host.home }));
vi.mock("../../base/storage/storage-context", () => ({ getStorageContext: () => ({ dataRoot: host.data, configRoot: host.data, sessionRoot: host.data }) }));
vi.mock("../../base/logging/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }, LogTag: { Runtime: "runtime" } }));
vi.mock("../../platform/permission/permission", () => ({ getCurrentLevel: () => host.level }));
vi.mock("@anthropic-ai/sandbox-runtime", () => ({
  get VENDORED_SRT_WIN_EXE() { return host.executable; },
  resolveSrtWin: host.locate, checkWindowsSandboxStatusAsync: host.status, installWindowsSandboxAsync: host.install,
  SandboxManager: {
    initialize: host.initialize, reset: host.reset, wrapWithSandboxArgv: host.wrap,
    checkDependencies: host.deps, checkDependenciesAsync: host.depsAsync,
  },
}));

let sandbox: typeof import("./sandbox-exec");
let savedPlatform: PropertyDescriptor | undefined, savedSetting: string | undefined;
const roots: string[] = [];
const workspace = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenda-sandbox-")); roots.push(root); return root; };
const healthy = { user: { provisioned: true, credPresent: true, sid: "S-1-5-21-84" }, wfp: { state: "installed" } };
const wrapped = { argv: ["calendar-srt.exe", "--srt-win", "exec", "--", "cmd.exe", "/c", "echo calendar"], env: { FIREFLY_SANDBOX: "1" } };
beforeEach(async () => {
  savedPlatform = Object.getOwnPropertyDescriptor(process, "platform"); savedSetting = process.env.FIREFLY_SRT;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  delete process.env.FIREFLY_SRT;
  vi.resetModules(); vi.resetAllMocks();
  host.home = workspace(); host.data = workspace(); host.level = "read-only";
  host.executable = ["D:", "calendar-app", "app.asar", "vendor", "srt-win.exe"].join(path.sep);
  wrapped.argv[0] = host.executable.replace("app.asar", "app.asar.unpacked");
  host.locate.mockImplementation(({ path: executable }: { path: string }) => ({ exe: executable, prependArgs: ["--srt-win"] }));
  host.status.mockResolvedValue(healthy); host.install.mockResolvedValue(healthy);
  host.initialize.mockResolvedValue(undefined); host.reset.mockResolvedValue(undefined); host.wrap.mockResolvedValue(wrapped);
  host.deps.mockReturnValue({ errors: [], warnings: [] }); host.depsAsync.mockResolvedValue({ errors: [], warnings: [] });
  sandbox = await import("./sandbox-exec");
});
afterEach(() => {
  sandbox.__setPersistentGrantOpsForTest(undefined);
  if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
  if (savedSetting === undefined) delete process.env.FIREFLY_SRT; else process.env.FIREFLY_SRT = savedSetting;
  roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

it.each(["read-only", "per-action"] as const)("locks %s to a trusted root and repeats deny-only rules per execution", async level => {
  const root = workspace(), sensitive = path.join(host.home, ".ssh");
  fs.mkdirSync(sensitive);
  await sandbox.initSandbox();
  const result = await sandbox.wrapWithSandbox("echo ok", root, undefined, level, root);
  expect(result.ok).toBe(true);
  const { filesystem } = host.initialize.mock.calls[0][0];
  expect(filesystem.allowWrite).toEqual(level === "read-only" ? [] : [root]);
  expect(filesystem.denyRead).toEqual(expect.arrayContaining([sensitive, host.data]));
  expect(filesystem.denyWrite).toEqual(expect.arrayContaining([sensitive, host.data]));
  expect(filesystem.disabled).toBeUndefined();
  expect(host.wrap.mock.calls[0][2]).toEqual({ filesystem: { allowWrite: filesystem.allowWrite, denyRead: filesystem.denyRead, denyWrite: filesystem.denyWrite } });
  expect(fs.existsSync(path.join(host.home, ".aws"))).toBe(false);
});

it("refuses a sensitive workspace, a workspace containing a protected root, and an absent binding", async () => {
  const sensitive = path.join(host.home, ".aws"); fs.mkdirSync(sensitive);
  await sandbox.initSandbox();
  for (const root of [undefined, sensitive, host.home]) {
    expect((await sandbox.wrapWithSandbox("echo denied", root ?? workspace(), undefined, "per-action", root)).ok).toBe(false);
  }
  expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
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


  it("keeps the trusted permission snapshot when live settings become full", async () => {
    const root = workspace(); await sandbox.initSandbox(); host.level = "full";
    const result = await sandbox.wrapWithSandbox("echo calendar", root, undefined, "read-only", root);
    expect(result).toMatchObject({ ok: true, ...wrapped });
    expect(host.initialize.mock.calls[0][0].filesystem).toEqual({
      allowRead: [root], allowWrite: [], denyRead: [host.data], denyWrite: [host.data, root],
    });
    expect(host.wrap).toHaveBeenCalledWith("echo calendar", undefined,
      { filesystem: { allowWrite: [], denyRead: [host.data], denyWrite: [host.data, root] } }, undefined, root, undefined);
  });

  it("never handles full access, and forwards the selected interpreter for restricted access", async () => {
    const root = workspace(); await sandbox.initSandbox();
    expect(await sandbox.wrapWithSandbox("echo calendar", root, undefined, "full", root))
      .toEqual({ ok: false, reason: "disabled", detail: "full level" });
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    const bash = "D:\\Calendar Tools\\Git\\bin\\bash.exe";
    expect((await sandbox.wrapWithSandbox("ls -l", root, bash, "read-only", root)).ok).toBe(true);
    expect(host.wrap).toHaveBeenCalledWith("ls -l", bash, expect.anything(), undefined, root, undefined);
  });
});

describe("Process-wide SRT ownership", () => {
  function launch(root: string, level: "read-only" | "per-action" = "read-only") {
    return sandbox.wrapWithSandbox("echo ok", root, undefined, level, root);
  }
  it("keeps the ACL owner through initialization, running and asynchronous reset", async () => {
    const first = workspace(), second = workspace();
    await sandbox.initSandbox();
    const pending = launch(first);
    expect(await launch(second)).toEqual({ ok: false, reason: "not_ready" });
    const owner = await pending;
    if (!owner.ok) throw Error("session missing");
    expect(await launch(first)).toEqual({ ok: false, reason: "not_ready" });
    expect(await launch(second, "per-action")).toEqual({ ok: false, reason: "not_ready" });
    expect(host.reset).not.toHaveBeenCalled();
    const resetting = Promise.withResolvers<void>();
    host.reset.mockReturnValueOnce(resetting.promise);
    const releasing = owner.release();
    expect(await launch(second)).toEqual({ ok: false, reason: "not_ready" });
    resetting.resolve(); await releasing; await owner.release();
    expect(host.reset).toHaveBeenCalledTimes(1);
    const next = await launch(second, "per-action");
    expect(next.ok).toBe(true);
    expect(host.initialize.mock.calls[1][0].filesystem).toEqual({
      allowRead: [], allowWrite: [second], denyRead: [host.data], denyWrite: [host.data],
    });
    await owner.release();
    expect(await launch(first)).toEqual({ ok: false, reason: "not_ready" });
    if (next.ok) await next.release();
    expect(host.reset).toHaveBeenCalledTimes(2);
  });
  it("recalculates newly existing protected roots even for the same workspace", async () => {
    const root = workspace(); await sandbox.initSandbox();
    const first = await launch(root);
    if (!first.ok) throw Error("session missing");
    await first.release();
    const extra = path.join(host.home, ".aws"); fs.mkdirSync(extra);
    await launch(root);
    expect(host.initialize.mock.calls[1][0].filesystem.denyRead).toContain(extra);
  });
  it("quarantines the manager after an unverified reset", async () => {
    const root = workspace(); await sandbox.initSandbox();
    const result = await launch(root);
    if (!result.ok) throw Error("session missing");
    host.reset.mockRejectedValueOnce(Error("reset failed"));
    await result.release();
    expect(sandbox.isSandboxReady()).toBe(false);
    expect(await launch(workspace())).toEqual({ ok: false, reason: "not_ready" });
    expect(host.initialize).toHaveBeenCalledTimes(1);
  });
  it.each([[], ["cmd.exe", "/c", "echo denied"], ["srt-win.exe", "not-exec"]])(
    "rejects an absent or untrusted wrapper before launch (%s)", async (...argv) => {
      await sandbox.initSandbox();
      host.wrap.mockResolvedValueOnce({ argv, env: {} });
      expect(await launch(workspace())).toEqual({ ok: false, reason: "wrap_failed" });
      expect(host.reset).toHaveBeenCalledOnce();
    },
  );
  it("refuses a missing/invalid or outside cwd without creating directories", async () => {
    const root = workspace(); await sandbox.initSandbox();
    for (const cwd of [workspace(), path.join(root, "absent"), path.join(root, "[literal]")]) {
      expect((await sandbox.wrapWithSandbox("echo refused", cwd, undefined, "per-action", root)).ok).toBe(false);
    }
    expect(host.initialize).not.toHaveBeenCalled(); expect(host.wrap).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("refuses before init and releases after initialization and wrap failures without disclosing details", async () => {
    const root = workspace();
    expect(await launch(root)).toEqual({ ok: false, reason: "not_ready" });
    await sandbox.initSandbox();
    host.initialize.mockRejectedValueOnce(Error("fixture-only"));
    expect(await launch(root)).toEqual({ ok: false, reason: "not_ready" });
    expect(host.wrap).not.toHaveBeenCalled();
    host.wrap.mockRejectedValueOnce(Error("fixture-only"));
    expect(await launch(root)).toEqual({ ok: false, reason: "wrap_failed" });
    expect(host.reset).toHaveBeenCalledTimes(2);
    expect((await launch(root)).ok).toBe(true);
  });
  it("stops after three readiness failures and restores the budget for another workspace", async () => {
    await sandbox.initSandbox(); host.status.mockRejectedValue(Error("WFP query failed")); const root = workspace();
    for (let attempt = 0; attempt < 4; attempt++) expect(await launch(root)).toEqual({ ok: false, reason: "not_ready" });
    expect(host.status).toHaveBeenCalledTimes(4);
    host.status.mockResolvedValue(healthy);
    expect((await launch(workspace())).ok).toBe(true);
    expect(host.status).toHaveBeenCalledTimes(5); expect(host.initialize).toHaveBeenCalledTimes(1);
  });
  it.each([{ provisioned: false }, { provisioned: true, credPresent: false }, { provisioned: true }])(
    "rejects a non-ready host without UAC/account repair: %j", async user => {
      host.status.mockResolvedValue({ user, wfp: { state: "absent" } }); await sandbox.initSandbox();
      expect(await launch(workspace())).toEqual({ ok: false, reason: "not_ready" });
      expect(host.install).not.toHaveBeenCalled(); expect(host.initialize).not.toHaveBeenCalled();
      expect(host.wrap).not.toHaveBeenCalled();
    },
  );
});

describe("Sandbox startup and explicit disable", () => {
  it.each(["darwin", "0", "false"])("skips sandbox loading for disabled setting or platform %s", async (setting) => {
    if (setting === "darwin") Object.defineProperty(process, "platform", { configurable: true, value: "darwin" }); else process.env.FIREFLY_SRT = setting;
    await sandbox.initSandbox();
    expect(sandbox.isSandboxReady()).toEqual(false); expect(host.locate).not.toHaveBeenCalled();
    await expect(sandbox.wrapWithSandbox("echo calendar", workspace())).resolves.toMatchObject({ ok: false, reason: "disabled" });
  });

  it("keeps startup status failure distinct from disable and fails closed on wrapping", async () => {
    host.status.mockRejectedValue(Error("Calendar sandbox status unavailable"));
    await sandbox.initSandbox();
    expect(sandbox.isSandboxReady()).toEqual(true);
    await expect(sandbox.wrapWithSandbox("echo calendar", host.data, undefined, "per-action", host.data)).resolves.toMatchObject({ ok: false, reason: "not_ready" });
  });

  it("does not install at startup, probes only once and unpacks the vendored executable path", async () => {
    host.status.mockResolvedValue({ user: { provisioned: false }, wfp: { state: "absent" } });
    await sandbox.initSandbox(); await sandbox.initSandbox();
    expect(host.install).not.toHaveBeenCalled(); expect(sandbox.isSandboxReady()).toEqual(true);
    expect(host.status).toHaveBeenCalledTimes(1);
    expect(host.locate).toHaveBeenCalledWith({ path: ["D:", "calendar-app", "app.asar.unpacked", "vendor", "srt-win.exe"].join(path.sep) });
  });
});

describe("Persistent write grant auto-revocation (0.0.83)", () => {
  it("normalizes Windows extended paths and forwards/backslashes", () => {
    expect(sandbox.normalizeWinGrantPath("\\\\?\\D:\\Work\\Project\\")).toBe("d:\\work\\project");
    expect(sandbox.normalizeWinGrantPath("d:/work/project")).toBe("d:\\work\\project");
    expect(sandbox.normalizeWinGrantPath("\\\\?\\UNC\\server\\share\\dir\\")).toBe("\\\\server\\share\\dir");
  });

  it("forgets only newly added write roots on normal exit and leaves existing roots untouched", async () => {
    const existing = workspace();
    const target = workspace();
    const activeRoots = new Set([existing]);
    const forget = vi.fn(async (_srtWin, root: string) => {
      activeRoots.delete(root);
      return { ok: true, status: "removed" };
    });
    const query = vi.fn(async () => ({
      supported: true as const,
      state: activeRoots.size > 0 ? ("present" as const) : ("none" as const),
      roots: [...activeRoots],
      pending: [],
    }));
    sandbox.__setPersistentGrantOpsForTest({ query, forget });
    host.initialize.mockImplementationOnce(async (cfg: { filesystem: { allowWrite: string[] } }) => {
      cfg.filesystem.allowWrite.forEach((r) => activeRoots.add(r));
    });

    await sandbox.initSandbox();
    const outcome = await sandbox.wrapWithSandbox("echo ok", target, undefined, "per-action", target);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw Error("expected ok");
    expect(activeRoots.has(target)).toBe(true);
    await outcome.release();

    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledWith(expect.anything(), target);
    expect(activeRoots.has(target)).toBe(false);
    expect(activeRoots.has(existing)).toBe(true);
    expect(sandbox.isSandboxReady()).toBe(true);
  });

  it("automatically forgets newly granted root when initialize fails mid-flight (e.g. wfp_verify_unparseable)", async () => {
    const existing = workspace();
    const target = workspace();
    const activeRoots = new Set([existing]);
    const forget = vi.fn(async (_srtWin, root: string) => {
      activeRoots.delete(root);
      return { ok: true, status: "removed" };
    });
    const query = vi.fn(async () => ({
      supported: true as const,
      state: "present" as const,
      roots: [...activeRoots],
      pending: [],
    }));
    sandbox.__setPersistentGrantOpsForTest({ query, forget });
    host.initialize.mockImplementationOnce(async (cfg: { filesystem: { allowWrite: string[] } }) => {
      cfg.filesystem.allowWrite.forEach((r) => activeRoots.add(r));
      throw Object.assign(new Error("WFP verify exited 1"), { code: "wfp_verify_unparseable" });
    });

    await sandbox.initSandbox();
    const outcome = await sandbox.wrapWithSandbox("echo fail", target, undefined, "per-action", target);
    expect(outcome).toEqual({ ok: false, reason: "not_ready", detail: "wfp_verify_unparseable" });
    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledWith(expect.anything(), target);
    expect(activeRoots.has(target)).toBe(false);
    expect(activeRoots.has(existing)).toBe(true);
    expect(sandbox.isSandboxReady()).toBe(true);
  });

  it("does not forget pre-existing write roots", async () => {
    const target = workspace();
    const forget = vi.fn(async () => ({ ok: true, status: "removed" }));
    const query = vi.fn(async () => ({
      supported: true as const,
      state: "present" as const,
      roots: [/^[A-Za-z]:/.test(target) ? `\\\\?\\${target}` : target],
      pending: [],
    }));
    sandbox.__setPersistentGrantOpsForTest({ query, forget });

    await sandbox.initSandbox();
    const outcome = await sandbox.wrapWithSandbox("echo ok", target, undefined, "per-action", target);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw Error("expected ok");
    await outcome.release();

    expect(forget).not.toHaveBeenCalled();
    expect(sandbox.isSandboxReady()).toBe(true);
  });

  it("quarantines sandbox when forget fails or root remains in pending/roots", async () => {
    const target = workspace();
    const forget = vi.fn(async () => ({ ok: true, status: "removed" }));
    let calls = 0;
    const query = vi.fn(async () => {
      calls++;
      return calls === 1
        ? { supported: true as const, state: "none" as const, roots: [], pending: [] }
        : { supported: true as const, state: "present" as const, roots: [], pending: [target] };
    });
    sandbox.__setPersistentGrantOpsForTest({ query, forget });

    await sandbox.initSandbox();
    const outcome = await sandbox.wrapWithSandbox("echo leak", target, undefined, "per-action", target);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw Error("expected ok");
    await outcome.release();

    expect(sandbox.isSandboxReady()).toBe(false);
    expect(await sandbox.wrapWithSandbox("echo blocked", target, undefined, "per-action", target)).toEqual({
      ok: false,
      reason: "not_ready",
    });
  });
});

describe("Linux bwrap sandbox support", () => {
  it("wraps commands via bwrap on linux and releases cleanly", async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    const root = workspace();
    host.wrap.mockResolvedValueOnce({ argv: ["/bin/bash", "-c", "bwrap --ro-bind / / echo ok"], env: { PATH: "/usr/bin" } });

    await sandbox.initSandbox();
    expect(sandbox.isSandboxReady()).toBe(true);
    const out = await sandbox.wrapWithSandbox("echo ok", root, "/bin/bash", "per-action", root);
    expect(out.ok).toBe(true);
    if (!out.ok) throw Error("expected linux wrap ok");
    expect(out.argv[2]).toContain("bwrap");
    await out.release();
    expect(host.reset).toHaveBeenCalledTimes(1);
  });

  it("fails closed on linux when dependencies are missing or wrapped argv lacks bwrap", async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    const root = workspace();
    await sandbox.initSandbox();

    host.depsAsync.mockResolvedValueOnce({ errors: ["ripgrep (rg) not found"], warnings: [] });
    expect(await sandbox.wrapWithSandbox("echo ok", root, "/bin/bash", "per-action", root)).toEqual({
      ok: false,
      reason: "not_ready",
      detail: "linux_deps_unavailable",
    });

    host.wrap.mockResolvedValueOnce({ argv: ["/bin/bash", "-c", "echo unisolated"], env: { PATH: "/usr/bin" } });
    expect(await sandbox.wrapWithSandbox("echo ok", root, "/bin/bash", "per-action", root)).toEqual({
      ok: false,
      reason: "wrap_failed",
    });
  });
});

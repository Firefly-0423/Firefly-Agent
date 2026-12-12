import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sameWindowIdentity } from "./lease-gate";
import { readForegroundTarget, readForegroundWindowEvidence } from "./observe-target";

const { run, resolve } = vi.hoisted(() => ({ run: vi.fn(), resolve: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: run }));
vi.mock("./takeover-listener", () => ({ resolveTakeoverListenerPath: resolve }));

const snapshot = {
  hwnd: "345", pid: 20, processStartTime: 1700000000000000, windowsSessionId: 1,
  executablePath: "C:\\Windows\\System32\\notepad.exe", windowsDirectory: "C:\\Windows",
  packageFamilyName: null,
};
function reply(value: unknown) {
  run.mockImplementation((_file, _args, _options, callback) => callback(null, JSON.stringify(value), ""));
}
describe("foreground target (Main only)", () => {
  beforeEach(() => {
    vi.stubGlobal("process", { ...process, platform: "win32", resourcesPath: "C:\\Firefly\\resources" });
    resolve.mockReturnValue("C:\\Firefly\\resources\\bin\\firefly-cua-takeover.exe");
    reply(snapshot);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

  it("rejects host/child replacement, process reuse, session change and missing child", () => {
    const calculatorChild = { hwnd: "380", pid: 24, windowsSessionId: 1, processStartTime: 1234 };
    const target = { ...calculatorChild, hwnd: "378", pid: 20, calculatorChild };
    expect(sameWindowIdentity(target, structuredClone(target))).toBeNull();
    expect(sameWindowIdentity(target, { ...target, calculatorChild: undefined })).toBe("window-mismatch");
    for (const [change, reason] of [
      [{ hwnd: "381" }, "window-mismatch"], [{ pid: 25 }, "pid-start-time-mismatch"],
      [{ processStartTime: 1235 }, "pid-start-time-mismatch"], [{ windowsSessionId: 2 }, "session-mismatch"],
    ] as const) {
      expect(sameWindowIdentity(target, { ...target, ...change })).toBe(reason);
      expect(sameWindowIdentity(target, { ...target, calculatorChild: { ...calculatorChild, ...change } })).toBe(reason);
    }
  });
  it("accepts a pinned Calculator child only under the exact system frame and rejects replacement", async () => {
    const calculatorChild = { hwnd: "380", pid: 24, windowsSessionId: 1, processStartTime: 1234 };
    const frame = { ...snapshot, executablePath: "C:\\Windows\\System32\\ApplicationFrameHost.exe",
      calculatorChild, calculatorImage: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsCalculator_11.2607.0.0_x64__8wekyb3d8bbwe\\CalculatorApp.exe" };
    reply(frame);
    const observed = await readForegroundTarget();
    expect(observed).toMatchObject({ hwnd: "345", pid: 20, calculatorChild, verifiedAppId: "calculator",
      verifiedApp: { executablePath: frame.calculatorImage, identityVerified: true } });
    for (const extra of [{ executablePath: "C:\\Temp\\ApplicationFrameHost.exe" }, { calculatorImage: "C:\\Temp\\CalculatorApp.exe" },
      { packageFamilyName: "other" }, { calculatorChild: null }, { calculatorChild: { ...calculatorChild, pid: 20 } },
      { calculatorChild: { ...calculatorChild, hwnd: "345" } }, { calculatorChild: { ...calculatorChild, windowsSessionId: 2 } },
      { calculatorChild: { ...calculatorChild, processStartTime: 0 } }]) {
      reply({ ...frame, ...extra });
      expect(await readForegroundTarget()).toBeNull();
    }
  });
  it("requests a fixed probe, not a title, input or target supplied by the caller", async () => {
    expect(await readForegroundTarget()).toMatchObject({
      hwnd: "345", pid: 20, verifiedAppId: "notepad", verifiedApp: { identityVerified: true },
    });
    expect(resolve).toHaveBeenCalledWith({ resourcesDirectory: "C:\\Firefly\\resources" });
    expect(run).toHaveBeenCalledWith(expect.any(String), ["--foreground-identity"],
      expect.objectContaining({ shell: false, windowsHide: true }), expect.any(Function));
  });
  it("accepts a verified calculator package", async () => {
    reply({ ...snapshot, executablePath: "D:\\Apps\\CalculatorApp.exe",
      packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe" });
    expect((await readForegroundTarget())?.verifiedAppId).toBe("calculator");
  });
  it.each([
    { hwnd: "0" }, { pid: -3 }, { processStartTime: Number.MAX_SAFE_INTEGER + 1 },
    { windowsSessionId: 0 }, { windowsDirectory: "D:\\Windows" },
    { executablePath: "C:\\Users\\Public\\notepad.exe" }, { executablePath: "C:\\Windows\\explorer.exe" },
    { packageFamilyName: "unknown" }, { packageFamilyName: undefined }, { title: "Notepad" },
    { packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe" },
  ])("rejects ambiguous or inconsistent evidence %o", async patch => {
    reply({ ...snapshot, ...patch });
    expect(await readForegroundTarget()).toBeNull();
  });
  it("returns OS window-state evidence, never sensitive-surface proof", async () => {
    reply({ ...snapshot, windowEvidence: "window-state-only-v1" });
    const evidence = await readForegroundWindowEvidence();
    expect(evidence).toEqual({
      kind: "window-state-only-v1",
      target: expect.objectContaining({ hwnd: "345", verifiedAppId: "notepad" }),
    });
    expect(evidence).not.toHaveProperty("surface");
    expect(run).toHaveBeenCalledWith(expect.any(String), ["--foreground-window-evidence"],
      expect.objectContaining({ shell: false, windowsHide: true }), expect.any(Function));
  });

  it.each([
    {}, { windowEvidence: "trusted-standard-surface" },
    { windowEvidence: "window-state-only-v1", screenshot: "synthetic" },
    { windowEvidence: "window-state-only-v1", executablePath: "C:\\Users\\Public\\notepad.exe" },
  ])("does not promote missing, untrusted, or over-broad state data %o", async patch => {
    reply({ ...snapshot, ...patch });
    expect(await readForegroundWindowEvidence()).toBeNull();
  });

  it("never falls back to development binaries", async () => {
    resolve.mockReturnValue(null);
    expect(await readForegroundTarget()).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it("discards a failed helper's partial output", async () => {
    run.mockImplementation((_file, _args, _options, callback) => callback(new Error(), JSON.stringify(snapshot), ""));
    expect(await readForegroundTarget()).toBeNull();
  });
});

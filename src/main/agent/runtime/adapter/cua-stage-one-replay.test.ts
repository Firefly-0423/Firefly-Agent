// Local acceptance fixture only. No native helpers, remote models, live HWNDs or real user profile.
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, unlinkSync, rmdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IPC } from "../../../../shared/ipc-channels";
import { registerPermissionIpc, setCurrentLevel } from "../../../platform/permission/permission";
import { ComputerUseLeaseGate } from "../../../platform/computer-use/lease-gate";
import type { DirectControlAction } from "../../../platform/computer-use/direct-control-action";
import type { VerifiedForegroundTarget } from "../../../platform/computer-use/observe-target";
import { createDirectControlAuthority } from "./create-direct-control-authority";

const shell = vi.hoisted(() => ({ handle: vi.fn(), send: vi.fn(), profile: "" }));
vi.mock("electron", () => ({ app: { getPath: () => shell.profile },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: shell.send } }] },
  ipcMain: { handle: shell.handle } }));
shell.profile = mkdtempSync(join(tmpdir(), "cua-stage-one-"));
registerPermissionIpc();
const answer = shell.handle.mock.calls.find(([channel]) => channel === IPC.PERMISSION_APPROVAL_RESOLVE)![1];
afterAll(() => {
  const path = join(shell.profile, "agent-permission.json");
  if (existsSync(path)) unlinkSync(path);
  rmdirSync(shell.profile);
});
beforeEach(() => { shell.send.mockClear(); setCurrentLevel("per-action"); });

function windowOf(appId: "notepad" | "calculator"): VerifiedForegroundTarget {
  const calc = appId === "calculator";
  return { hwnd: calc ? "12" : "13", pid: calc ? 33 : 44, processStartTime: 1700000000000000, windowsSessionId: 1,
    appId, verifiedAppId: appId, verifiedApp: { appId, identityVerified: true,
      packageFamilyName: calc ? "Microsoft.WindowsCalculator_8wekyb3d8bbwe" : "Microsoft.WindowsNotepad_8wekyb3d8bbwe" } };
}
const digit = (key: "1" | "add" | "2" | "equals"): DirectControlAction => ({ app: "calculator", kind: "press", key });
const text = { app: "notepad", kind: "type", text: "Firefly smoke" } as const;

function replay() {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
  const ctrl = new AbortController();
  const run = { conversationId: "synthetic", mode: "work" as const, runId: "one", runScope: {}, signal: ctrl.signal };
  let target = windowOf("calculator");
  let editor = "";
  const keys: string[] = [];
  const beforeInvoke = vi.fn(() => {});
  const close = vi.fn(async () => {});
  const delivered = vi.fn(async (action: DirectControlAction) => {
    if (action.kind === "press") keys.push(action.key);
    if (action.kind === "type") editor += action.text;
    return { state: "delivered" as const };
  });
  const authority = createDirectControlAuthority({
    gate, backend: { isAvailable: () => true, stopAll: async () => true, prepare: async action => {
      beforeInvoke();
      return { invoke: () => delivered(action), close };
    } },
    readTarget: async () => target, readTargetAfterApproval: async () => target,
    isInputReady: () => true, startSafety: async () => ({ stop: () => {}, isHealthy: () => true }),
  });
  const request = (action: DirectControlAction) => ({ ...run, action, callScope: {} });
  const cards = () => shell.send.mock.calls.filter(([name]) => name === IPC.PERMISSION_APPROVAL_REQUEST);
  async function step(action: DirectControlAction, decision?: boolean) {
    const call = request(action);
    const count = cards().length;
    const pending = authority.authorize(call, () => !ctrl.signal.aborted);
    if (decision !== undefined) {
      await vi.waitFor(() => expect(cards()).toHaveLength(count + 1), { timeout: 500, interval: 5 });
      const card = cards()[count][1];
      expect(card).toMatchObject({ toolId: "computer_use", risk: "input-control", runId: "one" });
      expect(JSON.stringify(card)).not.toContain(text.text);
      expect(answer({}, { id: card.id, allowed: decision })).toEqual({ ok: true });
    }
    if (!await pending) return "denied";
    return authority.execute(call);
  }
  return { keys, step, cards, delivered, close, beforeInvoke, editor: () => editor, ctrl,
    switchToEditor: () => { target = windowOf("notepad"); },
    emergency: () => { gate.revoke("emergency-stop"); ctrl.abort(); } };
}

it("accepts 1+2=3 as four named actions with one card, prompts anew for blank Notepad", async () => {
  const r = replay();
  try {
    expect(await r.step(digit("1"), true)).toBe("delivered");
    for (const k of ["add","2","equals"] as const) expect(await r.step(digit(k))).toBe("delivered");
    expect(r.keys).toEqual(["1", "add", "2", "equals"]);
    expect(r.cards()).toHaveLength(1);
    r.switchToEditor();
    expect(await r.step({ app: "notepad", kind: "focus-editor" }, true)).toBe("delivered");
    expect(r.editor()).toBe("");
    expect(await r.step(text)).toBe("delivered");
    expect(r.editor()).toBe("Firefly smoke");
    expect(r.cards()).toHaveLength(2);
  } finally { r.ctrl.abort(); }
});
it("refusal and read-only never deliver", async () => {
  const r = replay();
  expect(await r.step(digit("1"), false)).toBe("denied");
  setCurrentLevel("read-only");
  expect(await r.step(digit("1"))).toBe("denied");
  expect(r.cards()).toHaveLength(1);
  expect(r.delivered).not.toHaveBeenCalled();
});
it.each(["switch", "emergency"])("drops pending delivery on %s", async kind => {
  const r = replay();
  r.beforeInvoke.mockImplementationOnce(kind === "switch" ? r.switchToEditor : r.emergency);
  expect(await r.step(digit("1"), true)).not.toBe("delivered");
  expect(r.delivered).not.toHaveBeenCalled();
  expect(r.close).toHaveBeenCalledOnce();
  r.ctrl.abort();
});

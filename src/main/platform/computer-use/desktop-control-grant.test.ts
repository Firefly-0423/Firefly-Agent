import { describe, it, expect, vi, afterEach } from "vitest";
import { DesktopControlGrant } from "./desktop-control-grant";
const ttl = 86_400_000;
const now = 1_800_000_000_000;
function fixture() {
  vi.useFakeTimers({ now });
  let data: unknown;
  const create = () => new DesktopControlGrant(() => data, next => {data = JSON.parse(JSON.stringify(next));});
  return { create, get: () => data, replace: (value: unknown) => { data = value; } };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
describe("desktop authority", () => {
  it("keeps the original expiry on restart and withdraws live delivery at exactly 24 h", () => {
    const f = fixture(), ctl = f.create();
    expect(ctl.getGrant().mode).toBe("readonly");
    ctl.selectMode("background");
    const grant = ctl.grant("background",ctl.getGrant());
    expect(f.get()).toEqual({ selectedMode:"background", mode: "background", grantedAt: now, expiresAt: now + ttl });
    ctl.dispose();
    vi.advanceTimersByTime(1234);
    const recovered = f.create();
    expect(recovered.getGrant()).toEqual(grant);
    const signal = recovered.signal;
    vi.advanceTimersByTime(ttl - 1235);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(recovered.getGrant().mode).toBe("readonly");
    expect(f.create().getGrant().mode).toBe("readonly");
  });
  it("invalidates old proof even for same-millisecond renewals and refuses malformed or forged grants", () => {
    const f = fixture(), c = f.create();
    c.selectMode("foreground");
    const first = c.grant("foreground",c.getGrant()), signal = c.signal;
    expect(c.accepts({ ...first }, "foreground")).toBe(false);
    c.revoke();
    c.grant("foreground",c.getGrant());
    expect(c.accepts(first,"foreground")).toBe(false);
    expect(signal.aborted).toBe(true);
    c.selectMode("background");
    const next = c.grant("background",c.getGrant());
    expect(c.accepts(next,"foreground")).toBe(false);
    expect(c.accepts(next,"background")).toBe(true);
    c.revoke();
    expect(c.accepts(next,"background")).toBe(false);
    for (const bad of [true, {}, { ...next, expiresAt: now + ttl + 1 }, { ...next, grantedAt: now + 1, expiresAt: now + ttl + 1 }, { ...next, mode: "full" }]) {
      f.replace(bad); expect(f.create().getGrant().mode).toBe("readonly");
    }
  });
  it("checks expiry before use even if suspend delayed the timer or storage fails", () => {
    const f = fixture(), c = f.create();
    c.selectMode("background");
    const first = c.grant("background",c.getGrant()), signal = c.signal;
    vi.setSystemTime(now + ttl);
    expect(c.accepts(first,"background")).toBe(false);
    expect(signal.aborted).toBe(true);
    const failed = new DesktopControlGrant(() => ({ selectedMode:"foreground" }), () => { throw Error("disk"); });
    expect(() => failed.grant("foreground",failed.getGrant())).toThrow("disk");
    expect(failed.getGrant().mode).toBe("readonly");
  });
});

it("revokes immediately, reports a disk failure and retries without renewing across restart", () => {
  vi.useFakeTimers({ now });
  let stored: unknown;
  let failing = false;
  const owner = new DesktopControlGrant(() => stored, value => { if (failing) throw Error(); stored = value; });
  owner.selectMode("background");
  const old = owner.grant("background",owner.getGrant());
  failing = true;
  expect(() => owner.revoke()).toThrow("DESKTOP_CONTROL_REVOKE_NOT_PERSISTED");
  expect(owner.accepts(old, "background")).toBe(false);
  failing = false;
  vi.advanceTimersByTime(1000);
  expect(new DesktopControlGrant(() => stored, vi.fn()).getGrant().mode).toBe("readonly");
});

it("keeps mode selection independent of consent; the same preference never renews or revokes consent",()=>{
  const f=fixture(),ctl=f.create();
  ctl.selectMode("foreground");
  expect(ctl.selectedMode).toBe("foreground");
  expect(ctl.getGrant().mode).toBe("readonly");
  expect(ctl.status()).toEqual({mode:"foreground",grantStatus:"pending",grantedAt:0,expiresAt:0});
  const loaded=f.create();
  const granted=loaded.grant("foreground",loaded.getGrant());
  vi.advanceTimersByTime(60000);
  loaded.selectMode("foreground");
  expect(loaded.getGrant()).toBe(granted);
  expect(loaded.status()).toEqual({mode:"foreground",grantStatus:"active",grantedAt:now,expiresAt:now+ttl});
  loaded.revoke();
  expect(f.create().status()).toEqual({mode:"foreground",grantStatus:"pending",grantedAt:0,expiresAt:0});
});
it("invalidates a stale approval even after mode ABA, expiry and explicit revoke",()=>{
  const f=fixture(),ctl=f.create();
  ctl.selectMode("background");
  const stale=ctl.getGrant();
  ctl.selectMode("foreground"); ctl.selectMode("background");
  expect(()=>ctl.grant("background",stale)).toThrow("STALE_DESKTOP_GRANT");
  const pending=ctl.getGrant();
  ctl.revoke();
  expect(()=>ctl.grant("background",pending)).toThrow("STALE_DESKTOP_GRANT");
  expect(()=>ctl.grant("foreground",ctl.getGrant())).toThrow("STALE_DESKTOP_GRANT");
  ctl.grant("background",ctl.getGrant());
  const signal=ctl.signal;
  vi.advanceTimersByTime(ttl);
  expect(signal.aborted).toBe(true);
  expect(f.create().status()).toMatchObject({mode:"background",grantStatus:"pending"});
  ctl.selectMode("readonly");
  expect(f.create().status()).toMatchObject({mode:"readonly",grantStatus:"readonly"});
});
it("does not upgrade a window-only grant to full-display capture without new consent", () => {
  const f = fixture();
  f.replace({ selectedMode: "foreground", mode: "foreground", grantedAt: now, expiresAt: now + ttl });
  const ctl = f.create();
  expect(ctl.status()).toEqual({ mode:"foreground", grantStatus:"pending", grantedAt:0, expiresAt:0 });
  const grant = ctl.grant("foreground", ctl.getGrant());
  expect(f.create().getGrant()).toEqual(grant);
  expect(grant).toMatchObject({ mode: "foreground", surface: "display" });
});

it("migrates a legacy live grant but never revives a mismatched one",()=>{
  const f=fixture();
  const old={mode:"background",grantedAt:now,expiresAt:now+ttl};
  f.replace(old);
  expect(f.create().status()).toMatchObject({mode:"background",grantStatus:"active"});
  f.replace({...old,selectedMode:"foreground"});
  expect(f.create().status()).toMatchObject({mode:"foreground",grantStatus:"pending"});
  f.replace({...old,selectedMode:null});
  expect(f.create().status()).toMatchObject({mode:"readonly",grantStatus:"readonly"});
});

it("defaults a new Firefly preference to foreground without persisting or authorizing anything", () => {
  const f = fixture();
  const ctl = f.create();
  expect(ctl.status()).toEqual({ mode: "foreground", grantStatus: "pending", grantedAt: 0, expiresAt: 0 });
  expect(ctl.getGrant().mode).toBe("readonly");
  expect(f.get()).toBeUndefined();
  f.replace({ selectedMode: "readonly", mode: "readonly", grantedAt: 0, expiresAt: 0 });
  expect(f.create().status()).toEqual({ mode: "readonly", grantStatus: "readonly", grantedAt: 0, expiresAt: 0 });
});

it("keeps a confirmed in-memory task grant separate from Firefly and rejects stale, ended or copied proof", () => {
  const f = fixture(), ctl = f.create();
  const foreground = ctl.grant("foreground", ctl.getGrant());
  const persisted = f.get();
  const task = new AbortController();
  const scoped = ctl.grantBackgroundTask(ctl.signal, task.signal)!;
  expect(ctl.selectedMode).toBe("foreground");
  expect(ctl.getGrant()).toBe(foreground);
  expect(ctl.accepts(scoped, "background")).toBe(true);
  expect(ctl.accepts(scoped, "foreground")).toBe(false);
  expect(ctl.accepts({ ...scoped }, "background")).toBe(false);
  expect(f.get()).toBe(persisted);
  expect(f.create().accepts(scoped, "background")).toBe(false);
  task.abort();
  expect(ctl.accepts(scoped, "background")).toBe(false);
  const live = new AbortController().signal;
  const second = ctl.grantBackgroundTask(ctl.signal, live)!;
  ctl.releaseBackgroundTask(second);
  expect(ctl.accepts(second, "background")).toBe(false);
  const pending = ctl.signal;
  const third = ctl.grantBackgroundTask(pending, live)!;
  ctl.revoke();
  expect(ctl.accepts(third, "background")).toBe(false);
  expect(ctl.grantBackgroundTask(pending, live)).toBeNull();
  ctl.selectMode("readonly");
  expect(ctl.grantBackgroundTask(ctl.signal, live)).toBeNull();
});

it("expires task-only background proof without changing the ordinary preference", () => {
  const f = fixture(), ctl = f.create();
  const scoped = ctl.grantBackgroundTask(ctl.signal, new AbortController().signal)!;
  vi.setSystemTime(now + 180_000);
  expect(ctl.accepts(scoped, "background")).toBe(false);
  expect(ctl.status()).toEqual({ mode: "foreground", grantStatus: "pending", grantedAt: 0, expiresAt: 0 });
  expect(f.get()).toBeUndefined();
});

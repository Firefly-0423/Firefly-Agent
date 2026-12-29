import { describe, expect, it, vi } from "vitest";
import { createBrowserTaskEntry } from "./browser-task-entry";

function fixture() {
  const run = new AbortController(), foreground = new AbortController();
  const notify = vi.fn(), consent = vi.fn(async () => true);
  const slot = createBrowserTaskEntry(notify);
  const ask = () => slot.request({ sessionId: "s", runId: "r", origin: "https://example.com", signals: [run.signal, foreground.signal] });
  return { run, foreground, notify, consent, slot, ask };
}
describe("shared foreground browser task entry", () => {
  it("presents a request without reading or opening a site, then resumes only after exact tab consent", async () => {
    const f = fixture(), answer = f.ask();
    const state = f.slot.present("tabA", "page/2");
    expect(state).toMatchObject({sessionId:"s", runId:"r", origin:"https://example.com", tabId:"tabA"});
    expect(f.consent).not.toHaveBeenCalled();
    expect(await f.slot.respond("other", "tabA", "page/2", true, f.consent)).toBe(false);
    expect(f.consent).not.toHaveBeenCalled();
    expect(await f.slot.respond(state!.id, "tabA", "page/2", true, f.consent)).toBe(true);
    expect(await answer).toBe("tabA");
    expect(f.consent).toHaveBeenCalledTimes(1);
    expect(await f.slot.respond(state!.id,"tabA","page/2",true,f.consent)).toBe(false);
    expect(f.slot.present("tabA","page/2")).toBeNull();
  });
  it.each(["deny","switch-tab","change-page","cancel","lose-foreground","timeout"] as const)("does not turn %s into consent", async reason => {
    vi.useFakeTimers();
    try {
      const f = fixture(), answer = f.ask();
      const s = f.slot.present("tabA","page/2")!;
      if(reason==="cancel") f.run.abort();
      if(reason==="lose-foreground") f.foreground.abort();
      if(reason==="timeout") await vi.advanceTimersByTimeAsync(120_001);
      if(reason==="switch-tab") f.slot.present("tabB","page/2");
      if(reason==="change-page") f.slot.present("tabA","page/3");
      if(reason==="deny") await f.slot.respond(s.id,"tabA","page/2",false,f.consent);
      expect(await answer).toBeNull();
      expect(await f.slot.respond(s.id,"tabA","page/2",true,f.consent)).toBe(false);
      expect(f.consent).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
  it("another conversation ending does not dismiss the active page request", async () => {
    const f = fixture(), pending = f.ask();
    f.slot.cancel("another-chat");
    f.slot.cancel("s", "different-run");
    const entry = f.slot.present("tabA", "same-page");
    expect(entry).not.toBeNull();
    f.slot.cancel("s");
    expect(await pending).toBeNull();
  });
  it("a second caller can't replace a pending decision or reuse it", async () => {
    const f=fixture(), first=f.ask();
    expect(await f.ask()).toBeNull();
    f.slot.cancel();
    expect(await first).toBeNull();
  });
});
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { browserDomScript } from "./browser-dom-script";

describe("an action's optional visual receipt", () => {
  function fixture() {
    const dom = new JSDOM('<button id="b">Apply</button><input type="search" aria-label="Search">', { url: "https://example.com/", runScripts: "dangerously" });
    const win = dom.window, doc = win.document;
    const button = doc.querySelector("button")!, field = doc.querySelector("input")!;
    const rect = { x: 30, y: 50, left: 30, top: 50, right: 90, bottom: 90, width: 60, height: 40, toJSON: () => ({}) };
    button.getBoundingClientRect = () => rect; field.getBoundingClientRect = () => rect;
    doc.elementFromPoint = () => button;
    let count = 0; button.addEventListener("click", () => count++);
    const run = (input: Parameters<typeof browserDomScript>[0], visual = false) => win.eval(browserDomScript(input, visual));
    const observed = run({ kind: "observe", url: win.location.href, snapshotId: "snapshot" });
    const click = (captureVisual = true) => run({ kind: "click", url: win.location.href, snapshotId: "snapshot", ref: observed.elements[0].ref }, captureVisual);
    const type = (text: string) => run({ kind: "type", url: win.location.href, snapshotId: "snapshot", ref: observed.elements[1].ref, text }, true);
    return { dom, win, doc, button, field, rect, observed, click, type, count: () => count };
  }
  it("returns only geometry of the authorized target after actual click, never page text or target attributes", () => {
    const f = fixture();
    try {
      expect(f.observed).not.toHaveProperty("visualTarget");
      expect(f.click(false)).toEqual({ ok: true });
      expect(f.click()).toEqual({ ok: true, visualTarget: {x:30,y:50,width:60,height:40,viewportWidth:f.win.innerWidth,viewportHeight:f.win.innerHeight} });
      expect(f.count()).toBe(2);
      f.doc.elementFromPoint = () => f.field;
      expect(f.type("secret fixture value")).toMatchObject({ ok:true, visualTarget:{ x:30,y:50,width:60,height:40 } });
      expect(f.field.value).toBe("secret fixture value");
      expect(JSON.stringify(f.type("second fixture value"))).not.toContain("second fixture");
    } finally { f.win.close(); }
  });
  it("omits the marker for occlusion and does not change the existing action authority or replay", () => {
    const f = fixture();
    try {
      f.doc.elementFromPoint = () => f.field;
      expect(f.click()).toEqual({ ok:true }); expect(f.count()).toBe(1);
      f.button.getBoundingClientRect = () => ({...f.rect, x:-200, left:-200, right:-140});
      expect(f.click()).toEqual({ ok:true }); expect(f.count()).toBe(2);
      f.button.disabled = true;
      expect(f.click()).toEqual({ ok:false }); expect(f.count()).toBe(2);
    } finally { f.win.close(); }
  });
});

import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { browserDomScript, browserOrdinaryLinkScript } from "./browser-dom-script";
import { validatePublicBrowserUrl } from "./browser-service";
function page() {
  const dom = new JSDOM('<title>Public fixture</title><main><h1>Example</h1><a href="/next">Next page</a><button type="button" id="count">Count</button><input type="search" aria-label="Search"><input type="password" value="secret"><input name="token" value="secret"><a href="/login">Sign in</a></main>', { url: "https://example.com/", runScripts: "dangerously", pretendToBeVisual: true });
  let clicks = 0; dom.window.document.querySelector('#count')!.addEventListener('click', () => clicks++);
  const run = (input: any) => dom.window.eval(browserDomScript(input));
  return { dom, run, clicks: () => clicks };
}
describe("fixed isolated-world DOM operations", () => {
  it("observes bounded real DOM and click/type use only refs from that exact snapshot", () => {
    const f = page(), snapshot = f.run({ kind: "observe", snapshotId: "one", url: "https://example.com/" });
    expect(snapshot).toMatchObject({ snapshotId: "one", title: "Public fixture", url: "https://example.com/" });
    expect(snapshot.text).toContain("Example");
    expect(JSON.stringify(snapshot)).not.toContain("secret");
    const button = snapshot.elements.find((e: any) => e.name === "Count"), input = snapshot.elements.find((e: any) => e.name === "Search");
    expect(f.run({ kind: "click", snapshotId: "one", ref: button.ref, url: snapshot.url })).toEqual({ ok: true }); expect(f.clicks()).toBe(1);
    expect(f.run({ kind: "type", snapshotId: "one", ref: input.ref, text: 'hello ");window.evil=true;//', url: snapshot.url })).toEqual({ ok: true });
    expect((f.dom.window.document.querySelector('input[type=search]') as HTMLInputElement).value).toBe('hello ");window.evil=true;//');
    expect((f.dom.window as any).evil).toBeUndefined(); f.dom.window.close();
  });
  it("rejects old document/snapshot refs, credential fields and authentication links", () => {
    const f = page(), old = f.run({ kind: "observe", snapshotId: "one", url: "https://example.com/" });
    expect(old.elements.some((e: any) => e.name === "Sign in")).toBe(false);
    expect(old.elements.filter((e: any) => e.tag === "input")).toHaveLength(1);
    const button = old.elements.find((e: any) => e.name === "Count");
    f.run({ kind: "observe", snapshotId: "two", url: old.url });
    expect(f.run({ kind: "click", snapshotId: "one", ref: button.ref, url: old.url })).toEqual({ ok: false });
    expect(f.run({ kind: "click", snapshotId: "two", ref: "unknown", url: old.url })).toEqual({ ok: false });
    expect(f.run({ kind: "click", snapshotId: "two", ref: button.ref, url: "https://github.com/" })).toEqual({ ok: false });
    expect(f.clicks()).toBe(0); f.dom.window.close();
  });
  it("revalidates element mutations before a side effect and never submits forms or downloads", () => {
    const f = page(), snapshot = f.run({ kind: "observe", snapshotId: "one", url: "https://example.com/" });
    const input = snapshot.elements.find((e: any) => e.name === "Search");
    f.dom.window.document.querySelector('input[type=search]')!.setAttribute("type", "password");
    expect(f.run({ kind: "type", snapshotId: "one", ref: input.ref, text: "secret", url: snapshot.url })).toEqual({ ok: false });
    const link = snapshot.elements.find((e: any) => e.name === "Next page");
    f.dom.window.document.querySelector('a')!.setAttribute("href", "https://evil.example/");
    expect(f.run({ kind: "click", snapshotId: "one", ref: link.ref, url: snapshot.url, hosts: ["example.com"] })).toEqual({ ok: false });
    f.dom.window.close();
  });
});

it("excludes login controls, disabled form submissions and fields hidden by ancestors", () => {
  const f = page();
  f.dom.window.document.body.insertAdjacentHTML("beforeend", '<button type="button">Sign in</button><form><button>Submit</button></form><div style="display:none"><input aria-label="Hidden" value="hidden secret"></div><a href="/download" download>Download</a>');
  const snapshot = f.run({ kind: "observe", snapshotId: "one", url: "https://example.com/" });
  expect(snapshot.elements.some((e: any) => ["Sign in", "Submit", "Hidden", "Download"].includes(e.name))).toBe(false);
  expect(JSON.stringify(snapshot.elements)).not.toContain("hidden secret"); f.dom.window.close();
});

it("excludes payment, identity and sign-up controls from observation and from typing or clicking", () => {
  const f = page();
  f.dom.window.document.body.insertAdjacentHTML("beforeend",
    '<input name="cc-number" aria-label="Number"><input aria-label="CVV"><input placeholder="IBAN"><input autocomplete="cc-exp">'
    + '<a href="/join">Join now</a><a href="/login.php">Member area</a><button type="button">Buy now</button><button type="button">Pay</button><button type="button">Place order</button>'
    + '<form id="card"><input type="search" aria-label="Notes"><input autocomplete="cc-number"></form>');
  const snapshot = f.run({ kind: "observe", snapshotId: "one", url: "https://example.com/" });
  const names = snapshot.elements.map((e: any) => e.name);
  for (const blocked of ["Number", "CVV", "IBAN", "Join now", "Member area", "Buy now", "Pay", "Place order", "Notes"]) expect(names).not.toContain(blocked);
  expect(names).toContain("Count");
  f.dom.window.close();
});

it("submits an explicitly marked GET search with multilingual text and re-observes dynamic results", async () => {
  const f = page();
  f.dom.window.document.body.innerHTML = '<form role="search" action="/search" method="get"><input type="search" name="q" aria-label="Query"><button type="submit">Search</button></form><output></output>';
  let submitted = 0;
  f.dom.window.document.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault(); submitted++;
    f.dom.window.setTimeout(() => { f.dom.window.document.querySelector('output')!.textContent = 'Results: ' + (f.dom.window.document.querySelector('input') as HTMLInputElement).value; }, 0);
  });
  const observe = (snapshotId: string) => f.run({ kind: 'observe', snapshotId, url: 'https://example.com/', hosts: ['example.com'] });
  const first = observe('first');
  const input = first.elements.find((e: any) => e.name === 'Query');
  expect(f.run({kind:'type', snapshotId:'first', ref:input.ref, url:first.url, text:'Firefly 流萤', hosts:['example.com']})).toEqual({ok:true});
  const second = observe('second');
  const submit = second.elements.find((e: any) => e.name === 'Search');
  expect(submit).toBeDefined();
  expect(f.run({kind:'click', snapshotId:'second', ref:submit.ref, url:second.url, hosts:['example.com']})).toEqual({ok:true});
  await new Promise(resolve => f.dom.window.setTimeout(resolve, 5));
  expect(submitted).toBe(1); expect(observe('third').text).toContain('Results: Firefly 流萤');
  f.dom.window.close();
});

it.each([
  'method="post"', 'action="/delete"', 'action="https://other.example/search"', 'target="_blank"',
])("denies search submissions with unsafe form settings: %s", attributes => {
  const f = page();
  f.dom.window.document.body.innerHTML = `<form role="search" ${attributes}><input type="search" name="q"><button>Search</button></form>`;
  const snapshot = f.run({kind:'observe', snapshotId:'one', url:'https://example.com/', hosts:['example.com']});
  expect(snapshot.elements.some((e: any) => e.name === 'Search')).toBe(false); f.dom.window.close();
});

it.each(['<input type="hidden" name="delete" value="1">','<input type="password">','<input name="email">'])('denies search forms with additional or sensitive fields: %s', extra => {
  const f = page();
  f.dom.window.document.body.innerHTML = `<form role="search" action="/search"><input type="search" name="q">${extra}<button>Search</button></form>`;
  const snapshot = f.run({kind:'observe', snapshotId:'one', url:'https://example.com/', hosts:['example.com']});
  expect(snapshot.elements.some((e: any) => e.name === 'Search')).toBe(false); f.dom.window.close();
});

it.each(['post','action','hidden','override','sensitive'])("revalidates observed search forms before click: %s", mutation => {
  const f = page();
  f.dom.window.document.body.innerHTML = '<form role="search" action="/search"><input type="search" name="q"><button>Search</button></form>';
  const snapshot = f.run({kind:'observe',snapshotId:'one',url:'https://example.com/',hosts:['example.com']});
  const submit = snapshot.elements.find((e:any) => e.name === 'Search'); expect(submit).toBeDefined();
  const form = f.dom.window.document.querySelector('form')!, button = f.dom.window.document.querySelector('button')!;
  if(mutation === 'post') form.method = 'post';
  if(mutation === 'action') form.action = 'https://outside.example/search';
  if(mutation === 'hidden') form.insertAdjacentHTML('beforeend','<input type="hidden" name="delete" value="1">');
  if(mutation === 'override') button.setAttribute('formaction','/delete');
  if(mutation === 'sensitive') f.dom.window.document.querySelector('input')!.type = 'password';
  let submitted = false; form.addEventListener('submit', event => { event.preventDefault(); submitted = true; });
  expect(f.run({kind:'click',snapshotId:'one',url:snapshot.url,ref:submit.ref,hosts:['example.com']})).toEqual({ok:false});
  expect(submitted).toBe(false); f.dom.window.close();
});

it("refuses observe/click/type on account paths and blocks local IP links when hosts is undefined", () => {
  const loginDom = new JSDOM('<main><a href="/docs">Docs</a><input type="text" aria-label="User"></main>', { url: "https://example.com/login", runScripts: "dangerously", pretendToBeVisual: true });
  expect(loginDom.window.eval(browserDomScript({ kind: "observe", snapshotId: "s1", url: "https://example.com/login" }))).toEqual({ ok: false });
  loginDom.window.close();

  const publicDom = new JSDOM('<main><a href="https://gemini.google.com/">Gemini</a><a href="https://127.0.0.1/">Loopback</a><a href="https://localhost/">Local</a></main>', { url: "https://www.google.com/", runScripts: "dangerously", pretendToBeVisual: true });
  const snap = publicDom.window.eval(browserDomScript({ kind: "observe", snapshotId: "s2", url: "https://www.google.com/" }));
  const names = snap.elements.map((e: any) => e.name);
  expect(names).toContain("Gemini");
  expect(names).not.toContain("Loopback");
  expect(names).not.toContain("Local");
  publicDom.window.close();
});

it("observes an ordinary _blank anchor and uses its own same-tab default action on the existing snapshot", async () => {
  const f = page();
  f.dom.window.document.body.insertAdjacentHTML("beforeend",
    '<a id="blank" href="/result" target="_blank"><span>Result</span></a>'
    + '<a href="/result" target="other-frame">Other target</a>'
    + '<a href="/login" target="_blank">Sign in</a>'
    + '<a href="/result" target="_blank" download>Download result</a>'
    + '<a href="https://other.example/" target="_blank">Outside host</a>'
    + '<a href="javascript:void(0)" target="_blank">Script URL</a>'
    + '<form method="get" target="_blank"><button>New-window form</button></form>');
  const anchor = f.dom.window.document.getElementById("blank") as HTMLAnchorElement;
  const targets: string[] = [];
  anchor.addEventListener("click", event => { targets.push(anchor.target); event.preventDefault(); });
  const url = "https://example.com/", hosts = ["example.com"];
  const snapshot = f.run({ kind: "observe", snapshotId: "results", url, hosts });
  const result = snapshot.elements.find((e: any) => e.name === "Result");
  expect(result).toMatchObject({ tag: "a", href: "https://example.com/result" });
  for (const denied of ["Other target", "Sign in", "Download result", "Outside host", "Script URL", "New-window form"]) {
    expect(snapshot.elements.some((e: any) => e.name === denied)).toBe(false);
  }
  expect(f.run({ kind: "click", snapshotId: "wrong", url, hosts, ref: result.ref })).toEqual({ ok: false });
  expect(f.run({ kind: "click", snapshotId: "results", url, hosts, ref: "missing" })).toEqual({ ok: false });
  expect(targets).toEqual([]);
  expect(f.run({ kind: "click", snapshotId: "results", url, hosts, ref: result.ref })).toEqual({ ok: true });
  expect(targets).toEqual(["_self"]);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(anchor.target).toBe("_blank");
  anchor.href = "https://other.example/";
  expect(f.run({ kind: "click", snapshotId: "results", url, hosts, ref: result.ref })).toEqual({ ok: false });
  expect(targets).toEqual(["_self"]);
  f.dom.window.close();
});

it("the isolated manual hook does not retarget programmatically clicked anchors", async () => {
  const f = page();
  f.dom.window.document.body.insertAdjacentHTML("beforeend", '<a href="/result" target="_blank" id="blank">Result</a>');
  const link = f.dom.window.document.getElementById("blank") as HTMLAnchorElement;
  const targets: string[] = [];
  link.addEventListener("click", event => { targets.push(link.target); event.preventDefault(); });
  f.dom.window.eval(browserOrdinaryLinkScript());
  f.dom.window.eval(browserOrdinaryLinkScript());
  link.click();
  expect(targets).toEqual(["_blank"]);
  expect(link.target).toBe("_blank");
  f.dom.window.close();
});

it("uses the first base target only when an anchor has no explicit target and restores the absent attribute", async () => {
  const f = page(), doc = f.dom.window.document;
  doc.head.insertAdjacentHTML("beforeend", '<base target="_blank"><base target="ignored">');
  doc.body.insertAdjacentHTML("beforeend",
    '<a id="base" href="/result">Inherited</a>'
    + '<a id="self" href="/result" target="_self">Explicit self</a>'
    + '<a id="empty" href="/result" target="">Explicit empty</a>'
    + '<a id="named" href="/result" target="frame">Named frame</a>');
  const seen: Array<string | null> = [];
  for (const id of ["base", "self", "empty"]) {
    const a = doc.getElementById(id)!;
    a.addEventListener("click", event => { seen.push(a.getAttribute("target")); event.preventDefault(); });
  }
  const url = "https://example.com/";
  const snap = f.run({ kind: "observe", snapshotId: "base-one", url });
  for (const name of ["Inherited", "Explicit self", "Explicit empty"]) {
    const ref = snap.elements.find((e: any) => e.name === name)?.ref;
    expect(ref).toBeDefined();
    expect(f.run({ kind: "click", snapshotId: "base-one", url, ref })).toEqual({ ok: true });
  }
  expect(snap.elements.some((e: any) => e.name === "Named frame")).toBe(false);
  expect(seen).toEqual(["_self", "_self", ""]);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(doc.getElementById("base")!.hasAttribute("target")).toBe(false);
  expect(doc.getElementById("self")!.getAttribute("target")).toBe("_self");
  expect(doc.getElementById("empty")!.getAttribute("target")).toBe("");
  // An inherited named frame remains something other than an ordinary new-tab link.
  doc.querySelector("base[target]")!.setAttribute("target", "frame");
  const next = f.run({ kind: "observe", snapshotId: "base-two", url });
  expect(next.elements.some((e: any) => e.name === "Inherited")).toBe(false);
  f.dom.window.close();
});

it("restores a temporarily retargeted node even when detached, without overwriting a different page-specified target", async () => {
  const f = page(), doc = f.dom.window.document;
  doc.body.insertAdjacentHTML("beforeend", '<a id="reuse" href="/result" target="_blank">Reuse</a><a id="change" href="/result" target="_blank">Change</a>');
  const reuse = doc.getElementById("reuse")!, change = doc.getElementById("change")!;
  reuse.addEventListener("click", event => { event.preventDefault(); reuse.remove(); });
  change.addEventListener("click", event => { event.preventDefault(); change.setAttribute("target", "page-frame"); });
  const url = "https://example.com/";
  const snap = f.run({ kind: "observe", snapshotId: "reuse-one", url });
  for (const name of ["Reuse", "Change"]) {
    const ref = snap.elements.find((e: any) => e.name === name)?.ref;
    expect(f.run({ kind: "click", snapshotId: "reuse-one", url, ref })).toEqual({ ok: true });
  }
  await new Promise(resolve => setTimeout(resolve, 5));
  doc.body.appendChild(reuse);
  expect(reuse.getAttribute("target")).toBe("_blank");
  expect(change.getAttribute("target")).toBe("page-frame");
  f.dom.window.close();
});

it("does not preempt Main's existing public IPv4 or IPv6 URL policy when retargeting a manual link", async () => {
  const f = page(), doc = f.dom.window.document;
  doc.body.insertAdjacentHTML("beforeend",
    '<a id="v4" href="https://8.8.8.8/" target="_blank">Public IPv4</a>'
    + '<a id="v6" href="https://[2606:4700:4700::1111]/" target="_blank">Public IPv6</a>');
  const events = vi.spyOn(f.dom.window, "addEventListener");
  f.dom.window.eval(browserOrdinaryLinkScript());
  const listener = events.mock.calls.find(call => call[0] === "click")?.[1];
  expect(typeof listener).toBe("function");
  for (const id of ["v4", "v6"]) {
    const a = doc.getElementById(id) as HTMLAnchorElement;
    expect(validatePublicBrowserUrl(a.href)).toBe(a.href);
    // Unit-level direct listener invocation only. Real Chromium trusted input
    // and Main's subsequent navigation decision are covered by native QA.
    (listener as EventListener)({ isTrusted: true, defaultPrevented: false, button: 0, composedPath: () => [a] } as unknown as Event);
    expect(a.getAttribute("target")).toBe("_self");
  }
  expect(validatePublicBrowserUrl("https://127.0.0.1/")).toBeNull();
  expect(validatePublicBrowserUrl("https://[::1]/")).toBeNull();
  await new Promise(resolve => setTimeout(resolve, 5));
  for (const id of ["v4", "v6"]) expect(doc.getElementById(id)!.getAttribute("target")).toBe("_blank");
  events.mockRestore();
  f.dom.window.close();
});

it.each(["own anchor", "other source", "script event", "cancelled navigation", "aborted navigation", "multiple navigations"] as const)(
  "reports a navigation fact only for the exact anchor's actual native event: %s",
  variant => {
    const f = page(), doc = f.dom.window.document;
    doc.body.insertAdjacentHTML("beforeend", '<a id="link" href="/result" target="_blank">Result link</a>');
    const link = doc.getElementById("link") as HTMLAnchorElement;
    let callback: ((event: unknown) => void) | undefined;
    // jsdom has no Navigation API. Simulate the Chromium event only at this
    // unit boundary; the real guest probe independently exercises the API.
    Object.defineProperty(f.dom.window, "navigation", { configurable: true, value: {
      addEventListener: (_name: string, fn: (event: unknown) => void) => { callback = fn; },
      removeEventListener: () => { callback = undefined; },
    }});
    const url = "https://example.com/", target = url + "result";
    link.addEventListener("click", event => {
      event.preventDefault(); // no jsdom external navigation
      const nativeEvent = { isTrusted: variant !== "script event", sourceElement: variant === "other source" ? null : link,
        destination: { url: target }, defaultPrevented: variant === "cancelled navigation", signal: { aborted: variant === "aborted navigation" },
        downloadRequest: null, formData: null, navigationType: "push" };
      callback?.(nativeEvent);
      if (variant === "multiple navigations") callback?.(nativeEvent);
    });
    const snap = f.run({ kind: "observe", snapshotId: "nav", url });
    const ref = snap.elements.find((e: any) => e.name === "Result link")?.ref;
    const acted = f.run({ kind: "click", snapshotId: "nav", url, ref });
    expect(acted).toEqual(variant === "own anchor" ? { ok: true, navigation: { url: target } } : { ok: true });
    expect(callback).toBeUndefined();
    f.dom.window.close();
  }
);

describe("one foreground document scroll", () => {
  function scrollFixture() {
    const f = page(), w = f.dom.window, doc = w.document, root = doc.documentElement;
    let top = 0, height = 1200;
    Object.defineProperties(root, {
      clientHeight: { get: () => 400 }, scrollHeight: { get: () => height },
      scrollTop: { get: () => top },
      scrollBy: { value: ({top: dy, behavior}: ScrollToOptions) => {
        expect(behavior).toBe("instant");
        top = Math.min(height - 400, Math.max(0, top + (dy ?? 0)));
      } },
    });
    Object.defineProperty(doc, "scrollingElement", { value: root });
    const url = String(w.location), id = "fixture";
    f.run({ kind: "observe", url, snapshotId: id });
    return { ...f, root, runScroll: (direction: string, distance?: string, snapshotId = id) =>
      f.run({kind:"scroll", direction, distance, url, snapshotId}), shortPage: () => { height = 400; }, getTop: () => top };
  }
  it("moves by one bounded preset and reports measured displacement", () => {
    const f = scrollFixture();
    try {
      expect(f.runScroll("down")).toEqual({outcome:"moved", deltaY:200});
      expect(f.runScroll("down","page")).toEqual({outcome:"moved", deltaY:400});
      expect(f.runScroll("up","small")).toEqual({outcome:"moved", deltaY:-100});
    } finally { f.dom.window.close(); }
  });
  it("distinguishes a boundary from a non-scrollable document", () => {
    const f = scrollFixture();
    try {
      expect(f.runScroll("up")).toEqual({outcome:"boundary",deltaY:0});
      f.shortPage();
      expect(f.runScroll("down")).toEqual({outcome:"not_scrollable",deltaY:0});
    } finally { f.dom.window.close(); }
  });
  it("does not scroll without a matching snapshot, a valid preset, or on a locked document", () => {
    const f = scrollFixture();
    try {
      expect(f.runScroll("down","page","stale")).toEqual({ok:false});
      expect(f.runScroll("left")).toEqual({ok:false});
      expect(f.runScroll("down","unbounded")).toEqual({ok:false});
      f.root.style.overflowY = "hidden";
      expect(f.runScroll("down")).toEqual({outcome:"not_scrollable",deltaY:0});
      expect(f.getTop()).toBe(0);
    } finally { f.dom.window.close(); }
  });
});

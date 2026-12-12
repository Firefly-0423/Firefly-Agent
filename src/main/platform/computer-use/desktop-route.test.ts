import { expect, it } from "vitest";
import { bindDesktopRoute, foldRouteTrace, type DesktopSurface } from "./desktop-route";

const owner = { signal: new AbortController().signal, generation: 3, ownerSessionId: "secret" };
const shared = { owner, run: {}, epoch: 1, documentKey: {} };
const tab = {
  ...shared, kind: "managed-tab", tabId: "tab", frame: {}, origin: "https://example.org",
} as const;
const native = { ...shared, kind: "native", appId: "notepad", hwnd: "123", pid: 10 } as const;
const policy = { actor: "main", decision: "allow", risk: "ordinary", intent: "observe",
  adapter: "available", visualObservation: true } as const;

it("chooses one semantic route, never reinterprets a browser target as native", () => {
  expect(bindDesktopRoute(tab)(tab, policy)).toBe("managed-dom");
  expect(bindDesktopRoute(native)(native, policy)).toBe("native-uia");
  expect(bindDesktopRoute(tab)(native, policy)).toBe("blocked");
  expect(bindDesktopRoute(tab)(tab, { ...policy, adapter: "unsupported" })).toBe("blocked");
});

it("requires live identity including navigation, frame, origin, run, owner and revocation epoch", () => {
  const route = bindDesktopRoute(tab);
  for (const diff of [{ frame: {} }, { documentKey: {} }, { owner: { ...owner } }, { run: {} },
    { origin: "https://other.example" }, { epoch: 2 }, { tabId: "other" }]) {
    expect(route({ ...tab, ...diff }, policy)).toBe("blocked");
  }
  const controller = new AbortController();
  const surface = { ...tab, owner: { ...owner, signal: controller.signal } };
  const check = bindDesktopRoute(surface);
  controller.abort();
  expect(check(surface, policy)).toBe("blocked");
  const mutable = { ...tab, owner: { ...owner } };
  const bound = bindDesktopRoute(mutable);
  mutable.owner.generation++;
  expect(bound(mutable, policy)).toBe("blocked");
});

it("rejects invalid initial identities and unknown applications", () => {
  for (const invalid of [{ ...tab, origin: "file://" }, { ...tab, origin: "https://user@example.org" },
    { ...native, hwnd: "" }, { ...native, appId: "other" }, { ...native, pid: 0 },
    { ...tab, frame: null }, { ...tab, kind: "user-tab" }]) {
    const target = invalid as DesktopSurface;
    expect(bindDesktopRoute(target)(target, policy)).toBe("blocked");
  }
});

it("only reports a future visual candidate for separately approved native observation", () => {
  const route = bindDesktopRoute(native);
  const observed = { ...policy, adapter: "unsupported" } as const;
  expect(route(native, observed)).toBe("visual-candidate");
  for (const diff of [{ risk: "sensitive" }, { actor: "worker" }, { decision: "deny" },
    { adapter: "unknown" }, { intent: "input" }, { visualObservation: false }, { intent: "send" }]) {
    expect(route(native, { ...observed, ...diff } as typeof observed)).toBe("blocked");
  }
  expect(route({ ...native, hwnd: "124" }, observed)).toBe("blocked");
  expect(route({ ...native, pid: 11 }, observed)).toBe("blocked");
});

it("projects only bounded route labels, never caller strings or objects", () => {
  const trace = foldRouteTrace([...Array(50).fill("native-uia"), tab, "secret"]);
  expect(trace.collapsed).toBe(true);
  expect(trace.total).toBe(52);
  expect(trace.steps).toHaveLength(16);
  expect(trace.steps.slice(-2)).toEqual(["blocked", "blocked"]);
  expect(JSON.stringify(trace)).not.toContain("secret");
});

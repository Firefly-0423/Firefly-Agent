// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const html = fs.readFileSync("src/renderer/settings/index.html", "utf8");
let settings: Record<string, unknown>;
let save: ReturnType<typeof vi.fn>;
function engine(): HTMLSelectElement {
  return document.getElementById("search-engine") as HTMLSelectElement;
}
async function select(provider: string): Promise<void> {
  engine().value = provider;
  engine().dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(engine().disabled).toBe(false));
}
async function load(): Promise<void> {
  await import("./panel");
  const input = document.getElementById("search-tavily-key") as HTMLInputElement;
  await vi.waitFor(() => expect(input.dataset.credentialConfigured).toBe("true"));
  expect(input.value).toBe("");
}

describe("search enable persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = html;
    settings = { searchEngine: "tavily", searchTavilyKey: "synthetic-key", unrelated: "keep" };
    save = vi.fn(async (patch: Record<string, unknown>) => { Object.assign(settings, patch); });
    Object.defineProperty(window, "settings", {
      configurable: true,
      value: { getGeneral: vi.fn(async () => ({ ...settings })), saveGeneral: save },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("persists off without touching credentials or other settings", async () => {
    await load(); await select("off");
    expect(settings).toEqual({searchEngine:"off", searchTavilyKey:"synthetic-key", unrelated:"keep"});
    expect(engine().value).toBe("off");
    expect(document.getElementById("search-tavily-row")?.style.display).toBe("none");
    await select("tavily"); expect(settings.searchEngine).toBe("tavily");
  });
  it("restores disconnected without auto-selecting a provider", async () => {
    settings.searchEngine="off"; await load(); expect(engine().value).toBe("off");
    expect(save).not.toHaveBeenCalled(); await select("bocha"); expect(settings.searchEngine).toBe("bocha");
  });
  it.each([["tavily","off"],["off","bocha"]])("restores the prior %s selection when changing to %s fails", async (previous, requested) => {
    settings.searchEngine=previous; await load(); save.mockRejectedValueOnce(Error("fixture"));
    await select(requested); expect(engine().value).toBe(previous); expect(settings.searchEngine).toBe(previous);
  });
  it("disables the provider selector until the write settles", async () => {
    await load(); let finish!:()=>void;
    save.mockImplementationOnce(()=>new Promise<void>(r=>{finish=r}));
    engine().value="off"; engine().dispatchEvent(new Event("change")); expect(engine().disabled).toBe(true);
    finish(); await vi.waitFor(()=>expect(engine().disabled).toBe(false));
  });
  it("restores the previous provider after its save fails", async () => {
    await load();
    save.mockRejectedValueOnce(new Error("synthetic save failure"));
    engine().value = "bocha";
    engine().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(engine().value).toBe("tavily"));
    expect(settings.searchEngine).toBe("tavily");
    expect(document.getElementById("search-tavily-row")?.style.display).toBe("flex");
  });
});

it("commits a search credential on change only, not while typing or again on blur", async () => {
  document.body.innerHTML = html;
  const saveGeneral = vi.fn(async () => undefined);
  Object.defineProperty(window, "settings", { configurable:true, value:{getGeneral:vi.fn(async()=>({})), saveGeneral} });
  vi.resetModules();
  vi.useFakeTimers();
  try {
    await import("./panel"); await Promise.resolve();
    const key = document.querySelector<HTMLInputElement>("#search-tavily-key")!;
    key.value = "prefix"; key.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveGeneral).not.toHaveBeenCalled();
    expect(key.value).toBe("prefix");
    key.value = "prefix-complete"; key.dispatchEvent(new Event("change")); key.dispatchEvent(new Event("blur"));
    await Promise.resolve(); await Promise.resolve();
    expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({ searchTavilyKey:"prefix-complete" });
    expect(key.value).toBe("");
  } finally { vi.useRealTimers(); delete window.settings; }
});

describe("tun fake-ip compat toggle", () => {
  function compatCheckbox(): HTMLInputElement {
    return document.getElementById("tun-fake-ip-compat-enabled") as HTMLInputElement;
  }

  async function toggleCompat(checked: boolean): Promise<void> {
    compatCheckbox().checked = checked;
    compatCheckbox().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(compatCheckbox().disabled).toBe(false));
  }

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = html;
    settings = { searchEngine: "off", tunFakeIpCompatEnabled: false };
    save = vi.fn(async (patch: Record<string, unknown>) => { Object.assign(settings, patch); });
    Object.defineProperty(window, "settings", {
      configurable: true,
      value: { getGeneral: vi.fn(async () => ({ ...settings })), saveGeneral: save },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("loads persisted state and saves tunFakeIpCompatEnabled changes", async () => {
    settings.tunFakeIpCompatEnabled = true;
    await import("./panel");
    await vi.waitFor(() => expect(compatCheckbox().checked).toBe(true));

    await toggleCompat(false);
    expect(save).toHaveBeenCalledWith({ tunFakeIpCompatEnabled: false });
    expect(settings.tunFakeIpCompatEnabled).toBe(false);

    await toggleCompat(true);
    expect(save).toHaveBeenCalledWith({ tunFakeIpCompatEnabled: true });
    expect(settings.tunFakeIpCompatEnabled).toBe(true);
  });

  it("disables the toggle while saving and reverts on save failure", async () => {
    await import("./panel");
    await vi.waitFor(() => expect(compatCheckbox().checked).toBe(false));

    let finish!: () => void;
    save.mockImplementationOnce((patch: Record<string, unknown>) => new Promise<void>((resolve) => {
      finish = () => { Object.assign(settings, patch); resolve(); };
    }));
    compatCheckbox().checked = true;
    compatCheckbox().dispatchEvent(new Event("change"));
    expect(compatCheckbox().disabled).toBe(true);
    finish();
    await vi.waitFor(() => expect(compatCheckbox().disabled).toBe(false));
    expect(settings.tunFakeIpCompatEnabled).toBe(true);

    save.mockRejectedValueOnce(new Error("synthetic save failure"));
    await toggleCompat(false);
    expect(compatCheckbox().checked).toBe(true);
    expect(settings.tunFakeIpCompatEnabled).toBe(true);
  });
});

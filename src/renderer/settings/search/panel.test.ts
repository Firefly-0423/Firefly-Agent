// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const html = fs.readFileSync("src/renderer/settings/index.html", "utf8");
let settings: Record<string, unknown>;
let save: ReturnType<typeof vi.fn>;
function checkbox(): HTMLInputElement {
  return document.getElementById("plugin-search-enabled") as HTMLInputElement;
}
function engine(): HTMLSelectElement {
  return document.getElementById("search-engine") as HTMLSelectElement;
}
async function toggle(checked: boolean): Promise<void> {
  checkbox().checked = checked;
  checkbox().dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(checkbox().disabled).toBe(false));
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

  it("persists off without replacing the selected provider or other settings", async () => {
    await load();
    await toggle(false);
    expect(settings).toEqual({ searchEngine: "off", searchTavilyKey: "synthetic-key", unrelated: "keep" });
    expect(engine().value).toBe("tavily");
    expect(document.getElementById("plugin-search-config")?.style.display).toBe("none");
    await toggle(true);
    expect(settings.searchEngine).toBe("tavily");
  });

  it("reloads disabled and enables the first provider when no previous selection exists", async () => {
    settings.searchEngine = "off";
    await load();
    expect(checkbox().checked).toBe(false);
    await toggle(true);
    expect(settings.searchEngine).toBe("bocha");
    expect(engine().value).toBe("bocha");
  });

  it("restores the persisted switch and visible provider after a failed disable", async () => {
    await load();
    save.mockRejectedValueOnce(new Error("synthetic save failure"));
    await toggle(false);
    expect(checkbox().checked).toBe(true);
    expect(engine().value).toBe("tavily");
    expect(document.getElementById("plugin-search-config")?.style.display).toBe("block");
    expect(settings.searchEngine).toBe("tavily");
    await toggle(false);
    expect(settings.searchEngine).toBe("off");
  });

  it("restores disabled after a failed enable", async () => {
    settings.searchEngine = "off";
    await load();
    save.mockRejectedValueOnce(new Error("synthetic save failure"));
    await toggle(true);
    expect(checkbox().checked).toBe(false);
    expect(document.getElementById("plugin-search-config")?.style.display).toBe("none");
    expect(settings.searchEngine).toBe("off");
  });

  it("keeps controls disabled until the save settles", async () => {
    await load();
    let finish!: () => void;
    save.mockImplementationOnce((patch: Record<string, unknown>) => new Promise<void>((resolve) => {
      finish = () => { Object.assign(settings, patch); resolve(); };
    }));
    checkbox().checked = false;
    checkbox().dispatchEvent(new Event("change"));
    expect(checkbox().disabled).toBe(true);
    expect(engine().disabled).toBe(true);
    finish();
    await vi.waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(engine().disabled).toBe(false);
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

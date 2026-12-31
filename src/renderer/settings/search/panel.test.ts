// @vitest-environment jsdom
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const html = fs.readFileSync("src/renderer/settings/index.html", "utf8");
let settings: Record<string, unknown>;
let save: ReturnType<typeof vi.fn>;
function query(): HTMLSelectElement {
  return document.getElementById("public-web-query") as HTMLSelectElement;
}

describe("public query save state", () => {
  beforeEach(() => {
    vi.resetModules(); document.body.innerHTML=html;
    settings={ publicWebQueryEnabled:true, searchEngine:"minimax", searchMinimaxKey:"synthetic-key", unrelated:"keep" };
    save=vi.fn(async(patch:Record<string,unknown>)=>{Object.assign(settings,patch);return {...settings};});
    Object.defineProperty(window,"settings",{configurable:true,value:{getGeneral:vi.fn(async()=>({...settings})),saveGeneral:save}});
    vi.spyOn(console,"warn").mockImplementation(()=>{});
  });
  afterEach(()=>vi.restoreAllMocks());
  it("leaves the setting unavailable until the authoritative read succeeds", async()=>{
    let complete!:(value:Record<string,unknown>)=>void;
    window.settings!.getGeneral = vi.fn(()=>new Promise(resolve=>{complete=resolve as typeof complete;}));
    await import("./panel");
    expect(query().disabled).toBe(true);
    complete({publicWebQueryEnabled:true});
    await vi.waitFor(()=>expect(query().disabled).toBe(false));
    expect(query().value).toBe("public");
    expect(save).not.toHaveBeenCalled();
  });
  it("disables the selector until writing settles and uses persisted value", async()=>{
    await import("./panel"); await vi.waitFor(()=>expect(query().value).toBe("public"));
    let finish!:()=>void;
    save.mockImplementationOnce((patch:Record<string,unknown>)=>new Promise(resolve=>{finish=()=>{Object.assign(settings,patch);resolve({...settings});};}));
    query().value="off";query().dispatchEvent(new Event("change"));
    expect(query().disabled).toBe(true);
    finish();await vi.waitFor(()=>expect(query().disabled).toBe(false));
    expect(settings.publicWebQueryEnabled).toBe(false);
    expect(settings.searchEngine).toBe("minimax");
    expect(settings.searchMinimaxKey).toBe("synthetic-key");
  });
  it("does not claim an enablement the settings service did not persist",async()=>{
    settings.publicWebQueryEnabled=false;
    await import("./panel");await vi.waitFor(()=>expect(query().disabled).toBe(false));
    save.mockResolvedValueOnce({...settings});
    query().value="public";query().dispatchEvent(new Event("change"));
    await vi.waitFor(()=>expect(query().disabled).toBe(false));
    expect(query().value).toBe("off");
  });
});

it("commits the independent MiniMax credential on change only, not while typing or again on blur", async () => {
  document.body.innerHTML = html;
  const saveGeneral = vi.fn(async () => undefined);
  Object.defineProperty(window, "settings", { configurable:true, value:{getGeneral:vi.fn(async()=>({searchEngine:"minimax"})), saveGeneral} });
  vi.resetModules();
  vi.useFakeTimers();
  try {
    await import("./panel"); await Promise.resolve();
    const key = document.querySelector<HTMLInputElement>("#search-minimax-key")!;
    key.value = "prefix"; key.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(saveGeneral).not.toHaveBeenCalled();
    expect(key.value).toBe("prefix");
    key.value = "prefix-complete"; key.dispatchEvent(new Event("change")); key.dispatchEvent(new Event("blur"));
    await Promise.resolve(); await Promise.resolve();
    expect(saveGeneral).toHaveBeenCalledExactlyOnceWith({ searchMinimaxKey:"prefix-complete" });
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

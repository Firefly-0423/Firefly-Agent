import { musicEnabledCheckbox } from "./dom";

type General = NonNullable<Awaited<ReturnType<NonNullable<Window["settings"]>["getGeneral"]>>>;

/** Display the saved service grants; rendering is not a configuration write. */
function render(settings: General): void {
  if (musicEnabledCheckbox) musicEnabledCheckbox.checked = settings.musicEnabled !== false;
}
export async function loadConnections(): Promise<void> {
  try { const cfg = await window.settings?.getGeneral(); if (cfg) render(cfg); }
  catch { console.warn("[settings] Service preferences unavailable"); }
}

async function save(control: HTMLInputElement | HTMLSelectElement, patch: Partial<General>): Promise<void> {
  control.disabled = true;
  try {
    if (!window.settings) throw Error("SETTINGS_UNAVAILABLE");
    await window.settings.saveGeneral(patch);
  } catch { await loadConnections(); }
  finally { control.disabled = false; }
}

musicEnabledCheckbox?.addEventListener("change", function () { void save(this, { musicEnabled:this.checked }); });
void loadConnections();

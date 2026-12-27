import { bindCredentialClear, bindCredentialReplacement, showCredentialState } from "../shared/credential-field";
import { weatherSourceSelect, travelProvider, amapKeyInput, musicEnabledCheckbox } from "./dom";

type General = NonNullable<Awaited<ReturnType<NonNullable<Window["settings"]>["getGeneral"]>>>;

/** Display the saved service grants; rendering is not a configuration write. */
function render(settings: General): void {
  if (weatherSourceSelect) weatherSourceSelect.value = !settings.weatherEnabled ? "off" : settings.weatherSource === "amap" ? "amap" : "open-meteo";
  if (travelProvider) travelProvider.value = settings.travelEnabled ? "amap" : "off";
  if (musicEnabledCheckbox) musicEnabledCheckbox.checked = settings.musicEnabled !== false;
  if (amapKeyInput) showCredentialState(amapKeyInput, Boolean(settings.amapKey), true);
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

weatherSourceSelect?.addEventListener("change", function () {
  const source = this.value;
  void save(this, source === "off" ? { weatherEnabled:false } : { weatherEnabled:true, weatherSource:source === "amap" ? "amap" : "open-meteo" });
});
travelProvider?.addEventListener("change", function () { void save(this, { travelEnabled:this.value === "amap" }); });
musicEnabledCheckbox?.addEventListener("change", function () { void save(this, { musicEnabled:this.checked }); });
if (amapKeyInput) {
  const writeKey = async (value: string) => { await window.settings!.saveGeneral({ amapKey:value }); };
  bindCredentialClear(amapKeyInput, writeKey);
  bindCredentialReplacement(amapKeyInput, writeKey);
}
void loadConnections();

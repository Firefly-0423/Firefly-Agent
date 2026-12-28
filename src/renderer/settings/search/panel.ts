import { bindCredentialClear, bindCredentialReplacement, showCredentialState } from "../shared/credential-field";
import { tunFakeIpCompatCheckbox, publicQuerySelect, minimaxVisionCheckbox, searchMinimaxKeyInput, searchMinimaxRow } from "./dom";
import type { GeneralSettings } from "../shared/types";

let persistedPublicQuery = false;
let queryPending = false;
let persistedVision = false;
let visionPending = false;
let persistedTunFakeIpCompat = false;
let tunCompatPending = false;

function showVisionKey(): void {
  if (searchMinimaxRow) searchMinimaxRow.style.display = persistedVision ? "flex" : "none";
}

async function saveField(patch: Partial<GeneralSettings>): Promise<GeneralSettings | undefined> {
  try { return await window.settings?.saveGeneral(patch); }
  catch { console.warn("[settings] Connection preference save failed"); }
  return undefined;
}

export async function loadSearchConfig(): Promise<void> {
  try {
    const stored = await window.settings?.getGeneral();
    if (!stored) return;
    persistedPublicQuery = stored.publicWebQueryEnabled === true;
    persistedVision = stored.searchEngine === "minimax";
    if (publicQuerySelect) { publicQuerySelect.value = persistedPublicQuery ? "public" : "off"; publicQuerySelect.disabled = false; }
    if (minimaxVisionCheckbox) { minimaxVisionCheckbox.checked = persistedVision; minimaxVisionCheckbox.disabled = false; }
    if (searchMinimaxKeyInput) showCredentialState(searchMinimaxKeyInput, Boolean(stored.searchMinimaxKey));
    persistedTunFakeIpCompat = Boolean(stored.tunFakeIpCompatEnabled);
    if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.checked = persistedTunFakeIpCompat;
    showVisionKey();
  } catch { console.warn("[settings] Connection preferences unavailable"); }
}

async function savePublicQuerySelection(): Promise<void> {
  if (!publicQuerySelect || queryPending) return;
  queryPending = true;
  publicQuerySelect.disabled = true;
  const requested = publicQuerySelect.value === "public";
  try {
    const saved = await saveField({ publicWebQueryEnabled: requested });
    if (saved && typeof saved.publicWebQueryEnabled === "boolean") persistedPublicQuery = saved.publicWebQueryEnabled;
  } finally {
    queryPending = false;
    publicQuerySelect.value = persistedPublicQuery ? "public" : "off";
    publicQuerySelect.disabled = false;
  }
}

async function saveVisionSelection(): Promise<void> {
  if (!minimaxVisionCheckbox || visionPending) return;
  visionPending = true;
  minimaxVisionCheckbox.disabled = true;
  const requested = minimaxVisionCheckbox.checked;
  try {
    // Only the old MiniMax vision gate uses this compatibility setting now.
    const saved = await saveField({ searchEngine: requested ? "minimax" : "off" });
    if (saved && typeof saved.searchEngine === "string") persistedVision = saved.searchEngine === "minimax";
  } finally {
    visionPending = false;
    minimaxVisionCheckbox.checked = persistedVision;
    minimaxVisionCheckbox.disabled = false;
    showVisionKey();
  }
}

async function saveTunFakeIpCompat(): Promise<void> {
  if (tunCompatPending) return;
  tunCompatPending = true;
  if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.disabled = true;
  const requested = Boolean(tunFakeIpCompatCheckbox?.checked);
  try {
    if (!window.settings) throw Error("SETTINGS_UNAVAILABLE");
    await window.settings.saveGeneral({ tunFakeIpCompatEnabled: requested });
    persistedTunFakeIpCompat = requested;
  } catch {
    if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.checked = persistedTunFakeIpCompat;
  } finally {
    tunCompatPending = false;
    if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.disabled = false;
  }
}

publicQuerySelect?.addEventListener("change", () => { void savePublicQuerySelection(); });
minimaxVisionCheckbox?.addEventListener("change", () => { void saveVisionSelection(); });
tunFakeIpCompatCheckbox?.addEventListener("change", () => { void saveTunFakeIpCompat(); });
if (searchMinimaxKeyInput) {
  const save = (value: string) => window.settings!.saveGeneral({ searchMinimaxKey: value });
  bindCredentialClear(searchMinimaxKeyInput, save);
  bindCredentialReplacement(searchMinimaxKeyInput, save);
}
void loadSearchConfig();

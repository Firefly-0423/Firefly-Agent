import { bindCredentialClear, bindCredentialReplacement, showCredentialState } from "../shared/credential-field";
import {
  searchEnabledCheckbox, tunFakeIpCompatCheckbox, searchConfig,
  searchEngineSelect, searchBochaKeyInput, searchTavilyKeyInput,
  searchMinimaxKeyInput, searchAnySearchKeyInput, searchBochaRow,
  searchTavilyRow, searchMinimaxRow, searchAnySearchRow,
} from "./dom";

// 展示与密钥保存沿用同一厂商顺序。
const searchProviders = [
  { engine: "bocha", row: searchBochaRow, input: searchBochaKeyInput, field: "searchBochaKey" },
  { engine: "tavily", row: searchTavilyRow, input: searchTavilyKeyInput, field: "searchTavilyKey" },
  { engine: "minimax", row: searchMinimaxRow, input: searchMinimaxKeyInput, field: "searchMinimaxKey" },
  { engine: "anySearch", row: searchAnySearchRow, input: searchAnySearchKeyInput, field: "searchAnySearchKey" },
] as const;
let persistedEngine = "off";
let rememberedProvider = "bocha";
let selectionPending = false;
let persistedTunFakeIpCompat = false;
let tunCompatPending = false;

export function syncSearchConfigVisibility(): void {
  if (searchConfig !== null) {
    searchConfig.style.display = searchEnabledCheckbox?.checked ? "block" : "none";
  }
  syncSearchEngineRows();
}

export function syncSearchEngineRows(): void {
  const selected = searchEngineSelect?.value ?? "off";
  for (const provider of searchProviders) {
    if (provider.row) provider.row.style.display = provider.engine === selected ? "flex" : "none";
  }
}

export async function saveSearchField(field: string, value: unknown): Promise<boolean> {
  if (window.settings) {
    try {
      await window.settings?.saveGeneral({ [field]: value });
      return true;
    } catch (failure) {
      console.warn("[plugins] 保存搜索配置失败:", field, failure);
    }
  }
  return false;
}

export async function loadSearchConfig(): Promise<void> {
  try {
    const stored = await window.settings?.getGeneral();
    if (!stored) return;
    const restoredEngine = String(stored.searchEngine ?? "off");
    persistedEngine = restoredEngine;
    if (restoredEngine !== "off") rememberedProvider = restoredEngine;
    if (searchEngineSelect) searchEngineSelect.value = rememberedProvider;
    for (const { field, input } of searchProviders) if (input) showCredentialState(input, Boolean(stored[field]));
    if (searchEnabledCheckbox) searchEnabledCheckbox.checked = restoredEngine !== "off";
    persistedTunFakeIpCompat = Boolean(stored.tunFakeIpCompatEnabled);
    if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.checked = persistedTunFakeIpCompat;
    syncSearchConfigVisibility();
  } catch (failure) {
    console.warn("[plugins] 加载搜索配置失败", failure);
  }
}

function disableSearchSelection(disabled: boolean): void {
  if (searchEnabledCheckbox) searchEnabledCheckbox.disabled = disabled;
  if (searchEngineSelect) searchEngineSelect.disabled = disabled;
}

async function saveSearchEngineSelection(): Promise<void> {
  if (selectionPending) return;
  selectionPending = true;
  disableSearchSelection(true);
  const provider = searchEngineSelect?.value || rememberedProvider;
  const requestedEngine = searchEnabledCheckbox?.checked ? provider : "off";
  try {
    const saved = await saveSearchField("searchEngine", requestedEngine);
    if (saved) {
      persistedEngine = requestedEngine;
      rememberedProvider = provider;
    } else {
      if (searchEnabledCheckbox) searchEnabledCheckbox.checked = persistedEngine !== "off";
      if (searchEngineSelect) searchEngineSelect.value = rememberedProvider;
    }
  } finally {
    selectionPending = false;
    disableSearchSelection(false);
    syncSearchConfigVisibility();
  }
}

function changedSearchEnablement(): void {
  syncSearchConfigVisibility();
  void saveSearchEngineSelection();
}
function changedSearchProvider(): void {
  syncSearchEngineRows();
  void saveSearchEngineSelection();
}
async function saveTunFakeIpCompat(): Promise<void> {
  if (tunCompatPending) return;
  tunCompatPending = true;
  if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.disabled = true;
  const requested = Boolean(tunFakeIpCompatCheckbox?.checked);
  try {
    const saved = await saveSearchField("tunFakeIpCompatEnabled", requested);
    if (saved) {
      persistedTunFakeIpCompat = requested;
    } else if (tunFakeIpCompatCheckbox) {
      tunFakeIpCompatCheckbox.checked = persistedTunFakeIpCompat;
    }
  } finally {
    tunCompatPending = false;
    if (tunFakeIpCompatCheckbox) tunFakeIpCompatCheckbox.disabled = false;
  }
}

searchEnabledCheckbox?.addEventListener("change", changedSearchEnablement);
searchEngineSelect?.addEventListener("change", changedSearchProvider);
tunFakeIpCompatCheckbox?.addEventListener("change", () => { void saveTunFakeIpCompat(); });

for (const { input, field } of searchProviders) {
  if (!input) continue;
  const save = (value: string) => window.settings!.saveGeneral({ [field]: value });
  bindCredentialClear(input, save);
  bindCredentialReplacement(input, save);
}
void loadSearchConfig();

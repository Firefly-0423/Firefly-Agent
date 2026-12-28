import { isManualSearchEngine, type ManualSearchEngine } from "../../../../../shared/local-network-target";

// Stored by the app renderer, not the guest page. Never persist the address or the query.
const KEY = "firefly.manual-browser.search-engine.v1";
export function readManualSearchEngine(): ManualSearchEngine | null {
  try {
    const id = window.localStorage.getItem(KEY);
    return isManualSearchEngine(id) ? id : null;
  } catch { return null; }
}
export function rememberManualSearchEngine(engine: ManualSearchEngine): boolean {
  try { window.localStorage.setItem(KEY, engine); return true; } catch { return false; }
}

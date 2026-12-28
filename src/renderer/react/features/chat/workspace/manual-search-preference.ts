import { isManualSearchEngine, isManualSearchTemplate, type ManualSearchChoice } from "../../../../../shared/local-network-target";

// Stored by the app renderer, not the guest page. Never persist the address or the query.
const KEY = "firefly.manual-browser.search-engine.v1";
export function readManualSearchEngine(): ManualSearchChoice | null {
  try {
    const stored = window.localStorage.getItem(KEY);
    if (isManualSearchEngine(stored)) return stored;
    const choice = JSON.parse(stored ?? "null");
    return choice?.engine === "custom" && isManualSearchTemplate(choice.template)
      ? { engine: "custom", template: choice.template } : null;
  } catch { return null; }
}
export function rememberManualSearchEngine(choice: ManualSearchChoice): boolean {
  if (!isManualSearchEngine(choice) && !isManualSearchTemplate(choice.template)) return false;
  try {
    window.localStorage.setItem(KEY, typeof choice === "string" ? choice : JSON.stringify(choice));
    return true;
  } catch { return false; }
}

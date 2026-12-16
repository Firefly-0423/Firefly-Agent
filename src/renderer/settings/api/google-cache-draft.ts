import { supportsGoogleExplicitContextCache } from "../../../shared/api-endpoint";

function controls() {
  const group = document.getElementById("google-cache-options");
  const check = document.querySelector<HTMLInputElement>("#google-cache-opt-in");
  return { group, check };
}

export function toggleGoogleCacheDraft(protocol: string, model: string): void {
  const enabled = protocol === "google-genai" && supportsGoogleExplicitContextCache(model);
  const { group, check } = controls();
  if (group) group.hidden = !enabled;
  if (check) check.disabled = !enabled;
}

export function loadGoogleCacheDraft(protocol: string, model: string, optedIn: boolean | undefined): void {
  toggleGoogleCacheDraft(protocol, model);
  const { check } = controls();
  if (check) check.checked = optedIn === true;
}

export function readGoogleCacheDraft(): boolean | undefined {
  const { group, check } = controls();
  return group?.hidden === false && check && !check.disabled ? check.checked : undefined;
}

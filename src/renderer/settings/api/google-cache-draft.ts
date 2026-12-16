function controls() {
  const label = document.getElementById("google-cache-options");
  const check = document.querySelector<HTMLInputElement>("#google-cache-opt-in");
  return { label, check };
}

export function toggleGoogleCacheDraft(protocol: string): void {
  const { label } = controls();
  if (label) label.hidden = protocol !== "google-genai";
}

export function loadGoogleCacheDraft(protocol: string, optedIn: boolean | undefined): void {
  toggleGoogleCacheDraft(protocol);
  const { check } = controls();
  if (check) check.checked = optedIn === true;
}

export function readGoogleCacheDraft(): boolean | undefined {
  const { label, check } = controls();
  return label?.hidden === false && check ? check.checked : undefined;
}

import { t } from "../i18n";

/** Always render a blank credential input; the saved state is a placeholder, not an input value. */
export function showCredentialState(input: HTMLInputElement, configured: boolean, preserveDraft = false): void {
  if (!preserveDraft) input.value = "";
  input.dataset.credentialConfigured = String(configured);
  input.placeholder = t(configured ? "settings.credentials.configured" : "settings.credentials.notConfigured");
  const clear = input.nextElementSibling;
  if (clear instanceof HTMLButtonElement && clear.dataset.clearCredential === "true") clear.disabled = !configured;
}

const pendingReplacements = new WeakSet<HTMLInputElement>();

export function bindCredentialClear(input: HTMLInputElement, save: (value: string) => Promise<unknown>): void {
  if (input.nextElementSibling instanceof HTMLButtonElement && input.nextElementSibling.dataset.clearCredential === "true") return;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.dataset.clearCredential = "true";
  clear.className = "btn btn--secondary";
  clear.textContent = t("settings.credentials.clear");
  clear.setAttribute("aria-label", `${clear.textContent}: ${input.getAttribute("aria-label") || input.name || input.id}`);
  clear.disabled = input.dataset.credentialConfigured !== "true";
  input.insertAdjacentElement("afterend", clear);
  clear.addEventListener("click", async () => {
    if (pendingReplacements.has(input)) return;
    clear.disabled = true;
    input.disabled = true;
    try { await save(""); showCredentialState(input, false); }
    catch { clear.disabled = false; }
    finally { input.disabled = false; }
  });
}

/** The native change event commits a completed edit; a typing pause never saves a prefix. */
export function bindCredentialReplacement(input: HTMLInputElement, save: (value: string) => Promise<unknown>): void {
  let next = "";
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); input.blur(); }
  });
  input.addEventListener("change", async () => {
    const typed = input.value.trim();
    if (!typed) return;
    next = typed;
    if (pendingReplacements.has(input)) return;
    pendingReplacements.add(input);
    const clear = input.nextElementSibling;
    if (clear instanceof HTMLButtonElement && clear.dataset.clearCredential === "true") clear.disabled = true;
    try {
      while (next) {
        const submitted = next;
        next = "";
        try {
          await save(submitted);
          showCredentialState(input, true, input.value.trim() !== submitted);
        } catch { /* Preserve the draft on write failure. */ }
      }
    } finally {
      pendingReplacements.delete(input);
      if (clear instanceof HTMLButtonElement && clear.dataset.clearCredential === "true") {
        clear.disabled = input.dataset.credentialConfigured !== "true";
      }
    }
  });
}

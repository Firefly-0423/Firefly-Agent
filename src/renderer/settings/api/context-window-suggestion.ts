/**
 * Tracks the last auto-suggested context window value so user-entered or saved
 * values always take precedence and are never overwritten.
 */
let lastSuggestedContextWindow: string | undefined;

export function resetSuggestedContextWindow(): void {
  lastSuggestedContextWindow = undefined;
}

export function applySuggestedContextWindow(input: HTMLInputElement, tokens: number | undefined): boolean {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return false;
  const current = input.value.trim();
  if (current !== "" && current !== lastSuggestedContextWindow) return false;
  const next = String(Math.round(tokens));
  input.value = next;
  lastSuggestedContextWindow = next;
  return true;
}

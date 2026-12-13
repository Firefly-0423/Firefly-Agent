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

/**
 * The model changed and has no suggestion of its own: an auto-filled value belonged to the previous model, so clear it.
 * A value the user typed stays.
 */
export function clearSuggestedContextWindow(input: HTMLInputElement): boolean {
  if (lastSuggestedContextWindow === undefined || input.value.trim() !== lastSuggestedContextWindow) return false;
  input.value = "";
  lastSuggestedContextWindow = undefined;
  return true;
}

/** Fill the suggestion for a newly chosen model, or clear the previous model's auto-filled value when it has none. */
export function suggestContextWindowForModel(input: HTMLInputElement, tokens: number | undefined): boolean {
  return applySuggestedContextWindow(input, tokens) || clearSuggestedContextWindow(input);
}

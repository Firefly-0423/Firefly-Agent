const ONE_HOUR = 60 * 60 * 1000;

export function canCompactIdle(input: {
  temporary: boolean; running: boolean; idleMs: number; tokens: number; newTurns: number;
}): boolean {
  return !input.temporary && !input.running && Number.isFinite(input.idleMs) && input.idleMs >= ONE_HOUR
    && Number.isSafeInteger(input.tokens) && input.tokens > 200_000
    && Number.isSafeInteger(input.newTurns) && input.newTurns > 0;
}

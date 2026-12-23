// One opaque marker per logical attempt. The transport records dispatch without
// calling application code inside the final permission check / fetch boundary.
const sent = new WeakMap<object, string | undefined>();

export function markSent(attempt?: object): void {
  if (attempt && typeof attempt === "object") sent.set(attempt, undefined);
}

export function wasSent(attempt: object): boolean {
  return sent.has(attempt);
}

// Never carry response bodies or provider-supplied messages across this boundary.
export function noteHttpStatus(attempt: object | undefined, status: number): string | undefined {
  if (!Number.isInteger(status) || status < 400 || status > 599) return undefined;
  const code = `HTTP_${status}`;
  if (attempt && sent.has(attempt)) sent.set(attempt, code);
  return code;
}

export function httpFailure(attempt: object): string | undefined {
  return sent.get(attempt);
}

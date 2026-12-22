// One opaque marker per logical attempt. The transport records dispatch without
// calling application code inside the final permission check / fetch boundary.
const sent = new WeakSet<object>();

export function markSent(attempt?: object): void {
  if (attempt && typeof attempt === "object") sent.add(attempt);
}

export function wasSent(attempt: object): boolean {
  return sent.has(attempt);
}

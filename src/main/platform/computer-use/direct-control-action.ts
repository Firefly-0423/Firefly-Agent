const CALCULATOR_KEYS = [
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "decimal", "add", "subtract", "multiply", "divide", "equals", "clear",
] as const;
type CalculatorKey = typeof CALCULATOR_KEYS[number];
const calculatorKeys = new Set<string>(CALCULATOR_KEYS);

export type DirectControlAction =
  | { readonly app: "calculator"; readonly kind: "press"; readonly key: CalculatorKey }
  | { readonly app: "notepad"; readonly kind: "focus-editor" }
  | { readonly app: "notepad"; readonly kind: "type"; readonly text: string };

function onlyKeys(record: Record<string, unknown>, ...keys: string[]): boolean {
  const actual = Reflect.ownKeys(record);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

// Extra path guard for single-line editor text, not a substitute for target/UI checks.
function containsSensitivePath(text: string): boolean {
  const normalized = text.normalize("NFKC").replaceAll("\\", "/");
  return /(?:^|[\s/"'])(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.env(?:\.[\w-]+)*|windows\/system32\/config|microsoft\/credentials)(?=$|[\s/"':])/iu.test(normalized);
}

/** Parse a request without accepting window IDs, coordinates, or claimed authorization.
 * This checks input shape only. The Main-process target/approval gate remains mandatory.
 */
export function parseDirectControlAction(value: unknown): DirectControlAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.app === "calculator" && record.kind === "press" && onlyKeys(record, "app", "kind", "key")) {
    const key = record.key;
    return typeof key === "string" && calculatorKeys.has(key)
      ? { app: "calculator", kind: "press", key: key as CalculatorKey }
      : null;
  }
  if (record.app !== "notepad") return null;
  if (record.kind === "focus-editor" && onlyKeys(record, "app", "kind")) {
    return { app: "notepad", kind: "focus-editor" };
  }
  if (record.kind === "type" && onlyKeys(record, "app", "kind", "text")) {
    const text = record.text;
    // Match the native adapter's bounded single-line plain-text contract.
    if (typeof text === "string" && text.length > 0 && text.length <= 256 && !containsSensitivePath(text)
      && !/[\p{Cc}\u2028-\u202e\u2066-\u2069\ufffc]/u.test(text)) {
      return { app: "notepad", kind: "type", text };
    }
  }
  return null;
}

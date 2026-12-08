import { isDeepStrictEqual } from "node:util";
import mapping from "./cua-v0.73.1.json";
import { DriverFault } from "./session-driver";

export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_ITEMS = 250;
export const REQUEST_TIMEOUT_MS = 10_000;
export const CUA_ARGS = ["mcp", "--direct", "--embedded", "--text-only"];

function semanticSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semanticSchema);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !((key === "description" || key === "title") && typeof child === "string"))
    .map(([key, child]) => [key, semanticSchema(child)]));
  return value;
}
export function validateCatalog(tools: { name: string; inputSchema: unknown }[]): string[] {
  const accepted: string[] = [];
  for (const expected of mapping.tools) {
    const actual = tools.find(tool => tool.name === expected.name);
    if (actual && isDeepStrictEqual(semanticSchema(actual.inputSchema), expected.inputSchema)) accepted.push(expected.name);
    else if (expected.critical) throw new DriverFault("protocol-error");
  }
  return accepted;
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DriverFault("protocol-error");
  return value as Record<string, unknown>;
}
export function text(value: unknown, max = 512): string {
  if (typeof value !== "string" || value.length > max) throw new DriverFault("protocol-error");
  return value;
}
export function items(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new DriverFault("protocol-error");
  return value.map(record);
}
export function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new DriverFault("protocol-error");
  return value as number;
}
/** Do not serialize image/resource blocks into text, including mixed results. */
export function structuredResult(result: unknown): Record<string, unknown> {
  const envelope = record(result);
  if (envelope.isError || !Array.isArray(envelope.content)
    || envelope.content.some(block => record(block).type !== "text")) throw new DriverFault("protocol-error");
  for (const block of envelope.content) text(record(block).text, 256_000);
  // Text is deliberately not forwarded: it can contain paths, tokens and diagnostics.
  return record(envelope.structuredContent);
}

import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { fireflyEnvironment } from "../../../shared/firefly-environment";
import { ephemeralConversations } from "../../base/storage/ephemeral-conversations";

import type { Transport } from "./types";

const traceRoot = path.join(os.homedir(), ".firefly", "prompt-dumps");
let flag: boolean | null = null;
let serial = 0;
export type DumpRequestMeta = {
  body: Record<string, unknown>;
  endpoint: string;
  transport: Transport;
};
export type DumpResponseMeta = {
  error?: string;
  raw: unknown;
  usage?: unknown;
  toolCalls?: unknown[];
  thinking?: string;
  text?: string;
  ok: boolean;
  transport: Transport;
};

function tracing(): boolean {
  if (ephemeralConversations.any()) return false;
  if (flag !== null) return flag;
  try { flag = fireflyEnvironment(process.env, "FIREFLY_PROMPT_DUMP") === "1"; }
  catch { flag = false; }
  return flag;
}
const digits = (value: number, width = 2): string => String(value).padStart(width, "0");
function timePart(): string {
  const instant = new Date();
  const millis = digits(instant.getMilliseconds(), 3);
  return digits(instant.getHours()) + digits(instant.getMinutes()) + digits(instant.getSeconds()) + "-" + millis;
}
function nextPart(): string {
  serial++;
  return serial.toString(36).padStart(3, "0");
}
function dateDirectory(): string {
  const instant = new Date();
  return path.join(traceRoot, `${instant.getFullYear()}${digits(instant.getMonth() + 1)}${digits(instant.getDate())}`);
}
function ensureDirectory(directory: string): boolean {
  try { fs.mkdirSync(directory, { recursive: true }); return true; }
  catch { return false; }
}
function queueDump(directory: string, filename: string, data: unknown): void {
  const destination = path.join(directory, filename);
  try {
    fs.writeFile(destination, JSON.stringify(data, null, 2), (failure) => {
      if (failure) console.warn(`[prompt-dump] write failed: ${destination}`, failure.message);
    });
  } catch (failure) {
    console.warn(`[prompt-dump] queue failed: ${destination}`, (failure as Error).message);
  }
}
function endpointClass(endpoint: string): "loopback" | "remote" | "unknown" {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "unknown";
    return ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ? "loopback" : "remote";
  } catch { return "unknown"; }
}
function usageMetadata(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object") return;
  const result: Record<string, number> = {};
  const source = value as Record<string, unknown>;
  for (const key of ["input", "output", "cachedInput", "cacheCreation"]) {
    const count = source[key];
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) result[key] = count;
  }
  return Object.keys(result).length ? result : undefined;
}

export function dumpRequest(meta: DumpRequestMeta, persistDiagnostics = true): string | null {
  if (!persistDiagnostics) return null;
  const identity = `${timePart()}_${meta.transport}_${nextPart()}`;
  if (!tracing()) return identity;
  const directory = dateDirectory();
  if (ensureDirectory(directory)) {
    queueDump(directory, `${identity}_req.json`, {
      traceId: identity, ts: new Date().toISOString(), phase: "request",
      transport: meta.transport, endpointClass: endpointClass(meta.endpoint),
      ...(typeof meta.body.model === "string" ? { model: meta.body.model } : {}),
      messageCount: Array.isArray(meta.body.messages) ? meta.body.messages.length
        : Array.isArray(meta.body.input) ? meta.body.input.length
        : Array.isArray(meta.body.contents) ? meta.body.contents.length : 0,
      toolCount: Array.isArray(meta.body.tools) ? meta.body.tools.length : 0,
    });
  }
  return identity;
}
export function dumpResponse(traceId: string | null, meta: DumpResponseMeta): void {
  if (traceId === null || !tracing()) return;
  const directory = dateDirectory();
  if (!ensureDirectory(directory)) return;
  queueDump(directory, `${traceId}_res.json`, {
    traceId, ts: new Date().toISOString(), phase: "response", transport: meta.transport,
    ok: meta.ok, toolCallCount: Array.isArray(meta.toolCalls) ? meta.toolCalls.length : 0,
    usage: usageMetadata(meta.usage),
  });
}

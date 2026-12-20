import { createHash, createHmac, randomBytes } from "node:crypto";
import { googleGenAiBaseUrl, normalizeGoogleGenAiModel, supportsGoogleExplicitContextCache } from "../../../shared/api-endpoint";
import { hostAuthenticationHeaders } from "../../platform/security/mcp-auth-proxy";
import { readStableSystemCacheProof, type StableSystemCacheProof } from "../prompt/prompt-layers";
import type { ChatRequest, ChatVendorAdapter, VendorConfig } from "./types";
import { reserveTaskWire } from "./task-budget-wire";

type Wire = Record<string, unknown>;
const NAME = /^cachedContents\/[A-Za-z0-9_-]{1,128}$/;
const TTL_SECONDS = 300;
const EXPIRY_MARGIN_MS = 10_000;
const LIMIT = 128;
const MAX_PREFIX_BYTES = 128 * 1024;
const MAX_CACHE_TOKENS = 128 * 1024;
const salt = randomBytes(32);
const ttlNow = () => Date.now();

type Prefix = { systemInstruction?: unknown; tools?: unknown; toolConfig?: unknown };
type Receipt = Readonly<{ tokenCount: number; hasTools: boolean }>;
type Lease = Receipt & { key: string; name: string; expiresAt: number };
export type GoogleCachePlan = Readonly<{ endpoint: string; body: string; digest: string }>;
type PlanState = { key: string; configIdentity: string; hasTools: boolean; model: string; used: boolean };
type Authorize = (plan: GoogleCachePlan, send: () => Promise<Response>) => Promise<Response>;
const plans = new WeakMap<GoogleCachePlan, PlanState>();
const leases = new Map<string, Lease>();
const creating = new Set<string>();

const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
function identity(cfg: VendorConfig): string {
  if (!supportsGoogleExplicitContextCache(cfg.model) || cfg.googleContextCaching !== true || !cfg.profileId || !cfg.apiKey?.trim()
    || googleGenAiBaseUrl(cfg.baseUrl) !== "https://generativelanguage.googleapis.com/v1beta") {
    throw Error("GOOGLE_CACHE_PROFILE_UNAVAILABLE");
  }
  const model = normalizeGoogleGenAiModel(cfg.model);
  // Secret-derived identity is process-local. Never put it on a request, DTO, or disk.
  return createHmac("sha256", salt)
    .update(JSON.stringify([cfg.profileId, cfg.provider, googleGenAiBaseUrl(cfg.baseUrl), model, cfg.apiKey.trim()]))
    .digest("hex");
}
function prefixOf(wire: Wire): Prefix {
  return {
    ...(wire.systemInstruction === undefined ? {} : { systemInstruction: wire.systemInstruction }),
    ...(wire.tools === undefined ? {} : { tools: wire.tools }),
    ...(wire.toolConfig === undefined ? {} : { toolConfig: wire.toolConfig }),
  };
}
const keyOf = (owner: string, prefix: Prefix) => owner + ":" + fingerprint(JSON.stringify(prefix));
function prune(now: number): void {
  for (const [key, lease] of leases) if (lease.expiresAt < now + EXPIRY_MARGIN_MS) leases.delete(key);
}

/**
 * Build a distinct host projection. The approving caller attests that stableSystem is
 * cacheable, product-owned text, not session data; match the actual wire equals that
 * full text. Google does NOT permit a second system instruction/tool policy on hits.
 * Never send contents, which could include user messages, files, memory, or runtime context.
 */
export function planManagedGoogleCache(cfg: VendorConfig, uncachedWire: Wire, proof: StableSystemCacheProof): GoogleCachePlan {
  const owner = identity(cfg);
  const prefix = prefixOf(uncachedWire);
  const stableSystem = readStableSystemCacheProof(proof);
  if (uncachedWire.cachedContent !== undefined || !stableSystem?.trim() ||
    JSON.stringify(prefix.systemInstruction) !== JSON.stringify({ parts: [{ text: stableSystem }] })) {
    throw Error("GOOGLE_CACHE_STABLE_PREFIX_UNPROVEN");
  }
  if (Buffer.byteLength(JSON.stringify(prefix), "utf8") > MAX_PREFIX_BYTES) throw Error("GOOGLE_CACHE_PREFIX_TOO_LARGE");
  const model = "models/" + normalizeGoogleGenAiModel(cfg.model);
  const endpoint = googleGenAiBaseUrl(cfg.baseUrl) + "/cachedContents";
  const body = JSON.stringify({ model, ...prefix, ttl: TTL_SECONDS + "s" });
  const handle = Object.freeze({ endpoint, body, digest: fingerprint(JSON.stringify([endpoint, body])) });
  plans.set(handle, { key: keyOf(owner, prefix), configIdentity: owner,
    hasTools: Array.isArray(prefix.tools) && prefix.tools.length > 0, model, used: false });
  return handle;
}

/** Requires a distinct Main authorization/claim for this exact cache creation, never a model-send claim. */
export async function sendManagedGoogleCache(plan: GoogleCachePlan, cfg: VendorConfig, authorize: Authorize, signal?: AbortSignal): Promise<void> {
  const state = plans.get(plan);
  if (!state || state.used || state.configIdentity !== identity(cfg)) throw Error("GOOGLE_CACHE_CREATE_UNAUTHORIZED");
  state.used = true;
  const started = ttlNow();
  signal?.throwIfAborted();
  prune(started);
  if (leases.has(state.key)) return;
  if (creating.has(state.key)) throw Error("GOOGLE_CACHE_CREATE_IN_PROGRESS");
  creating.add(state.key);
  try { await createLease(plan, cfg, state, authorize, started, signal); }
  finally { creating.delete(state.key); }
}

async function createLease(plan: GoogleCachePlan, cfg: VendorConfig, state: PlanState, authorize: Authorize, started: number, signal?: AbortSignal): Promise<void> {
  const bounded = AbortSignal.timeout(15_000);
  const pending = signal ? AbortSignal.any([signal, bounded]) : bounded;
  let sent: Promise<Response> | undefined;
  let lease: ReturnType<typeof reserveTaskWire>;
  const approved = await authorize(plan, () => {
    if (sent || pending.aborted || state.configIdentity !== identity(cfg)) throw Error("GOOGLE_CACHE_CREATE_UNAUTHORIZED");
    lease = reserveTaskWire(plan.body, 0, pending);
    return sent = fetch(new Request(plan.endpoint, {
      method: "POST", redirect: "error", signal: pending, body: plan.body,
      headers: { "Content-Type": "application/json", ...hostAuthenticationHeaders("x-goog-api-key", cfg.apiKey.trim()) },
    }));
  });
  pending.throwIfAborted();
  if (!sent || approved !== await sent || !approved.ok) {
    await approved.body?.cancel().catch(() => undefined);
    throw Error("GOOGLE_CACHE_CREATE_REJECTED");
  }
  const result = await approved.json() as { name?: unknown; model?: unknown; expireTime?: unknown; usageMetadata?: { totalTokenCount?: unknown } };
  pending.throwIfAborted();
  if (state.configIdentity !== identity(cfg)) throw Error("GOOGLE_CACHE_PROFILE_CHANGED");
  const tokenCount = result?.usageMetadata?.totalTokenCount;
  const expiresAt = typeof result?.expireTime === "string" ? Date.parse(result.expireTime) : NaN;
  if (typeof result?.name !== "string" || !NAME.test(result.name) || result.model !== state.model ||
    !Number.isFinite(expiresAt) || expiresAt < ttlNow() + EXPIRY_MARGIN_MS ||
    expiresAt > started + TTL_SECONDS * 1000 + EXPIRY_MARGIN_MS ||
    typeof tokenCount !== "number" || !Number.isSafeInteger(tokenCount) || tokenCount < 1 || tokenCount > MAX_CACHE_TOKENS) {
    throw Error("GOOGLE_CACHE_RECEIPT_INVALID");
  }
  lease?.settle({ input: tokenCount, output: 0 });
  prune(ttlNow());
  if (leases.size >= LIMIT && !leases.has(state.key)) leases.delete(leases.keys().next().value!);
  leases.set(state.key, Object.freeze({ key: state.key, name: result.name, expiresAt: Math.min(expiresAt, started + TTL_SECONDS * 1000), tokenCount, hasTools: state.hasTools }));
}

/** Same-content hits only. Leave original bytes untouched when policy, profile, or expiry changes. */
export function applyManagedGoogleCache(wire: Wire, cfg: VendorConfig): Wire {
  let owner: string;
  try { owner = identity(cfg); } catch { return wire; }
  prune(ttlNow());
  const lease = leases.get(keyOf(owner, prefixOf(wire)));
  if (!lease) return wire;
  const { systemInstruction: _system, tools: _tools, toolConfig: _policy, ...dynamic } = wire;
  return { cachedContent: lease.name, ...dynamic };
}

/** Trusted counted metadata. Do not accept arbitrary cachedContent handles or include them in logs. */
export function readManagedGoogleCache(wire: Wire, cfg: VendorConfig): Receipt | undefined {
  if (wire.cachedContent === undefined) return undefined;
  const owner = identity(cfg);
  prune(ttlNow());
  if (wire.systemInstruction !== undefined || wire.tools !== undefined || wire.toolConfig !== undefined) {
    throw Error("GOOGLE_CACHE_POLICY_CONFLICT");
  }
  const lease = [...leases.values()].find(candidate => candidate.key.startsWith(owner + ":") && candidate.name === wire.cachedContent);
  if (!lease) throw Error("GOOGLE_CACHE_RECEIPT_INVALID");
  return { tokenCount: lease.tokenCount, hasTools: lease.hasTools };
}

/** Prepare only an eligible stable prefix. A miss/changed policy cannot weaken the subsequent generation request. */
export function planGoogleCacheForRequest(adapter: ChatVendorAdapter, cfg: VendorConfig, req: ChatRequest, proof: StableSystemCacheProof): GoogleCachePlan | undefined {
  if (adapter.transport !== "google-genai" || req.model !== cfg.model || req.googleCachedContent !== undefined) return undefined;
  if (!readStableSystemCacheProof(proof)) return undefined;
  const wire = JSON.parse(adapter.buildRequest(req, cfg).body) as Wire;
  if (wire.cachedContent !== undefined) return undefined;
  try { return planManagedGoogleCache(cfg, wire, proof); }
  catch { return undefined; } // Ineligible profile/policy remains completely uncached.
}

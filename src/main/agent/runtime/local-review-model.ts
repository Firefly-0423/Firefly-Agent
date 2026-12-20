import { Agent, request } from "node:http";
import type { CodeReviewLocalModel } from "../../../shared/code-review-confirmation";
import { getCustomEndpointProvider, LOCAL_ENDPOINT_NO_AUTH } from "../../../shared/custom-endpoint-state";
import { currentTaskModelBudget, TASK_TOKEN_BUDGET_EXCEEDED, TASK_TOKEN_BUDGET_UNAVAILABLE } from "../../model/context/task-model-budget";
import { contextFail } from "../../model/context/context-contracts";
import { reserveTaskWire } from "../../model/providers/task-budget-wire";
import type { SavedModelProfile } from "../../model/config/model-catalog";
import type { OfflineReviewerRequest } from "./independent-reviewer-offline";

export const LOCAL_REVIEW_WINDOW_LIMIT = 65_536;
const REPLY_LIMIT = 16_384;
const REVIEW_PATH = "/v1/chat/completions";
const literalOrigin = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/u;
export const isLocalReviewProfileId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !/[^\w-]/u.test(value);
type PinnedLocalReviewModel = CodeReviewLocalModel & Readonly<{ window: number }>;

export function getLocalReviewModels(profiles: readonly SavedModelProfile[]): readonly PinnedLocalReviewModel[] {
  const seen = new Map<string, number>();
  for (const item of profiles) seen.set(item.id, (seen.get(item.id) ?? 0) + 1);
  return profiles.flatMap(profile => {
    const { id, explicitTransport, model, apiKey, provider, baseUrl, contextWindowTokens } = profile;
    if (!isLocalReviewProfileId(id) || seen.get(id) !== 1 ||
      provider !== getCustomEndpointProvider("local") || explicitTransport !== "openai" ||
      apiKey !== "" && apiKey !== LOCAL_ENDPOINT_NO_AUTH || !/^[^\x00-\x1f\x7f]{1,128}$/u.test(model) ||
      model !== model.trim() || !Number.isSafeInteger(contextWindowTokens) || contextWindowTokens! < 1024) return [];
    const origin = baseUrl.replace(/\/v1\/?$/u, "");
    const allowed = literalOrigin.exec(origin);
    if (!/^\/v1\/?$/u.test(baseUrl.slice(origin.length)) || !allowed || allowed[0] !== origin || Number(allowed[2]) > 65_535) return [];
    const label = profile.displayName?.trim().slice(0, 100) || model;
    return [Object.freeze({ profileId: id, label, modelId: model, url: origin + REVIEW_PATH,
      window: Math.min(contextWindowTokens!, LOCAL_REVIEW_WINDOW_LIMIT) })];
  }).slice(0, 32);
}

export function prepareLocalReviewWire(input: OfflineReviewerRequest, model: PinnedLocalReviewModel, maxOutput: number) {
  const cap = Math.min(maxOutput, input.maxOutputTokens, 512, Math.floor(model.window / 4));
  if (!Number.isSafeInteger(cap) || cap <= 0) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
  const body = JSON.stringify({
    model: model.modelId, messages: [
      { role: "system", content: input.instruction },
      { role: "user", content: JSON.stringify(input.files) },
    ], stream: false, max_tokens: cap,
  });
  if (Buffer.byteLength(body, "utf8") + 256 + cap > Math.min(model.window, LOCAL_REVIEW_WINDOW_LIMIT)) contextFail(TASK_TOKEN_BUDGET_EXCEEDED);
  return { body, cap };
}

function postLocalReview(url: string, body: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const origin = url.slice(0, -REVIEW_PATH.length);
  const addr = literalOrigin.exec(origin);
  if (!url.endsWith(REVIEW_PATH) || !addr || addr[0] !== origin || Number(addr[2]) > 65_535) throw Error("LOCAL_REVIEW_DESTINATION");
  const ipv6 = addr[1] === "[::1]";
  // No browser session, ambient proxy, redirect handling, DNS name, credential, or retry.
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  return new Promise<string>((resolve, reject) => {
    const req = request({ agent, hostname: ipv6 ? "::1" : "127.0.0.1", family: ipv6 ? 6 : 4,
      port: Number(addr[2]), method: "POST", path: REVIEW_PATH, signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body, "utf8") } }, response => {
      const chunks: Buffer[] = [];
      let received = 0;
      if (response.statusCode !== 200 || Number(response.headers["content-length"]) > REPLY_LIMIT) {
        response.destroy();
        reject(Error("LOCAL_REVIEW_SERVER_RESPONSE"));
        return;
      }
      response.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > REPLY_LIMIT) {
          response.destroy();
          reject(Error("LOCAL_REVIEW_SERVER_RESPONSE"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("aborted", () => reject(Error("LOCAL_REVIEW_SERVER_RESPONSE")));
      response.once("error", reject);
      response.once("end", () => {
        try { signal.throwIfAborted(); resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, received))); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
    req.end(body);
  }).finally(() => agent.destroy());
}

const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const invalid = () => new Error("LOCAL_REVIEW_INVALID_REPLY");
const asCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export async function runLocalReviewModel(input: OfflineReviewerRequest, model: PinnedLocalReviewModel,
  signal: AbortSignal, assertCurrent: () => void): Promise<unknown> {
  const budget = currentTaskModelBudget();
  if (!budget) contextFail(TASK_TOKEN_BUDGET_UNAVAILABLE);
  const { body, cap } = prepareLocalReviewWire(input, model, budget.maxOutput);
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  assertCurrent();
  const attempt = reserveTaskWire(body, cap, lifetime);
  try {
    assertCurrent();
    const raw = await postLocalReview(model.url, body, lifetime);
    assertCurrent();
    let packet: Record<string, unknown> | undefined;
    try { packet = asRecord(JSON.parse(raw)); } catch { throw invalid(); }
    if (!packet || packet.error) throw invalid();
    const usage = asRecord(packet.usage);
    const usedInput = asCount(usage?.prompt_tokens), usedOutput = asCount(usage?.completion_tokens);
    if (usedInput !== undefined && usedOutput !== undefined) attempt?.settle({ input: usedInput, output: usedOutput });
    if (usedOutput !== undefined && usedOutput > cap) throw invalid();
    if (!Array.isArray(packet.choices) || packet.choices.length !== 1) throw invalid();
    const choice = asRecord(packet.choices[0]), message = asRecord(choice?.message);
    if (choice?.finish_reason !== "stop" || message?.role !== "assistant" || message.refusal ||
      message.function_call || message.tool_calls && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0) ||
      typeof message.content !== "string") throw invalid();
    let findings: Record<string, unknown> | undefined;
    try { findings = asRecord(JSON.parse(message.content)); } catch { throw invalid(); }
    if (!findings || Object.keys(findings).length !== 1 || !Object.hasOwn(findings, "findings")) throw invalid();
    return findings;
  } finally { attempt?.settle(); }
}

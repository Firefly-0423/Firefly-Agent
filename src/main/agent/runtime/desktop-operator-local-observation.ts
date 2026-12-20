import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import { currentTaskModelBudget, TASK_TOKEN_BUDGET_UNAVAILABLE } from "../../model/context/task-model-budget";
import { getAdapterForConfig } from "../../model/providers";
import { reserveTaskSerializedBody, serializedOutputCap, settleTaskWire } from "../../model/providers/task-budget-wire";
import type { VendorConfig, HttpRequest } from "../../model/providers/types";
import type { DesktopOperatorWindow } from "./desktop-operator-window";

export type LocalDesktopObservationSender = (request: HttpRequest & { redirect: "error" }, signal: AbortSignal) => Promise<Response>;
export type LocalDesktopObservationReceipt = Readonly<{ state: "observed"; matched: boolean }> |
  Readonly<{ state: "proposed-click"; x: number; y: number }>;

const MAX_RESPONSE_BYTES = 16 * 1024;
const RESPONSE_RULE = "\n固定 JSON 回执：{\"state\":\"observed\",\"matched\":true或false}，绝不复述画面内容。";
const CLICK_RULE = "\n只在用户明确要求点击且最后一张图能确认目标时，可建议一次普通点击：{\"state\":\"proposed-click\",\"x\":最后一张图的横像素,\"y\":最后一张图的纵像素}。使用图片自身的像素尺寸，不是显示器硬件分辨率。建议不是执行或批准。禁止建议任何其他动作。";
const invalidReply = () => new Error("DESKTOP_OPERATOR_REPLY_INVALID");
const noLocalModel = () => new Error("DESKTOP_OPERATOR_LOCAL_MODEL_REQUIRED");

export function requireLocalDesktopObservationOrigin(model: VendorConfig): string {
  if (model.explicitTransport !== "openai" || model.provider !== getCustomEndpointProvider("local")
    || model.apiKey !== "" || !model.model.trim() || model.model.length > 128) throw noLocalModel();
  try {
    const base = new URL(model.baseUrl);
    if ((base.hostname !== "127.0.0.1" && base.hostname !== "[::1]")
      || (base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password || base.search || base.hash) throw noLocalModel();
    return base.origin;
  } catch { throw noLocalModel(); }
}

// No logs or retries, including on a remotely supplied verbose error. The
// calling Main test scope supplies the transport; there is no ambient fetch.
async function readSmallJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const body = response.body;
  if (!response.ok || response.redirected || !body || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    // Release a body that cannot be accepted without pulling or recording it.
    if (body) await body.cancel().catch(() => {});
    signal.throwIfAborted();
    throw response.ok ? invalidReply() : new Error("DESKTOP_OPERATOR_HTTP_REJECTED");
  }
  const reader = body.getReader();
  let cleanup: Promise<void> | undefined;
  const cancel = () => cleanup ??= Promise.resolve().then(() => reader.cancel());
  const cancelOnAbort = () => { void cancel().catch(() => {}); };
  signal.addEventListener("abort", cancelOnAbort, { once: true });
  let n = 0;
  const pieces: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if ((n += value.length) > MAX_RESPONSE_BYTES) throw invalidReply();
      pieces.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pieces, n)));
  } catch {
    signal.throwIfAborted();
    throw invalidReply();
  } finally {
    signal.removeEventListener("abort", cancelOnAbort);
    try { await cancel(); }
    catch {
      signal.throwIfAborted();
      throw invalidReply();
    } finally { reader.releaseLock(); }
  }
}

/** A narrow local, tool-free observation only. It is not a desktop action or
 * an external provider entry; an existing Main owner must bind the window. */
export async function runDesktopOperatorLocalObservation(
  window: DesktopOperatorWindow, model: VendorConfig, signal: AbortSignal, send: LocalDesktopObservationSender,
  allowClick = false,
): Promise<LocalDesktopObservationReceipt> {
  const origin = requireLocalDesktopObservationOrigin(model);
  const budget = currentTaskModelBudget();
  if (!budget) throw new Error(TASK_TOKEN_BUDGET_UNAVAILABLE);
  signal.throwIfAborted();
  const adapter = getAdapterForConfig(model);
  if (adapter.transport !== "openai") throw noLocalModel();

  let wire: Omit<HttpRequest, "body"> | undefined;
  const prepared = window.prepare((messages, availableOutput) => {
    const maxTokens = Math.min(availableOutput, budget.maxOutput);
    const clean = messages.map(message => message.role === "system" && typeof message.content === "string"
      ? { ...message, content: message.content + RESPONSE_RULE + (allowClick ? CLICK_RULE : "") } : message);
    const { body, headers, method, url } = adapter.buildRequest({
      model: model.model, messages: clean, stream: false, maxTokens,
    }, model);
    const destination = new URL(url);
    if (destination.origin !== origin || destination.username || destination.password || destination.search || destination.hash
      || method !== "POST" || Object.keys(headers).some(name => /^(authorization|x-api-key|cookie)$/iu.test(name))
      || serializedOutputCap(JSON.parse(body) as Record<string, unknown>, adapter.transport) !== maxTokens) throw noLocalModel();
    wire = { method, url, headers };
    return body;
  });
  if (!wire) throw noLocalModel();
  const body = prepared.body;
  const reservation = reserveTaskSerializedBody(body, adapter.transport, signal);
  prepared.assertCurrent();
  signal.throwIfAborted();
  let response: Response;
  try { response = await send({ ...wire, body, redirect: "error" }, signal); }
  catch { signal.throwIfAborted(); throw new Error("DESKTOP_OPERATOR_TRANSPORT_UNAVAILABLE"); }
  const result = adapter.parseResponse(await readSmallJson(response, signal));
  if (!signal.aborted) settleTaskWire(reservation, result.usage, adapter.transport);
  prepared.assertCurrent();
  signal.throwIfAborted();
  if (result.toolCalls?.length || result.safety?.blockReason || typeof result.text !== "string" || result.text.length > 256)
    throw invalidReply();
  let dto: unknown;
  try { dto = JSON.parse(result.text); } catch { throw invalidReply(); }
  if (!dto || typeof dto !== "object" || Array.isArray(dto)) throw invalidReply();
  const checked = dto as Record<string, unknown>;
  const coordinate = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 32_768;
  if (allowClick && Object.keys(checked).length === 3 && Object.hasOwn(checked, "state")
    && Object.hasOwn(checked, "x") && Object.hasOwn(checked, "y") && checked.state === "proposed-click"
    && coordinate(checked.x) && coordinate(checked.y))
    return Object.freeze({ state: "proposed-click", ...prepared.toOriginalPoint(checked.x, checked.y) });
  if (Object.keys(checked).length !== 2 || !Object.hasOwn(checked, "state") || !Object.hasOwn(checked, "matched")
    || checked.state !== "observed" || typeof checked.matched !== "boolean") throw invalidReply();
  return Object.freeze({ state: "observed", matched: checked.matched });
}

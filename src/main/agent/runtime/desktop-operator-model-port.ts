import type { ScreenAction } from "../../platform/computer-use/desktop-action";
import { contextFail } from "../../model/context/context-contracts";
import { dispatchPreparedModelCall, prepareModelCall, type PreparedModelCall } from "../../model/providers/prepared-model-call";
import type { ChatMessage, VendorConfig } from "../../model/providers/types";
import type { MainMemoryRun } from "../loop/run-ports";
import { resolveMemoryCounter } from "../memory-runtime/model-counting";
import {
  createDesktopOperatorWindow, DESKTOP_OPERATOR_MAX_WINDOW,
  type DesktopOperatorFrame, type DesktopOperatorPrepared, type DesktopOperatorWindowOptions,
} from "./desktop-operator-window";

type Options = {
  objective: string;
  contextWindowTokens: number;
  config: VendorConfig;
  signal: AbortSignal;
  validateCurrent(): void;
  preview?: DesktopOperatorWindowOptions["preview"];
};

export interface IndependentDesktopModel {
  model: MainMemoryRun;
  receive(frame: DesktopOperatorFrame): boolean;
  action(snapshotId: string, action: ScreenAction): ScreenAction | undefined;
  end(finished: boolean): void;
}

/** March 7 alone owns these model turns and frame receipts. No image enters the
 * ordinary Work message list, run checkpoints, tool results, or diagnostics. */
export function createIndependentDesktopModel(options: Options): IndependentDesktopModel {
  const { config } = options;
  const owner = new AbortController();
  const lifetime = AbortSignal.any([options.signal, owner.signal]);
  const limit = Math.min(DESKTOP_OPERATOR_MAX_WINDOW, options.contextWindowTokens);
  const output = Math.min(2_048, Math.floor(limit / 4));
  const guard = () => {
    lifetime.throwIfAborted();
    options.validateCurrent();
  };
  const open = () => {
    try { guard(); return true; }
    catch { return false; }
  };
  const window = createDesktopOperatorWindow({
    objective: options.objective,
    doneWhen: "只完成用户给出的任务，并以最新画面确认动作结果；无法确认时如实停止。",
    modelContextWindow: limit, maxOutputTokens: output, signal: lifetime, stillAuthorized: open,
    preview: options.preview,
  });
  let state: "unobserved" | "observed" | "finished" | "revoked" = "unobserved";
  let admittedView: DesktopOperatorPrepared | undefined;
  function end(finished: boolean) {
    if (state === "revoked" || state === "finished") return;
    state = finished ? "finished" : "revoked";
    admittedView = undefined;
    window.close();
  }

  return {
    receive(frame) {
      if (!open() || state === "finished" || state === "revoked" || !window.observe(frame)) return false;
      admittedView = undefined;
      state = "observed";
      return true;
    },
    action(snapshotId, next) {
      const view = admittedView;
      if (!open() || state !== "observed" || !view || view.latestSnapshotId !== snapshotId) return;
      admittedView = undefined;
      try {
        view.assertCurrent();
        if (!("x" in next)) return next;
        const origin = view.toOriginalPoint(next.x, next.y);
        if (next.kind !== "drag") return { ...next, ...origin };
        const to = view.toOriginalPoint(next.toX, next.toY);
        return { ...next, ...origin, toX: to.x, toY: to.y };
      } catch { return; }
    },
    end,
    model: {
      bindSink() { return contextFail("MEMORY_CONTEXT_STREAM_SINK_DENIED"); },
      async call(wire) {
        guard();
        if (state === "revoked" || wire.config !== config) return contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
        const signal = AbortSignal.any([lifetime, ...(wire.signal ? [wire.signal] : [])]);
        // Do not accept an attachment, ordinary Work observation or injected image.
        if (wire.request.messages.some(row => Array.isArray(row.content) && row.content.some(block => block.type !== "text")))
          return contextFail("MEMORY_CONTEXT_OBSERVATION_INVALID");
        const capability = resolveMemoryCounter(config, 1, { mode: "estimate", validateCurrent: guard,
          ...(wire.adapter.transport === "ollama-native" ? { maxContextTokens: limit, reservedOutputTokens: output } : {}) }).capability;
        const { providerId, model, transport, framingVersion } = capability;
        const prepare = (frames?: ChatMessage): PreparedModelCall => prepareModelCall(wire.adapter, {
          ...wire.request, maxTokens: output,
          messages: frames ? [...wire.request.messages, frames] : wire.request.messages,
        }, config, { providerId, model, transport, framingVersion }, {
          validateCurrent: guard, persistDiagnostics: false,
          ...(transport === "ollama-native" ? { ollamaContextTokens: limit } : {}),
        });

        let wireCall: PreparedModelCall | undefined;
        let frameView: DesktopOperatorPrepared | undefined;
        const hasFrames = state === "observed";
        admittedView = undefined;
        if (hasFrames) {
          frameView = window.prepare((messages, _outputTokens, size) => {
            const picture = messages.find(row => row.role === "user" && Array.isArray(row.content));
            if (!picture || !Array.isArray(picture.content) || !size) return contextFail("MEMORY_CONTEXT_OBSERVATION_INVALID");
            wireCall = prepare({ ...picture, content: [
              { type: "text", text: `最新画面的实际像素尺寸是 ${size.width}×${size.height}；鼠标坐标只按这张图计算。` },
              ...picture.content,
            ] });
            return wireCall.serializedBody;
          });
        } else wireCall = prepare();
        if (!wireCall || wireCall.request.inputTypes.includes("image") !== hasFrames)
          return contextFail("MEMORY_CONTEXT_OBSERVATION_INVALID");
        const maxOutput = wireCall.request.maxOutputTokens;
        if (!maxOutput || maxOutput > output || Buffer.byteLength(wireCall.serializedBody, "utf8") + 256 + output > limit)
          return contextFail("MEMORY_CONTEXT_BUDGET_EXCEEDED");
        const check = () => {
          signal.throwIfAborted(); guard();
          if (state === "revoked") return contextFail("MEMORY_CONTEXT_OBSERVATION_STALE");
          frameView?.assertCurrent();
        };
        check();
        const response = await dispatchPreparedModelCall({
          prepared: wireCall, config, signal, allowRetries: false,
          timeoutMs: Math.min(wire.timeoutMs || 90_000, 90_000),
          guardSend: send => { check(); return send(); },
          onDelta: delta => { check(); wire.onDelta?.(delta); },
        });
        check();
        if ((response.toolCalls?.length ?? 0) > 1) return contextFail("MEMORY_CONTEXT_CALL_FAILED");
        admittedView = frameView;
        return response;
      },
      async close() { end(false); owner.abort(); },
    },
  };
}

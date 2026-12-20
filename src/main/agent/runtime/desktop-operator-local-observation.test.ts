import Http from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { VendorConfig, HttpRequest } from "../../model/providers/types";
import { runInTaskModelBudget, type TaskModelBudget } from "../../model/context/task-model-budget";
import { createDesktopOperatorWindow } from "./desktop-operator-window";
import { runDesktopOperatorLocalObservation } from "./desktop-operator-local-observation";

const model: VendorConfig = {
  provider: "自定义端点（本地）", explicitTransport: "openai", model: "desktop-observation-fixture",
  apiKey: "", baseUrl: "http://127.0.0.1:19212/v1",
};
const reply = () => new Response(JSON.stringify({
  choices: [{ message: { role: "assistant", content: JSON.stringify({ state: "observed", matched: true }) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 310, completion_tokens: 7 },
}));
function setup() {
  const stopped = new AbortController();
  const lane = createDesktopOperatorWindow({
    objective: "Check the number on the selected isolated sample window", doneWhen: "Return an observation receipt",
    modelContextWindow: 300_000, maxOutputTokens: 700, signal: stopped.signal, stillAuthorized: () => true,
  });
  lane.observe({ snapshotId: "display-1", png: Buffer.from("test-only synthetic pixels"), valid: () => true });
  const settle = vi.fn();
  const reserve = vi.fn(() => ({ settle }));
  const budget: TaskModelBudget = { reserve, maxOutput: 35 };
  const send = vi.fn(async (_request: HttpRequest, _signal: AbortSignal) => reply());
  return { lane, stopped, send, reserve, settle, run: <T>(fn: () => T) => runInTaskModelBudget(budget, fn) };
}
describe("Desktop Operator local observation wire", () => {
  it("uses the real adapter with bounded private messages, shares task budget, and returns only the fixed receipt", async () => {
    const { lane, stopped, send, reserve, settle, run } = setup();
    const result = await run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send));
    expect(result).toEqual({ state: "observed", matched: true });
    const sent = send.mock.calls[0][0];
    const req = JSON.parse(sent.body);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent.url).toBe("http://127.0.0.1:19212/v1/chat/completions");
    expect(sent.headers).not.toHaveProperty("Authorization");
    expect(req).toMatchObject({ model: model.model, max_tokens: 35, stream: false });
    expect(req.tools).toBeUndefined();
    expect(req.messages.map(({role}: {role:string})=>role)).toEqual(["system","user"]);
    expect(reserve).toHaveBeenCalledWith({
      estimatedInput: Buffer.byteLength(sent.body,"utf8") + 256, maxOutput: 35, signal: stopped.signal,
    });
    expect(settle).toHaveBeenCalledTimes(1);
  });
  it.each([
    { ...model, baseUrl: "https://example.test/v1" }, { ...model, baseUrl: "http://localhost:19212/v1" },
    { ...model, apiKey: "fixture-disallowed-credential" }, { ...model, baseUrl: "http://127.0.0.1:19212/v1?key=fake" },
  ])("does not send outside a credential-free numeric local target", async config => {
    const { lane, stopped, send, reserve, run } = setup();
    await expect(run(() => runDesktopOperatorLocalObservation(lane, config, stopped.signal, send))).rejects.toThrow("DESKTOP_OPERATOR_LOCAL_MODEL_REQUIRED");
    expect(send).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });
  it("cannot send without the existing authoritative total budget", async () => {
    const { lane, stopped, send } = setup();
    await expect(runDesktopOperatorLocalObservation(lane, model, stopped.signal, send)).rejects.toThrow("MEMORY_TASK_TOKEN_BUDGET_UNAVAILABLE");
    expect(send).not.toHaveBeenCalled();
  });
  it("does not continue if the scope is revoked during reservation", async () => {
    const { lane, stopped, send, reserve, settle, run } = setup();
    reserve.mockImplementationOnce(() => { lane.close(); return { settle }; });
    await expect(run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send))).rejects.toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
    expect(send).not.toHaveBeenCalled();
  });
  it("does not deliver an observation after the approved frame changes during the request", async () => {
    const { lane, stopped, send, run } = setup();
    send.mockImplementationOnce(async () => {
      lane.observe({ snapshotId: "display-2", png: Buffer.from("another controlled fixture"), valid: () => true });
      return reply();
    });
    await expect(run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send))).rejects.toThrow("DESKTOP_OPERATOR_SCOPE_UNAVAILABLE");
  });
  it("rejects extra fields and tool replies instead of echoing content or starting another action", async () => {
    const { lane, stopped, send, run } = setup();
    send.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: '{"state":"observed","matched":true,"extra":"synthetic unchanged context"}',
        tool_calls: [{ type: "function", id: "unexpected", function: { name: "not-registered", arguments: "{}" } }] }, finish_reason:"tool_calls" }],
    })));
    await expect(run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send))).rejects.toThrow("DESKTOP_OPERATOR_REPLY_INVALID");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("distinguishes HTTP refusal without exposing the provider response or replaying the request", async () => {
    const { lane, stopped, send, reserve, run } = setup();
    send.mockResolvedValueOnce(new Response("SYNTHETIC_PRIVATE_ERROR_DETAIL", {status: 502}));
    await expect(run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send)))
      .rejects.toThrow(/^DESKTOP_OPERATOR_HTTP_REJECTED$/u);
    expect(send).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
  });

  it.each([true, false])("reads a fixed model click proposal only when allowed (%s), without granting any tool", async (allowClick) => {
    const { lane, stopped, send, run } = setup();
    send.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: '{"state":"proposed-click","x":10,"y":8}' }, finish_reason: "stop" }],
    })));
    const pending = run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send, allowClick));
    if (allowClick) await expect(pending).resolves.toEqual({ state: "proposed-click", x: 10, y: 8 });
    else await expect(pending).rejects.toThrow("DESKTOP_OPERATOR_REPLY_INVALID");
    expect(JSON.parse(send.mock.calls[0]![0].body).tools).toBeUndefined();
  });

  it("uses the real host loopback API and returns a receipt without giving the endpoint any write tools", async () => {
    const { lane, stopped, run } = setup();
    const arrived: { header?: string; keys?: string[]; roles?: unknown[]; messageBytes?: number } = {};
    const server = Http.createServer(async (req,res) => {
      try {
        if (req.url !== "/v1/chat/completions" || req.method !== "POST") { res.writeHead(404).end(); return; }
        const chunks: Buffer[] = [];
        for await (const piece of req) chunks.push(Buffer.from(piece));
        const body = Buffer.concat(chunks);
        const sent = JSON.parse(body.toString("utf8"));
        arrived.header = req.headers.authorization;
        arrived.keys = Object.keys(sent).sort();
        arrived.roles = sent.messages.map((m: { role: string }) => m.role);
        arrived.messageBytes = body.length;
        res.writeHead(200,{"Content-Type":"application/json"})
          .end(JSON.stringify({choices:[{message:{role:"assistant",content:"{\"state\":\"observed\",\"matched\":false}"}}]}));
      } catch { res.writeHead(500).end(); }
    });
    try {
      await new Promise<void>((resolve,reject) => {
        server.once("error",reject); server.listen(0,"127.0.0.1",resolve);
      });
      const port = (server.address() as {port:number}).port;
      const actual = await run(() => runDesktopOperatorLocalObservation(lane, {...model,baseUrl:"http://127.0.0.1:" + port + "/v1"},
        stopped.signal,(wire,signal) => fetch(wire.url,{...wire,signal})));
      expect(actual).toEqual({state:"observed",matched:false});
      expect(arrived).toEqual({header:undefined,roles:["system","user"],
        keys:["max_tokens","messages","model","stream"],messageBytes:expect.any(Number)});
      expect((arrived.messageBytes ?? Infinity)+35+256).toBeLessThanOrEqual(65_536);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
  });
  it("interrupts an unfinished local observation stream when the owner cancels", async () => {
    const { lane, stopped, send, run } = setup();
    const cancelled = vi.fn();
    let reached!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    send.mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
      pull() { reached(); },
      cancel() { cancelled(); },
    }, { highWaterMark: 0 })));
    const guard = expect(run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send))).rejects.toMatchObject({ name: "AbortError" });
    await reading;
    stopped.abort();
    await guard;
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("waits for the one transport cleanup to finish before rejecting a cancelled response", async () => {
    const { lane, stopped, send, settle, run } = setup();
    let reached!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const cancel = vi.fn(() => cleanup);
    send.mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
      pull() { reached(); }, cancel,
    }, { highWaterMark: 0 })));
    let settled = false;
    const result = run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send));
    void result.then(() => { settled = true; }, () => { settled = true; });
    const check = expect(result).rejects.toMatchObject({ name: "AbortError" });
    try {
      await reading; stopped.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      expect(settle).not.toHaveBeenCalled();
    } finally { release(); await check; }
  });
  it.each(["non-success", "followed redirect", "oversized length"] as const)(
    "releases a %s response body without pulling any bytes", async mode => {
      const { lane, stopped, send, settle, run } = setup();
      let release!: () => void;
      const cleanup = new Promise<void>(resolve => { release = resolve; });
      const cancel = vi.fn(() => cleanup);
      const pull = vi.fn();
      const r = new Response(new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }), {
        status: mode === "non-success" ? 503 : 200,
        ...((mode === "oversized length") ? { headers: { "content-length": "16385" } } : {}),
      });
      if (mode === "followed redirect") Object.defineProperty(r, "redirected", { value: true });
      send.mockResolvedValueOnce(r);
      let settled = false;
      const result = run(() => runDesktopOperatorLocalObservation(lane, model, stopped.signal, send));
      void result.then(() => { settled = true; }, () => { settled = true; });
      const check = expect(result).rejects.toThrow(mode === "non-success" ? "DESKTOP_OPERATOR_HTTP_REJECTED" : "DESKTOP_OPERATOR_REPLY_INVALID");
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(pull).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        expect(settle).not.toHaveBeenCalled();
      } finally { release(); await check; }
    },
  );

});

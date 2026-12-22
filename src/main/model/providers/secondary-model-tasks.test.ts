import * as telemetry from "../../base/telemetry/otel-tracer";
import { afterEach, expect, it, vi } from "vitest";
import { createSecondaryModelTasks } from "./secondary-model-tasks";
const main = { summarizerProfileId: "short", classifierProfileId: "guard" };
const catalog = () => ({ modelProfiles: ["short", "guard"].map(id => ({
  id, model: id, baseUrl: "https://fixture.invalid/v1", provider: "fixture", apiKey: id + "-synthetic"
})) });
afterEach(() => vi.unstubAllGlobals());
it("sends each bounded operation only to its binding, without tool authority", async () => {
  const requests: { model: string; auth: string|null; tools?: unknown }[] = [];
  vi.stubGlobal("fetch", async (input: Request|string, options?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, options);
    expect(req.redirect).toBe("error");
    const body = await req.json() as { model: string; tools?: unknown };
    requests.push({...body, auth: req.headers.get("authorization")});
    return Response.json({ choices: [{message: {content: body.model === "short" ? "summary" : "review"}, finish_reason: "stop"}] });
  });
  const tasks = createSecondaryModelTasks(main, catalog);
  expect(await tasks.summarize([{role:"user", content:"example"}])).toBe("summary");
  expect(await tasks.classify("example")).toBe("review");
  expect(requests.map(({model, auth, tools}) => ({model,auth,tools}))).toEqual([
    { model:"short", auth:"Bearer short-synthetic", tools:undefined },
    { model:"guard", auth:"Bearer guard-synthetic", tools:undefined },
  ]);
});
it.each([
  ["openai", { choices:[{message:{content:"partial"},finish_reason:"length"}] }],
  ["anthropic", { content:[{type:"text",text:"partial"}],stop_reason:"max_tokens" }],
  ["responses", { status:"incomplete", incomplete_details:{reason:"content_filter"}, output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"partial"}]}] }],
  ["google-genai", { candidates:[{content:{role:"model",parts:[{text:"partial"}]},finishReason:"MAX_TOKENS"}] }],
] as const)("does not accept successful HTTP with incomplete %s summary", async (transport, reply) => {
  const fixture = catalog();
  const network = vi.fn(async () => Response.json(reply));
  vi.stubGlobal("fetch", network);
  const tasks = createSecondaryModelTasks(main, () => ({
    modelProfiles: fixture.modelProfiles.map(profile => ({
      ...profile, explicitTransport: transport,
      ...(transport === "google-genai" ? {baseUrl:"https://generativelanguage.googleapis.com/v1beta"} : {}),
    })),
  }));
  await expect(tasks.summarize([{role:"user", content:"fixture"}])).rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
  expect(network).toHaveBeenCalledTimes(1);
});
it("does not transmit protected summary inputs when the authorized send guard refuses", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const guard = vi.fn(async () => { throw Error("grant revoked"); });
  const tasks = createSecondaryModelTasks(main, catalog);
  await expect(tasks.summarize([{role:"user", content:"fixture"}], undefined, guard)).rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
  expect(guard).toHaveBeenCalledTimes(1);
  expect(network).not.toHaveBeenCalled();
});
it("rejects a batch above its request budget before any hosted send", async () => {
  const snapshot=catalog(), network=vi.fn(), guard=vi.fn();
  Object.assign(snapshot.modelProfiles[0],{contextWindowTokens:4096});
  vi.stubGlobal("fetch",network);
  const tasks=createSecondaryModelTasks(main,()=>snapshot);
  await expect(tasks.summarizeBatch([{role:"user",content:"normal text ".repeat(44_000)}],undefined,guard,()=>{}))
    .rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
  expect(guard).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it("does not retry after a temporary response on the bound target", async () => {
  const network = vi.fn(async () => Response.json({}, {status:503, headers: {"retry-after":"0"}}));
  vi.stubGlobal("fetch", network);
  const tasks = createSecondaryModelTasks(main, catalog);
  await expect(tasks.summarize([{role:"user", content:"fixture"}])).rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
  expect(network).toHaveBeenCalledTimes(1);
});
it("drops summaries from a profile changed while dispatch was in flight", async () => {
  const snapshot = catalog();
  const network = vi.fn(async () => {
    snapshot.modelProfiles[0].model = "rotated";
    return Response.json({choices:[{message:{content:"obsolete summary"},finish_reason:"stop"}]});
  });
  vi.stubGlobal("fetch", network);
  const tasks = createSecondaryModelTasks(main, () => snapshot);
  await expect(tasks.summarize([{role:"user", content:"fixture"}])).rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
  expect(network).toHaveBeenCalledTimes(1);
});
it("fails closed on unset, missing, and unavailable classifiers", async () => {
  const network = vi.fn().mockResolvedValue(Response.json({error:"private"}, {status:500}));
  vi.stubGlobal("fetch", network);
  expect(await createSecondaryModelTasks({}, catalog).classify("fixture")).toBe("unavailable");
  expect(await createSecondaryModelTasks({...main, classifierProfileId:"missing"}, catalog).classify("fixture")).toBe("unavailable");
  expect(network).not.toHaveBeenCalled();
  expect(await createSecondaryModelTasks(main, catalog).classify("fixture")).toBe("unavailable");
  expect(network).toHaveBeenCalledTimes(1);
});
it("dispatches classification from the selected saved primary only, and ignores a routing change in flight", async () => {
  const { classifyWithBoundModel } = await import("./secondary-model-tasks");
  const saved = catalog();
  saved.modelProfiles.push({ ...saved.modelProfiles[0], id: "primary", model: "primary", ...main });
  const fetcher = vi.fn(async (req: Request) => {
    expect((await req.json()).model).toBe("guard");
    expect(req.headers.get("authorization")).toBe("Bearer guard-synthetic");
    Object.assign(saved.modelProfiles[2], { classifierProfileId: "short" });
    return Response.json({ choices: [{ message: { content: "routine" }, finish_reason: "stop" }] });
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await classifyWithBoundModel("missing", "fixture", undefined, () => saved)).toBe("unavailable");
  expect(fetcher).not.toHaveBeenCalled();
  expect(await classifyWithBoundModel("primary", "fixture", undefined, () => saved)).toBe("unavailable");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not bill a summary if its binding changes inside the final send guard", async () => {
  const profiles = catalog();
  const spans = vi.spyOn(telemetry, "recordLlmSpan");
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  try {
    const tasks = createSecondaryModelTasks(main, () => profiles);
    await expect(tasks.summarize([{ role: "user", content: "fixture" }], undefined, async send => {
      profiles.modelProfiles[0].model = "changed";
      return send();
    })).rejects.toThrow("SECONDARY_SUMMARY_UNAVAILABLE");
    expect(network).not.toHaveBeenCalled();
    expect(spans).not.toHaveBeenCalled();
  } finally { spans.mockRestore(); }
});

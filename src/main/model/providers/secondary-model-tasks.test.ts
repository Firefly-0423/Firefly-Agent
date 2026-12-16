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

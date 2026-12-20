import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requestUserChoice } from "../../../platform/interaction/user-choice";
import { createMiniMaxCodingPlanTools } from "./minimax-coding-plan-tools";

vi.mock("../../../platform/interaction/user-choice", () => ({ requestUserChoice: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

const image = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);

async function withPendingApproval(test: (fixture: {
  approve: () => void;
  result: Promise<unknown>;
  fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
  run: AbortController;
}) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "firefly-minimax-approval-"));
  try {
    await fs.writeFile(path.join(root, "fixture.png"), image);
    const run = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return Response.json({ base_resp: { status_code: 0 }, content: "Synthetic vision result" });
    });
    let approve!: () => void;
    let notifyChoice!: () => void;
    const waitingForChoice = new Promise<void>(resolve => { notifyChoice = resolve; });
    vi.mocked(requestUserChoice).mockImplementationOnce(() => new Promise<string>(resolve => {
      approve = () => resolve("allow");
      notifyChoice();
    }));
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(delay => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException("Fixture deadline", "TimeoutError")), delay);
      return deadline.signal;
    });
    const [, vision] = createMiniMaxCodingPlanTools({ readKey: () => "public-synthetic-only", fetch });
    const result = Promise.resolve(vision.execute({ prompt: "Describe", image_source: "fixture.png" }, {
      userQuery: "Describe the image", resolvedWorkspaceRoot: root, signal: run.signal, runId: "test-run",
    }));
    // Catch while advancing timers; individual tests still assert the original promise outcome.
    void result.catch(() => {});
    await waitingForChoice;
    await test({ approve, result, fetch, run });
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(root, { recursive: true, force: true });
  }
}
describe("MiniMax host tools", () => {
  it("keeps the former public tool IDs and calls the fixed search API in Main", async () => {
    const fetch = vi.fn(async () => Response.json({ base_resp: { status_code: 0 }, organic: [{ title: "Synthetic result" }] }));
    const [search, vision] = createMiniMaxCodingPlanTools({ readKey: () => "public-synthetic-only", fetch });
    expect([search.id, vision.id]).toEqual(["minimax-web-search-web_search", "minimax-web-search-understand_image"]);
    expect(JSON.parse(String(await search.execute({ query: "fixture" })))).toMatchObject({ organic: [{ title: "Synthetic result" }] });
    const [url, init] = fetch.mock.calls[0] as unknown as [string | URL, RequestInit];
    expect(typeof url === "string" ? url : url.href).toBe("https://api.minimaxi.com/v1/coding_plan/search");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer public-synthetic-only");
    expect(init.redirect).toBe("error");
    expect(init.body).toBe('{"q":"fixture"}');
  });
  it("starts the provider deadline only after a workspace image approval lasting over 20 seconds", async () => {
    await withPendingApproval(async ({approve, result, fetch}) => {
      await vi.advanceTimersByTimeAsync(20_001);
      expect(fetch).not.toHaveBeenCalled();
      expect(AbortSignal.timeout).not.toHaveBeenCalled();
      approve();
      await expect(result).resolves.toBe("Synthetic vision result");
      expect(AbortSignal.timeout).toHaveBeenCalledExactlyOnceWith(20_000);
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it("never calls the image provider if the run is cancelled while waiting for approval", async () => {
    await withPendingApproval(async ({approve, result, fetch, run}) => {
      run.abort();
      approve();
      await expect(result).rejects.toMatchObject({name:"AbortError"});
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("preserves the image API without following an arbitrary local path or sending an unsupported image", async () => {
    const fixture = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
    const fetch = vi.fn(async () => Response.json({ base_resp: { status_code: 0 }, content: "Synthetic vision result" }));
    const fetchImage = vi.fn(async () => fixture);
    const [, vision] = createMiniMaxCodingPlanTools({ readKey: () => "public-synthetic-only", fetch, fetchImage });
    await expect(vision.execute({prompt:"Describe",image_source:"demo.png"})).rejects.toThrow("MINIMAX_IMAGE_WORKSPACE_REQUIRED");
    expect(fetch).not.toHaveBeenCalled();
    await expect(vision.execute({prompt:"Describe",image_source:"https://example.invalid/demo.png"})).resolves.toBe("Synthetic vision result");
    expect(fetchImage).toHaveBeenCalledExactlyOnceWith("https://example.invalid/demo.png", expect.any(AbortSignal));
    const [url, init] = fetch.mock.calls[0] as unknown as [string | URL, RequestInit];
    expect(typeof url === "string" ? url : url.href).toBe("https://api.minimaxi.com/v1/coding_plan/vlm");
    expect(JSON.parse(String(init.body))).toEqual({ prompt:"Describe", image_url:"data:image/png;base64," + fixture.toString("base64") });
  });
});

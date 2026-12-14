import { describe, expect, it, vi } from "vitest";
import { createMiniMaxCodingPlanTools } from "./minimax-coding-plan-tools";
describe("MiniMax host tools", () => {
  it("keeps the former public tool IDs and calls the fixed search API in Main", async () => {
    const fetch = vi.fn(async () => Response.json({ base_resp: { status_code: 0 }, organic: [{ title: "Synthetic result" }] }));
    const [search, vision] = createMiniMaxCodingPlanTools({ readKey: () => "public-synthetic-only", fetch });
    expect([search.id, vision.id]).toEqual(["minimax-web-search-web_search", "minimax-web-search-understand_image"]);
    expect(JSON.parse(String(await search.execute({ query: "fixture" })))).toMatchObject({ organic: [{ title: "Synthetic result" }] });
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe("https://api.minimaxi.com/v1/coding_plan/search");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer public-synthetic-only");
    expect(init.redirect).toBe("error");
    expect(init.body).toBe('{"q":"fixture"}');
  });
  it("preserves the image API without following an arbitrary local path or sending an unsupported image", async () => {
    const fixture = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
    const fetch = vi.fn(async () => Response.json({ base_resp: { status_code: 0 }, content: "Synthetic vision result" }));
    const fetchImage = vi.fn(async () => fixture);
    const [, vision] = createMiniMaxCodingPlanTools({ readKey: () => "public-synthetic-only", fetch, fetchImage });
    await expect(vision.execute({prompt:"Describe",image_source:"demo.png"})).rejects.toThrow("MINIMAX_IMAGE_WORKSPACE_REQUIRED");
    expect(fetch).not.toHaveBeenCalled();
    await expect(vision.execute({prompt:"Describe",image_source:"https://example.invalid/demo.png"})).resolves.toBe("Synthetic vision result");
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe("https://api.minimaxi.com/v1/coding_plan/vlm");
    expect(JSON.parse(String(init.body))).toEqual({ prompt:"Describe", image_url:"data:image/png;base64," + fixture.toString("base64") });
  });
});

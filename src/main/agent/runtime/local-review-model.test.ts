import { describe, expect, it } from "vitest";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import { TASK_TOKEN_BUDGET_EXCEEDED } from "../../model/context/task-model-budget";
import { getLocalReviewModels, prepareLocalReviewWire } from "./local-review-model";

const profile = {
  id: "fixture", provider: getCustomEndpointProvider("local"), explicitTransport: "openai" as const,
  apiKey: "", model: "fixture", baseUrl: "http://127.0.0.1:18080/v1", contextWindowTokens: 128_000,
};

describe("independent local reviewer request boundary", () => {
  it("includes exact UTF-8 expansion, framing reserve and output cap at the 64K limit", () => {
    const selected = getLocalReviewModels([profile])[0];
    // With the fixed two-message request, the empty patch costs 175 bytes. 21,531
    // Chinese characters add 64,593 bytes; the cap and framing reserve add 768.
    const patch = "中".repeat(21531);
    const input = { instruction: "review-only", files: [{ path: "src/a.ts", patch }], maxOutputTokens: 512 };
    const wire = prepareLocalReviewWire(input, selected, 512);
    expect(Buffer.byteLength(wire.body, "utf8") + 256 + wire.cap).toBe(65_536);
    expect(() => prepareLocalReviewWire({ ...input, files: [{ path: "src/a.ts", patch: patch + "a" }] }, selected, 512))
      .toThrow(TASK_TOKEN_BUDGET_EXCEEDED);
  });

  it.each([
    "http://127.0.0.1:18080/v1/wrong", "http://127.0.0.1:18080/v1?mode=fast",
    "http://127.0.0.1:18080/v1#info", "https://127.0.0.1:18080/v1",
    "http://localhost:18080/v1", "http://127.0.0.1/v1",
    "http://192.0.2.1:18080/v1", "http://0x7f000001:18080/v1",
    "http://127.0.0.1:18080\n/v1", "http://127.0.0.1:18080/v1\n",
  ])("does not offer an unsupported destination %s", baseUrl => {
    expect(getLocalReviewModels([{ ...profile, baseUrl }])).toEqual([]);
  });
});

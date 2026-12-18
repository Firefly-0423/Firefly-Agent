import { expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../model/providers/types";
import { ArtifactTurnWindow, executeLoadArtifact, LOAD_ARTIFACT_TOOL_ID } from "./load-artifact";
import { ARTIFACT_TURN_BYTES } from "./artifact-range";

const artifactRef = "artifact://v1/" + "a".repeat(64);
const call = (id: string, length = 4096) => ({ id, name: "load_artifact", arguments: JSON.stringify({ artifact_ref: artifactRef, length }) });

it("caps parallel reservations at a single turn's budget and does not put bytes in the stored receipt", async () => {
  const window = new ArtifactTurnWindow();
  const readArtifact = vi.fn(async ({ length }: { length: number }) => ({ artifactRef, byteOffset: 0, nextByteOffset: length,
    totalBytes: 21000, content: "P".repeat(length) }));
  const ctx = { conversationId: "peer", ownerSessionId: "owner", userQuery: "" };
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => executeLoadArtifact(call("r" + i), { readArtifact }, ctx, window)));
  expect(readArtifact.mock.calls.reduce((sum, [args]) => sum + args.length, 0)).toBe(ARTIFACT_TURN_BYTES);
  expect(results.filter(result => result.outcome === "success")).toHaveLength(4);
  expect(results.every(result => !result.output?.includes("PPP"))).toBe(true);
  const stored: ChatMessage = { role: "tool", name: LOAD_ARTIFACT_TOOL_ID, toolCallId: "r0", content: results[0].output! };
  window.attach(stored, results[0].artifactPage!);
  expect(window.take([stored])[0].content).toContain("PPP");
  expect(window.take([stored])[0].content).toBe(stored.content);
  expect(stored.content).not.toContain("PPP");
});

it("rejects policy-revoked work before reading and releases the budget when an artifact is absent", async () => {
  const window = new ArtifactTurnWindow();
  const readArtifact = vi.fn(async () => null);
  const ctx = { conversationId: "one", userQuery: "" };
  expect(await executeLoadArtifact(call("blocked"), { readArtifact }, ctx, window,
    () => ({ outcome: "not_executed", tool: "load_artifact", message: "blocked" }))).toMatchObject({ outcome: "not_executed" });
  expect(readArtifact).not.toHaveBeenCalled();
  for (let i = 0; i < 8; i++)
    expect(await executeLoadArtifact(call(String(i)), { readArtifact }, ctx, window)).toMatchObject({ outcome: "failure", category: "not_found" });
  expect(readArtifact).toHaveBeenCalledTimes(8);
});

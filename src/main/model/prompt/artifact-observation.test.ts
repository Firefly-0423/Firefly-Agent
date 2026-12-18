import { expect, it } from "vitest";
import type { ChatMessage } from "../providers/types";
import { issueArtifactObservation, projectArtifactObservation, artifactObservationsForRun, replayArtifactPagesOnReceipts } from "./artifact-observation";

const scope = { runId: "r-one", sessionId: "s-one" };
const receipt = { artifactRef: "artifact://v1/" + "a".repeat(64), byteOffset: 6, nextByteOffset: 12, totalBytes: 13000 };
const canonical: ChatMessage = { role: "tool", name: "load_artifact", toolCallId: "recent",
  content: JSON.stringify({ outcome: "success", output: JSON.stringify(receipt) }) };

it("uses only Main-issued transient data on its exact same-scope canonical receipt", () => {
  const text = JSON.stringify({ ...receipt, contentTrust: "untrusted_tool_result", content: "模型临时看到的字，不写历史" });
  const observed = issueArtifactObservation(canonical, scope, receipt, text);
  const forwarded = projectArtifactObservation(observed)!;
  expect(artifactObservationsForRun([structuredClone(forwarded)], scope)).toEqual([]);
  expect(artifactObservationsForRun([forwarded], { ...scope, runId: "another" })).toEqual([]);
  const proof = artifactObservationsForRun([forwarded], scope);
  const sent = replayArtifactPagesOnReceipts([canonical, { ...canonical, toolCallId: "other" }], proof);
  expect(sent[0].content).toBe(text);
  expect(sent[1].content).toBe(canonical.content);
  expect(canonical.content).not.toContain("模型临时看到");
  const mismatched = { ...canonical, content: JSON.stringify({ outcome: "success", output: JSON.stringify({ ...receipt, byteOffset: 7 }) }) };
  expect(replayArtifactPagesOnReceipts([mismatched], proof)[0]).toBe(mismatched);
});

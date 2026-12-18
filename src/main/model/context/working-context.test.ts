import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../providers/types";
import { AutoCompactionFuse, clearOldToolPayloads, earliestProtectedToolIndex, historicalSummaryTurnCount } from "./working-context";

const count = (text: string) => Math.ceil(text.length / 4);
const log = (length: number) => "x".repeat(length);
function pair(id: string, tool = "read_file", result: Record<string, unknown> = { outcome: "success", output: log(122_000) }): ChatMessage[] {
  return [
    { role: "assistant", toolCalls: [{ id, name: tool, arguments: "{}" }] },
    { role: "tool", name: tool, toolCallId: id, content: JSON.stringify(result) },
  ];
}
const tail = () => Array.from({ length: 4 }, (_, i) => pair(`recent-${i}`, "read_file", { outcome: "success", output: "recent" })).flat();
describe("Working Context Compiler: CacheAwareClear", () => {
  it("does not rewrite history below 30K reclaimable tokens even when recent payloads are huge", () => {
    const history = [...pair("old", "read_file", { outcome: "success", output: log(119_000) }), ...pair("recent"), ...tail().slice(0,6)];
    expect(clearOldToolPayloads(history,count)).toBe(history);
  });
  it("slims old paired successes in one batch, preserves refs/roles/IDs and never mutates ledger objects", () => {
    const artifactRef = `artifact://v1/${"a".repeat(64)}`;
    const old = pair("old", "read_file", { outcome:"success", output:log(122_000), artifactRef });
    const another = pair("another", "list_dir", { outcome:"success", output:log(1_500), fullOutputRef:"tool-result://run/ref" });
    const recent = tail();
    const original = [...old, ...another, ...recent];
    const projected = clearOldToolPayloads(original,count);
    expect(projected).not.toBe(original);
    expect(projected[0]).toBe(old[0]);
    expect(projected[1]).toMatchObject({ role:"tool", toolCallId:"old", name:"read_file" });
    expect(projected[1].content).toContain(artifactRef);
    expect(projected[1].content).not.toContain(log(100));
    expect(projected[3].content).toContain("tool-result://run/ref");
    expect(projected.slice(-8)).toEqual(recent);
    expect(original[1]).toBe(old[1]);
    expect(original[1].content).toContain(log(100));
    expect(clearOldToolPayloads(projected,count)).toBe(projected);
  });
  it("keeps in-flight, failed, user-answered, unpaired, private-window and newest declaration groups", () => {
    const old = pair("old");
    const activeShell = pair("background", "run_shell", { outcome:"success", output:JSON.stringify({ ranInBackground:true, status:"running", jobId:"1", log:log(122_000) }) });
    const unknownJob = pair("job", "shell_job", { outcome:"success", output:log(122_000) });
    const userResponse = pair("user", "ask_user", { outcome:"success", contentTrust:"user_response", output:log(122_000) });
    const failed = pair("fail", "read_file", { outcome:"unknown", output:log(122_000) });
    const unpaired = pair("unpaired").slice(1);
    const observed = pair("page", "load_artifact");
    const delta = [...activeShell, ...unknownJob, ...userResponse, ...failed, ...unpaired, ...observed, ...tail()];
    const original = [...old, ...delta];
    expect(clearOldToolPayloads(original,count).slice(2)).toEqual(delta);
    expect(earliestProtectedToolIndex(original)).toBe(2);
    const opaque: ChatMessage[] = [...original, { role:"assistant", rawAssistant:{ kind:"responses-compaction-v1", items:[] } }];
    expect(clearOldToolPayloads(opaque,count)).toBe(opaque);
  });
  it("cannot summarize a canonical turn containing a pending job, but may summarize an earlier turn", () => {
    const first: ChatMessage[] = [{role:"user",content:"old question"},{role:"assistant",content:"old answer"}];
    const second: ChatMessage[] = [{role:"user",content:"start long build"},...pair("live","shell_job",{outcome:"success",output:JSON.stringify({jobId:"J",status:"running"})})];
    expect(historicalSummaryTurnCount([first,second,tail(),[{role:"user",content:"now"}]],1)).toBe(1);
  });
  it.each(["running","exited","missing"])("recognizes %s state in canonical text-only job observations", state=>{
    const job = pair("prior-job","shell_job",{outcome:"success",output:JSON.stringify({jobId:"J",...(state==="missing"?{}:{status:state})})});
    const payload = job[1].content as string;
    const canonicalView = [job[0],{...job[1],content:undefined,text:payload}];
    expect(historicalSummaryTurnCount([canonicalView,tail(),[{role:"user",content:"now"}]],1)).toBe(state==="exited"?1:0);
  });
  it("a finished foreground shell result can be slimmed; an unknown background receipt stays intact", () => {
    const foreground = pair("plain","run_shell",{outcome:"success",artifactRef:`artifact://v1/${"1".repeat(64)}`,output:log(123_000)});
    const background = pair("opaque-background","run_shell",{outcome:"success",output:log(123_000)});
    background[0]!.toolCalls![0]!.arguments = '{"run_in_background":true}';
    const result = clearOldToolPayloads([...foreground,...background,...tail()],count);
    expect(result[1].content).not.toContain(log(100));
    expect(result[3]).toBe(background[1]);
  });

});
describe("Working Context Compiler: compaction fuse", () => {
  it("stops after three unproductive attempts and rearms below the trigger or after productive shrink", () => {
    const fuse = new AutoCompactionFuse();
    for (let i = 0; i < 3; i++) {
      expect(fuse.shouldTry(true)).toBe(true);
      fuse.record(80_000,79_990,true);
    }
    expect(fuse.shouldTry(true)).toBe(false);
    expect(fuse.shouldTry(false)).toBe(false);
    expect(fuse.shouldTry(true)).toBe(true);
    fuse.record(80_000,70_000,true);
    fuse.record(70_000,70_000,true);
    fuse.record(70_000,70_000,true);
    expect(fuse.shouldTry(true)).toBe(true);
  });
});

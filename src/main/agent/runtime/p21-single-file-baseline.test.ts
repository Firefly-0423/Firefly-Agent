import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http, { type ServerResponse } from "node:http";
import { afterAll, afterEach, expect, it, vi } from "vitest";
// Real SQLite / filesystem integration case: the 5 s default is too tight on CI runners, so this file allows 30 s. Other files keep the default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
import { estimateTokens } from "../loop/context-manager";
import { runAgentLoop } from "../loop/agent-loop";
import { createBackgroundMemoryIngressIssuer } from "../memory-runtime/background-memory-ingress";
import { toolRegistry } from "../../tooling/registry/tool-registry";
import type { AgentLoopEvent } from "../loop/types";
import { initializeStorageContext, getStorageContext } from "../../base/storage/storage-context";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import { createSmhFixture } from "../../memory/context/smh-fixture.test-support";
import { createMainDefaultMemory } from "../memory-runtime/main-default-memory";
import { createActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { AgentRunStore } from "../loop/run-store";
import { openTaskModelBudget } from "./task-model-budget-owner";
import { runInTaskModelBudget } from "../../model/context/task-model-budget";
import { TaskSessionStore } from "../tasks/task-session-store";
import { createAgentExecutor } from "./persistent-agent-runtime";
import { RunExecutionCoordinator } from "../../tooling/execution/execution-coordinator";
import { createSpecialistProfiles } from "./specialist-profiles";
import { SPECIALIST_AGENTS } from "../../../shared/specialist-agents";
import type { ModelSettings } from "../../model/config/model-settings";

vi.mock("electron", () => ({ app: { getPath: () => getStorageContext().dataRoot } }));
vi.mock("../../base/storage/token-usage-store", () => ({ recordModelCall: () => undefined, recordToolCall: () => undefined, recordRequest: vi.fn(), recordUsage: vi.fn() }));
vi.mock("../../platform/settings/timeout-manager", () => ({ getTimeoutSettings: () => ({ chatRequestTimeout: 20000 }) }));
const isolation = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-p21-baseline-storage-"));
initializeStorageContext(resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolation], env: {}, isPackaged: false, productionAppData: path.join(os.tmpdir(), "synthetic-production-unopened") }));
afterAll(() => fs.rmSync(isolation, { recursive: true, force: true }));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function toolsReply(res: ServerResponse, calls: Array<{ id: string; name: string; arguments: string }>) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const delta = { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) };
  res.end("data: " + JSON.stringify({ id: "synthetic-tools", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
}
function textReply(res: ServerResponse, text: string) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end("data: " + JSON.stringify({ id: "synthetic-text", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
}




type Route = "old-direct" | "old-one-child" | "old-two-children" | "candidate-direct" | "governed-two-children";
type Sample = { actor: string; call: number; input: number; output: number; inputBytes: number; schemaBytes: number; readEvidence: boolean; maxOutput?: number; };
const instruction = "Change retryLimit in settings.mjs from 2 to 3. Do not modify any other file.";
const originalFile = "export const retryLimit = 2;\n";
const changedFile = "export const retryLimit = 3;\n";
const routes: Route[] = ["old-direct", "old-one-child", "old-two-children"];
if (process.env.FF_P21_CANDIDATE_REPORT === "1") routes.push("candidate-direct");
if (process.env.FF_P21_TASK_BUDGET_REPORT === "1") routes.push("governed-two-children");

for (const mode of ["work","code"] as const) for (const route of routes) it(mode + ":" + route + " uses the model loop to make the same single-file change", async () => {
  await import("../tools/fs-tools");
  const candidate = route === "candidate-direct";
  const governed = route === "governed-two-children";
  const twoChildren = route === "old-two-children" || governed;
  const direct = route === "old-direct" || candidate;
  const tools = [toolRegistry.getById("read_file")!, toolRegistry.getById("write_file")!];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-p21-old-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace); const file = path.join(workspace, "settings.mjs"); fs.writeFileSync(file, originalFile);
  const profiles = createSpecialistProfiles(mode, tools, []);
  expect(profiles.map(profile => profile.id).sort()).toEqual(SPECIALIST_AGENTS.filter(a => a.supportedModes.includes(mode)).map(agent => agent.id).sort());
  const ledger: Sample[] = [], errors: string[] = [];
  const actorRounds: Record<string, number> = {};
  const server = http.createServer(async (req, res) => {
    if (req.url === "/api/ps" || req.url === "/api/show") { res.writeHead(404).end(); return; }
    try {
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") throw Error("unexpected fixture path " + req.method + " " + req.url);
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(raw);
      if (!Array.isArray(body.messages) || !Array.isArray(body.tools)) throw Error("expected chat messages and tools");
      const pref = JSON.stringify(body.messages.filter((m: {role:string}) => m.role === "system"));
      const agent = SPECIALIST_AGENTS.find(item => pref.includes("你是" + item.nickname + "，Firefly 主代理的"));
      const actor = agent?.id ?? "main";
      const round = (actorRounds[actor] ?? 0) + 1; actorRounds[actor] = round;
      const fileActor = direct ? "main" : "implementation";
      if (candidate && body.tools.some((spec: { function?: { name?: string } }) => spec.function?.name === "delegate_agent"))
        throw Error("candidate advertised a delegate for the single-file task");
      let call: {id:string;name:string;arguments:string} | undefined, msg = "";
      const containsRead = () => body.messages.some((m:{role:string;content:unknown}) => m.role === "tool" && JSON.stringify(m.content).includes("retryLimit = 2;"));
      let hasRead = false;
      if (actor === fileActor && round === 1) call = { id: "file-read", name: "read_file", arguments: JSON.stringify({path:file}) };
      else if (actor === fileActor && round === 2) {
        hasRead = containsRead();
        if (!hasRead) throw Error("real read result missing (file was not read)");
        call = { id:"file-write", name:"write_file", arguments:JSON.stringify({path:file,content:changedFile}) };
      } else if (actor === fileActor && round === 3) msg = "Changed retryLimit to 3.";
      else if (twoChildren && actor === "research" && round === 1) call = {id:"research-read",name:"read_file",arguments:JSON.stringify({path:file})};
      else if (twoChildren && actor === "research" && round === 2) {
        hasRead = containsRead(); if (!hasRead) throw Error("researcher did not receive the initial file");
        msg = "The existing retryLimit is 2.";
      } else if (twoChildren && actor === "main" && round === 1) call = {id:"inspect-task",name:"delegate_agent",arguments:JSON.stringify({agent_id:"research",prompt:"Read settings.mjs and report the current retryLimit. Do not write files."})};
      else if (actor === "main" && (route === "old-one-child" && round === 1 || twoChildren && round === 2)) call = {id:"send-task",name:"delegate_agent",arguments:JSON.stringify({agent_id:"implementation",prompt:instruction})};
      else if (actor === "main" && (route === "old-one-child" && round === 2 || twoChildren && round === 3)) msg = "Changed retryLimit to 3.";
      else throw Error("unexpected orchestration turn " + actor + ":" + round);
      const delta = call ? {tool_calls:[{index:0,id:call.id,type:"function",function:{name:call.name,arguments:call.arguments}}]} : {content:msg};
      // Count the entire wire request, including system and tool schemas; no mock usage is handed back to Firefly.
      ledger.push({actor,call:round,input:estimateTokens(raw),output:estimateTokens(JSON.stringify(delta)),
        inputBytes:Buffer.byteLength(raw),schemaBytes:Buffer.byteLength(JSON.stringify(body.tools)),readEvidence:hasRead,
        ...(typeof body.max_tokens === "number" ? {maxOutput:body.max_tokens} : {})});
      if (call) toolsReply(res,[call]); else textReply(res,msg);
    } catch(error) {
      errors.push(String(error)); res.writeHead(400,{"content-type":"application/json"}).end(JSON.stringify({error:{message:"offline fixture rejected request"}}));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const smh = createSmhFixture(root, { clock: Date.now }), transcripts = new ConversationTranscriptStore(root), store = new TaskSessionStore(root), runStore = new AgentRunStore(root);
  const model = { id: "synthetic-saved-profile", provider: "OpenRouter", baseUrl: `http://127.0.0.1:${port}/v1`, model: "synthetic-model", apiKey: "synthetic-no-account", explicitTransport: "openai" as const, contextWindowTokens: 128000 };
  const tiers = Object.fromEntries(["reasoning", "coding", "research", "vision", "document", "fast"].map(tier => [tier, model.id]));
  const settings = { ...model, modelProfiles: [model], contextWindowTokens: 128000, defaultModelProfileId: model.id, chatRequestTimeoutSec: 20, agentModelProfiles: tiers } as ModelSettings;
  const memory = createMainDefaultMemory({ getChatWindow: () => null, targets: createActiveChatTargetRegistry(), getSession: () => null, listSessionIds: () => [],
    store: transcripts, runReader: runStore, settings: () => settings, openBackend: async () => ({ transport: smh.transport, endpointFactory: async () => { throw Error("SYNTHETIC_NATIVE_HISTORY_NOT_NEEDED"); }, close: async () => undefined }) });
  const coordinator = new RunExecutionCoordinator(workspace), controller = new AbortController();
  cleanups.push(async () => { controller.abort(); try { await memory.close(); } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); smh.close(); fs.rmSync(root, { recursive: true, force: true }); } });
  const execute = createAgentExecutor({ parent: { backgroundMemory: memory, parentConversationId: "baseline-parent", parentRunId: "baseline-parent-run", mode,
    systemPrompt: "parent", vendorConfig: model, tools, resolvedWorkspaceRoot: workspace, signal: controller.signal, executionCoordinator: coordinator,
    permissionMode: "allow_all", fileAccessLevel: "full", checkPermission: async () => true }, store, runStore, profiles, modelSettings: settings });

  const source = {}, issuer = createBackgroundMemoryIngressIssuer({ entry: "scheduler", isCurrent: candidate => candidate === source });
  const parentRunId = "baseline-parent-run";
  const ingress = issuer.capture({ source, sessionId: "baseline-parent", sourceKey: "baseline-parent", instructionText: instruction, signal: controller.signal });
  const prepared = await memory.prepareBackgroundRun({ ingress, modelProfileId: model.id, runId: parentRunId, userTurnId: parentRunId + "-instruction", assistantTurnId: parentRunId + "-assistant", instructionText: instruction });
  const memoryRun = await prepared.openMemoryRun({ settings: model, runId: parentRunId, conversationId: "baseline-parent", signal: prepared.signal,
    transcriptSink: prepared.transcriptSink, messages: [{ role: "user", content: instruction }], toolSystemContent: "", soulSystemBaseContent: "Synthetic parent", timeoutMs: 20000 });
  const runtime = candidate ? (await import("./adapter/tool-runtime")).prepareToolRuntime({
    options: { conversationId: "baseline-parent", conversationMode: mode, runId: parentRunId,
      messages: [{ role: "user", content: instruction }], resolvedWorkspaceRoot: workspace,
      permissionMode: "allow_all", settings: model, timeoutMs: 20_000, toolSystemContent: "", soulSystemBaseContent: "Synthetic parent" },
    prepared: { threadId: "baseline-parent", runId: parentRunId, systemPrompt: "Synthetic parent", vendorConfig: model, tools, runStore } as never,
    signal: prepared.signal, sendBaseEvent: () => undefined,
  }) : undefined;
  const events: AgentLoopEvent[] = [];
  const vendorConfig = { provider: model.provider, model: model.model, baseUrl: model.baseUrl, apiKey: model.apiKey, explicitTransport: model.explicitTransport };
  try {
    const run = () => runAgentLoop({ runId: parentRunId, systemPrompt: "Synthetic parent", messages: [{ role: "user", content: instruction }],
      tools, vendorConfig, config: { maxParallelToolCalls: 12, totalTimeoutMs: 25000 }, memoryRun, transcriptSink: memoryRun.bindSink(prepared.transcriptSink),
      signal: prepared.signal, includeInteractiveTools: false, checkPermission: async () => true,
      ...(runtime ? { agentExecutor: runtime.agentExecutor, delegationRouting: runtime.delegationRouting }
        : { agentExecutor: execute, agentDefinitions: profiles }),
      toolContext: { userQuery: instruction, conversationId: "baseline-parent", runId: parentRunId, resolvedWorkspaceRoot: workspace, mode, permissionMode: "allow_all", fileAccessLevel: "full",
        execution: { coordinator, scope: { workspaceId: workspace, parentRunId, groupId: parentRunId, agentId: "main", childRunId: parentRunId, toolCallId: "main" } } },
      onEvent: event => events.push(event),
    });
    if (governed) runStore.create({ runId: parentRunId, conversationId: "baseline-parent", messages: [],
      request: { provider: model.provider, model: model.model, contextWindowTokens: model.contextWindowTokens,
        promptFingerprint: "fixture", toolSchemaFingerprint: "fixture", mode } });
    const parent = governed
      ? await runInTaskModelBudget(openTaskModelBudget(runStore, parentRunId, "baseline-parent", model.contextWindowTokens), run)
      : await run();
    if (governed) {
      expect(ledger.every(row => row.maxOutput === 8192)).toBe(true);
      const proof = { attempts: ledger.length, charged: ledger.reduce((sum, row) => sum + row.inputBytes + 256 + row.maxOutput!, 0) };
      expect(runStore.readTaskModelBudget(parentRunId, "baseline-parent")).toMatchObject(proof);
      // Both real delegated children must be included, not just the Main loop.
      expect(ledger.filter(row => row.actor !== "main")).toHaveLength(5);
      runStore.markTerminal(parentRunId, "completed");
    }
    expect(errors).toEqual([]);
    expect(parent.terminated).toBe(false);
    expect(parent.finalAnswer).toBe("Changed retryLimit to 3.");
    expect(fs.readFileSync(file,"utf8")).toBe(changedFile);
    expect(fs.readdirSync(workspace).sort()).toEqual(["settings.mjs"]);
    expect(actorRounds).toEqual(direct ? {main:3} : route === "old-one-child" ? {main:2,implementation:3} : {main:3,research:2,implementation:3});
    const delegated = events.flatMap(event => event.type === "tool_end" && event.taskResult ? [event.taskResult] : []);
    expect(delegated.map(it => [it.agentId,it.status])).toEqual(direct ? [] : route === "old-one-child" ? [["implementation","completed"]] : [["research","completed"],["implementation","completed"]]);
    const sum = (selected: Sample[]) => ({calls:selected.length,input:selected.reduce((n,v)=>n+v.input,0),output:selected.reduce((n,v)=>n+v.output,0)});
    const report = {fixture:"single-file-retry-limit-v1",mode,route,usage:"offline-wire-estimate-not-provider-usage",
      actorTotals:Object.fromEntries(Object.keys(actorRounds).map(actor => [actor,sum(ledger.filter(row => row.actor === actor))])),
      total:sum(ledger),requests:ledger};
    if (process.env.FF_P21_BASELINE_REPORT === "1") {
      const folder = path.resolve(process.cwd(),"output","p21-old-baseline");
      fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,mode+"-"+route+".json"),JSON.stringify(report,null,2)+"\n","utf8");
    }
  } finally { for (const close of [() => memoryRun.close(), () => prepared.close()]) await close(); }
});

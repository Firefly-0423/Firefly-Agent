import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const marked: string[] = [];
let ephemeralConversations: typeof import("../../base/storage/ephemeral-conversations").ephemeralConversations;
let home: string;

async function loadDump() {
  vi.resetModules();
  // The dump module and the test must share one registry instance.
  ({ ephemeralConversations } = await import("../../base/storage/ephemeral-conversations"));
  return import("./prompt-dump");
}
const dumped = () => {
  const root = path.join(home, ".firefly", "prompt-dumps");
  return fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith(".json")) : [];
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-dump-"));
  // os.homedir() reads these; the dump root is resolved when the module loads.
  process.env.HOME = home; process.env.USERPROFILE = home;
  process.env.FIREFLY_PROMPT_DUMP = "1";
});
afterEach(() => {
  delete process.env.FIREFLY_PROMPT_DUMP;
  for (const [key, value] of Object.entries(savedHome)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  for (const id of marked.splice(0)) ephemeralConversations?.release(id);
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const request = { transport: "openai" as const, endpoint: "https://example.test", body: { messages: [{ role: "user", content: "secret question" }] } };
const response = { transport: "openai" as const, ok: true, text: "secret answer", raw: {} };

describe("prompt dump and temporary chats", () => {
  it("still writes request and response when the flag is on and no temporary chat exists", async () => {
    const { dumpRequest, dumpResponse } = await loadDump();
    dumpResponse(dumpRequest(request), response);
    await settle();
    expect(dumped()).toHaveLength(2);
  });

  it("writes nothing once a temporary chat exists, even for the response of an earlier request", async () => {
    const { dumpRequest, dumpResponse } = await loadDump();
    const traceId = dumpRequest(request);
    await settle();
    const before = dumped().length;
    const id = "temporary-chat-1"; marked.push(id); ephemeralConversations.mark(id);
    dumpResponse(traceId, response);
    dumpResponse(dumpRequest(request), response);
    await settle();
    expect(dumped()).toHaveLength(before);
  });

  it("still returns a trace id so callers can correlate logs", async () => {
    const { dumpRequest } = await loadDump();
    const id = "temporary-chat-2"; marked.push(id); ephemeralConversations.mark(id);
    expect(dumpRequest(request)).toMatch(/_openai_/);
  });
});
it("keeps actual opt-in dump files metadata-only for every transport and never mutates protocol objects", async()=>{
  const {dumpRequest,dumpResponse}=await loadDump();
  const requestBody={model:"fixture-model",messages:[{role:"assistant",reasoning_content:"PRIVATE_DUMP_THINK",content:[{type:"redacted_thinking",data:"PRIVATE_DUMP_REDACTED"},{type:"thinking",thinking:"PRIVATE_DUMP_NATIVE",signature:"PRIVATE_DUMP_SIGNATURE"}]}],input:[{type:"reasoning",encrypted_content:"PRIVATE_DUMP_ENCRYPTED"}],contents:[{parts:[{thought:true,text:"PRIVATE_DUMP_GOOGLE"}]}],tools:[{name:"fixture-read"}]};
  const raw={choices:[{message:{reasoning_content:"PRIVATE_DUMP_RAW"}}]};
  const before=structuredClone({requestBody,raw});
  for(const transport of ["openai","anthropic","responses","google-genai","ollama-native"] as const){
    const id=dumpRequest({transport,endpoint:"https://PRIVATE_DUMP_USER:PRIVATE_DUMP_PASSWORD@private.invalid/v1?token=PRIVATE_DUMP_QUERY",body:requestBody});
    dumpResponse(id,{transport,ok:true,text:"PRIVATE_DUMP_VISIBLE",thinking:"PRIVATE_DUMP_REASON",toolCalls:[{name:"fixture-read",arguments:"PRIVATE_DUMP_ARGS"}],usage:{input:5,output:2},raw});
  }
  await settle();
  const root=path.join(home,".firefly","prompt-dumps");
  expect(dumped()).toHaveLength(10);
  for(const f of dumped()){
    const text=fs.readFileSync(path.join(root,String(f)),"utf8");
    const entry=JSON.parse(text);
    expect(text).not.toContain("PRIVATE_DUMP_");
    if(entry.phase==="request")expect(entry).toMatchObject({endpointClass:"remote",modelClass:"specified",messageCount:1,toolCount:1});
    else expect(entry).toMatchObject({ok:true,toolCallCount:1,usage:{input:5,output:2}});
  }
  expect({requestBody,raw}).toEqual(before);
});

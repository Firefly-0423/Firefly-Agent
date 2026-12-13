import { expect, it, vi } from "vitest";
import type { ExtractionModel } from "../core/extraction-model-call";
import { prepareBatchExtraction } from "./memory-batch-extractor";

const turns = [
  { userTurnId: "one", text: "I like tea" },
  { userTurnId: "two", text: "I like coffee" },
  { userTurnId: "three", text: "No thanks." },
  { userTurnId: "four", text: "Good morning." },
];
const candidate = { subject:"user", attribute:"preference", value:"tea",
  polarity:"positive", status:"asserted", quote:"I like tea", reason:"Direct self statement" };
function worker(reply: unknown) {
  const signal = new AbortController().signal;
  const send = vi.fn<Extract<ReturnType<ExtractionModel["prepare"]>, {ok:true}>["send"]>()
    .mockResolvedValue({ok:true,text:JSON.stringify(reply)});
  const prepare = vi.fn<ExtractionModel["prepare"]>()
    .mockReturnValue({ok:true,limits:{requestBytes:800,outputTokens:700},send});
  const model:ExtractionModel={profile:{id:"synthetic",revision:1},assertCurrent:vi.fn(),prepare};
  return {signal,send,prepare,model};
}

it("makes one bounded batch request and accepts only evidence in the identified user turn", async () => {
  const f=worker({turns:[{turn:1,facts:[candidate]},{turn:2,facts:[candidate]}]});
  const prepared=prepareBatchExtraction(turns,f.model)!;
  expect(f.send).not.toHaveBeenCalled();
  expect(JSON.parse(f.prepare.mock.calls[0][1])).toEqual({turns:turns.map((t,index)=>({turn:index+1,text:t.text}))});
  await expect(prepared.send(f.signal)).resolves.toEqual([{userTurnId:"one",proposal:{
    attribute:"preference",value:"tea",polarity:"positive",quote:"I like tea",span:{start:0,end:10},
  }}]);
  expect(f.send).toHaveBeenCalledExactlyOnceWith(f.signal);
});

it("does not prepare a partial batch containing text that fails the existing sensitivity check", () => {
  const f=worker({turns:[]});
  expect(prepareBatchExtraction([...turns.slice(0,3),{...turns[3],text:"My password is hunter-example"}],f.model)).toBeNull();
  expect(f.prepare).not.toHaveBeenCalled();
});

it("rejects model attempts to attach an extra field or leave the supplied source indexes", async () => {
  for(const bad of [{turn:5,facts:[candidate]}, {turn:1,facts:[candidate],revision:99}]){
    const f=worker({turns:[bad]});
    await expect(prepareBatchExtraction(turns,f.model)!.send(f.signal)).rejects.toThrow(/^MEMORY_BATCH_RESPONSE_INVALID$/);
  }
});

it("uses the actual Chat Completions adapter with a local-only synthetic reply", async () => {
  const {createExtractionModel}=await import("../core/extraction-model-call");
  const {getAdapterForConfig}=await import("../../model/providers");
  const config={provider:"OpenRouter" as const,model:"fixture",baseUrl:"http://127.0.0.1:18084/v1",apiKey:"synthetic-fixture",explicitTransport:"openai" as const};
  const fetchImpl=vi.fn<typeof fetch>(async (input,options)=>{
    expect(String(input)).toBe("http://127.0.0.1:18084/v1/chat/completions");
    expect(options?.redirect).toBe("error");
    const body=JSON.parse(String(options?.body));
    expect(body).toMatchObject({model:"fixture",stream:false});
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(800);
    expect(JSON.parse(body.messages[1].content).turns).toHaveLength(4);
    return Response.json({choices:[{message:{role:"assistant",content:JSON.stringify({turns:[{turn:1,facts:[candidate]}]})},finish_reason:"stop"}]});
  });
  const model=createExtractionModel({
    profile:{id:"fixture",revision:1},config,adapter:getAdapterForConfig(config),assertCurrent(){},
    verifiedLimits:{requestBytes:16_384,outputTokens:800,responseBytes:32_768},fetchImpl,
  });
  const parsed=await prepareBatchExtraction(turns,model)!.send(new AbortController().signal);
  expect(parsed).toMatchObject([{userTurnId:"one",proposal:{value:"tea"}}]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
it("accepts one JSON code block with no surrounding prose, as returned by the local Qwen",async()=>{
  const f=worker({turns:[]});
  const json=JSON.stringify({turns:[{turn:1,facts:[candidate]}]});
  f.send.mockResolvedValueOnce({ok:true,text:"```json\n"+json+"\n```"}).mockResolvedValueOnce({ok:true,text:"Notes\n```json\n"+json+"\n```"});
  const prepared=prepareBatchExtraction(turns,f.model)!;
  await expect(prepared.send(f.signal)).resolves.toMatchObject([{userTurnId:"one",proposal:{value:"tea"}}]);
  await expect(prepared.send(f.signal)).rejects.toThrow(/^MEMORY_BATCH_RESPONSE_INVALID$/);
});

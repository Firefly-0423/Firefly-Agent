import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { WorkCodeContinuationIntent, WorkCodeContinuationIntentInput } from "./work-code-continuation-intent";
import { resolveWorkCodeContinuationIntent } from "./work-code-continuation-intent";

const accounts=vi.hoisted(()=>({request:vi.fn(),usage:vi.fn(),model:vi.fn(),span:vi.fn()}));
vi.mock("../../base/storage/token-usage-store",()=>({recordRequest:accounts.request,recordUsage:accounts.usage,recordModelCall:accounts.model}));
vi.mock("../../base/telemetry",async(original)=>({...await original<typeof import("../../base/telemetry")>(),recordLlmSpan:accounts.span}));
const settings={provider:"custom",model:"intent-fixture",baseUrl:"https://continuation.invalid/v1",apiKey:"fixture-not-a-secret-123456",explicitTransport:"openai" as const};
const candidate={mode:"work" as const,reason:"model_interrupted" as const,rounds:2,todoCount:1};
const fetchMock=vi.fn<typeof fetch>();
function input(userText="接着做刚才",extra:Partial<WorkCodeContinuationIntentInput>={}):WorkCodeContinuationIntentInput{return {candidate,userText,settings,isCurrent:()=>true,...extra}}
function rawReply(text:string,finish="stop",extra:Record<string,unknown>={}) {
  return new Response(JSON.stringify({id:"fixture-answer",object:"chat.completion",created:1,model:settings.model,
    choices:[{index:0,finish_reason:finish,message:{role:"assistant",content:text,...extra}}],
    usage:{prompt_tokens:40,completion_tokens:12,total_tokens:52}}),{status:200,headers:{"content-type":"application/json"}});
}
const answer=(intent:Exclude<WorkCodeContinuationIntent,"unresolved">,evidence:string)=>rawReply(JSON.stringify({intent,evidence}));
beforeEach(()=>{vi.clearAllMocks();fetchMock.mockReset();vi.stubGlobal("fetch",fetchMock)});
afterEach(()=>vi.unstubAllGlobals());

describe("One-wire current-main continuation intent",()=>{
 it.each([
  ["接着做刚才","same_task"],["把剩下的做完","same_task"],["Please finish what is left from the previous task.","same_task"],
  ["不要继续，帮我整理计划","new_task"],["Don't continue; start another task instead.","new_task"],
  ["继续？","unclear"],["他昨天说过‘继续此任务’，我引用一下","unclear"],
 ] as const)("treats %s as a text sample for the model's advisory decision %s, not a phrase trigger",async(userText,decision)=>{
   fetchMock.mockResolvedValueOnce(answer(decision,userText));
   expect(await resolveWorkCodeContinuationIntent(input(userText))).toBe(decision);
   expect(fetchMock).toHaveBeenCalledTimes(1);
   const request=fetchMock.mock.calls[0][0] as Request;
   const body=JSON.parse(await request.clone().text());
   expect(body.model).toBe(settings.model);
   expect(body.tools??[]).toEqual([]);
   const data=JSON.parse(body.messages.find((m:{role:string})=>m.role==="user").content);
   expect(data).toEqual({candidate,userText});
   expect(body.messages.map((m:{role:string})=>m.role)).toEqual(["system","user"]);
   expect(JSON.stringify(body)).not.toContain(settings.apiKey);
   expect(body.previous_response_id).toBeUndefined();
   expect(accounts.request).toHaveBeenCalledTimes(1);
   expect(accounts.usage).toHaveBeenCalledTimes(1);
   expect(accounts.span).toHaveBeenCalledTimes(1);
 });
 it("has no send, telemetry debit or implicit continuation when the Main candidate is absent or stale",async()=>{
   const ctrl=new AbortController();ctrl.abort();
   for(const val of [input("继续",{candidate:undefined}),input("继续",{isCurrent:()=>false}),input("继续",{signal:ctrl.signal})]){
     expect(await resolveWorkCodeContinuationIntent(val)).toBe("unresolved");
   }
   expect(fetchMock).not.toHaveBeenCalled();expect(accounts.request).not.toHaveBeenCalled();
 });
 it.each([
   "{\"intent\":\"same_task\",\"evidence\":\"继续\"}",
   "{\"intent\":\"same_task\",\"evidence\":\"接着做刚才\",\"approval\":true}",
   "{\"intent\":\"same_task\",\"intent\":\"same_task\",\"evidence\":\"接着做刚才\"}",
   "not json","{\"intent\":\"same_task\",\"evidence\":\"unrelated\"}",
 ] )("rejects malformed or unmatched evidence after one actual generation (%s)",async(text)=>{
   fetchMock.mockResolvedValueOnce(rawReply(text));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("does not treat an old quoted fragment alone as evidence for continuation",async()=>{
   const text="不要执行。昨天他写的是：『继续』。";
   fetchMock.mockResolvedValueOnce(answer("same_task","继续"));
   expect(await resolveWorkCodeContinuationIntent(input(text))).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it.each(["length","content_filter","tool_calls"])("rejects a non-completed or tool finish (%s)",async(reason)=>{
   fetchMock.mockResolvedValueOnce(rawReply(JSON.stringify({intent:"same_task",evidence:"接着做刚才"}),reason));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("rejects explicit provider refusal instead of accepting a matching text",async()=>{
   fetchMock.mockResolvedValueOnce(rawReply(JSON.stringify({intent:"same_task",evidence:"接着做刚才"}),"stop",{refusal:"no"}));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("does not retry a temporary HTTP failure or a dropped connection",async()=>{
   fetchMock.mockResolvedValueOnce(new Response("busy",{status:503}));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
   fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(2);
   expect(accounts.request).toHaveBeenCalledTimes(2);
 });
 it("discards a decision received after the current owner or request changes",async()=>{
   let live=true;
   fetchMock.mockImplementationOnce(async()=>{live=false;return answer("same_task","接着做刚才")});
   expect(await resolveWorkCodeContinuationIntent(input("接着做刚才",{isCurrent:()=>live}))).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
   expect(accounts.request).toHaveBeenCalledTimes(1);
 });
 it("does not send a second model request after cancellation during dispatch",async()=>{
   const ctrl=new AbortController();
   fetchMock.mockImplementationOnce(async()=>{ctrl.abort();throw new DOMException("aborted","AbortError")});
   expect(await resolveWorkCodeContinuationIntent(input("接着做刚才",{signal:ctrl.signal}))).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("never puts the selected model credential into the extra classifier message",async()=>{
   expect(await resolveWorkCodeContinuationIntent(input("key "+settings.apiKey))).toBe("unresolved");
   expect(fetchMock).not.toHaveBeenCalled();
 });
});

describe("Actual egress boundary",()=>{
 it("rechecks the Main witness immediately before delivery, not merely during preparation",async()=>{
   const prepared=await import("../../model/providers/prepared-model-call");
   const dispatch=prepared.dispatchPreparedModelCall;
   let live=true;
   const spy=vi.spyOn(prepared,"dispatchPreparedModelCall").mockImplementationOnce(args=>dispatch({...args,beforeActualDelivery:()=>{live=false;args.beforeActualDelivery?.()}}));
   try{
     expect(await resolveWorkCodeContinuationIntent(input("接着做刚才",{isCurrent:()=>live}))).toBe("unresolved");
     expect(fetchMock).not.toHaveBeenCalled();
     expect(accounts.request).not.toHaveBeenCalled();
   }finally{spy.mockRestore();}
 });
 it("uses the existing timeout path and never reissues the timed-out model request",async()=>{
   const prepared=await import("../../model/providers/prepared-model-call");
   const dispatch=prepared.dispatchPreparedModelCall;
   const {WORK_CODE_CONTINUATION_INTENT_TIMEOUT_MS}=await import("./work-code-continuation-intent");
   const spy=vi.spyOn(prepared,"dispatchPreparedModelCall").mockImplementationOnce(args=>{
     expect(args.timeoutMs).toBe(WORK_CODE_CONTINUATION_INTENT_TIMEOUT_MS);
     expect(args.allowRetries).toBe(false);
     return dispatch({...args,timeoutMs:35});
   });
   try{
     fetchMock.mockImplementationOnce(request=>new Promise((_resolve,reject)=>{
       const signal=(request as Request).signal;
       if(signal.aborted)reject(signal.reason);
       else signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
     }));
     expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
     expect(fetchMock).toHaveBeenCalledTimes(1);
     expect(accounts.request).toHaveBeenCalledTimes(1);
   }finally{spy.mockRestore();}
 });
 it("does not treat stop with an actual tool-call payload as a valid classification",async()=>{
   fetchMock.mockResolvedValueOnce(rawReply(JSON.stringify({intent:"same_task",evidence:"接着做刚才"}),"stop",
    {tool_calls:[{id:"forged",type:"function",function:{name:"fake_call",arguments:"{}"}}]}));
   expect(await resolveWorkCodeContinuationIntent(input())).toBe("unresolved");
   expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("does not send if the summary or observer input is not a real bounded candidate",async()=>{
   expect(await resolveWorkCodeContinuationIntent(input("接着做刚才",{candidate:{...candidate,rounds:-1}}))).toBe("unresolved");
   expect(await resolveWorkCodeContinuationIntent(input("x".repeat(3000)))).toBe("unresolved");
   expect(fetchMock).not.toHaveBeenCalled();
 });
});

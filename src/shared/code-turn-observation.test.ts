import { expect,it } from "vitest";
import { decodeCodeStatus, scopedCodeStatus, holdCodeCandidate, pastCodeStatus } from "./code-turn-observation";
import { RunDisplayAccumulator } from "./run-display-accumulator";
const t={sessionId:"s",runId:"r",assistantTurnId:"a"}, good={work:"changed",verification:{typecheck:"exited_zero"}};
it("only consumes an exact bounded, Main-owned ordinary Code envelope for the registered turn",()=>{
 const event={...t,observation:good};
 expect(scopedCodeStatus(event,t,true)).toEqual(good); expect(scopedCodeStatus(event,t,false)).toBeUndefined();
 for(const k of ["sessionId","runId","assistantTurnId"])expect(scopedCodeStatus({...event,[k]:"other"},t,true)).toBeUndefined();
 expect(decodeCodeStatus({...good,stdout:"untrusted"})).toBeUndefined();
 expect(decodeCodeStatus({...good,verification:{typecheck:"passed"}})).toBeUndefined();
 expect(pastCodeStatus(good)).toEqual({work:"unknown",verification:"unavailable"});
});
it("keeps legitimate text in process rather than forging a formal success for an unknown/partial job",()=>{
 for(const work of ["partial","unknown"] as const){
  const d=new RunDisplayAccumulator({id:"a",role:"model",content:"",at:1},"r");
  d.accept({type:"TEXT_MESSAGE_START",runId:"r",messageId:"m"});d.accept({type:"TEXT_MESSAGE_CONTENT",runId:"r",messageId:"m",delta:"actual useful text"});d.accept({type:"TEXT_MESSAGE_END",runId:"r",messageId:"m"});
  const m=d.freeze({status:"success",externalEffectsMayContinue:false},20,{work,verification:"unavailable"});
  expect(holdCodeCandidate({work,verification:"unavailable"})).toBe(true); expect(m.runSnapshot?.terminalStatus).toBe("success");
  expect(m.content).toBe("");expect(m.processMessages?.map(p=>p.content)).toContain("actual useful text");
  expect(m.runActivity?.observedCode).toEqual({work:"unknown",verification:"unavailable"});
 }
});

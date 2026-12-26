import {it,expect} from "vitest";
import {createObservedCodeOwner} from "./observed-code-owner";
import type {CheckScope} from "./observed-code-status";
const scope:CheckScope={account:"a",actor:"u",session:"s",run:"r",binding:"b",rootKey:"root",grant:"g"};
it("a normal end is neutral; a real applied file delta remains visible alongside an unconfirmed mutation",()=>{
 const owner=createObservedCodeOwner(scope,{live:()=>true,visible:()=>true});
 owner.started("a","write_file","idempotent_mutation");
 owner.settleWrite("a","committed",[{path:"x",canonicalPath:"x",agentId:"main",childRunId:"r",toolCallId:"a",state:"applied",before:{version:"absent"},after:{sha256:"1".repeat(64)},eventIds:["x"]}]);
 expect(owner.freeze().work).toBe("changed");owner.started("b","opaque","non_idempotent_side_effect");
 expect(owner.freeze().work).toBe("partial");owner.settleWrite("b","unknown",[]);expect(owner.freeze().work).toBe("partial");
});
it("never reuses a write call ID to attribute older change evidence to a new attempt",()=>{
 const owner=createObservedCodeOwner(scope,{live:()=>true,visible:()=>true});
 owner.started("x","write_file","idempotent_mutation");owner.settleWrite("x","committed",[{path:"x",canonicalPath:"x",agentId:"main",childRunId:"r",toolCallId:"x",state:"applied",before:{sha256:"1".repeat(64)},after:{sha256:"1".repeat(64)},eventIds:["first"]}]);
 owner.started("x","write_file","idempotent_mutation");owner.settleWrite("x","committed",[{path:"x",canonicalPath:"x",agentId:"main",childRunId:"r",toolCallId:"x",state:"applied",before:{version:"absent"},after:{sha256:"1".repeat(64)},eventIds:["stored-earlier"]}]);
 expect(owner.freeze().work).not.toBe("changed");
});
it("does not use dispatcher-success or models as proof and preserves a pure analysis",()=>{
 const owner=createObservedCodeOwner(scope,{live:()=>true,visible:()=>true});
 expect(owner.freeze()).toEqual({work:"analysis",verification:{}});
 owner.started("a","write_file","idempotent_mutation");owner.settleWrite("a","committed",[]);
 expect(owner.freeze()).toEqual({work:"unknown",verification:{}});
});

it.each(["mixed_unknown","lost_terminal","settled_rejection"] as const)("preserves both known modifications and uncertainty across a later successful command: %s",variant=>{
 const owner=createObservedCodeOwner(scope,{live:()=>true,visible:()=>true}), call="change";
 const applied={path:"x",canonicalPath:"x",agentId:"main",childRunId:"r",toolCallId:call,state:"applied" as const,before:{version:"absent"},after:{sha256:"1".repeat(64)},eventIds:["x"]};
 owner.started(call,"write_file","idempotent_mutation");
 owner.settleWrite(call,variant==="lost_terminal"?"unknown":"committed",variant==="lost_terminal"?[applied]:[applied,{...applied,path:"y",canonicalPath:"y",state:variant==="mixed_unknown"?"unknown":"not_applied"}]);
 const args=JSON.stringify({verificationType:"typecheck"});
 owner.declare("assistant",[{name:"run_verification",id:"check",arguments:args}]);
 const observe=owner.begin("check","typecheck",()=>true)!;observe({type:"started"},"a".repeat(64));observe({type:"closed",exitCode:0,signalExit:false,timedOut:false,cancelled:false},"a".repeat(64));
 const mark=owner.mark("check","assistant",1)!;owner.confirmed("check",mark,{current:()=>true,sequence:2});
 expect(owner.freeze()).toEqual({work:"partial",verification:{typecheck:variant==="settled_rejection"?"exited_zero":"stale_or_unconfirmed"}});
});

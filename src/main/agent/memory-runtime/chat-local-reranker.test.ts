import {it,expect,vi} from "vitest";
import {chatLocalReranker} from "./chat-local-reranker";
it("does not probe or create a model for default-off, Work/Code, background or absent local weights",async()=>{
 const installed=vi.fn(()=>false),create=vi.fn(async()=>{throw Error("unexpected")});const f=chatLocalReranker({installed,create});
 for(const [entry,mode,optIn] of [["desktop","chat",false],["desktop","work",true],["desktop","code",true],["scheduler","chat",true]] as const)
  expect(await f(()=>({entry,mode,optIn}))).toBeUndefined();
 expect(installed).not.toHaveBeenCalled();expect(await f(()=>({entry:"desktop",mode:"chat",optIn:true}))).toBeUndefined();
 expect(installed).toHaveBeenCalledOnce();expect(create).not.toHaveBeenCalled();
});
it("only returns the already-local reranker to the still eligible Chat after asynchronous preparation",async()=>{
 const local={name:"fixture",rerank:vi.fn(async()=>[])};let optIn=true;
 const first=chatLocalReranker({installed:()=>true,create:async()=>{optIn=false;return local;}});
 const state=()=>({entry:"desktop",mode:"chat",optIn});
 expect(await first(state)).toBeUndefined();optIn=true;
 const second=chatLocalReranker({installed:()=>true,create:async()=>local});expect(await second(state)).toBe(local);
});

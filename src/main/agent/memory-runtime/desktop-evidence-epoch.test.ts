import {it,expect} from "vitest";import {desktopEvidenceEpoch} from "./desktop-evidence-epoch";
it("distinguishes verified new epoch, ordinary restart, explicit recovery, cross-session and missing owner",()=>{
 const owner={session:(id:string)=>id==="old"?{runId:id,conversationId:"A"}:null};
 expect(desktopEvidenceEpoch(owner,"A","fresh")).toEqual({kind:"new",originRunId:"fresh"});
 expect(desktopEvidenceEpoch(owner,"A","old")).toEqual({kind:"resume",originRunId:"old"});
 expect(desktopEvidenceEpoch(owner,"A","new","old")).toEqual({kind:"resume",originRunId:"old"});
 expect(desktopEvidenceEpoch(owner,"B","new","old")).toBeUndefined();expect(desktopEvidenceEpoch(owner,"A","new","missing")).toBeUndefined();
 expect(desktopEvidenceEpoch(undefined,"A","fresh")).toBeUndefined();
});

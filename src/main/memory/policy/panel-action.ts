import type {MemoryPanelAction} from "../../../shared/memory-panel-contracts";
import {objectFields,parseInternalId,positiveRevision,textField} from "../core/command-validation";
export function parsePanelAction(value: unknown): MemoryPanelAction {
  const kind=typeof value==="object"&&value!==null?(value as {kind?:unknown}).kind:null;
  if(kind==="projection"){
    const data=objectFields(value,["kind","id","expectedRevision","action","generation","projectionRevision","visibilityRevision"]);
    if(!["pin","unpin","archive","restore"].includes(String(data.action))||!Number.isSafeInteger(data.generation)||Number(data.generation)<0||!Number.isSafeInteger(data.visibilityRevision)||Number(data.visibilityRevision)<0)throw Error("MEMORY_INPUT_INVALID");
    return {kind,id:parseInternalId(data.id),expectedRevision:positiveRevision(data.expectedRevision),action:data.action as "pin"|"unpin"|"archive"|"restore",generation:Number(data.generation),projectionRevision:positiveRevision(data.projectionRevision),visibilityRevision:Number(data.visibilityRevision)};
  }
  const input = objectFields(value, ["kind", "id", "expectedRevision"], ["text", "contentHash"]);
  if (!["confirm", "reject", "correct", "forget"].includes(input.kind as string)) throw new Error("MEMORY_INPUT_INVALID");
  const action: MemoryPanelAction = { kind: input.kind as "confirm"|"reject"|"correct"|"forget", id: parseInternalId(input.id), expectedRevision: positiveRevision(input.expectedRevision) };
  if (input.contentHash !== undefined) {
    if (action.kind !== "confirm" || typeof input.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(input.contentHash)) throw Error("MEMORY_INPUT_INVALID");
    action.contentHash = input.contentHash;
  }
  if (action.kind === "correct" || input.text !== undefined) {
    if (!["correct", "confirm"].includes(action.kind)) throw new Error("MEMORY_INPUT_INVALID");
    action.text = textField(input.text);
  }
  return action;
}

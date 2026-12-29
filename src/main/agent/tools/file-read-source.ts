import type {ToolDefinition} from "../../tooling/registry/tool-registry";

// Keep the exact built-in producer identity, independent of a tool's declared ID.
// The registry is mutable; a replacement must never inherit foreground read consent.
let source: Readonly<{definition:ToolDefinition;execute:ToolDefinition["execute"];fileTargets:ToolDefinition["fileTargets"]}>|undefined;
export function identifyFileReadSource(definition:ToolDefinition):ToolDefinition {
  if(source||definition.id!=="read_file")throw Error("INVALID_FILE_READ_SOURCE");
  source=Object.freeze({definition,execute:definition.execute,fileTargets:definition.fileTargets});
  return definition;
}
export function isFileReadSource(tool:unknown):boolean {
  return !!source&&tool===source.definition&&source.definition.execute===source.execute&&source.definition.fileTargets===source.fileTargets;
}

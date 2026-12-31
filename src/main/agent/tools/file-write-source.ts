import type {ToolDefinition} from "../../tooling/registry/tool-registry";

// As for the read producer, registration identity is not the tool's public name.
const sources=new WeakMap<ToolDefinition,{execute:ToolDefinition["execute"];targets:ToolDefinition["fileTargets"];routine?:(args:Record<string,unknown>)=>boolean}>();
export function identifyFileWriteSource(definition:ToolDefinition,routine?:(args:Record<string,unknown>)=>boolean):ToolDefinition {
  sources.set(definition,{execute:definition.execute,targets:definition.fileTargets,routine});return definition;
}
export function isFileWriteSource(tool:ToolDefinition,args:Record<string,unknown>):boolean {
  const source=sources.get(tool);
  return !!source&&tool.execute===source.execute&&tool.fileTargets===source.targets&&(source.routine?.(args)??true);
}

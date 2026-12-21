import type {ErrorObject} from "ajv";
import type { ToolDefinition } from "./tool-registry";

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function safeSchemaIssue(err:ErrorObject|undefined):string {
  if(!err)return "schema";
  const prop=err.schemaPath.match(/(?:^|\/)properties\/([A-Za-z_][\w.-]{0,48})(?:\/|$)/)?.[1];
  const missing=err.keyword==="required" && String(err.params.missingProperty).match(/^[A-Za-z_][\w.-]{0,48}$/)?.[0];
  const key=missing||prop, keyword=/^[a-zA-Z]{1,32}$/.test(err.keyword)?err.keyword:"schema";
  return key?key+": "+keyword:keyword;
}
// Synthesize from shape, never from request values, server examples or error messages.
// Use only validated examples. Opaque/unsatisfiable schemas must not produce invented calls.
function sample(schema: unknown, field: string, root:unknown=schema, budget={nodes:100},depth=0): unknown {
  if (depth > 6 || budget.nodes-- <= 0 || !record(schema)) return undefined;
  const child=(s:unknown,key=field)=>sample(s,key,root,budget,depth+1);
  if(typeof schema.$ref==="string" && schema.$ref.startsWith("#/")){
    let target=root;
    for(const step of schema.$ref.slice(2).split("/")){const key=step.replace(/~1/g,"/").replace(/~0/g,"~");if(!record(target)||!Object.hasOwn(target,key))return undefined;target=target[key];}
    return child(target);
  }
  const options=schema.anyOf??schema.oneOf;if(Array.isArray(options)&&options.length)return child(options[0]);
  if (Array.isArray(schema.enum)) {
    return schema.enum.find(v => typeof v === "boolean" || typeof v === "number" ||
      (typeof v === "string" && /^[\w .:-]{1,40}$/.test(v)));
  }
  switch (schema.type) {
    case "object": {
      const properties = record(schema.properties) ? schema.properties : {};
      const names = Array.isArray(schema.required) ? schema.required : [];
      if (names.length > 20) return undefined;
      const out: Record<string,unknown> = Object.create(null);
      for (const key of names) {
        if (typeof key !== "string" || !Object.hasOwn(properties,key)) return undefined;
        const value = child(properties[key],key);
        if (value === undefined) return undefined;
        out[key] = value;
      }
      return out;
    }
    case "array": {
      const size=Number(schema.minItems??0); if(!Number.isSafeInteger(size)||size<0||size>8)return undefined;
      return Array.from({length:size},(_,i)=>child(Array.isArray(schema.prefixItems)&&i<schema.prefixItems.length?schema.prefixItems[i]:
        Array.isArray(schema.items)?schema.items[i]:schema.items));
    }
    case "string": {
      const defaults:Record<string,string>={"date":"2000-01-01","date-time":"2000-01-01T00:00:00Z","email":"example@example.invalid","uri":"https://example.invalid/","uuid":"00000000-0000-4000-8000-000000000000"};
      const minimum=Number(schema.minLength??0),maximum=Number(schema.maxLength??128);
      if(minimum>128||!Number.isSafeInteger(minimum)||minimum<0||maximum<minimum)return undefined;
      let value=typeof schema.format==="string"&&Object.hasOwn(defaults,schema.format)?defaults[schema.format]:/path$/i.test(field)?"C:/workspace/example.txt":"example";
      value=value.slice(0,Math.min(maximum,128)).padEnd(minimum,"x");return value;
    }
    case "integer": case "number": {
      const min=Number(schema.minimum??(typeof schema.exclusiveMinimum==="number"?schema.exclusiveMinimum+1:-Infinity));
      const max=Number(schema.maximum??(typeof schema.exclusiveMaximum==="number"?schema.exclusiveMaximum-1:Infinity));
      const v=Math.max(min,Math.min(max,1));return schema.type==="integer"?Math.ceil(v):v;
    }
    case "boolean": return false;
    case "null": return null;
  }
}
export function externalArgumentError(tool:ToolDefinition, ref?:string,issue?:{safeIssue?:string;message:string}) {
  let args: unknown;
  try { const candidate = sample(tool.externalWireSchema ?? tool.inputSchema,"");
    if(record(candidate) && tool.validateArgs?.(candidate).valid) args=candidate;
  } catch { /* Host cannot prove an example is valid. */ }
  const example = args !== undefined ? (ref ? {name:"mcp_call_tool",arguments:{schemaRef:ref,args}} :
    {name:tool.id,arguments:args}) : ref ? {name:"mcp_load_schema",arguments:{toolId:tool.id}} : undefined;
  const fields=(tool.externalWireSchema ?? tool.inputSchema).required;
  const required=Array.isArray(fields)?fields.filter((s:unknown)=>typeof s==="string"&&/^[\w.-]{1,50}$/.test(s)).slice(0,12):[];
  const safe=issue?.safeIssue && /^(?:[A-Za-z_][\w.-]{0,48}: )?[A-Za-z]{1,32}$/.test(issue.safeIssue)?issue.safeIssue:undefined;
  return {error:{code:"ERR_INVALID_ARGUMENT",cause:(safe?"Input constraint failed ("+safe+").":"Arguments do not satisfy the declared input schema.")+
    (required.length ? " Check required fields: "+required.join(", ")+".":""),
    ...(example?{example}:{remediation:"Inspect the direct tool's declared schema. No validated example is available."})}};
}

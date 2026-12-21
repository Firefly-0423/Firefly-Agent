import {safeSchemaIssue} from "../../tooling/registry/external-argument-error";
import Ajv07, {type AnySchemaObject,type Options} from "ajv";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

type Dialect = "07"|"2019"|"2020";
const dialects=new Map<string,Dialect>([
  ["http://json-schema.org/draft-07/schema","07"],
  ["https://json-schema.org/draft/2019-09/schema","2019"],["https://json-schema.org/draft/2020-12/schema","2020"]
]);
const opts:Options={strictSchema:true,strictTypes:false,strictTuples:false,strictRequired:false,
  allowUnionTypes:true,allErrors:false,ownProperties:true,coerceTypes:false,removeAdditional:false,useDefaults:false};
const make=(dialect:Dialect)=>{
  const ajv=dialect==="2020"?new Ajv2020(opts):dialect==="2019"?new Ajv2019(opts):new Ajv07(opts);
  addFormats(ajv);return ajv;
};
/** One pool per MCP connection. No remote refs, asynchronous validation, mutation or cross-owner schema lookup. */
export function createMcpInputCompiler(){
 const pool=new Map<Dialect,ReturnType<typeof make>>();
 return (schema:Record<string,unknown>)=>{
   try {
     const dialect=schema.$schema===undefined?"2020":typeof schema.$schema==="string"?dialects.get(schema.$schema.replace(/#$/,"")):undefined;
     if(!dialect)throw Error();
     const ajv=pool.get(dialect)??make(dialect);pool.set(dialect,ajv);
     const validate=ajv.compile(schema as AnySchemaObject);
     if((validate as {$async?:unknown}).$async===true)throw Error();
     return (args:Record<string,unknown>)=>{
       try {return validate(args)===true ? {valid:true as const} : {valid:false as const,message:"Input schema validation failed.",safeIssue:safeSchemaIssue(validate.errors?.[0])};}
       catch{return {valid:false as const,message:"Input schema validation could not be completed.",safeIssue:"schema"};}
     };
   } catch {throw Error("MCP_INPUT_SCHEMA_UNSUPPORTED");}
 };
}

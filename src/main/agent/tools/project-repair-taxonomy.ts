import { repairGuidance, type RepairLessonKind } from "../../memory/recall/project-lesson-kinds";
export { repairGuidance };
const utf8=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const EOL=/\r\n|\r|\n/g;
const staticImports=/(\b(?:from|import)\s*["'])(\.{1,2}\/[\w.\/-]+)(["'])/g;
function normalizedImports(s:string){return s.replace(staticImports,(_m,start,p,end)=>start+p.toLowerCase()+end)}
function fixtureTypes(s:string){
  const m=/^\s*export default (\{[\s\S]*\})\s*;\s*$/.exec(s);
  if(!m)return null;
  try{
    const value:unknown=JSON.parse(m[1]);
    if(!value||Array.isArray(value)||typeof value!=="object")return null;
    const entries=Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0);
    if(!entries.length||entries.some(([,v])=>!["string","number","boolean"].includes(typeof v)))return null;
    return {keys:entries.map(([k])=>k),types:entries.map(([,v])=>typeof v)};
  }catch{return null}
}
function typedLiteral(s:string){
  return /^([\s\S]*?\b(?:const|let)\s+[A-Za-z_$][\w$]*\s*:\s*(string|number|boolean)\s*=\s*)(-?[0-9]+(?:\.[0-9]+)?|true|false|"(?:[^"\\]|\\.)*")(\s*;[\s\S]*)$/.exec(s);
}
const literalType=(v:string)=>v.startsWith('"')?"string":v==="true"||v==="false"?"boolean":"number";
export function classifyVerifiedRepair(file:string,observedBefore:Buffer,observedAfter:Buffer):RepairLessonKind|null{
  if(observedBefore.length>262144||observedAfter.length>262144||observedBefore.equals(observedAfter))return null;
  let before:string,after:string;
  try{before=utf8.decode(observedBefore);after=utf8.decode(observedAfter)}catch{return null}
  if(/(?:^|[/\\])[^/\\]*config\.[cm]?[jt]s$/i.test(file)&&before.startsWith("\uFEFF")&&before.slice(1)===after)return "remove-bom";
  if(before.replace(EOL,"\n")===after.replace(EOL,"\n")){
    if(after.includes("\n")&&!after.includes("\r"))return "lf-contract";
    if(after.includes("\r\n")&&!/[\r\n]/.test(after.replaceAll("\r\n","")))return "crlf-contract";
  }
  if(normalizedImports(before)===normalizedImports(after))return "import-case";
  if(/(?:^|[/\\])fixtures?[/\\]/i.test(file)){
    const a=fixtureTypes(before),b=fixtureTypes(after);
    if(a&&b&&JSON.stringify(a.keys)===JSON.stringify(b.keys)&&a.types.some((kind,i)=>kind!==b.types[i]))return "fixture-types";
  }
  const a=typedLiteral(before),b=typedLiteral(after);
  if(a&&b&&a[1]===b[1]&&a[4]===b[4]&&literalType(a[3])!==a[2]&&literalType(b[3])===a[2])return "typed-literal";
  return null;
}

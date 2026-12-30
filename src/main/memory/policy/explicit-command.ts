import {extractPreference,type Attribute} from "../core/extractor";
import {assertContextSecretFree} from "../core/source-secret-screen";
import {extractMaintenance,type MaintenanceClaim} from "./maintenance-extractor";

export interface ExplicitCommandResult {
 status:"not-command"|"recorded"|"corrected"|"forgotten"|"already-current"|"needs-clarification"|"needs-confirmation"|"not-stored";
 reason?:string;
}
type Kind="remember"|"again"|"correct"|"forget";
type Intent={kind:Kind;clause:string;claim:MaintenanceClaim;matchValue:boolean}|{result:ExplicitCommandResult};
const labels:readonly [RegExp,Attribute][]=[
 [/^(?:我的)?(?:回复语言|语言偏好)$|^(?:my )?(?:reply language|language preference)$/iu,"language"],
 [/^(?:我的)?(?:回复风格|回答风格)$|^(?:my )?response style$/iu,"response-style"],
 [/^(?:我的)?(?:称呼|昵称)$|^(?:my )?(?:name|nickname)$/iu,"address"],
 [/^(?:我的)?(?:默认\s*)?shell$|^(?:my )?(?:default|preferred) shell$/iu,"shell"],
];
/** Classification never grants authority. A directive we cannot safely resolve must not
 * fall through to ordinary inference. Constrain the complete imperative, not substrings. */
export function classifyExplicitMemoryCommand(text:string):Intent|null{
 const match=/^\s*(?:请(?:你)?\s*|please\s+)?(重新记住|再次记住|记住|记下|记一下|帮我记住|纠正|更正|忘记|忘掉|删掉这条记忆|remember again\b|remember\b|correct\b|forget\b)\s*[:：,，]?\s*([\s\S]*?)\s*$/iu.exec(text);
 if(!match)return null;
 const verb=match[1].toLowerCase(),kind:Kind=/重新|再次|again/u.test(verb)?"again":/纠正|更正|correct/u.test(verb)?"correct":/忘|删|forget/u.test(verb)?"forget":"remember";
 const result=(status:ExplicitCommandResult["status"],reason:string):Intent=>({result:{status,reason}});
 if(text.length>4000)return result("needs-clarification","single-short-fact");
 try{assertContextSecretFree(text)}catch{return result("not-stored","secret")}
 const screening=extractPreference(text);
 if(screening.kind==="rejected")return result("not-stored","secret");
 if(screening.kind==="candidate"&&screening.reason==="sensitive")return result("needs-confirmation","sensitive");
 const clause=match[2].trim();
 if(!clause||/[\r\n?？;；“”「」\x22]/u.test(clause))return result("needs-clarification","single-fact");
 if(kind==="forget"){
  const label=labels.find(([p])=>p.test(clause.replace(/[.。!！]$/u,"")));
  if(label)return {kind,clause,claim:{attribute:label[1],value:"",context:"default",cardinality:"one",operation:"assert"},matchValue:false};
 }
 const parsed=extractMaintenance(clause);
 if(parsed.kind==="claims"&&parsed.claims.length===1&&parsed.claims[0].operation!=="deny")
  return {kind,clause,claim:parsed.claims[0],matchValue:kind==="forget"};
 return result("needs-clarification","exact-fact");
}

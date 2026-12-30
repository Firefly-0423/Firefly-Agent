import {extractPreference,type Attribute} from "../core/extractor";
import {assertContextSecretFree} from "../core/source-secret-screen";
import {isSensitiveFactText} from "../core/extraction-validate";
import {validateNaturalResponse} from "./natural-protocol";
import {parseSensitiveDirective,type SensitiveDirective} from "./sensitive-directive";
import {extractMaintenance,type MaintenanceClaim} from "./maintenance-extractor";

export interface ExplicitCommandResult {
 status:"not-command"|"recorded"|"corrected"|"forgotten"|"already-current"|"needs-clarification"|"needs-confirmation"|"not-stored";
 reason?:string;
}
type Kind="remember"|"again"|"correct"|"forget";
type Intent={kind:Kind;clause:string;claim:MaintenanceClaim;matchValue:boolean}|{result:ExplicitCommandResult}|{sensitive:SensitiveDirective};
const labels:readonly [RegExp,Attribute][]=[
 [/^(?:我的)?(?:回复语言|语言偏好)$|^(?:my )?(?:reply language|language preference)$/iu,"language"],
 [/^(?:我的)?(?:回复风格|回答风格)$|^(?:my )?response style$/iu,"response-style"],
 [/^(?:我的)?(?:称呼|昵称)$|^(?:my )?(?:name|nickname)$/iu,"address"],
 [/^(?:我的)?(?:默认\s*)?shell$|^(?:my )?(?:default|preferred) shell$/iu,"shell"],
];
/** Classification never grants authority. A directive we cannot safely resolve must not
 * fall through to ordinary inference. Constrain the complete imperative, not substrings. */
export function classifyExplicitMemoryCommand(text:string):Intent|null{
 const sensitive=parseSensitiveDirective(text);if(sensitive)return {sensitive};
 // The established form-of-address imperative is itself an explicit instruction,
 // unlike a self-description ("I am", "我叫"). A temporary nickname never persists.
 const directAddress=/^\s*(?:(?:本次|这次|本会话|今天|今晚|暂时|临时|for now\b|today\b|tonight\b|this session\b)\s*[,，]?\s*)?(?:请\s*(?:暂时|临时|本次|这次)?\s*叫我|(?:please\s+)?call me\b)/iu.test(text.normalize("NFKC"));
 const directLabel=/^\s*(?:请)?(?:帮我)?把我的(?:回复语言|语言偏好|回复风格|回答风格|称呼|昵称|默认\s*shell)\s*(?:改成|改为|更正为|纠正为)/iu.test(text);
 const match=directAddress?[text,"remember",text]:directLabel?[text,"纠正",text.replace(/^\s*(?:请)?(?:帮我)?/u,"")]:/^\s*(?:请(?:你)?\s*|please\s+)?(重新记住|再次记住|记住|记下|记一下|帮我记住|纠正|更正|忘记|忘掉|删掉这条记忆|remember again\b|remember\b|correct\b|forget\b)\s*[:：,，]?\s*([\s\S]*?)\s*$/iu.exec(text);
 if(!match)return null;
 const verb=match[1].toLowerCase(),kind:Kind=/重新|再次|again/u.test(verb)?"again":/纠正|更正|correct/u.test(verb)?"correct":/忘|删|forget/u.test(verb)?"forget":"remember";
 const result=(status:ExplicitCommandResult["status"],reason:string):Intent=>({result:{status,reason}});
 if(text.length>4000)return result("needs-clarification","single-short-fact");
 try{assertContextSecretFree(text)}catch{return result("not-stored","secret")}
 const screening=extractPreference(text);
 if(screening.kind==="rejected")return result("not-stored","secret");
 if(isSensitiveFactText(text)||screening.kind==="candidate"&&screening.reason==="sensitive")return result("needs-confirmation","sensitive");
 const clause=match[2].trim().replace(/^that\s+(?=I\s|my\s)/iu,"");
 if(!clause||/[\r\n?？;；“”「」\x22]/u.test(clause))return result("needs-clarification","single-fact");
 if(directAddress){
  const normalized=clause.normalize("NFKC");
  if(/临时|暂时|今天|今晚|本次|这次|本会话|\b(?:for now|today|tonight|tomorrow|this session|later)\b/iu.test(normalized))
   return result("not-stored","temporary");
  if(/^(?:please\s+)?call me\s+(?:at|on)\s+/iu.test(normalized))return result("needs-clarification","exact-fact");
  const named=extractPreference(normalized.replace(/^please\s+/iu,""));
  return named.kind==="direct"&&named.attribute==="address"&&named.value?
   {kind,clause,claim:{attribute:"address",value:named.value,context:"default",cardinality:"one",operation:"assert"},matchValue:false}:
   result("needs-clarification","exact-fact");
 }
 if(kind==="forget"){
  const label=labels.find(([p])=>p.test(clause.replace(/[.。!！]$/u,"")));
  if(label)return {kind,clause,claim:{attribute:label[1],value:"",context:"default",cardinality:"one",operation:"assert"},matchValue:false};
 }
 const parsed=extractMaintenance(clause);
 if(parsed.kind==="claims"&&parsed.claims.length===1&&parsed.claims[0].operation!=="deny")
  return {kind,clause,claim:parsed.claims[0],matchValue:kind==="forget"};
 // Fixed single-valued labels make both the target and replacement explicit.
 const clean=clause.replace(/[.。!！]$/u,"").trim();
 const pair=/^(?:把)?(?:我的)?(回复语言|语言偏好|回复风格|回答风格|称呼|昵称|默认\s*shell)\s*(?:改成|改为|更正为|纠正为|是|为|[:：])\s*(.+)$/iu.exec(clean);
 if(pair){
  const attribute=labels.find(([p])=>p.test(pair[1]))?.[1],value=pair[2].trim();
  const aliases:Record<string,string>={"中文":"zh","英文":"en","英语":"en","中英混合":"mixed","简洁":"concise","简短":"concise","详细":"detailed"};
  const accepted=attribute==="address"?extractPreference("Call me "+value):null;
  const found=attribute==="language"&&["中文","英文","英语","中英混合"].includes(value)||attribute==="response-style"&&["简洁","简短","详细"].includes(value)?aliases[value]:
    attribute==="shell"&&/^(?:bash|cmd|powershell)$/iu.test(value)?value.toLowerCase():accepted?.kind==="direct"?accepted.value:null;
  if(attribute&&found)return {kind,clause,matchValue:kind==="forget",claim:{attribute,value:found,context:"default",cardinality:"one",operation:"assert"}};
 }
 const style=/^(?:以后|平时)(?:请)?(?:回答|回复)(?:用)?(简短|简洁|详细)(?:一点|一些)?$/u.exec(clean);
 const lang=/^(?:以后|平时)(?:请)?用(中文|英文|英语)(?:回答|回复)(?:我)?$/u.exec(clean);
 if(style||lang)return {kind,clause,matchValue:kind==="forget",claim:{attribute:style?"response-style":"language",value:style?(style[1]==="详细"?"detailed":"concise"):(lang![1]==="中文"?"zh":"en"),context:"default",cardinality:"one",operation:"assert"}};
 // First-person likes: keep exact object identity, not an inferred general category.
 if(/(?:并且|而且|以及|也喜欢|和|或者|不是|也许|如果)|\b(?:and|or|but|unless|except|maybe|if)\b/iu.test(clean))return result("needs-clarification","single-fact");
 const like=/^(?:我(?:平时|一直)?喜欢(?:喝|吃)?|I (?:like|love) (?:drinking |eating )?)([\p{L}\p{M}][\p{L}\p{M} -]{0,39})$/iu.exec(clean);
 if(like){
  const value=like[1].trim(),proposal={subject:"user",attribute:"preference",value,quote:clause,status:"asserted",polarity:"positive",reason:"Direct self statement"};
  if(validateNaturalResponse(JSON.stringify({facts:[proposal]}),clause,"explicit-rule").length===1)
   return {kind,clause,matchValue:kind==="forget",claim:{attribute:"preference",value:value.normalize("NFKC").toLowerCase().replace(/\s+/g," "),context:"default",cardinality:"many",operation:"assert"}};
 }
 return result("needs-clarification","exact-fact");
}

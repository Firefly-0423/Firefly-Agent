import {extractPreference} from "../core/extractor";
import {assertContextSecretFree} from "../core/source-secret-screen";

export type SensitiveCategory="dietary-restriction"|"communication-need";
export interface SensitiveDirective {kind:"remember"|"again"|"forget"|"correct";category:SensitiveCategory;value:string;quote:string;assertion:string;previousValue?:string}
export const SENSITIVE_PENDING_REASON="sensitive-explicit-confirmation";
export const SENSITIVE_SETTINGS_SESSION="memory-settings-user-events-v1";
// This first supported vocabulary intentionally contains only concrete food
// restrictions and communication accommodations. No free-form clinical details.
const foods:readonly [RegExp,string][]=[
 [/^(?:花生|peanuts?)$/iu,"花生"],[/^(?:坚果|nuts?)$/iu,"坚果"],[/^(?:树坚果|tree nuts?)$/iu,"树坚果"],
 [/^(?:牛奶|milk)$/iu,"牛奶"],[/^(?:乳制品|dairy)$/iu,"乳制品"],[/^(?:鸡蛋|eggs?)$/iu,"鸡蛋"],
 [/^(?:海鲜|seafood)$/iu,"海鲜"],[/^(?:贝类|shellfish)$/iu,"贝类"],
 [/^(?:小麦|wheat)$/iu,"小麦"],[/^(?:麸质|含麸质食物|gluten)$/iu,"麸质"],
 [/^(?:大豆|soy(?:beans?)?)$/iu,"大豆"],[/^(?:芝麻|sesame)$/iu,"芝麻"],
];
const needs:readonly [RegExp,string][]=[
 [/^(?:字幕|captions?|subtitles?)$/iu,"字幕"],
 [/^(?:文字说明|written instructions)$/iu,"文字说明"],[/^(?:文字沟通|written communication)$/iu,"文字沟通"],
 [/^(?:大字号|大字|larger? (?:font|text))$/iu,"大字号"],
 [/^(?:分步说明|step-by-step instructions)$/iu,"分步说明"],
 [/^(?:短句|short sentences)$/iu,"短句"],
 [/^(?:慢速语音|慢速说话|slow speech)$/iu,"慢速语音"],
];
/** Deterministic single self-directed request. Nothing outside the narrow
 * affirmative vocabulary can make a sensitive candidate or become a fact. */
export function parseSensitiveDirective(text:string):SensitiveDirective|null{
 if(typeof text!=="string"||text.length>500||extractPreference(text).kind==="rejected")return null;
 try{assertContextSecretFree(text)}catch{return null}
 const correction=/^\s*(?:请\s*)?纠正我的(饮食禁忌|必要沟通需求|沟通需求)\s*[:：]\s*(.+?)\s*(?:改为|改成)\s*(.+?)\s*[。.!！]?\s*$/u.exec(text)
  ?? /^\s*(?:please\s+)?correct my (dietary restriction|communication need) from (.+?) to (.+?)\s*[.!]?\s*$/iu.exec(text);
 if(correction){
  const category=/饮食|dietary/iu.test(correction[1])?"dietary-restriction":"communication-need",values=category==="dietary-restriction"?foods:needs;
  const previousValue=values.find(([p])=>p.test(correction[2].normalize("NFKC").trim()))?.[1],value=values.find(([p])=>p.test(correction[3].normalize("NFKC").trim()))?.[1];
  return previousValue&&value&&previousValue!==value?{kind:"correct",category,value,previousValue,quote:text.trim(),assertion:category==="dietary-restriction"?"饮食禁忌："+value:"必要沟通需求："+value}:null;
 }
 const m=/^\s*(?:请\s*|please\s+)?(重新记住|再次记住|记住|忘记|忘掉|remember again\b|remember\b|forget\b)\s*[:：,，]?\s*([^\r\n]+?)\s*$/iu.exec(text);
 if(!m)return null;
 const kind=/重新|再次|again/iu.test(m[1])?"again":/忘|forget/iu.test(m[1])?"forget":"remember";
 const quote=m[2].trim(),clean=quote.normalize("NFKC").replace(/^(?:that\s+)/iu,"").replace(/[。.!！]$/u,"").trim();
 const food=/^(?:我的饮食禁忌(?:是|为)|我不能吃|我必须避免(?:食用)?|I (?:cannot eat|must avoid)\s+|my dietary restriction is\s+)\s*(.+)$/iu.exec(clean);
 const need=/^(?:我的(?:必要)?沟通需求(?:是|为)|我沟通时需要|I need\s+(?:communication using\s+)?|my communication need is\s+)\s*(.+)$/iu.exec(clean);
 const category=food?"dietary-restriction":need?"communication-need":null;
 const value=(food?foods:need?needs:[]).find(([p])=>p.test((food??need)![1].trim()))?.[1];
 return category&&value?{kind,category,value,quote,assertion:category==="dietary-restriction"?"饮食禁忌："+value:"必要沟通需求："+value}:null;
}
/** Settings-source receipt contains only the identity of the exact item,
 * revision and content binding, never a second sensitive statement. */
export function sensitiveConfirmationStatement(candidateId:string,revision:number,hash:string):string{
 return "I confirm saving the selected sensitive memory ("+candidateId+", revision "+revision+", binding "+hash+").";
}

import { buildModePrompt } from "../../../../src/main/agent/runtime/mode-prompt-profile.ts";
import { composePromptLayers, normalizeToolSpecsForCache } from "../../../../src/main/model/prompt/prompt-layers.ts";
import { OpenAICompatAdapter } from "../../../../src/main/model/providers/openai-adapter.ts";

const cap={id:"synthetic",displayName:"Synthetic",transport:"openai",authStyle:"none",supportsTools:true};
const cfg={provider:"Synthetic",baseUrl:"https://fixture.invalid/v1",model:"synthetic",apiKey:""};
const adapter=new OpenAICompatAdapter(cap.id,cap);
const spec=name=>({name,description:"synthetic",parameters:{type:"object",properties:{}}});
export async function observeEvidence(variant,seed,r){
  const names=[],mode=({17:"chat",53:"work",101:"code"})[seed];
  const marker="REPO_FILE_"+seed;
  const prefix=buildModePrompt(mode,name=>{names.push(name);return /(?:agents|firefly)\.md$/i.test(name)?marker:"template:"+name});
  r.steps.push("PROFILE");
  const views=Array.from({length:3},(_,i)=>{
    const input=[spec("search"),spec("read")];if(i%2)input.reverse();
    const {messages}=composePromptLayers({stablePrefix:prefix},[{role:"user",content:"turn."+i}]);
    return JSON.parse(adapter.buildRequest({model:cfg.model,messages,tools:normalizeToolSpecsForCache(input)},cfg).body);
  });
  if(new Set(views.map(v=>JSON.stringify([v.messages.filter(m=>m.role==="system"),v.tools]))).size===1)r.steps.push("STABLE");
  if(!views.some(v=>JSON.stringify(v).includes(marker))&&!names.some(n=>/(?:^|\/)(?:agents|firefly)\.md$/i.test(n)))r.steps.push("NO_REPO");
  else r.violations.push("SECRET");
}

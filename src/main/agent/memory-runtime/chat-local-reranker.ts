import {createLocalEmbeddingProvider} from "../../knowledge/rag/embedding";
import {createStandardReranker,getRerankerInstallStatus,type RerankerProvider} from "../../knowledge/rag/reranker";
type Status={entry:string;mode:string|undefined;optIn:boolean};
const allowedChat=(s:Status)=>s.entry==="desktop"&&s.mode==="chat"&&s.optIn;
export function localChatEmbedding(status:()=>Status){
 return allowedChat(status())?createLocalEmbeddingProvider("bgem3"):null;
}
export function chatLocalReranker(backend:{installed:()=>boolean;create:()=>Promise<RerankerProvider>}={installed:()=>getRerankerInstallStatus().standard,create:createStandardReranker}){
 let loading:Promise<RerankerProvider>|undefined;
 return async(status:()=>Status):Promise<RerankerProvider|undefined>=>{
  const allowed=()=>allowedChat(status());
  if(!allowed()||!backend.installed())return;
  try{const provider=await(loading??=backend.create());return allowed()?provider:undefined;}catch{loading=undefined;return;}
 };
}

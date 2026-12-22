import {createStandardReranker,getRerankerInstallStatus,type RerankerProvider} from "../../knowledge/rag/reranker";
type Status={entry:string;mode:string|undefined;optIn:boolean};
export function chatLocalReranker(backend:{installed:()=>boolean;create:()=>Promise<RerankerProvider>}={installed:()=>getRerankerInstallStatus().standard,create:createStandardReranker}){
 let loading:Promise<RerankerProvider>|undefined;
 return async(status:()=>Status):Promise<RerankerProvider|undefined>=>{
  const allowed=()=>{const s=status();return s.entry==="desktop"&&s.mode==="chat"&&s.optIn;};
  if(!allowed()||!backend.installed())return;
  try{const provider=await(loading??=backend.create());return allowed()?provider:undefined;}catch{loading=undefined;return;}
 };
}

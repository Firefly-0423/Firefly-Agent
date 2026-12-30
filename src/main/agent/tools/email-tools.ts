import path from "node:path";
import type { ToolContext } from "../../tooling/registry/tool-context";
import {readWorkspaceAttachment} from "./workspace-handle";

const MB=1024*1024;

/** 宿主通过工作区句柄读取一次，发送时只使用用户确认过的快照。 */
export async function loadMailAttachments(input:unknown,ctx:ToolContext) {
  if(input===undefined)return [];
  if(!Array.isArray(input)||input.length>10)throw Error("MAIL_ATTACHMENT");
  const attachments:{name:string;content:Buffer}[]=[];
  let remaining=25*MB;
  for(const file of input){
    if(typeof file!=="string"||!path.isAbsolute(file)||!remaining)throw Error("MAIL_ATTACHMENT");
    const view=await readWorkspaceAttachment(file,ctx,Math.min(20*MB,remaining));
    if(!view.exists||view.kind!=="file"||!view.bytes)throw Error("MAIL_ATTACHMENT");
    remaining-=view.bytes.length;
    attachments.push({name:path.basename(file),content:view.bytes});
  }
  return attachments;
}

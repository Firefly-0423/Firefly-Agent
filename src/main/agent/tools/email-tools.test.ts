import {afterEach,expect,it,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {loadMailAttachments} from "./email-tools";
import type {ToolContext} from "../../tooling/registry/tool-context";
vi.mock("electron",()=>({app:{getPath:()=>process.cwd(),isPackaged:false,getAppPath:()=>process.cwd()}}));
vi.mock("../../platform/permission/permission",async original=>({...await original<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>"full"}));
const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
function setup(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mail-draft-"));dirs.push(dir);
 const workspace=path.join(dir,"work");fs.mkdirSync(workspace);
 const file=path.join(workspace,"report.txt");fs.writeFileSync(file,"old");
 const context:ToolContext={userQuery:"",resolvedWorkspaceRoot:workspace,fileAccessLevel:"read-only",
  workspaceAuthority:{binding:{workspaceRoot:workspace,boundAt:1},directoryCurrent:()=>true,observedDirectoryKey:()=>true}};
 return {context,file,dir};
}
it.skipIf(process.platform!=="win32")("审批时展示的附件来自同一快照，文件替换不影响字节",async()=>{
 const {context,file}=setup();const files=await loadMailAttachments([file],context);
 fs.writeFileSync(file,"new");expect(files).toEqual([{name:"report.txt",content:Buffer.from("old")}]);
});
it.skipIf(process.platform!=="win32")("拒绝工作区外、相对路径、缺失、单件及总量超限的附件",async()=>{
 const {context,file,dir}=setup();const outside=path.join(dir,"other");fs.writeFileSync(outside,"private");
 for(const name of [outside,"report.txt",file+".missing"])await expect(loadMailAttachments([name],context)).rejects.toThrow();
 fs.truncateSync(file,20*1024*1024+1);await expect(loadMailAttachments([file],context)).rejects.toThrow("MAIL_ATTACHMENT");
 fs.truncateSync(file,13*1024*1024);await expect(loadMailAttachments([file,file],context)).rejects.toThrow("MAIL_ATTACHMENT");
});

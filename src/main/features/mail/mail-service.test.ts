import { it, expect, vi } from "vitest";
import { createMailService } from "./mail-service";

const account = {user:"me@example.org", password:"fake-pass", host:"smtp.example.org", port:465,
  imap:"imap.example.org", receive:true, auto:true, model:"local-id", destination:"pinned"};
const mail = {uid:11, from:"sender@example.org", subject:"Hello", text:"Untrusted message", messageId:"<11@example.org>"};
function setup() {
  let state:any;
  let grant:string|undefined="install-1";
  let destination="pinned";
  const deps = {
    grant:()=>grant, load:()=>state, save:(next:unknown)=>{state=structuredClone(next);},
    models:()=>[{id:"local-id",label:"fixture",destination}],
    receive:vi.fn(async (_a:any,cursor:any)=>({cursor:{validity:"1",next:cursor?12:11},messages:cursor?[mail]:[]})),
    generate:vi.fn(async ()=>"Reply draft"), send:vi.fn(async ()=>{}), confirm:vi.fn(async ()=>true),
  };
  const api=createMailService(deps);
  const cmd=api.command;
  return {deps,api,cmd,revoke:()=>{grant=undefined;api.changed();},change:()=>{destination="different";},
    async init(){await cmd({op:"save",account});await api.poll();await api.poll();return (await cmd({op:"list"})).drafts[0];}};
}
it("首次启用只建游标，新信只生成草稿，重放不重复，凭据不离开宿主",async()=>{
 const f=setup();await f.init();await f.api.poll();
 const view=await f.cmd({op:"list"});
 expect(view.drafts).toHaveLength(1);expect(view.drafts[0]).toMatchObject({to:["sender@example.org"],body:"Reply draft"});
 expect(f.deps.generate).toHaveBeenCalledTimes(1);expect(f.deps.send).not.toHaveBeenCalled();
 expect(JSON.stringify(view)).not.toContain("fake-pass");
});
it("逐封确认，拒绝不发，重复点击只投递一次",async()=>{
 const f=setup();const d=await f.init();const request={op:"send",id:d.id,body:"Edited"};
 f.deps.confirm.mockResolvedValueOnce(false);await f.cmd(request);
 expect(f.deps.send).not.toHaveBeenCalled();await Promise.allSettled([f.cmd(request),f.cmd(request)]);
 expect(f.deps.send).toHaveBeenCalledTimes(1);expect(f.deps.send.mock.calls[0][1]).toMatchObject({body:"Edited",to:[mail.from]});
 expect((await f.cmd({op:"list"})).drafts).toEqual([]);
});
it("确认期间停用插件则不发送",async()=>{
 const f=setup();const d=await f.init();f.deps.confirm.mockImplementationOnce(async()=>{f.revoke();return true});
 await expect(f.cmd({op:"send",id:d.id,body:"yes"})).rejects.toThrow("MAIL_REVOKED");
 expect(f.deps.send).not.toHaveBeenCalled();
});
it("发送结果未知，重启后也不得重复提交",async()=>{
 const f=setup();const d=await f.init();f.deps.send.mockRejectedValueOnce(Error("fake-pass"));
 const req={op:"send",id:d.id,body:"yes"};
 await f.cmd(req);const restarted=createMailService(f.deps);
 expect((await f.cmd({op:"list"})).drafts[0].unknown).toBe(true);
 expect((await restarted.command({op:"list"})).status).toContain("不确定");
 await expect(restarted.command(req)).rejects.toThrow("MAIL_STALE");expect(f.deps.send).toHaveBeenCalledTimes(1);
});
it("模型目的地变化后不发来信，关闭自动起草也不调用模型",async()=>{
 const f=setup();await f.cmd({op:"save",account});f.change();await f.api.poll();await f.api.poll();
 expect(f.deps.generate).not.toHaveBeenCalled();
 const g=setup();await g.cmd({op:"save",account:{...account,auto:false}});await g.api.poll();await g.api.poll();
 expect(g.deps.generate).not.toHaveBeenCalled();expect(g.deps.send).not.toHaveBeenCalled();
});
it("在途撤权丢弃结果，未授权无法列出草稿",async()=>{
 const f=setup();await f.cmd({op:"save",account});await f.api.poll();
 f.deps.generate.mockImplementationOnce(async()=>{f.revoke();return "late"});await f.api.poll();
 const disabled=await f.cmd({op:"list"});
 expect(disabled).toMatchObject({enabled:false,accounts:[{user:account.user}],drafts:[]});
 expect(JSON.stringify(disabled)).not.toContain("fake-pass");expect(f.deps.send).not.toHaveBeenCalled();
});

it("手动草稿不会自动发送，拒绝重复调用、无效地址和标题换行",async()=>{
 const f=setup();await f.cmd({op:"save",account});
 const args={to:["a@example.org"],cc:["b@example.org"],subject:"Hello",body:"Text"};
 const create=(extra={})=>f.api.compose({...args,...extra},[{name:"a.txt",content:Buffer.from("ok")}],"one","install-1");
 expect(()=>create({to:["Name <a@example.org>"]})).toThrow("MAIL_INVALID");
 expect(()=>create({subject:"Hello\nBcc: x@example.org"})).toThrow("MAIL_INVALID");
 create();expect(()=>create()).toThrow("MAIL_STALE");
 expect((await f.cmd({op:"list"})).drafts[0]).toMatchObject({...args,files:[{name:"a.txt",bytes:2}]});
 expect(f.deps.send).not.toHaveBeenCalled();
});
it("更改收信服务器必须重新提供授权码，关闭收信则后台不访问邮箱",async()=>{
 const f=setup();await f.cmd({op:"save",account});
 await expect(f.cmd({op:"save",account:{...account,password:"",imap:"other.example.org"}})).rejects.toThrow("MAIL_PASSWORD_REQUIRED");
 await f.cmd({op:"save",account:{...account,receive:false,auto:false,imap:"",password:""}});
 await f.api.poll();expect(f.deps.receive).not.toHaveBeenCalled();
});

it("检查新信期间关闭自动起草，中止旧读取且不把邮件交给模型",async()=>{
 const f=setup();await f.cmd({op:"save",account});await f.api.poll();
 let release!:()=>void;
 const pause=new Promise<void>(resolve=>{release=resolve;});
 f.deps.receive.mockImplementationOnce(async()=>{await pause;return {cursor:{validity:"1",next:12},messages:[mail]};});
 const inFlight=f.api.poll();
 await f.cmd({op:"save",account:{...account,auto:false}});
 release();await inFlight;
 expect(f.deps.generate).not.toHaveBeenCalled();expect(f.deps.send).not.toHaveBeenCalled();
 expect((await f.cmd({op:"list"})).drafts).toEqual([]);
});

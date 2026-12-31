// @vitest-environment jsdom
import {expect,it,vi} from "vitest";
import {loadMailPanel} from "./panel";
it("插件停用时无邮箱录入入口，且不读取旧 SMTP 配置",async()=>{
 document.body.innerHTML='<div id="mail-host"></div>';
 const mail=vi.fn(async()=>({enabled:false,status:"未启用",accounts:[],drafts:[],models:[]}));
 const getGeneral=vi.fn();
 Object.assign(window,{settings:{mail,getGeneral}});
 await loadMailPanel();
 expect(document.body.textContent).toContain("未启用");
 expect(document.querySelector("input")).toBeNull();
 expect(getGeneral).not.toHaveBeenCalled();
});
it("生成的邮件显示为纯文本，用户修改后点确认才提交该份草稿",async()=>{
 document.body.innerHTML='<div id="mail-host"></div>';
 const mail=vi.fn(async()=>({enabled:true,status:"",accounts:[],models:[],drafts:[{id:"id1",account:"a@example.org",incoming:true,
  to:["b@example.org"],cc:[],subject:"<img src=x>",body:"原文",files:[]}]}));
 Object.assign(window,{settings:{mail}});
 await loadMailPanel();
 expect(document.querySelector("img")).toBeNull();
 expect(mail.mock.calls).toEqual([[{op:"list"}]]);
 const body=document.querySelector("textarea")!;
 body.value="更新后的内容";
 document.querySelector<HTMLButtonElement>("[data-mail-send]")!.click();
 expect(mail).toHaveBeenLastCalledWith({op:"send",id:"id1",body:"更新后的内容",account:"a@example.org"});
});

it("keeps the edited local draft visible after the host returns from Cancel",async()=>{
 document.body.innerHTML='<div id="mail-host"></div>';
 const draft={id:"draft-one",account:"a@example.invalid",incoming:false,to:["b@example.invalid"],cc:[],subject:"Local",body:"Original",files:[]};
 const view={enabled:true,status:"",models:[],accounts:[{user:"a@example.invalid",needsAuthorization:false}],drafts:[draft]};
 const mail=vi.fn(async()=>view);
 Object.assign(window,{settings:{mail}});
 await loadMailPanel();
 const body=document.querySelector("textarea")!;
 body.value="Edited before Cancel";
 body.dispatchEvent(new Event("input"));
 document.querySelector<HTMLButtonElement>("[data-mail-send]")!.click();
 // A cancelled native confirmation returns the still-existing host draft without a send.
 await vi.waitFor(()=>expect(document.querySelector("textarea")).not.toBe(body));
 expect(mail).toHaveBeenLastCalledWith({op:"send",id:draft.id,body:"Edited before Cancel",account:draft.account});
 expect(document.querySelectorAll("[data-mail-send]")).toHaveLength(1);
 expect(document.querySelector("textarea")!.value).toBe("Edited before Cancel");
});
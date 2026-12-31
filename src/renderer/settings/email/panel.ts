import type {MailCommand,MailView,MailAccount} from "../../../shared/mail";
import {showConfirm} from "../shared/modal";

function node<K extends keyof HTMLElementTagNameMap>(tag:K, text=""){
  const field=document.createElement(tag);
  field.textContent=text;
  return field;
}
function button(label:string,action:()=>void){
  const el=node("button",label);
  el.type="button";el.className="btn-secondary";el.onclick=action;
  return el;
}
function input(title:string,value="",type="text"){
  const label=node("label",title);
  const field=node("input");
  field.type=type;field.value=value;field.autocomplete="off";field.className="ff-input";
  label.append(field);return {label,field};
}
function toggle(text:string,checked:boolean){
  const label=node("label");const field=node("input");field.type="checkbox";field.checked=checked;
  label.append(field,text);return {label,field};
}
export async function loadMailPanel(){
  const root=document.getElementById("mail-host");
  const mail=window.settings?.mail;
  if(!root||!mail)return;
  const host=node("div");
  root.replaceChildren(host);
  const status=node("p","正在读取邮件助手…");status.setAttribute("role","status");
  host.append(status);
  const edits=new Map<string,string>();
  let busy=false;
  async function run(command:MailCommand){
    if(busy||!host.isConnected)return;
    busy=true;host.inert=true;
    try{
      const data=await mail!(command);
      if(host.isConnected){
        for(const id of edits.keys())if(!data.drafts.some(d=>d.id===id))edits.delete(id);
        render(data);
      }
    }catch(error){
      const message=String(error);
      status.textContent=message.includes("MAIL_BUSY")?"正在检查新信或等待确认，请稍后重试":
        message.includes("MAIL_PASSWORD_REQUIRED")?"新账号或服务器更改后需重新填写授权码":
        message.includes("MAIL_INVALID")?"请核对邮箱、服务器、端口和所选模型":
        "操作未完成，请刷新并核对插件授权、账号和已发送邮件。";
      if(!host.querySelector("button"))host.append(button("刷新",()=>void run({op:"list"})));
    }finally{host.inert=false;busy=false;}
  }
  function render(view:MailView){
    const header=node("div");header.className="mail-actions";
    header.append(node("h2","邮件助手"),button("刷新草稿",()=>void run({op:"list"})));
    status.textContent=view.status;
    host.replaceChildren(header,status);
    if(view.enabled){
      header.append(button("检查新信",()=>void run({op:"poll"})));
      if(view.status.includes("不确定"))host.append(button("已核对发送结果，清除提示",()=>void run({op:"acknowledge"})));
    }
    const editor=node("div");
    function edit(a?:MailAccount){
      const form=node("form");form.className="mail-editor";
      const user=input("邮箱账号",a?.user,"email"),pass=input("授权码", "","password");
      user.field.readOnly=!!a;pass.field.placeholder=a?"不更换时留空":"请输入邮箱授权码";
      const smtp=input("SMTP 主机",a?.host),port=input("SMTP 端口（465 或 587）",String(a?.port??465),"number");
      const receive=toggle("读取新邮件（IMAP 993）",!a?.needsAuthorization&&!!a?.receive),imap=input("IMAP 主机",a?.imap);
      const auto=toggle("自动起草回复，每封由我确认后发送",!a?.needsAuthorization&&!!a?.auto);
      const model=node("select");model.setAttribute("aria-label","起草模型");
      model.add(new Option("选择起草模型和目的地",""));
      for(const m of view.models)model.add(new Option(m.label,m.id));
      model.value=view.models.find(m=>m.id===a?.model&&m.destination===a?.destination)?.id??"";
      const privacy=node("p","开启自动起草会将新信的发件人、主题和最多 6000 字符纯文本发送给所选模型，可能是云端服务。不发送来信附件。");
      const options=node("div");options.append(model,privacy);
      const sync=()=>{imap.label.hidden=auto.label.hidden=!receive.field.checked;options.hidden=!receive.field.checked||!auto.field.checked;};
      receive.field.onchange=auto.field.onchange=sync;sync();
      const save=node("button","保存账号");save.type="submit";save.className="save-btn";
      form.append(user.label,pass.label,smtp.label,port.label,receive.label,imap.label,auto.label,options,
        node("p","同一账号的收发服务共用授权码。仅处理启用后的新邮件。修改账号设置将清空当前草稿。"),
        save,button("取消",()=>editor.replaceChildren()));
      form.onsubmit=e=>{
        e.preventDefault();
        const selected=view.models.find(m=>m.id===model.value);
        const account={user:user.field.value.trim(),password:pass.field.value,host:smtp.field.value.trim(),
          port:port.field.valueAsNumber,imap:receive.field.checked?imap.field.value.trim():"",
          receive:receive.field.checked,auto:receive.field.checked&&auto.field.checked,
          model:selected?.id??"",destination:selected?.destination??""};
        void run({op:"save",account});
      };
      editor.replaceChildren(form);
    }
    for(const a of view.accounts){
      const row=node("div");row.className="mail-actions";
      row.append(node("strong",a.user),node("span",!view.enabled?"已停用":a.needsAuthorization?"需要重新授权":a.auto?"自动起草":a.receive?"读取新信":"仅发送"));
      if(view.enabled)row.append(button("编辑",()=>edit(a)));
      row.append(button("删除",async()=>{
        if(await showConfirm({title:"删除邮箱账号",message:"删除 "+a.user+" 的本机配置和授权码，并清空当前草稿？",dangerous:true,confirmText:"删除",cancelText:"取消"}))
          void run({op:"remove",user:a.user});
      }));
      host.append(row);
    }
    if(!view.enabled)return;
    host.append(button("添加邮箱",()=>edit()),editor,node("h3","待确认草稿 · "+view.drafts.length),
      node("p","仅在当前应用进程保留草稿。退出、撤权或修改账号后失效。"));
    for(const d of view.drafts){
      const card=node("section");card.className="mail-editor";
      const account=node("select");account.setAttribute("aria-label","发件账号");
      for(const a of view.accounts)if(!a.needsAuthorization)account.add(new Option(a.user,a.user));
      account.value=d.account;account.disabled=!!d.incoming;
      const body=node("textarea");body.rows=7;body.maxLength=16000;body.value=edits.get(d.id)??d.body;
      body.setAttribute("aria-label","草稿正文");body.oninput=()=>edits.set(d.id,body.value);
      const send=button("核对并发送",()=>{edits.set(d.id,body.value);void run({op:"send",id:d.id,body:body.value,account:d.incoming?d.account:account.value});});
      send.dataset.mailSend=d.id;send.disabled=!!d.unknown;
      card.append(node("strong",d.subject),node("p","收件人 "+d.to.join(", ")),account);
      if(d.cc.length)card.append(node("p","抄送 "+d.cc.join(", ")));
      for(const f of d.files)card.append(node("p",f.name+" · "+f.bytes+" B"));
      card.append(body,send,button("丢弃",()=>void run({op:"discard",id:d.id})));
      host.append(card);
    }
  }
  await run({op:"list"});
}

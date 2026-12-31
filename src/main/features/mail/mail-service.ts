import {randomUUID} from "node:crypto";
import type {MailAccount, MailCommand, MailDraft, MailModel, MailView} from "../../../shared/mail";

export type Cursor = {validity:string;next:number};
export type Account = MailAccount & {password:string; cursor?:Cursor};
export type Incoming = {uid:number;from:string;subject:string;text:string;messageId?:string};
export type Attachment = {name:string;content:Buffer};
export type Draft = Omit<MailDraft,"files"> & {attachments:Attachment[];messageId?:string};
export type Store = {owner:string;accounts:Account[];uncertain:string[]};
export interface MailPorts {
  grant():string|undefined;
  load():Store|undefined;
  save(state:Store):void;
  models():MailModel[];
  receive(account:Account,cursor:Cursor|undefined,signal:AbortSignal):Promise<{cursor:Cursor;messages:Incoming[]}>;
  generate(model:MailModel,message:Incoming,signal:AbortSignal):Promise<string>;
  confirm(account:Account,draft:Draft):Promise<boolean>;
  send(account:Account,draft:Draft,signal:AbortSignal):Promise<void>;
}
const validEmail = (s:unknown):s is string => typeof s==="string" && s.length<=254 &&
  /^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]+@[A-Za-z0-9.-]+\.[a-zA-Z]{2,63}$/.test(s);
const hostname = (s:unknown) => typeof s==="string" && s.length<=253 &&
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(s);
const text = (s:unknown):s is string => typeof s==="string" && !!s.trim() && s.length<=16000 && !s.includes("\0");
const subject = (s:unknown):s is string => text(s) && s.length<=256 && !/[\r\n]/.test(s);
const recipients = (a:unknown):a is string[] => Array.isArray(a) && a.length<=20 && a.every(validEmail);
const publicAccount = ({password,cursor,...rest}:Account):MailAccount => rest;

export function createMailService(ports:MailPorts) {
  let epoch=new AbortController(), owner:string|undefined, polling=false, sending=false, stopped=false;
  let status="等待检查新邮件";
  const drafts=new Map<string,Draft>();
  const seen=new Set<string>();
  function invalidate(){
    epoch.abort();epoch=new AbortController();drafts.clear();seen.clear();status="等待检查新邮件";
  }
  function changed(){
    const current=stopped?undefined:ports.grant();
    if(owner!==current){invalidate();owner=current;}
  }
  function access(){
    changed();
    if(!owner)throw Error("MAIL_REVOKED");
    const state=ports.load()??{owner,accounts:[],uncertain:[]};
    const signal=epoch.signal;
    const check=()=>{
      changed();
      if(signal.aborted||!owner)throw Error("MAIL_REVOKED");
    };
    return {state,signal,check};
  }
  const currentModel=(a:Account)=>ports.models().find(m=>m.id===a.model&&m.destination===a.destination);
  function view():MailView {
    const {state}=access();
    return {enabled:true,models:ports.models(),status:state.owner===owner?(state.uncertain.length?"存在发送结果不确定的邮件，请先核对已发送邮件":status):"插件授权已变化，请重新保存账号",
      accounts:state.accounts.map(a=>({...publicAccount(a),needsAuthorization:state.owner!==owner||!a.password})),
      drafts:[...drafts.values()].map(({attachments,messageId,...draft})=>({...draft,
        files:attachments.map(f=>({name:f.name,bytes:f.content.length})),unknown:state.uncertain.includes(draft.id)}))};
  }
  async function poll(){
    changed();
    if(!owner||polling||sending)return;
    polling=true;
    try{
      const {state,signal,check}=access();
      if(state.owner!==owner)return;
      let remaining=5;
      status="检查完成";
      for(const a of state.accounts){
        if(!a.receive||remaining<=0||drafts.size>=25)continue;
        if(a.auto&&!currentModel(a)){status="模型配置已变化，请重新选择并保存";continue;}
        check();
        try{
          const result=await ports.receive(a,a.cursor,signal);
          check();
          for(const message of result.messages){
            if(remaining<=0||drafts.size>=25)break;
            if(!a.cursor||a.cursor.validity!==result.cursor.validity||message.uid<a.cursor.next||
              message.uid>=result.cursor.next||!validEmail(message.from)||message.from.toLowerCase()===a.user.toLowerCase())continue;
            check();
            const model=a.auto?currentModel(a):undefined;
            if(a.auto&&!model){status="模型配置已变化，请重新选择并保存";break;}
            // 先持久化处理位置。进程中断或请求结果不明时不重复外发。
            a.cursor={validity:result.cursor.validity,next:message.uid+1};
            ports.save(state);remaining--;
            const id=randomUUID();
            const draft:Draft={id,account:a.user,to:[message.from],cc:[],subject:"Re: "+message.subject.replace(/[\r\n]/g," ").slice(0,245),
              body:"",attachments:[],incoming:true,messageId:message.messageId};
            drafts.set(id,draft);
            if(model){
              const reply=await ports.generate(model,message,signal);
              check();
              if(currentModel(a)&&text(reply)&&drafts.has(id))draft.body=reply;
            }
          }
          check();
          if(a.auto&&!currentModel(a))status="模型配置已变化，请重新选择并保存";
          else if(remaining>0&&drafts.size<25){
            a.cursor=result.cursor;ports.save(state);
          }
        }catch{
          if(signal.aborted)return;
          status="部分邮箱检查或起草失败，请核对账号、模型和草稿";
        }
      }
    }catch{status="无法读取邮箱配置";}finally{polling=false;}
  }
  async function command(input:MailCommand):Promise<MailView>{
    changed();
    if(!owner&&(input.op==="list"||input.op==="remove")){
      const state=ports.load();
      if(state&&input.op==="remove"){
        state.accounts=state.accounts.filter(a=>a.user!==input.user);
        ports.save(state);
      }
      return {enabled:false,accounts:state?.accounts.map(publicAccount)??[],models:[],drafts:[],status:"请安装、启用邮件助手并授权起草工具"};
    }
    const {state,check,signal}=access();
    if(input.op==="list")return view();
    if(input.op==="acknowledge"){if(sending||polling)throw Error("MAIL_BUSY");for(const id of state.uncertain)drafts.delete(id);state.uncertain=[];ports.save(state);status="已核对";return view();}
    if(input.op==="poll"){await poll();return view();}
    if(sending)throw Error("MAIL_BUSY");
    if(polling&&input.op!=="remove"&&input.op!=="save")throw Error("MAIL_BUSY");
    if(input.op==="save"){
      const a=input.account;
      if(!a||!validEmail(a.user)||!hostname(a.host)||![465,587].includes(a.port)||
        typeof a.receive!=="boolean"||typeof a.auto!=="boolean"||typeof a.password!=="string"||a.password.length>1024||
        (a.receive&&!hostname(a.imap))||(a.auto&&(!a.receive||!currentModel({...a,password:""}))))throw Error("MAIL_INVALID");
      const old=state.accounts.find(x=>x.user===a.user);
      const same=old&&!!old.password&&state.owner===owner&&old.host===a.host&&old.port===a.port&&(!a.receive||old.imap===a.imap);
      if((a.password&&!a.password.trim())||(!a.password&&!same))throw Error("MAIL_PASSWORD_REQUIRED");
      if(!old&&state.accounts.length>=8)throw Error("MAIL_LIMIT");
      const account:Account={user:a.user,host:a.host,port:a.port,imap:a.receive?a.imap:"",receive:a.receive,auto:a.auto,
        model:a.auto?a.model:"",destination:a.auto?a.destination:"",password:a.password||old!.password,
        cursor:same&&old.receive&&a.receive&&old.auto===a.auto&&old.destination===a.destination?old.cursor:undefined};
      // 重装或授权变更后，旧账号只允许逐个重新授权，不能连带启用。
      if(state.owner!==owner)state.accounts=state.accounts.map(x=>({...x,receive:false,auto:false,password:"",cursor:undefined}));
      state.owner=owner!;
      state.accounts=state.accounts.filter(x=>x.user!==a.user).concat(account);
      ports.save(state);invalidate();
    }else if(input.op==="remove"){
      state.accounts=state.accounts.filter(a=>a.user!==input.user);
      ports.save(state);invalidate();
    }else if(input.op==="discard"){
      drafts.delete(input.id);
      state.uncertain=state.uncertain.filter(id=>id!==input.id);ports.save(state);
    }else if(input.op==="send"){
      const d=drafts.get(input.id);
      const a=state.accounts.find(x=>x.user===(d?.incoming?d.account:input.account??d?.account));
      if(!d||!a||!a.password||state.owner!==owner||state.uncertain.includes(input.id)||!text(input.body))throw Error("MAIL_STALE");
      const snapshot={...d,account:a.user,body:input.body};
      sending=true;
      try{
        if(await ports.confirm(a,snapshot)){
          check();
          if(drafts.get(input.id)!==d)throw Error("MAIL_STALE");
          state.uncertain=[...state.uncertain.slice(-99),d.id];
          ports.save(state);
          try{
            check();
            await ports.send(a,snapshot,signal);
            check();drafts.delete(d.id);status="邮件已提交给发件服务器";
            state.uncertain=state.uncertain.filter(id=>id!==d.id);ports.save(state);
          }catch{status="发送结果不确定，请核对已发送邮件，不要重复发送";}
        }
      }finally{sending=false;}
    }else throw Error("MAIL_INVALID");
    return view();
  }
  function compose(args:Record<string,unknown>,attachments:Attachment[],key:string,expectedGrant:string){
    const {state}=access();
    if(state.owner!==owner||owner!==expectedGrant||!state.accounts.some(a=>a.password)||seen.has(key))throw Error("MAIL_STALE");
    if(!recipients(args.to)||!args.to.length||!recipients(args.cc??[])||!subject(args.subject)||!text(args.body))throw Error("MAIL_INVALID");
    const total=[...drafts.values()].flatMap(d=>d.attachments).concat(attachments).reduce((sum,f)=>sum+f.content.length,0);
    if(total>25*1024*1024||drafts.size>=25)throw Error("MAIL_LIMIT");
    const id=randomUUID();
    drafts.set(id,{id,account:state.accounts.find(a=>a.password)?.user??"",to:[...args.to],cc:[...(args.cc as string[]??[])],subject:args.subject,body:args.body,attachments});
    seen.add(key);
  }
  return {command,poll,changed,compose,close(){stopped=true;changed();}};
}

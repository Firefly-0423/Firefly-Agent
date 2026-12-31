import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import type {Account,Cursor,Draft,Incoming} from "./mail-service";

const limit=256*1024;
export async function parseIncoming(uid:number,source:Buffer):Promise<Incoming|undefined>{
  if(source.length>limit)return;
  const parsed=await simpleParser(source,{skipHtmlToText:true,skipTextToHtml:true,skipImageLinks:true});
  const headers=parsed.headers;
  if(parsed.headerLines.some(line=>["list-id","list-unsubscribe","x-auto-response-suppress"].includes(line.key.toLowerCase())))return;
  if(parsed.from?.value.length!==1||!parsed.from.value[0].address||!parsed.text?.trim()||
    headers.has("list-id")||headers.has("list-unsubscribe")||headers.has("x-auto-response-suppress")||
    /bulk|list|junk/i.test(String(headers.get("precedence")??""))||
    String(headers.get("auto-submitted")??"no").toLowerCase()!=="no"||
    /^(mailer-daemon|postmaster|no-?reply)@/i.test(parsed.from.value[0].address))return;
  return {uid,from:parsed.from.value[0].address,subject:(parsed.subject??"").slice(0,240),
    text:parsed.text.trim().slice(0,6000),messageId:/^<[^<>\s]{1,250}>$/.test(parsed.messageId??"")?parsed.messageId:undefined};
}

export async function receive(account:Account,cursor:Cursor|undefined,signal:AbortSignal){
  const client=new ImapFlow({host:account.imap,port:993,secure:true,auth:{user:account.user,pass:account.password},
    logger:false,disableAutoIdle:true,disableCompression:true,connectionTimeout:12000,socketTimeout:25000});
  const cancel=()=>client.close();
  client.on("error",cancel);
  signal.throwIfAborted();
  signal.addEventListener("abort",cancel,{once:true});
  try{
    await client.connect();
    const box=await client.mailboxOpen("INBOX",{readOnly:true});
    const validity=String(box.uidValidity);
    const next=box.uidNext;
    if(!Number.isSafeInteger(next)||next<1||!box.uidValidity)throw Error("MAIL_UID");
    const messages:Incoming[]=[];
    if(!cursor||cursor.validity!==validity||cursor.next>=next)return {cursor:{validity,next},messages};
    const end=Math.min(next-1,cursor.next+24);
    const candidates=await client.fetchAll(cursor.next+":"+end,{uid:true,size:true},{uid:true});
    for(const item of candidates.sort((a,b)=>a.uid-b.uid)){
      signal.throwIfAborted();
      if(item.uid<cursor.next||item.uid>end||!item.size||item.size>limit)continue;
      const row=await client.fetchOne(String(item.uid),{uid:true,source:{start:0,maxLength:limit+1}},{uid:true});
      if(!row||row.uid!==item.uid||!row.source||row.source.length!==item.size)continue;
      const message=await parseIncoming(item.uid,row.source);
      if(message)messages.push(message);
      if(messages.length===5)return {cursor:{validity,next:item.uid+1},messages};
    }
    return {cursor:{validity,next:end+1},messages};
  }finally{signal.removeEventListener("abort",cancel);client.close();}
}

export async function send(account:Account,draft:Draft,signal:AbortSignal){
  signal.throwIfAborted();
  const smtp=nodemailer.createTransport({host:account.host,port:account.port,secure:account.port===465,requireTLS:true,
    connectionTimeout:12000,greetingTimeout:12000,socketTimeout:30000,auth:{user:account.user,pass:account.password},
    disableFileAccess:true,disableUrlAccess:true});
  const close=()=>smtp.close();
  signal.addEventListener("abort",close,{once:true});
  try{
    const result=await smtp.sendMail({from:account.user,to:draft.to,cc:draft.cc,subject:draft.subject,text:draft.body,
      inReplyTo:draft.messageId,attachments:draft.attachments.map(a=>({filename:a.name,content:a.content}))});
    if(result.rejected?.length||!result.accepted?.length)throw Error("MAIL_UNCERTAIN");
  }finally{signal.removeEventListener("abort",close);close();}
}

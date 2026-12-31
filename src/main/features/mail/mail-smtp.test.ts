import {expect,it,vi} from "vitest";
import {send} from "./mail-transport";
const smtp=vi.hoisted(()=>({sendMail:vi.fn(),close:vi.fn(),create:vi.fn()}));
vi.mock("nodemailer",()=>({default:{createTransport:smtp.create}}));
const a={user:"me@example.org",password:"synthetic",host:"smtp.example.org",port:587,imap:"",receive:false,auto:false,model:"",destination:""};
const d={id:"1",account:a.user,body:"Edited",subject:"Subject",to:["a@example.org"],cc:["b@example.org"],
 attachments:[{name:"a.txt",content:Buffer.from("bytes")}],messageId:"<reply@example.org>"};
it("587 强制升级 TLS，按确认快照投递正文与附件，部分拒收不重试",async()=>{
 smtp.create.mockReturnValue(smtp);
 smtp.sendMail.mockResolvedValueOnce({accepted:d.to,rejected:d.cc});
 await expect(send(a,d,new AbortController().signal)).rejects.toThrow("MAIL_UNCERTAIN");
 expect(smtp.create).toHaveBeenCalledWith(expect.objectContaining({secure:false,requireTLS:true,port:587,disableFileAccess:true,disableUrlAccess:true}));
 expect(smtp.sendMail).toHaveBeenCalledExactlyOnceWith({from:a.user,to:d.to,cc:d.cc,subject:d.subject,text:d.body,inReplyTo:d.messageId,
  attachments:[{filename:"a.txt",content:Buffer.from("bytes")}]});
 expect(smtp.close).toHaveBeenCalledTimes(1);
});
it("取消后不创建 SMTP 连接",async()=>{
 smtp.create.mockClear();
 await expect(send(a,d,AbortSignal.abort())).rejects.toThrow();expect(smtp.create).not.toHaveBeenCalled();
});

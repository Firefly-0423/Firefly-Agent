import {expect,it} from "vitest";
import {parseIncoming} from "./mail-transport";
const message=(extra="")=>Buffer.from("From: reader@example.org\r\nReply-To: other@example.org\r\nSubject: hello\r\n"+extra+"Content-Type: text/plain; charset=utf-8\r\n\r\nHello");
it("仅提取发件人和文本，不自动采用其他回复地址",async()=>{
 expect(await parseIncoming(11,message())).toEqual({uid:11,from:"reader@example.org",subject:"hello",text:"Hello",messageId:undefined});
});
it.each(["Auto-Submitted: auto-replied","List-Id: news","Precedence: bulk"])("忽略自动来信 %s",async h=>{
 expect(await parseIncoming(12,message(h+"\r\n"))).toBeUndefined();
});
it("跳过超限消息",async()=>{expect(await parseIncoming(1,Buffer.alloc(262145))).toBeUndefined();});

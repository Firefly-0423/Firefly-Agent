import {EventEmitter} from "node:events";
import {describe,expect,it} from "vitest";
import {createActiveChatTargetRegistry} from "../../platform/interaction/active-chat-target";
import {createMainDesktopSessionAuthority} from "./main-desktop-session-authority";

function fixture(){
 const sender=Object.assign(new EventEmitter(),{id:7,mainFrame:{},isDestroyed:()=>false});
 let window:any={webContents:sender,isDestroyed:()=>false};
 const targets=createActiveChatTargetRegistry();const select=(sessionId="session-a")=>targets.setActive({sender:sender as any,sessionId,mode:"chat",rendererTargetId:"renderer-a"});select();
 const sessions=new Map([['session-a',{id:'session-a',mode:'chat',modelProfileId:'controlled'}],['session-b',{id:'session-b',mode:'chat',modelProfileId:'controlled'}]]);
 const authority=createMainDesktopSessionAuthority({enabled:true,scopeKey:"profile-a",actorKey:"local-user",getChatWindow:()=>window,targets,getSession:id=>sessions.get(id),isControlledSession:session=>session.mode==="chat"&&session.modelProfileId==="controlled"})!;
 const event={sender,senderFrame:sender.mainFrame};
 return {authority,sender,targets,event,sessions,select,setWindow:(value:any)=>{window=value}};
}
describe("Main desktop memory session grants",()=>{
 it("leaves default-off construction completely lazy",()=>{const options=new Proxy({},{get(_target,key){if(key==='enabled')return false;throw Error('DISABLED_READ_FORBIDDEN')}});expect(createMainDesktopSessionAuthority(options as any)).toBeNull()});
 it("binds one opaque grant to the actual Main chat host and its selected session",()=>{const f=fixture();const grant=f.authority.bind(f.event as any,'session-a');expect(Object.keys(grant)).toEqual([]);expect(Object.isFrozen(grant)).toBe(true);expect(f.authority.bind(f.event as any,'session-a')).toBe(grant);expect(f.authority.require(grant,'session-a')).toMatchObject({conversationId:'session-a',scopeKey:'profile-a',actorKey:'local-user',webContentsId:7});f.authority.dispose()});
 it.each(['foreign-host','subframe','missing-frame','cross-session','unselected'])('denies %s before issuing a grant',kind=>{const f=fixture();let event:any=f.event,id='session-a';if(kind==='foreign-host')event={sender:{...f.sender,id:7},senderFrame:f.sender.mainFrame};if(kind==='subframe')event={...f.event,senderFrame:{}};if(kind==='missing-frame')event={sender:f.sender};if(kind==='cross-session')id='session-b';if(kind==='unselected')f.targets.clearActive(f.sender as any);expect(()=>f.authority.bind(event,id)).toThrow('MEMORY_DESKTOP_SESSION_DENIED');f.authority.dispose()});
 it("rejects serialized/cross-authority tokens and cross-session use",()=>{const f=fixture(),other=fixture(),grant=f.authority.bind(f.event as any,'session-a');expect(()=>f.authority.require(JSON.parse(JSON.stringify(grant)),'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');expect(()=>other.authority.require(grant,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');expect(()=>f.authority.require(grant,'session-b')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');f.authority.dispose();other.authority.dispose()});
 it.each(['navigation','destroyed','delete','dispose','window-replaced','policy-drift'])('revokes and aborts a %s grant',kind=>{const f=fixture(),grant=f.authority.bind(f.event as any,'session-a'),binding=f.authority.require(grant,'session-a');if(kind==='navigation')f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);if(kind==='destroyed')f.sender.emit('destroyed');if(kind==='delete')f.targets.notifySessionDeleted('session-a');if(kind==='dispose')f.authority.dispose();if(kind==='window-replaced')f.setWindow({webContents:{...f.sender},isDestroyed:()=>false});if(kind==='policy-drift')f.sessions.get('session-a')!.modelProfileId='ordinary';expect(()=>f.authority.require(grant,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');expect(binding.signal.aborted).toBe(true);f.authority.dispose()});
 it("switching away and back never revives an old grant",()=>{const f=fixture(),old=f.authority.bind(f.event as any,'session-a');f.select('session-b');f.authority.refresh();f.select('session-a');f.authority.refresh();expect(()=>f.authority.require(old,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');expect(f.authority.bind(f.event as any,'session-a')).not.toBe(old);f.authority.dispose()});
});
it.each(["work","code"] as const)("permits a Main-enabled %s target only when stored session and live target agree",mode=>{
 const sender=Object.assign(new EventEmitter(),{id:7,mainFrame:{},isDestroyed:()=>false}),targets=createActiveChatTargetRegistry();
 targets.setActive({sender:sender as any,sessionId:"session-a",mode,rendererTargetId:"renderer-a"});
 const session={id:"session-a",mode:mode as string,modelProfileId:"saved"};
 const input={enabled:true,scopeKey:"profile-a",actorKey:"local-user",getChatWindow:()=>({webContents:sender,isDestroyed:()=>false}) as any,targets,getSession:()=>session,isControlledSession:()=>true};
 const legacy=createMainDesktopSessionAuthority(input)!;
 expect(()=>legacy.bind({sender,senderFrame:sender.mainFrame} as any,"session-a")).toThrow("MEMORY_DESKTOP_SESSION_DENIED");legacy.dispose();
 const authority=createMainDesktopSessionAuthority({...input,allowedModes:["chat","work","code"]})!;
 const grant=authority.bind({sender,senderFrame:sender.mainFrame} as any,"session-a");expect(authority.require(grant,"session-a").signal.aborted).toBe(false);
 session.mode="chat";expect(()=>authority.require(grant,"session-a")).toThrow("MEMORY_DESKTOP_SESSION_DENIED");authority.dispose();
});


describe("run lifetime is independent of the visible page",()=>{
 it.each(['switch','navigation','destroyed'] as const)('%s revokes the page grant but preserves the accepted run',kind=>{
  const f=fixture(),page=f.authority.bind(f.event as any,'session-a');
  const run=f.authority.retainRun(page,'session-a'),binding=f.authority.require(run,'session-a');
  if(kind==='switch'){f.select('session-b');f.authority.refresh()}
  if(kind==='navigation')f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);
  if(kind==='destroyed')f.sender.emit('destroyed');
  expect(binding.signal.aborted).toBe(false);
  expect(f.authority.require(run,'session-a')).toBe(binding);
  expect(()=>f.authority.require(page,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  expect(()=>f.authority.bind(f.event as any,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  f.select();const next=f.authority.bind(f.event as any,'session-a');expect(next).not.toBe(page);expect(next).not.toBe(run);
  expect(()=>f.authority.require(page,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  expect(()=>f.authority.retainRun(run,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  f.authority.releaseRun(run);expect(binding.signal.aborted).toBe(true);
  expect(()=>f.authority.require(run,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');f.authority.dispose();
 });
 it.each(['delete','dispose','missing-session','policy-drift'] as const)('%s still aborts a run after switching away',kind=>{
  const f=fixture(),page=f.authority.bind(f.event as any,'session-a'),run=f.authority.retainRun(page,'session-a'),binding=f.authority.require(run,'session-a');
  f.select('session-b');f.authority.refresh();expect(binding.signal.aborted).toBe(false);
  if(kind==='delete')f.targets.notifySessionDeleted('session-a');
  if(kind==='dispose')f.authority.dispose();
  if(kind==='missing-session')f.sessions.delete('session-a');
  if(kind==='policy-drift')f.sessions.get('session-a')!.modelProfileId='ordinary';
  if(kind==='missing-session'||kind==='policy-drift')f.authority.refresh();
  expect(binding.signal.aborted).toBe(true);expect(()=>f.authority.require(run,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');f.authority.dispose();
 });
});

it("private side memory admission uses its own live lease and not the selected primary page", async () => {
 const f=fixture(), {createSideChatOwner}=await import("../../platform/interaction/side-chat-owner");
 const doc=new AbortController(), scope={};
 const primary=f.authority.bind(f.event as any,"session-a");
 const mainRun=f.authority.retainRun(primary,"session-a"), primaryBinding=f.authority.require(mainRun,"session-a");
 const owner=createSideChatOwner({
  targets:f.targets,getChatWindow:()=>({webContents:f.sender as never,isDestroyed:()=>false}),
  readParent:()=>({id:"session-a",mode:"chat",modelProfileId:"controlled",scope,selectionRevision:0}),
  getDocumentSignal:(_caller,key)=>key==="page-key"?doc.signal:undefined,
  createTemporary:modelProfileId=>{const s={id:"side-memory-fixture",mode:"chat",modelProfileId,temporary:true};f.sessions.set(s.id,s);return s},
  acquireModelLease:()=>({signal:new AbortController().signal,release(){}}),
  onRevoked(){},onParentAuthorityChanged:()=>()=>{},
 });
 try{
  const lease=owner.open(f.event as any,"session-a","page-key");
  expect(()=>f.authority.bind(f.event as any,lease.sessionId)).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  expect(()=>f.authority.bindSideRun({...lease,current:()=>true})).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  const grant=f.authority.bindSideRun(lease);
  expect(Object.keys(grant)).toEqual([]);
  const binding=f.authority.require(grant,lease.sessionId);
  expect(binding).toMatchObject({conversationId:lease.sessionId,webContentsId:7,scopeKey:"profile-a",actorKey:"local-user"});
  expect(()=>f.authority.require(grant,"session-a")).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  expect(()=>f.authority.retainRun(grant,lease.sessionId)).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  expect(f.authority.require(mainRun,"session-a")).toBe(primaryBinding);
  doc.abort();
  expect(binding.signal.aborted).toBe(true);
  expect(()=>f.authority.require(grant,lease.sessionId)).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  expect(()=>f.authority.bindSideRun(lease)).toThrow("MEMORY_DESKTOP_SESSION_DENIED");
  expect(primaryBinding.signal.aborted).toBe(false);
  expect(f.targets.getActive()?.sessionId).toBe("session-a");
 }finally{owner.dispose();f.authority.dispose();f.targets.dispose();}
});

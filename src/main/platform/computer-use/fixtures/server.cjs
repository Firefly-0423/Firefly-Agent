// Real stdio, deliberately adversarial server. No SDK mock or desktop access.
const readline = require('node:readline');
const mapping = require('../cua-v0.73.1.json');
const mode = process.argv[2] || 'normal';
const fs = require('node:fs');
const log = process.argv[3];
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({jsonrpc:'2.0',id,result});
let initialized = false;
let windowLists = 0;
const tools = structuredClone(mapping.tools).map(({name,inputSchema}) => ({name,inputSchema}));
tools.push({name:'unknown_dangerous_tool',inputSchema:{type:'object'}});
if(mode === 'critical-schema') tools[0].inputSchema.properties = {unexpected:{type:'string'}};
if(mode === 'optional-schema') tools.find(t => t.name === 'click').inputSchema = {type:'object'};
readline.createInterface({input:process.stdin}).on('line', line => {
 const message = JSON.parse(line);
 if(log) fs.appendFileSync(log, JSON.stringify(message)+'\n');
 if(message.method === 'notifications/initialized') { initialized = true; return; }
 if(message.method === 'initialize') {
   if(mode === 'handshake-stall') return;
   reply(message.id,{protocolVersion:message.params.protocolVersion,capabilities:{tools:{listChanged:true}},serverInfo:{name:'fixture',version:mode === 'wrong-version' ? '0.1' : '0.73.1'}}); return;
 }
 if(message.method === 'tools/list') {
   if(!initialized) process.exit(2);
   const second = !!message.params?.cursor;
   reply(message.id,{tools:second ? tools.slice(2) : tools.slice(0,2), ...(second && mode !== 'cursor-cycle' ? {} : {nextCursor:'page-2'})}); return;
 }
 if(message.method !== 'tools/call') return;
 const name = message.params.name;
 let data;
 if(name === 'list_apps') data = {apps:[{name:'Fixture',running:true,pid:42,launch_path:'native-secret'}]};
 else if(name === 'list_windows') { windowLists++; data = {windows: mode === 'removed-window' && windowLists > 1 ? [] : [{title:'Fixture',pid:42,window_id:73,raw:'raw-secret'}]}; }
 else if(name === 'get_window_state') data = {pid:42,window_id:73,snapshot_id:'s00000001',elements:[{role:'Button',label:'OK',element_token:'s00000001:1'}]};
 else { process.exit(3); }
 if(name === 'get_window_state') {
   if(mode === 'crash') { process.exit(4); return; }
   if(mode === 'stall') return;
   if(mode === 'oversized') { process.stdout.write('x'.repeat(1024*1024+1)); return; }
   if(mode === 'wrong-target') data.window_id = 999;
   if(mode === 'password') data.elements = [{role:'Edit',label:'password-secret',value:'password-secret',is_password:true},...data.elements];
   if(mode === 'tool-change') send({jsonrpc:'2.0',method:'notifications/tools/list_changed'});
 }
 const result = {content:[{type:'text',text:'raw-secret diagnostics'}],structuredContent:data};
 if(name === 'get_window_state' && mode.startsWith('size-')) {
   const bytes = 1024*1024 + (mode === 'size-below' ? -1 : mode === 'size-above' ? 1 : 0);
   result._meta = {padding:''};
   const envelope = {jsonrpc:'2.0',id:message.id,result};
   result._meta.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(envelope)+'\n'));
   send(envelope); return;
 }
 if(name === 'get_window_state' && mode === 'mixed') result.content.push({type:'image',mimeType:'image/png',data:'image-secret'});
 if(name === 'get_window_state' && mode === 'resource') result.content.push({type:'resource_link',uri:'file:///secret',name:'secret'});
 if(name === 'get_window_state' && mode === 'late') setTimeout(() => {
   if(log) fs.appendFileSync(log,JSON.stringify({event:'late-sent'})+'\n');
   reply(message.id,result);
 },200);
 else reply(message.id,result);
});

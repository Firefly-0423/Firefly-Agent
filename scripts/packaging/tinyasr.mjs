// Build and independently verify the native, offline Windows x64 recognizer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm, readdir, lstat, copyFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const source=path.join(repo,'native/tinyasr');
const stage=path.join(repo,'resources/bin/tinyasr');
const lock=JSON.parse(await readFile(path.join(source,'build-lock.json'),'utf8'));
const models=lock.core.map(m=>[m,'models/'+path.basename(m.path,'.gz')]);
const licenses=['Apache-2.0.txt','Silero-MIT.txt','NOTICE.txt'].map(n=>'licenses/'+n);
const exe='firefly-tinyasr.exe';
export const releaseFiles=[exe,'model-catalog.json',...licenses,...models.map(([,f])=>f)].sort();
const digest=b=>createHash('sha256').update(b).digest('hex');
const same=(a,b,label)=>assert.equal(a,b,'TinyASR '+label);
export function verifyPayload(b,item){
  same(b.length,item.bytes,(item.path??'resource')+' size mismatch');same(digest(b),item.sha256,(item.path??'resource')+' digest mismatch');
}
export function unpackModel(item,compressed){
  verifyPayload(compressed,item);
  const raw=gunzipSync(compressed,{maxOutputLength:item.rawBytes});
  verifyPayload(raw,{path:item.path,bytes:item.rawBytes,sha256:item.rawSha256});return raw;
}
export function validateCatalog(c){
  same(c.schema,1,'catalog schema');assert.match(c.revision,/^[a-f0-9]{40}$/);
  const ids=new Set();
  for(const p of c.packs){
    assert.match(p.id,/^[a-z]{2,3}(?:-[a-z]{2,3})*$/);assert(!ids.has(p.id));ids.add(p.id);
    same(p.file,p.id+'.tzf','catalog filename');
    assert.deepEqual(p.languages,p.id.split('-'));
    same(p.url,'https://huggingface.co/TelegramMessenger/TinyASR/resolve/'+c.revision+'/models/'+p.file+'.gz','catalog URL');
    assert.match(p.sha256,/^[a-f0-9]{64}$/);assert(Number.isSafeInteger(p.bytes)&&p.bytes>0&&p.bytes<64*1024*1024);
    same(p.bundled,models.some(([,f])=>f==='models/'+p.file),'bundled catalog flag');
  }
  for (const [,f] of models.filter(([,f])=>f.endsWith('.tzf'))) assert(ids.has(path.basename(f,'.tzf')));
}
export function validateHelper(b){
  assert(b.length>=256&&b.toString('ascii',0,2)==='MZ','TinyASR helper missing MZ');
  const pe=b.readUInt32LE(60);assert(pe>=64&&pe+26<=b.length&&b.readUInt32LE(pe)===0x4550,'Invalid TinyASR PE');
  same(b.readUInt16LE(pe+4),0x8664,'requires x64');same(b.readUInt16LE(pe+24),0x20b,'requires PE32+');
  const flags=b.readUInt16LE(pe+22);assert((flags&2)&&!(flags&0x2000),'TinyASR helper must be an executable, not a DLL');
}
async function enumerate(root,sub=''){
  assert((await lstat(path.join(root,sub))).isDirectory(), "Expected a plain TinyASR resource directory");
  const names=[];
  for(const e of await readdir(path.join(root,sub),{withFileTypes:true})){
    const f=sub?sub+'/'+e.name:e.name;
    if(e.isFile())names.push(f);
    else if(e.isDirectory()&&!e.isSymbolicLink())names.push(...await enumerate(root,f));
    else throw Error('Unexpected link/non-file in ASR resources: '+f);
  }
  return names.sort();
}
export async function verifyStage(dir,compareToStage=false){
  assert.deepEqual(await enumerate(dir),releaseFiles,'Incomplete/unexpected TinyASR resources; run pnpm prepare:tinyasr.');
  for(const [m,f] of models)verifyPayload(await readFile(path.join(dir,f)),{path:f,bytes:m.rawBytes,sha256:m.rawSha256});
  for(const f of ['model-catalog.json',...licenses]){
    same(digest(await readFile(path.join(dir,f))),digest(await readFile(path.join(source,f))),f+' must match source');
  }
  validateCatalog(JSON.parse(await readFile(path.join(dir,'model-catalog.json'),'utf8')));
  const b=await readFile(path.join(dir,exe));validateHelper(b);
  if(compareToStage)same(digest(b),digest(await readFile(path.join(stage,exe))),'packaged recognizer mismatch');
}
function run(cmd,args,cwd){
  const r=spawnSync(cmd,args,{cwd,encoding:'utf8',shell:false,windowsHide:true,maxBuffer:4*1024*1024});
  if (r.error || r.status!==0)throw Error(cmd+' failed: '+(r.error?.message??r.stderr));
  return r.stdout.trim();
}
async function input(item,cache){
  let b;
  if(cache){b=await readFile(path.join(cache,item.path));}
  else {
    const url='https://raw.githubusercontent.com/'+lock.upstream+'/'+lock.revision+'/'+item.path;
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(180000)});
    if(!response.ok)throw Error('TinyASR fetch '+item.path+': '+response.status);
    const chunks=[];let size=0;
    for await(const chunk of response.body){size+=chunk.length;if(size>item.bytes)throw Error('Oversize '+item.path);chunks.push(chunk);}
    b=Buffer.concat(chunks);
  }
  verifyPayload(b,item);return b;
}
export async function prepare(cache){
  assert(process.platform==='win32'&&process.arch==='x64','TinyASR release build supports Windows x64 only');
  const usesDefault=run('rustc',['-Vv'],repo).split(/\r?\n/).includes('release: '+lock.rustToolchain);
  const tool=(cmd,args,cwd)=>usesDefault ? run(cmd,args,cwd) : run('rustup',['run',lock.rustToolchain,cmd,...args],cwd);
  const rust=tool('rustc',['-Vv'],repo);
  assert(rust.split(/\r?\n/).includes('release: '+lock.rustToolchain)&&rust.includes('host: '+lock.target),'Install Rust '+lock.rustToolchain+' x64 MSVC on the BUILD machine.');
  const wrapper=await readFile(path.join(source,'firefly-tinyasr.rs'));
  validateCatalog(JSON.parse(await readFile(path.join(source,'model-catalog.json'),'utf8')));
  const temp=await mkdtemp(path.join(os.tmpdir(),'firefly-tinyasr-build-'));
  try{
    const out=path.join(temp,'out');await mkdir(path.join(out,'models'),{recursive:true});await mkdir(path.join(out,'licenses'));
    for(const s of lock.sources){
      const dest=path.join(temp,s.path);await mkdir(path.dirname(dest),{recursive:true});await writeFile(dest,await input(s,cache));
    }
    await mkdir(path.join(temp,'src/bin'));await writeFile(path.join(temp,'src/bin/firefly-tinyasr.rs'),wrapper);
    tool('cargo',['generate-lockfile','--offline'],temp);
    tool('cargo',['build','--frozen','--release','--target',lock.target,'--bin','firefly-tinyasr'],temp);
    await copyFile(path.join(temp,'target',lock.target,'release',exe),path.join(out,exe));
    for(const [m,f] of models)await writeFile(path.join(out,f),unpackModel(m,await input(m,cache)));
    for(const f of ['model-catalog.json',...licenses])await copyFile(path.join(source,f),path.join(out,f));
    await verifyStage(out);
    // Stage only known filenames. Do not silently remove unrelated files from the working tree.
    await mkdir(stage,{recursive:true});
    for(const f of await enumerate(stage))assert(releaseFiles.includes(f),'Unexpected resource in generated TinyASR staging: '+f);
    for(const f of releaseFiles){
      const dest=path.join(stage,f);await mkdir(path.dirname(dest),{recursive:true});await copyFile(path.join(out,f),dest);
    }
    await verifyStage(stage);
  }finally{await rm(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const [op,arg,value]=process.argv.slice(2);
  if(op==='prepare'&&(!arg||arg==='--source-cache'&&value))await prepare(value);
  else if(op==='verify')await verifyStage(path.resolve(arg??stage),!!arg&&path.resolve(arg)!==stage);
  else throw Error('Usage: tinyasr.mjs prepare [--source-cache DIR] | verify [PACKAGED_RESOURCE_DIR]');
}

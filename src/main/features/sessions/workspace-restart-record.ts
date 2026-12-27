import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { directoryKey, matchesWorkspaceDirectory } from "./workspace-binding-owner";
import type { WorkspaceRestartCredentials } from "../../platform/security/workspace-restart-credentials";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sealPattern=/^([a-f0-9-]{36}):([a-f0-9]{64})$/;
const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
export const WORKSPACE_RESTART_MAX_BYTES=1024*1024+128;
interface Snapshot {
  read():Buffer|null;
  write(bytes:Buffer):void;
}
/** Existing Owner alone decides the rows. The two fixed system receipts order normal runs;
 * app-file bytes alone cannot grant anything. No retry on an unknown system result. */
export function createWorkspaceRestartRuntime(io:WorkspaceRestartCredentials & Snapshot, epoch:Readonly<{previous:string;current:string}>) {
  if(!epoch||!uuid.test(epoch.previous)||!uuid.test(epoch.current)||epoch.previous===epoch.current)throw Error("WORKSPACE_RESTART_EPOCH");
  const run=randomUUID();
  let active=false, spent=false, started=false;
  return {
    consume():unknown {
      if(started)throw Error("WORKSPACE_RESTART_STATE");
      started=true;
      const prior=io.get("active"), seal=io.get("seal"), parts=seal===null?undefined:sealPattern.exec(seal);
      if(prior!==null&&!uuid.test(prior)||seal!==null&&(!parts||!uuid.test(parts[1])))throw Error("WORKSPACE_RESTART_UNKNOWN");
      io.set("active",run);
      if(io.get("active")!==run)throw Error("WORKSPACE_RESTART_ACTIVE");
      if(seal!==null)io.remove("seal");
      if(io.get("seal")!==null)throw Error("WORKSPACE_RESTART_CONSUME");
      active=true;
      if(!parts||parts[1]!==prior)return [];
      try {
        const bytes=io.read();
        if(!bytes||bytes.length>WORKSPACE_RESTART_MAX_BYTES||hash(bytes)!==parts[2])return [];
        const record=JSON.parse(bytes.toString("utf8"));
        return record?.run===prior&&record.epoch===epoch.previous?record.rows:[];
      }catch{return [];}
    },
    prepareSeal(rows:readonly unknown[]):()=>void {
      if(!active||spent)throw Error("WORKSPACE_RESTART_STATE");
      spent=true;
      const bytes=Buffer.from(JSON.stringify({run,epoch:epoch.current,rows}));
      if(bytes.length>WORKSPACE_RESTART_MAX_BYTES)throw Error("WORKSPACE_RESTART_BOUNDS");
      const expected=hash(bytes); // frozen Owner bytes, NOT disk-derived authorization
      let consumed=false;
      return ()=>{
        if(consumed)throw Error("WORKSPACE_RESTART_STATE");
        consumed=true;
        io.write(Buffer.from(bytes));
        const readBack=io.read();
        if(!readBack||!readBack.equals(bytes))throw Error("WORKSPACE_RESTART_WRITE_MISMATCH");
        const receipt=run+":"+expected;
        io.set("seal",receipt);
        if(io.get("seal")!==receipt)throw Error("WORKSPACE_RESTART_UNKNOWN");
      };
    }
  };
}
export function createWorkspaceRestartSnapshot(root:string):Snapshot {
  const canonical=path.resolve(fs.realpathSync.native(root)), key=directoryKey(canonical);
  if(!key)throw Error("WORKSPACE_RESTART_ROOT");
  const sameRoot=()=>matchesWorkspaceDirectory({root:canonical,key});
  const leaf=path.join(canonical,"workspace-restart.json");
  const checkRoot=()=>{if(!sameRoot()||path.resolve(fs.realpathSync.native(root))!==canonical)throw Error("WORKSPACE_RESTART_ROOT");};
  const proof=(stat:fs.BigIntStats)=>stat.isFile()&&stat.nlink===1n&&stat.ino!==0n?
    [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":"):undefined;
  function read():Buffer|null {
    checkRoot();
    let before:fs.BigIntStats;
    try{before=fs.lstatSync(leaf,{bigint:true});}
    catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
    const identity=proof(before);
    if(!identity)throw Error("WORKSPACE_RESTART_FILE");
    if(before.size>BigInt(WORKSPACE_RESTART_MAX_BYTES))throw Error("WORKSPACE_RESTART_BOUNDS");
    const fd=fs.openSync(leaf,"r");
    try {
      if(proof(fs.fstatSync(fd,{bigint:true}))!==identity)throw Error("WORKSPACE_RESTART_FILE");
      const bytes=Buffer.alloc(Number(before.size)+1);
      let read=0;
      while(read<bytes.length){
        const n=fs.readSync(fd,bytes,read,bytes.length-read,null);
        if(!n)break;
        read+=n;
      }
      if(read!==Number(before.size)||proof(fs.fstatSync(fd,{bigint:true}))!==identity||
        proof(fs.lstatSync(leaf,{bigint:true}))!==identity)throw Error("WORKSPACE_RESTART_FILE");
      checkRoot();
      return bytes.subarray(0,read);
    }finally{fs.closeSync(fd);}
  }
  return {read,write(bytes){
    if(bytes.length>WORKSPACE_RESTART_MAX_BYTES)throw Error("WORKSPACE_RESTART_BOUNDS");
    checkRoot();
    const temporary=leaf+"."+randomUUID()+".tmp";
    const fd=fs.openSync(temporary,"wx",0o600);
    const identity=(stat:fs.BigIntStats)=>stat.isFile()&&stat.nlink===1n&&stat.ino!==0n?[stat.dev,stat.ino].join(":"):undefined;
    let owned:string|undefined;
    try{
      try{owned=identity(fs.fstatSync(fd,{bigint:true}));if(!owned)throw Error("WORKSPACE_RESTART_FILE");fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}
      finally{fs.closeSync(fd);}
      checkRoot();
      if(identity(fs.lstatSync(temporary,{bigint:true}))!==owned)throw Error("WORKSPACE_RESTART_FILE");
      fs.renameSync(temporary,leaf);
    }finally{
      // Don't sweep by pattern or follow a changed root; only the just-created file ID.
      try{checkRoot();if(owned&&identity(fs.lstatSync(temporary,{bigint:true}))===owned)fs.unlinkSync(temporary);}catch{/* leave an unproved path untouched */}
    }
  }};
}

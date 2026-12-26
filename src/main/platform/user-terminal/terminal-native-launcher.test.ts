import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, linkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVerifiedTerminalLauncher } from "./terminal-native-launcher";
import { NativeTerminalFrame, encodeNativeTerminalFrame } from "./terminal-native-protocol";

const roots:string[]=[];
afterEach(()=>{
  const prefix=path.resolve(os.tmpdir())+path.sep;
  for (const root of roots.splice(0)) {
    if (root.startsWith(prefix) && path.basename(root).startsWith("firefly-terminal-fixture-")
      && !lstatSync(root).isSymbolicLink()) rmSync(root,{recursive:true});
  }
});
function fixture() {
  const appPath=mkdtempSync(path.join(os.tmpdir(),"firefly-terminal-fixture-"));
  roots.push(appPath);
  const directory=path.join(appPath,"native","target","release");
  mkdirSync(directory,{recursive:true});
  const exe=path.join(directory,"firefly-user-terminal.exe");
  const manifest=path.join(directory,"firefly-user-terminal-manifest.json");
  // Only a synthetic PE header; never passed to a real OS spawn.
  const bytes=Buffer.alloc(1024);
  bytes.write("MZ"); bytes.writeUInt32LE(128,60);
  bytes.write("PE\0\0",128,"binary"); bytes.writeUInt16LE(0x8664,132);
  bytes.writeUInt16LE(240,148); bytes.writeUInt16LE(0x20b,152);
  const record={schemaVersion:1,binaryName:path.basename(exe),platform:"win32",arch:"x64",size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
  writeFileSync(exe,bytes); writeFileSync(manifest,JSON.stringify(record));
  const control=new PassThrough(), output=new PassThrough(), input=new PassThrough();
  const child=Object.assign(new EventEmitter(),{stdin:control,stdout:output,stdio:[control,output,null,input],kill:vi.fn(()=>true)});
  const spawn=vi.fn((_exe:string,_args:string[],_opts:SpawnOptions)=>child as unknown as ChildProcess);
  const callbacks={onBytes:vi.fn(),onClosed:vi.fn(),onFailure:vi.fn()};
  const options={isPackaged:false,appPath,resourcesDirectory:path.join(appPath,"not-used")};
  const env={SystemRoot:"C:\\Windows",Path:"untrusted path",OPENAI_API_KEY:"private",ELECTRON_RUN_AS_NODE:"1"};
  const deps={platform:"win32",arch:"x64",release:"10.0.22631",env,spawn};
  const launch=()=>createVerifiedTerminalLauncher(options,deps)(callbacks);
  return {appPath,directory,exe,manifest,bytes,record,control,output,input,child,spawn,callbacks,options,deps,launch};
}
describe("verified Windows helper launcher, fake spawn only",()=>{
  it("launches precisely fixed hash-attested helper with independent pipes and stripped environment",()=>{
    const f=fixture();
    const connection=f.launch();
    expect(connection).not.toBeNull();
    expect(f.spawn).toHaveBeenCalledTimes(1);
    const [exe,args,options]=f.spawn.mock.calls[0];
    expect(exe).toBe(f.exe);
    expect(args).toEqual([]);
    expect(options).toMatchObject({cwd:f.directory,windowsHide:true,shell:false,stdio:["pipe","pipe","ignore","pipe"]});
    expect(options.env).toMatchObject({SystemRoot:"C:\\Windows"});
    expect(options.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(options.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    const ctrl=encodeNativeTerminalFrame(NativeTerminalFrame.Stop);
    const payload=encodeNativeTerminalFrame(NativeTerminalFrame.Input,Buffer.from([1,0,0,0,65]));
    expect(connection!.control(ctrl)).toBe(true);
    expect(connection!.input(payload)).toBe(true);
    expect(f.control.read()).toEqual(ctrl);
    expect(f.input.read()).toEqual(payload);
    f.output.write(Buffer.from([42]));
    expect(f.callbacks.onBytes).toHaveBeenCalledWith(Buffer.from([42]));
    f.child.emit("exit",0,null);
    expect(f.callbacks.onClosed).not.toHaveBeenCalled();
    f.child.emit("close",0,null);
    expect(f.callbacks.onClosed).toHaveBeenCalledWith(0,null);
  });
  it("never spawns a missing/mutated/wrong digest/extra-key manifest",()=>{
    const f=fixture();
    writeFileSync(f.manifest, JSON.stringify({...f.record,extra:"deny"}));
    expect(f.launch()).toBeNull();
    writeFileSync(f.manifest, JSON.stringify(f.record));
    const changed=Buffer.from(f.bytes); changed[900]=5;
    writeFileSync(f.exe,changed);
    expect(f.launch()).toBeNull();
    writeFileSync(f.exe,f.bytes); renameSync(f.manifest,f.manifest+".absent");
    expect(f.launch()).toBeNull();
    expect(f.spawn).not.toHaveBeenCalled();
  });
  it("rejects impossible host version/arch, oversized manifest, non-x64 PE, and wrong packaged location",()=>{
    const f=fixture();
    f.deps.release="10.0.19045"; expect(f.launch()).toBeNull();
    f.deps.release="10.0.22631"; f.deps.arch="arm64"; expect(f.launch()).toBeNull();
    f.deps.arch="x64";
    f.options.isPackaged=true; expect(f.launch()).toBeNull();
    f.options.isPackaged=false; writeFileSync(f.manifest,"x".repeat(1025)); expect(f.launch()).toBeNull();
    const nonX64=Buffer.from(f.bytes); nonX64.writeUInt16LE(0x14c,132);
    writeFileSync(f.exe,nonX64); writeFileSync(f.manifest,JSON.stringify({...f.record,sha256:createHash("sha256").update(nonX64).digest("hex")}));
    expect(f.launch()).toBeNull(); expect(f.spawn).not.toHaveBeenCalled();
  });
  it("rejects hardlinked binaries instead of trusting an alternate name",()=>{
    const f=fixture(); linkSync(f.exe,path.join(f.directory,"alias.exe"));
    expect(f.launch()).toBeNull(); expect(f.spawn).not.toHaveBeenCalled();
  });
  it("bounded backpressure, discard/close and helper failure never claim actual exit",()=>{
    const f=fixture();
    const connection=f.launch()!;
    const payload=encodeNativeTerminalFrame(NativeTerminalFrame.Input,Buffer.alloc(16388,1));
    let accepted=0;
    for(let i=0;i<100;i++) if(connection.input(payload)) accepted++;
    expect(accepted).toBeGreaterThan(0); expect(accepted).toBeLessThan(100);
    connection.discardInput(); expect(connection.input(payload)).toBe(false);
    connection.closeControl(); expect(connection.control(encodeNativeTerminalFrame(NativeTerminalFrame.Stop))).toBe(false);
    connection.terminate(); expect(f.child.kill).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onClosed).not.toHaveBeenCalled();
    f.child.emit("error",Error("private"));
    expect(f.callbacks.onFailure).toHaveBeenCalledTimes(1);
  });
  it("a post-attempt invalid child is unknown, not falsely unavailable-before-spawn",()=>{
    const f=fixture();
    f.spawn.mockReturnValueOnce(Object.assign(f.child,{stdio:[null],stdin:null}) as unknown as ChildProcess);
    expect(()=>f.launch()).toThrow();
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
  });
});

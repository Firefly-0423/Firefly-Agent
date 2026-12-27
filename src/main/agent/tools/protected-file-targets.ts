import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installedStorageContext } from "../../base/storage/storage-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type {SearchDisclosureBudget,SearchPolicyState} from "../../tooling/registry/tool-context";

const windows = process.platform === "win32";

function localAbsolute(value: string): string | undefined {
  if (value.includes("\0")) return undefined;
  if (!windows) return path.resolve(value);
  let absolute = path.resolve(value);
  if (absolute.startsWith("\\\\?\\")) absolute = absolute.slice(4);
  // Only local filesystem objects; a preflight must not access a network share or a device.
  if (!/^[a-z]:\\/i.test(absolute) || absolute.slice(2).includes(":")) return undefined;
  return path.normalize(absolute);
}

function policyName(value: string): string {
  const name = windows ? value.split(path.sep).map(part => part.replace(/[. ]+$/g, "")).join(path.sep).toLowerCase() : value;
  return name;
}

/** The resolved mapping includes the nearest existing object for an absent root.
 * Never interpret a dangling alias, inaccessible path, or exhausted proof as absence. */
function existingPrefix(absolute:string,budget?:SearchDisclosureBudget):{canonical:string;existing:string;present:boolean}|undefined {
  const suffix:string[]=[];
  for(let prefix=absolute;;prefix=path.dirname(prefix)){
    if(budget&&!budget.debit())return undefined;
    try{
      const existing=localAbsolute(fs.realpathSync.native(prefix));
      const canonical=existing&&localAbsolute(path.join(existing,...suffix));
      return existing&&canonical?{canonical,existing,present:suffix.length===0}:undefined;
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=="ENOENT"||path.dirname(prefix)===prefix)return undefined;
      if(budget&&!budget.debit())return undefined;
      try{fs.lstatSync(prefix);return undefined;}
      catch(missing){if((missing as NodeJS.ErrnoException).code!=="ENOENT")return undefined;}
      suffix.unshift(path.basename(prefix));
    }
  }
}
function canonicalExistingPrefix(absolute:string):string|undefined{return existingPrefix(absolute)?.canonical;}

function collectProtectedRoots(roots:readonly string[],observe=false,budget?:SearchDisclosureBudget){
  const names=new Set<string>();
  const facts=new Map<string,readonly [string,string,boolean,string]>();
  const seen=new Set<string>();
  let complete=true;
  for(const root of roots){
    const lexical=localAbsolute(root);
    if(!lexical){complete=false;continue;}
    const normalized=policyName(lexical);
    names.add(normalized);
    // Duplicated environment aliases do not buy extra work or change the domain.
    const exact=lexical; // Case variants must resolve independently before comparing normalized facts.
    if(observe&&seen.has(exact)&&path.isAbsolute(root))continue;
    if(observe)seen.add(exact);
    const resolved=existingPrefix(lexical,budget);
    if(!resolved){complete=false;continue;}
    const canonical=policyName(resolved.canonical);
    names.add(canonical);
    if(!observe)continue;
    if(!path.isAbsolute(root)||budget&&!budget.debit()){complete=false;continue;}
    try{
      const stat=fs.lstatSync(resolved.existing,{bigint:true});
      if(!stat.isDirectory()||stat.isSymbolicLink()||stat.ino===0n){complete=false;continue;}
      const fact=[canonical,policyName(resolved.existing),resolved.present,[stat.dev,stat.ino].join(":")] as const;
      const prior=facts.get(normalized);
      if(prior&&JSON.stringify(prior)!==JSON.stringify(fact))complete=false;
      facts.set(normalized,fact);
    }catch{complete=false;}
  }
  return {names,fingerprint:observe&&complete&&(!budget||budget.debit(0))?JSON.stringify([...facts].sort(([a],[b])=>a<b?-1:a>b?1:0)):undefined};
}

export function createProtectedFilePolicy(roots:readonly string[]):(file:string)=>boolean {
  return policyForRoots(collectProtectedRoots(roots).names);
}
function policyForRoots(protectedRoots:ReadonlySet<string>,ownLesson?:string):(file:string)=>boolean {
  const sameLesson=(value:string)=>ownLesson!==undefined&&(windows?value.toLowerCase()===ownLesson.toLowerCase():value===ownLesson);
  const protectedName = (value: string) => {
    const target = policyName(value);
    const components = target.split(path.sep);
    return components.some((name, index) => name === ".env" || name === "host-credential-vault.json"
      || (name === "hooks" && components[index - 1] === ".git")
      || (name === "learned-rules.md" && components[index - 1] === ".firefly" && !(sameLesson(value)&&index===components.length-1)))
      || [...protectedRoots].some(root => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  };
  return file => {
    const lexical = localAbsolute(file);
    if (!lexical || (ownLesson!==undefined&&!sameLesson(lexical)) || protectedName(lexical)) return true;
    const canonical = canonicalExistingPrefix(lexical);
    if (!canonical || (ownLesson!==undefined&&!sameLesson(canonical)) || protectedName(canonical)) return true;
    try {
      const stat = fs.statSync(canonical);
      return !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  };
}

function protectedRoots(): string[] {
  const storage = installedStorageContext();
  const system = windows
    ? [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
      process.env.ProgramW6432, path.join(process.env.SystemDrive || "C:", "\\Windows")]
    : ["/etc", "/boot", "/sys", "/proc", "/dev", "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/lib",
      ...(process.platform === "darwin" ? ["/System", "/Library/Keychains"] : [])];
  return [...system.filter((root): root is string => Boolean(root)), path.join(os.homedir(), ".ssh"),
    ...(storage ? [storage.dataRoot, storage.sessionRoot, storage.logsRoot] : [])];
}

// One process's last *observed* finite protection mapping, not a cache of read
// permission. Real host policy construction and first-send fences use the same
// roots. Earlier generations never become current again after an observed change.
let observed:{storage:ReturnType<typeof installedStorageContext>;fingerprint:string|undefined;generation:object}|undefined;
function observeProtectedRoots(budget?:SearchDisclosureBudget){
  const storage=installedStorageContext();
  const collected=collectProtectedRoots(protectedRoots(),true,budget);
  // A cooperative deadline cannot manufacture an observed filesystem change.
  if(budget?.exhausted)return {names:collected.names,generation:undefined};
  const fingerprint=storage?collected.fingerprint:undefined;
  if(!observed||observed.storage!==storage||observed.fingerprint!==fingerprint){
    observed={storage,fingerprint,generation:Object.freeze({})};
  }
  return {names:collected.names,generation:fingerprint===undefined?undefined:observed.generation};
}
/** Model-facing filesystem boundary. This is not privilege isolation for arbitrary code. */
export function protectedFilePolicy(): (file: string) => boolean {
  return policyForRoots(observeProtectedRoots().names);
}
/** Main-only bounded check of the same finite roots, never a file-read grant. */
export function captureProtectedRootObservation():(budget?:SearchDisclosureBudget)=>SearchPolicyState {
  const original=observeProtectedRoots().generation;
  return budget=>{
    if(!original||observed?.generation!==original)return "invalid";
    const current=observeProtectedRoots(budget).generation;
    if(budget?.exhausted)return "unavailable";
    return current===original?"allowed":"invalid";
  };
}
export function fileTarget(target: string | null | undefined): readonly string[] {
  return target ? [target] : [];
}

export function searchFileTargets(args: Record<string, unknown>, root: string): string[] {
  return (Array.isArray(args.paths) ? args.paths.map(String) : ["."]).map(location => path.resolve(root, location));
}

export function assertUnprotectedFileTargets(files: readonly string[]): void {
  if (files.length === 0) return;
  const blocked = protectedFilePolicy();
  for (const candidate of files) {
    if (blocked(candidate)) denyProtectedFileTarget();
  }
}

function denyProtectedFileTarget():never {
  throw new ToolExecutionError("E_PROTECTED_TARGET", "当前工具不允许访问该文件位置", "permission_denied", false, "not_applied", false);
}
/** Only the existing native project-lesson owner uses this exact output path.
 * The ordinary protected-root/name/link policy still applies to its lexical and physical target. */
export function assertUnprotectedLessonTarget(root:string,file:string):void {
  const fixed=localAbsolute(path.join(root,".firefly","learned-rules.md"));
  if(!fixed||policyForRoots(observeProtectedRoots().names,fixed)(file))denyProtectedFileTarget();
}

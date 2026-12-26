import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { LocalRetrievalAccess,SearchDisclosureBudget,SearchPolicyState } from "../../tooling/registry/tool-context";

/** Final disclosure checks read bounded policy only, never document contents or a directory walk. */
export function searchPolicyFence(
  owner: Pick<LocalRetrievalAccess, "current"|"assertCandidate"|"document">, id: string,
  rules: readonly {canonicalDir: string; digest: string|null}[],
  sources: readonly {file:string; scope:string|null}[],
  stamp: (d: ReturnType<LocalRetrievalAccess["document"]>) => string|null,
  workLeft: number, bytesLeft: number, signal?: AbortSignal,
): (budget?:SearchDisclosureBudget) => SearchPolicyState {
  // Budgets shared by the two new disclosures: preview and final transport. No policy decision is cached.
  const live = () => !signal?.aborted && owner.current(id);
  const allowed = (p:string) => live() && owner.assertCandidate(id,p);
  const isFile = (s: fs.BigIntStats) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1n;
  // Decline an unbounded final check, rather than scanning a workspace on the Main authority queue.
  if (rules.length > 16 || sources.length > 64) return () => "unavailable";
  return (budget) => {
    try {
      if (!live()) return "invalid";
      const started = performance.now();
      const work = () => --workLeft >= 0 && (!budget||budget.debit()) && performance.now()-started<=20;
      for (const {canonicalDir:dir,digest} of rules) {
        if (!work())return "unavailable";
        if (!allowed(dir) || path.normalize(fs.realpathSync.native(dir)) !== dir) return "invalid";
        const p=path.join(dir,".gitignore");
        let before:fs.BigIntStats;
        try { before=fs.lstatSync(p,{bigint:true}); }
        catch(e) { if((e as NodeJS.ErrnoException).code === "ENOENT" && digest===null && allowed(dir))continue;return (e as NodeJS.ErrnoException).code==="ENOENT"?"invalid":"unavailable"; }
        if (digest===null || !isFile(before) || before.size>32768n || !allowed(p)
          || path.normalize(fs.realpathSync.native(p))!==p) return "invalid";
        if(!work())return "unavailable";
        const n=Number(before.size); bytesLeft-=n; if(bytesLeft<0||budget&&!budget.debit(0,n))return "unavailable";
        const fd=fs.openSync(p,"r");
        try {
          const st=fs.fstatSync(fd,{bigint:true});
          if(!isFile(st)||st.dev!==before.dev||st.ino!==before.ino||st.size!==before.size||!allowed(p))return "invalid";
          const bytes=Buffer.alloc(n);
          if(n && fs.readSync(fd,bytes,0,n,0)!==n)return "unavailable";
          const after=fs.fstatSync(fd,{bigint:true}),name=fs.lstatSync(p,{bigint:true});
          if(!isFile(after)||!isFile(name)||st.dev!==name.dev||st.ino!==name.ino||after.size!==st.size||
            after.ctimeNs!==st.ctimeNs||after.mtimeNs!==st.mtimeNs||!allowed(p)||path.normalize(fs.realpathSync.native(p))!==p||
            createHash("sha256").update(bytes).digest("hex")!==digest)return "invalid";
        } finally {fs.closeSync(fd);}
      }
      for(const {file,scope} of sources){if(!work())return "unavailable";if(!allowed(file)||stamp(owner.document(id,file))!==scope)return "invalid";}
      return !live()?"invalid":performance.now()-started<=20&&(!budget||budget.debit(0))?"allowed":"unavailable";
    } catch {return "unavailable";}
  };
}

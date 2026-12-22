import { readFile, lstat, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const repo=fileURLToPath(new URL("../../",import.meta.url));
export async function verifyTextSearchHelper(directory=path.join(repo,"native","target","text-search-stage")){
  const exe=path.resolve(directory,"firefly-text-search.exe"), st=await lstat(exe);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(await realpath(exe)).toLowerCase()!==exe.toLowerCase())throw Error("Untrusted search helper location");
  const bytes=await readFile(exe);
  if(bytes.length<4096||bytes[0]!==0x4d||bytes[1]!==0x5a)throw Error("Invalid Windows search helper");
  if(execFileSync(exe,["--protocol"],{cwd:path.dirname(exe),windowsHide:true,encoding:"utf8",timeout:5000}).trim()!=="firefly.text-search/1")throw Error("Wrong search protocol");
  return exe;
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))console.log(await verifyTextSearchHelper(process.argv[2]));

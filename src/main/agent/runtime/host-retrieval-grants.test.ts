import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {expect,it} from "vitest";
import {createRunLocalRetrieval} from "./run-local-retrieval";

it("1.3: a matching saved display binding cannot grant a workspace without its owner",()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-display-grant-"));
  try {
    const binding={workspaceRoot:root,boundAt:1,bindingId:"display-only"};
    // Deliberately supply the old shape via a variable, as an old runtime might.
    // The directory exists and its identity is stable: only the host grant is absent.
    const source={mode:"work" as const,session:"local",currentMode:()=>"work" as const,
      workspace:binding,liveWorkspace:()=>binding,documents:()=>[],available:()=>true};
    const lease=createRunLocalRetrieval(source);
    expect(lease.workspaceRoot("search_text")).toBeUndefined();
    expect(lease.assertCandidate("list_dir",root)).toBe(false);
  } finally { fs.rmdirSync(root); }
});

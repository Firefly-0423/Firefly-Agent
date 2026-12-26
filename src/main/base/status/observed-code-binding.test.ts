import {mkdtempSync,mkdirSync,renameSync,rmdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {it,expect} from "vitest";
import {captureCodeBinding} from "./observed-code-binding";

it("binds actual local directory, Main binding UUID and private permission generation; normal release is not revoked visibility",()=>{
  const dir=mkdtempSync(join(tmpdir(),"ff-4b-root-"));
  try {
    let active=true, visible=true, binding={bindingId:"uuid-1",workspaceRoot:dir}, grant:object={};
    const owner=captureCodeBinding({root:dir,readBinding:()=>binding,readGrant:()=>grant,active:()=>active,visible:()=>visible});
    expect(owner?.live()).toBe(true);
    active=false;expect(owner?.live()).toBe(false);expect(owner?.visible()).toBe(true);
    active=true;grant={};expect(owner?.visible()).toBe(false);
    const next=captureCodeBinding({root:dir,readBinding:()=>binding,readGrant:()=>grant,active:()=>active,visible:()=>visible});
    binding={...binding,bindingId:"new-binding-same-root"};expect(next?.live()).toBe(false);
    visible=false;expect(next?.visible()).toBe(false);
  } finally {rmdirSync(dir)}
});
it("never accepts same spelling after the actual physical root is replaced, and does not grant an unknown binding",()=>{
  const temp=mkdtempSync(join(tmpdir(),"ff-4b-physical-")),d=join(temp,"work"),moved=join(temp,"old");
  mkdirSync(d); const grant={},binding={bindingId:"uuid",workspaceRoot:d};
  try {
    const request={root:d,readBinding:()=>binding,readGrant:()=>grant,active:()=>true,visible:()=>true};
    const proof=captureCodeBinding(request);expect(proof?.live()).toBe(true);
    renameSync(d,moved);mkdirSync(d);
    expect(proof?.visible()).toBe(false);
    expect(captureCodeBinding({...request,readBinding:()=>({workspaceRoot:d})})).toBeUndefined();
    expect(captureCodeBinding({...request,readGrant:()=>undefined})).toBeUndefined();
  } finally {rmdirSync(d);rmdirSync(moved);rmdirSync(temp)}
});

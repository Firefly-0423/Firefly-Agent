import {describe,it,expect} from "vitest";
import {SkillRegistry} from "./skill-registry";
import {registerSkillTools} from "./skill-tools";
import {skillRegistry} from "./skill-registry";
import {toolRegistry} from "../../tooling/registry/tool-registry";
import {mkdtempSync, mkdirSync, writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";import path from "node:path";
import {scanSkills} from "./skill-scanner";
describe("P2-4 live compatibility and hints",()=>{
 it("rejects a manually edited Skill floor for an uncached body, cached body and reference until a fresh compatible scan",()=>{
 const root=mkdtempSync(path.join(tmpdir(),"p24-drift-")),dir=path.join(root,"fixture");mkdirSync(path.join(dir,"references"),{recursive:true});const f=path.join(dir,"SKILL.md");const doc=(v:string)=>"---\nname: fixture\ndescription: d\nminHostVersion: "+v+"\n---\nbody "+v;
 try{writeFileSync(f,doc("1.2.2"));writeFileSync(path.join(dir,"references","a.md"),"ref");
 const cold=new SkillRegistry(),hot=new SkillRegistry();for(const reg of [hot,cold]){reg.setHostVersion("1.2.2");reg.register(scanSkills(root,"user")[0]);}
 expect(hot.getBody("fixture")).toBe("body 1.2.2");writeFileSync(f,doc("2.0.0"));for(const reg of [hot,cold]){
 expect(reg.getBody("fixture")).toBeNull();expect(reg.getReference("fixture","a.md")).toBeNull();expect(reg.getEnabledForMode("work")).toHaveLength(0);}
 }finally{rmSync(root,{recursive:true,force:true});}
 });
 it("blocks a real minimum on enumeration/body/ref for unknown, older or prerelease hosts, then allows same-version host",()=>{
 const reg=new SkillRegistry(),root=mkdtempSync(path.join(tmpdir(),"p24-")),dir=path.join(root,"fixture");mkdirSync(path.join(dir,"references"),{recursive:true});
 writeFileSync(path.join(dir,"SKILL.md"),"---\nname: fixture\ndescription: fixture\nminHostVersion: 1.3.0\n---\nbody");
 writeFileSync(path.join(dir,"references","a.md"),"ref");
 try {reg.register(scanSkills(root,"user")[0]);for(const ver of [undefined,"1.2.2","1.3.0-rc.1","bad", "1.3.0"]){reg.setHostVersion(ver);
 const ok=ver==="1.3.0";expect(reg.getEnabled().length).toBe(ok?1:0);expect(reg.getEnabledForMode("work",{}).length).toBe(ok?1:0);expect(reg.isAvailable("fixture")).toBe(ok);expect(reg.getBody("fixture")).toBe(ok?"body":null);expect(reg.getReference("fixture","a.md")).toBe(ok?"ref":null);}}
 finally{rmSync(root,{recursive:true,force:true});}
 });
 it("publishes bounded, live, filtered hints as a result; never mutate top-level definitions or claim execution",async()=>{
 const root=mkdtempSync(path.join(tmpdir(),"p24-")),id="fixture",dir=path.join(root,id); mkdirSync(dir);
 writeFileSync(path.join(dir,"SKILL.md"),"---\nname: fixture\ndescription: fixture\nrecommendedPlugins: [dev.firefly.ok]\n---\nread");
 try{skillRegistry.register(scanSkills(root,"user")[0]);registerSkillTools();const tool=toolRegistry.getById("invoke_skill")!,hint={pluginId:"dev.firefly.ok",toolId:"plugin_example_read",disclosure:"load_schema"};
 const ctx={userQuery:"",allowedSkillIds:new Set([id]),recommendedPluginTools:()=>[hint,hint,{...hint,pluginId:"dev.other.hidden",toolId:"hidden"}]};
 expect(await tool.execute({skill_id:id},ctx)).toContain("mcp_load_schema");const result=await tool.execute({skill_id:id},ctx);expect(result).not.toContain("hidden");expect(result.match(/plugin_example_read/g)).toHaveLength(1);
 expect(await tool.execute({skill_id:id},{...ctx,recommendedPluginTools:()=>[]} as typeof ctx)).not.toContain("plugin_example_read");
 expect(await tool.execute({skill_id:id},{...ctx,recommendedPluginTools:()=>[{...hint,disclosure:"direct"}]} as typeof ctx)).not.toContain("mcp_load_schema");
 expect(await tool.execute({skill_id:id},{userQuery:"",allowedSkillIds:new Set()})).not.toContain("plugin_example_read");
 }finally {skillRegistry.unregister(id);rmSync(root,{recursive:true,force:true});}
 });
});
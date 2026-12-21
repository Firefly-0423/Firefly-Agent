import { describe, it, expect } from "vitest";
import { readFireflyNative, sameFireflyNative, skillCompatibleWithHost } from "./skill-metadata";
import { parseSkillFrontmatter } from "./skill-scanner";
import { validateManifest } from "../../../shared/plugin-manifest/validate";
const base = {schemaVersion:1, id:"dev.firefly.sample", name:"fixture", version:"0.1.0", sdk:"^1.2.0", main:"index.cjs"};
const opts={hostVersion:"1.2.2"};
const native={minHostVersion:"1.2.2",recommendedPlugins:["dev.firefly.sample"]};
describe("P2-4 optional non-authorizing metadata",()=>{
 it("supports arbitrary valid SemVer fields without rounding long numeric identifiers",()=>{
 const a="1.2.3-"+("a".repeat(121));expect(readFireflyNative({minHostVersion:a})).toEqual({minHostVersion:a});
 expect(skillCompatibleWithHost("1.0.0-9007199254740993","1.0.0-9007199254740992")).toBe(false);
 expect(skillCompatibleWithHost("9007199254740993.0.0","9007199254740992.0.0")).toBe(false);
 });
  it("binds both hints and real minimum version into reviewed and locally scanned fields",()=>{
    expect(readFireflyNative(native)).toEqual(native);
    expect(sameFireflyNative(native, {...native,minHostVersion:"1.2.3"})).toBe(false);
    expect(sameFireflyNative(native,{...native,recommendedPlugins:[]})).toBe(false);
    const text="---\nname: example\ndescription: fixture\nminHostVersion: 1.2.2\nrecommendedPlugins: [dev.firefly.sample]\n---\nbody";
    expect(parseSkillFrontmatter(text)).toMatchObject(native);
  });
  it.each([ {minHostVersion:">=1.2.2"}, {recommendedPlugins:"dev.firefly.sample"}, {recommendedPlugins:["x"]}, {recommendedPlugins:["dev.firefly.sample","dev.firefly.sample"]} ])("rejects malformed metadata rather than erasing it",fields=>{
    expect(readFireflyNative(fields)).toBeUndefined();
  });
  it("accepts old manifest and strict optional recommendedSkills while preserving sdk",()=>{
    expect(validateManifest(base,opts).ok).toBe(true);
    expect(validateManifest({...base,recommendedSkills:["general-learning","diagram"]},opts).ok).toBe(true);
    for (const bad of ["diagram",["diagram","diagram"],["../bad"],Array.from({length:33},(_,i)=>"s"+i)]) expect(validateManifest({...base,recommendedSkills:bad},opts).ok).toBe(false);
    expect(validateManifest({...base,sdk:">=2.0.0",recommendedSkills:[]},opts).ok).toBe(false);
  });
});
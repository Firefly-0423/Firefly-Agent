import { expect, it } from "vitest";
import { classifyVerifiedRepair, repairGuidance } from "./project-repair-taxonomy";
const bytes=(text:string)=>Buffer.from(text,"utf8");
it("separates five exact bounded changes, not tool/runner text or arbitrary source edits",()=>{
  const cases=[
    ["config.ts","\uFEFFexport const x=1;","export const x=1;","remove-bom"],
    ["src/a.ts","import x from './P';","import x from './p';","import-case"],
    ["src/b.ts","export const n = 1;\r\n","export const n = 1;\n","lf-contract"],
    ["src/b.ts","export const n = 1;\n","export const n = 1;\r\n","crlf-contract"],
    ["fixture/input.ts",'export default {"n":"future-secret"};','export default {"n":1};',"fixture-types"],
    ["src/a.ts",'export const count: number = "wrong";','export const count: number = 1;',"typed-literal"],
  ] as const;
  for(const [file,old,current,kind] of cases)expect(classifyVerifiedRepair(file,bytes(old),bytes(current))).toBe(kind);
  expect(new Set(cases.map(row=>repairGuidance[row[3]])).size).toBe(cases.length);
  expect(JSON.stringify(repairGuidance)).not.toMatch(/future-secret|config\.ts/);
  expect(classifyVerifiedRepair("src/a.ts",bytes("x"),bytes("y"))).toBeNull();
  expect(classifyVerifiedRepair("src/a.ts",bytes("import x from 'SomePackage';"),bytes("import x from 'somepackage';"))).toBeNull();
  expect(classifyVerifiedRepair("src/a.ts",Buffer.from([255]),Buffer.from([254]))).toBeNull();
  expect(classifyVerifiedRepair("src/a.ts",Buffer.alloc(262145),Buffer.alloc(262145))).toBeNull();
});
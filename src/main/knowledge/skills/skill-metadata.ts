// Firefly's own Skill metadata: the values the scanner accepts from a built-in Skill's frontmatter, and the same rules
// applied to a reviewed Firefly-native market Skill. Electron-free.
import type { ExternalNativeMetadata } from "../../../shared/external-skills";
import { parseSemVer } from "../../../shared/plugin-manifest/semver";
import type { SkillMode } from "./types";

export const KNOWN_SKILL_EFFECTS: ReadonlySet<string> = new Set(["read", "mutation", "verification", "external_side_effect"]);
export const KNOWN_SKILL_MODES: ReadonlySet<SkillMode> = new Set<SkillMode>(["work", "code"]);

/** Reviewed Firefly metadata of a market Skill. Labels and visibility only: it never grants a tool or permission. */
export type FireflyNativeMetadata = ExternalNativeMetadata;
export const FIREFLY_NATIVE_KEYS = ["modes", "effectKind", "tools", "minHostVersion", "recommendedPlugins"] as const;
const TOOL_ID = /^[a-z][a-z0-9_]{0,63}$/;

/** Strict reading of the Firefly fields: anything malformed is refused rather than dropped. */
export function readFireflyNative(data: Record<string, unknown>): FireflyNativeMetadata | undefined {
  const native = readDisclosureMetadata(data);
  if (!native) return undefined;
  if (data.modes !== undefined) {
    if (!Array.isArray(data.modes) || !data.modes.length || data.modes.length > KNOWN_SKILL_MODES.size) return undefined;
    if (!data.modes.every(mode => typeof mode === "string" && KNOWN_SKILL_MODES.has(mode as SkillMode))) return undefined;
    if (new Set(data.modes).size !== data.modes.length) return undefined;
    native.modes = [...data.modes] as SkillMode[];
  }
  if (data.effectKind !== undefined) {
    if (typeof data.effectKind !== "string" || !KNOWN_SKILL_EFFECTS.has(data.effectKind)) return undefined;
    native.effectKind = data.effectKind as NonNullable<FireflyNativeMetadata["effectKind"]>;
  }
  if (data.tools !== undefined) {
    if (!Array.isArray(data.tools) || !data.tools.length || data.tools.length > 32) return undefined;
    if (!data.tools.every(tool => typeof tool === "string" && TOOL_ID.test(tool)) || new Set(data.tools).size !== data.tools.length) return undefined;
    native.tools = [...data.tools] as string[];
  }
  return native;
}

export function readDisclosureMetadata(data: Record<string, unknown>): FireflyNativeMetadata | undefined {
  const result: FireflyNativeMetadata = {};
  if (data.minHostVersion !== undefined) {
    if (typeof data.minHostVersion !== "string" || !parseSemVer(data.minHostVersion)) return undefined;
    result.minHostVersion = data.minHostVersion;
  }
  if (data.recommendedPlugins !== undefined) {
    const ids = data.recommendedPlugins;
    if (!Array.isArray(ids) || ids.length > 32 || new Set(ids).size !== ids.length
      || !ids.every(id => typeof id === "string" && id.length >= 6 && id.length <= 64 && /^[a-z0-9]+(?:\.[a-z0-9-]+){2,}$/.test(id))) return undefined;
    result.recommendedPlugins = [...ids];
  }
  return result;
}
export function skillCompatibleWithHost(minimum: string | undefined, host: string | undefined): boolean {
  if (minimum === undefined) return true;
  if (!host || !parseSemVer(minimum) || !parseSemVer(host)) return false;
  // SemVer permits arbitrary numeric identifier lengths; IEEE-754 comparison can
  // merge distinct versions. Syntax already excludes leading numeric zeroes.
  const parts=(s:string)=>{const v=s.split("+",1)[0];const dash=v.indexOf("-");
    return {core:(dash<0?v:v.slice(0,dash)).split("."),pre:dash<0?[]:v.slice(dash+1).split(".")};};
  const a=parts(host),b=parts(minimum);
  const ord=(x:string,y:string)=>x<y?-1:x>y?1:0;
  const num=(x:string,y:string)=>x.length-y.length||ord(x,y);
  for(let i=0;i<3;i++){const cmp=num(a.core[i],b.core[i]);if(cmp)return cmp>0;}
  if(!a.pre.length||!b.pre.length)return !a.pre.length;
  for(let i=0;i<Math.min(a.pre.length,b.pre.length);i++){
    const x=a.pre[i],y=b.pre[i],nx=/^\d+$/.test(x),ny=/^\d+$/.test(y);
    const cmp=nx&&ny?num(x,y):nx!==ny?(nx?-1:1):ord(x,y);if(cmp)return cmp>0;
  }
  return a.pre.length>=b.pre.length;
}

/** Same metadata, compared field by field in a fixed order. */
export function sameFireflyNative(left: FireflyNativeMetadata | undefined, right: FireflyNativeMetadata | undefined): boolean {
  const canonical = (value: FireflyNativeMetadata | undefined) => JSON.stringify(value ? [value.modes ?? null, value.effectKind ?? null, value.tools ?? null, value.minHostVersion ?? null, value.recommendedPlugins ?? null] : null);
  return canonical(left) === canonical(right);
}

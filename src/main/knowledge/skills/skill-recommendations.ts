import type {SkillRegistry} from "./skill-registry";
import type {ToolContext} from "../../tooling/registry/tool-context";
import type {SkillModeOverrides} from "./types";

/** Only user-installed, currently enabled entries that were in this run's scope.
 * Use the bound upstream name for externally reviewed entries, never a display alias. */
export function resolveRecommendedSkillIds(registry:SkillRegistry, ids:readonly string[], ctx:ToolContext, overrides:SkillModeOverrides):string[]{
  if(ctx.signal?.aborted||!ctx.allowedSkillIds || (ctx.mode!=="work" && ctx.mode!=="code"))return [];
  const eligible=new Set(ids);
  const unique=new Map<string,string|null>();
  for(const s of registry.getEnabledForMode(ctx.mode,overrides)){
    if(s.source!=="user"||!ctx.allowedSkillIds.has(s.id))continue;
    const slug=s.external?.status==="ready"?s.name:s.id;if(!eligible.has(slug))continue;
    unique.set(slug,unique.has(slug)?null:s.id);
  }
  return [...unique.values()].filter((id):id is string=>id!==null).sort().slice(0,32);
}

import type { ToolContext } from "../../../tooling/registry/tool-context";
import { publicQueryAllowed, type SearchModeSettings } from "../../../platform/settings/search-backend-filter";

let currentSettings: (() => SearchModeSettings) | undefined;
export function setPublicQueryConfig(settings: () => SearchModeSettings): void { currentSettings = settings; }

export function assertPublicQueryAllowed(id: string, context?: ToolContext): void {
  if (context?.signal?.aborted || !currentSettings ||
      !publicQueryAllowed(id, context?.mode, currentSettings(), context?.foregroundPublicQuery === true)) {
    throw new Error("E_PUBLIC_QUERY_NOT_PERMITTED");
  }
}

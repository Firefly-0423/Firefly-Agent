/** Only echoes the public target for matching the rendered consent. Never confers permission. */
export interface ProjectLessonDisplayTarget {sessionId:string;bindingId:string;profileId:string}
export interface ProjectLessonGrant {write:boolean;read:boolean;revision:number;scopeNonce:string;target:ProjectLessonDisplayTarget;needsReview?:boolean}
export interface ProjectLessonChange {op:"write"|"read";enabled:boolean;revision:number;scopeNonce:string}
export type OpenInAppEntry = { icon?: string; name: string; id: string };
export type OpenInAppListResult =
  | { preferred: string; apps: OpenInAppEntry[]; ok: true }
  | { code: "NO_WORKSPACE" | "DETECT_FAILED"; ok: false };
export type OpenInAppOpenResult = { ok: true } | {
  error?: string;
  code: "NO_WORKSPACE" | "WORKSPACE_MISSING" | "APP_NOT_FOUND" | "LAUNCH_FAILED";
  ok: false;
};

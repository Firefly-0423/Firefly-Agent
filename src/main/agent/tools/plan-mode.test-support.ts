import { approvePlan, getPlanReview, recordPlanPreview } from "./plan-mode";

/** Give a state-only fixture the same explicit preview/approval transition as Main. */
export function approveFixturePlan(conversationId: string, content = "- Review the calendar.") {
  const preview = recordPlanPreview(conversationId, getPlanReview(conversationId), content);
  return approvePlan(conversationId, preview, content);
}

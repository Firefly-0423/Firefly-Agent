import type { LocalCodeReviewRun } from "../sessions/code-review-confirmation";

/** Main-only synchronous admission ownership; session projection also consults it. */
interface SessionRunOwner {
  runId: string;
  abort: () => void;
  settled: Promise<void>;
  localCodeReview?: LocalCodeReviewRun;
  endLocalCodeReview?: () => void;
}
export const sessionRunOwners = new Map<string, SessionRunOwner>();

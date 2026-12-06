import workingUrl from "../assets/run-avatar/firefly-run-working.png";
import doneUrl from "../assets/run-avatar/firefly-run-done.png";

export const RUN_AVATAR_URLS = {
  working: workingUrl,
  done: doneUrl,
} as const;

export function getRunAvatarUrl(processing: boolean): string | null {
  return processing ? workingUrl : doneUrl;
}

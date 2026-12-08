import workingUrl from "../assets/run-avatar/firefly-run-working.png";
import doneUrl from "../assets/run-avatar/firefly-run-done.png";
import elioWorkingUrl from "../assets/run-avatar/艾利欧-working.png";
import elioDoneUrl from "../assets/run-avatar/艾利欧-done.png";
import hertaWorkingUrl from "../assets/run-avatar/大黑塔-working.png";
import hertaDoneUrl from "../assets/run-avatar/大黑塔-done.png";
import danhengWorkingUrl from "../assets/run-avatar/丹恒-working.png";
import danhengDoneUrl from "../assets/run-avatar/丹恒-done.png";
import himekoWorkingUrl from "../assets/run-avatar/姬子-working.png";
import himekoDoneUrl from "../assets/run-avatar/姬子-done.png";
import kafkaWorkingUrl from "../assets/run-avatar/卡芙卡-working.png";
import kafkaDoneUrl from "../assets/run-avatar/卡芙卡-done.png";
import pompomWorkingUrl from "../assets/run-avatar/帕姆-working.png";
import pompomDoneUrl from "../assets/run-avatar/帕姆-done.png";
import bladeWorkingUrl from "../assets/run-avatar/刃-working.png";
import bladeDoneUrl from "../assets/run-avatar/刃-done.png";
import marchWorkingUrl from "../assets/run-avatar/三月七-working.png";
import marchDoneUrl from "../assets/run-avatar/三月七-done.png";
import weltWorkingUrl from "../assets/run-avatar/瓦尔特-working.png";
import weltDoneUrl from "../assets/run-avatar/瓦尔特-done.png";
import sundayWorkingUrl from "../assets/run-avatar/星期日-working.png";
import sundayDoneUrl from "../assets/run-avatar/星期日-done.png";
import silverWolfWorkingUrl from "../assets/run-avatar/银狼-working.png";
import silverWolfDoneUrl from "../assets/run-avatar/银狼-done.png";
import robinWorkingUrl from "../assets/run-avatar/知更鸟-working.png";
import robinDoneUrl from "../assets/run-avatar/知更鸟-done.png";

export const RUN_AVATAR_URLS = {
  working: workingUrl,
  done: doneUrl,
} as const;

export function getRunAvatarUrl(processing: boolean): string | null {
  return processing ? workingUrl : doneUrl;
}

/** Each specialist's step figure, keyed by the portrait file name the task record already carries. */
const specialistRunAvatars: Readonly<Record<string, { working: string; done: string }>> = {
  "艾利欧.png": { working: elioWorkingUrl, done: elioDoneUrl },
  "大黑塔.png": { working: hertaWorkingUrl, done: hertaDoneUrl },
  "丹恒.png": { working: danhengWorkingUrl, done: danhengDoneUrl },
  "姬子.png": { working: himekoWorkingUrl, done: himekoDoneUrl },
  "卡芙卡.png": { working: kafkaWorkingUrl, done: kafkaDoneUrl },
  "帕姆.png": { working: pompomWorkingUrl, done: pompomDoneUrl },
  "刃.png": { working: bladeWorkingUrl, done: bladeDoneUrl },
  "三月七.png": { working: marchWorkingUrl, done: marchDoneUrl },
  "瓦尔特.png": { working: weltWorkingUrl, done: weltDoneUrl },
  "星期日.png": { working: sundayWorkingUrl, done: sundayDoneUrl },
  "银狼.png": { working: silverWolfWorkingUrl, done: silverWolfDoneUrl },
  "知更鸟.png": { working: robinWorkingUrl, done: robinDoneUrl },
};

/** The working figure while the task runs; any finished state (done, failed, cancelled) shows the done figure. */
export function getSpecialistRunAvatarUrl(assetFileName: string, running: boolean): string | null {
  const avatars = specialistRunAvatars[assetFileName];
  if (!avatars) return null;
  return running ? avatars.working : avatars.done;
}

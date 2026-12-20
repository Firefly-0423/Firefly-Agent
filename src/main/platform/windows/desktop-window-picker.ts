import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { DesktopWindowSelectionChanged, sameDesktopWindow, type DesktopWindow, type DesktopWindowChoice } from "../computer-use/desktop-action";
import type { DesktopControlDialog, DesktopDialogRow } from "./desktop-control-dialog";

type Picker = Extract<DesktopControlDialog, { kind: "picker" }>;
interface PickerPorts {
  actor: Picker["actor"];
  signal: AbortSignal;
  isCurrent(): boolean;
  list(signal: AbortSignal): Promise<DesktopWindowChoice[]>;
  icon(path: string): Promise<string | undefined>;
  present(view: Picker): Promise<{ kind: "choose"; id: string } | null>;
}

/** Enumerate after consent; retain native identity in Main and re-enumerate
 * after the explicit UI selection before passing any window to the executor. */
export async function selectDesktopWindow({ actor, signal, isCurrent, list, icon, present }: PickerPorts): Promise<DesktopWindow | null> {
  const active = () => !signal.aborted && isCurrent();
  if (!active()) return null;
  const candidates = await list(signal);
  if (!active()) return null;
  if (!candidates.length) throw Error("DESKTOP_WINDOW_LIST_EMPTY");
  const items = new Map<string, DesktopWindowChoice>(candidates.map(item => [randomUUID(), item]));
  const images = new Map<string, string>();
  const paths = [...new Set(candidates.flatMap(candidate => candidate.iconPath ? [candidate.iconPath] : []))].slice(0, 24);
  if (paths.length) {
    // An icon lookup must never block a choice or become an approval step.
    const queries = paths.map(file => Promise.resolve().then(() => icon(file)).then(image => {
      if (image && active()) images.set(file, image);
    }).catch(() => {}));
    await Promise.race([Promise.all(queries), wait(650, undefined, { signal, ref: false })]).catch(() => {});
  }
  if (!active()) return null;
  const rows: DesktopDialogRow[] = [...items].map(([id, { window, x, y, iconPath }]) => ({
    id, title: window.title, app: window.app, position: "左上 (" + x + ", " + y + ")",
    ...(iconPath && images.has(iconPath) ? { icon: images.get(iconPath) } : {}),
  }));
  const choice = await present({ kind: "picker", actor, rows });
  if (!choice || !active()) return null;
  const previous = items.get(choice.id)?.window;
  if (!previous) throw new DesktopWindowSelectionChanged();
  const latest = await list(signal);
  if (!active()) return null;
  const matching = latest.filter(({ window }) => sameDesktopWindow(window, previous) && window.title === previous.title);
  if (matching.length !== 1) throw new DesktopWindowSelectionChanged();
  return matching[0].window;
}

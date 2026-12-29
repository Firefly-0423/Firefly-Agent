import { TASK_CHARACTERS } from "../../../shared/task-characters";
export { TASK_CHARACTERS } from "../../../shared/task-characters";
export type TaskCharacterLease = { release(): void; nickname: string; assetFileName: string };

export function getTaskCompanionNames(): readonly string[] {
  return Array.from(TASK_CHARACTERS, (portrait) => portrait.nickname);
}
export class TaskCharacterLeasePool {
  private readonly conversationLeases = new Map<string, Set<string>>();

  isBusy(conversationKey: string, nickname: string): boolean {
    return this.conversationLeases.get(conversationKey)?.has(nickname) ?? false;
  }

  acquire(conversationKey: string, requestedName: string): TaskCharacterLease {
    const reserved = this.conversationLeases.get(conversationKey) ?? new Set<string>();
    const portrait = TASK_CHARACTERS.find((candidate) => candidate.nickname === requestedName);
    if (portrait === undefined) throw new Error("TASK_COMPANION_UNKNOWN");
    if (reserved.has(portrait.nickname)) throw new Error("TASK_COMPANION_BUSY");
    reserved.add(portrait.nickname);
    this.conversationLeases.set(conversationKey, reserved);
    let available = true;
    const release = (): void => {
      if (available) {
        available = false;
        reserved.delete(portrait.nickname);
        if (!reserved.size) this.conversationLeases.delete(conversationKey);
      }
    };
    return { nickname: portrait.nickname, assetFileName: portrait.assetFileName, release };
  }
}
export const taskCharacterLeasePool = new TaskCharacterLeasePool();

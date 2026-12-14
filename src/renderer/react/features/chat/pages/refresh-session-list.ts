import type { ConversationMode } from "../../../../../shared/chat-types";

type Ports<T> = {
  list(mode: ConversationMode): Promise<T[]>;
  generation(): number;
  active(mode: ConversationMode): string | undefined;
  isTemporary?(id: string): Promise<boolean>;
  hasPendingTemporary?(): boolean;
  apply(mode: ConversationMode, entries: T[]): void;
  select(id: string, mode: ConversationMode, generation?: number): Promise<unknown> | void;
  clear(mode: ConversationMode): void;
};

/** Discard obsolete list responses before they can change the visible selection. */
export async function refreshSessionList<T extends { id: string }>(mode: ConversationMode, selectCurrent: boolean, generation: number | undefined, ports: Ports<T>): Promise<void> {
  const expectedGeneration = generation ?? ports.generation();
  const entries = await ports.list(mode);
  if (expectedGeneration !== ports.generation()) return;
  ports.apply(mode, entries);
  if (!selectCurrent || (mode === "chat" && ports.hasPendingTemporary?.())) return;
  const active = ports.active(mode);
  const activeListed = entries.some(entry => entry.id === active);
  if (mode === "chat" && active && !activeListed && ports.isTemporary) {
    // Temporary chats are readable by ID but intentionally absent from sidebar history.
    const beforeProbe = ports.generation();
    const temporary = await ports.isTemporary(active);
    if (beforeProbe !== ports.generation() || active !== ports.active(mode) || temporary || ports.hasPendingTemporary?.()) return;
  }
  const selected = activeListed ? active : entries[0]?.id;
  if (selected) await ports.select(selected, mode, generation);
  else ports.clear(mode);
}

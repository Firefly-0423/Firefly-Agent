import type { ConversationMode } from "../../shared/chat-types";

interface ParentSelectionPorts {
  storageIdentity(): object | undefined;
  sessionKind(id: string): {mode: ConversationMode; temporary: boolean} | null;
  selectionRevision(id: string): number;
  readSelection(id: string): {id: string; mode: ConversationMode; modelProfileId?: string} | null;
  defaultProfileId(): string | undefined;
  hasSavedProfile(id: string): boolean;
  isPrivateSideSession(id: string): boolean;
}
interface ObservedSelection {
  id: string;
  mode: ConversationMode;
  scope: object;
  selectionRevision: number;
  explicitProfileId?: string;
}
const validId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * Retain only the one observed, host-selected profile for the current side lease.
 * A parent JSON body read supplies this field at admission, never its messages; actual
 * selection revisions/mode/account and the saved-model lease remain authoritative.
 */
export function createInspectorParentSelectionReader(ports: ParentSelectionPorts) {
  let observed: ObservedSelection | undefined;
  function unavailable(): null { observed = undefined; return null; }

  return Object.freeze({
    read(id: string) {
      try {
        if (!validId(id) || ports.isPrivateSideSession(id)) return unavailable();
        const scope = ports.storageIdentity(), kind = ports.sessionKind(id);
        const selectionRevision = ports.selectionRevision(id);
        if (!scope || !kind || !["chat","work","code"].includes(kind.mode) ||
            !Number.isSafeInteger(selectionRevision) || selectionRevision < 0) return unavailable();
        const mode=kind.mode;
        if (!observed || observed.id !== id || observed.mode !== mode || observed.scope !== scope ||
            observed.selectionRevision !== selectionRevision) {
          const selected = ports.readSelection(id);
          if (!selected || selected.id !== id || selected.mode !== mode ||
              (selected.modelProfileId !== undefined && !validId(selected.modelProfileId)) ||
              ports.storageIdentity() !== scope || ports.sessionKind(id)?.mode !== mode ||
              ports.selectionRevision(id) !== selectionRevision || ports.isPrivateSideSession(id)) return unavailable();
          observed = {id,mode,scope,selectionRevision,explicitProfileId:selected.modelProfileId};
        }
        const modelProfileId = observed.explicitProfileId ?? ports.defaultProfileId();
        if (!validId(modelProfileId) || !ports.hasSavedProfile(modelProfileId) ||
            ports.storageIdentity() !== scope || ports.sessionKind(id)?.mode !== mode ||
            ports.selectionRevision(id) !== selectionRevision) return unavailable();
        return {id,mode,scope,selectionRevision,modelProfileId};
      } catch { return unavailable(); }
    },
    clear() { observed = undefined; },
  });
}

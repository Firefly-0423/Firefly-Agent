import type { ShutdownCoordinator } from "../base/lifecycle/shutdown";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";

interface MainStartup {
  dataRoot: string;
  legacyDataRoot: string;
  assertPrimary(): boolean;
  shutdown: Pick<ShutdownCoordinator, "register">;
  onWillQuit(close: () => void): void;
}

/** Called before shell/IPC registration. No runtime flags, alternate paths or Renderer control. */
export function startTranscriptPersistence({ dataRoot, legacyDataRoot, assertPrimary, shutdown, onWillQuit }: MainStartup): void {
  const owner = getConversationTranscriptStore(dataRoot).startSqliteOwner({ legacyDataRoot, assertPrimary });
  try {
    shutdown.register({ id: "transcript-owner", phase: "flushPersistence", dispose: owner.close });
    onWillQuit(owner.close);
  } catch (error) {
    owner.close();
    throw error;
  }
}

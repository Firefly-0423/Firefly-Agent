import { createContext, useContext } from "react";

/** Actions the message list can ask of the right-hand inspector without prop drilling through every row. */
export interface ChatInspectorActions {
  /** Opens an in-progress invocation; settled records stay historical. */
  openLiveTask?: (taskId: string, childRunId: string) => void;
  /** Opens the run result that holds this delegated task and scrolls to it. */
  openDelegation?: (taskId: string, childRunId: string) => void;
}

export const ChatInspectorActionsContext = createContext<ChatInspectorActions>({});

export function useChatInspectorActions(): ChatInspectorActions {
  return useContext(ChatInspectorActionsContext);
}

import { expect, it } from "vitest";
import { IPC } from "./ipc-channels";

it("defines exactly the bounded side-chat and user-terminal wire channels, without a generic execution channel", () => {
  const channels = Object.fromEntries(Object.entries(IPC).filter(([key]) =>
    key.startsWith("SIDE_CHAT_") || key.startsWith("SIDE_TASK_") || key.startsWith("USER_TERMINAL_")));
  expect(channels).toStrictEqual({
    SIDE_CHAT_CANCEL: "side-chat:cancel",
    SIDE_CHAT_CLOSE: "side-chat:close",
    SIDE_CHAT_APPROVAL_RESOLVE: "side-chat:approval:resolve",
    SIDE_CHAT_CONFIGURE: "side-chat:configure",
    SIDE_TASK_STATUS: "side-task:status",
    SIDE_TASK_CONFIGURE: "side-task:configure",
    SIDE_CHAT_EVENT: "side-chat:event",
    SIDE_CHAT_OPEN: "side-chat:open",
    SIDE_CHAT_SEND: "side-chat:send",
    SIDE_CHAT_STATUS: "side-chat:status",
    USER_TERMINAL_CHANGED: "user-terminal:changed",
    USER_TERMINAL_CLOSE: "user-terminal:close",
    USER_TERMINAL_LIST_JOBS: "user-terminal:list-jobs",
    USER_TERMINAL_OPEN: "user-terminal:open",
    USER_TERMINAL_READ: "user-terminal:read",
    USER_TERMINAL_RESIZE: "user-terminal:resize",
    USER_TERMINAL_STOP_JOB: "user-terminal:stop-job",
    USER_TERMINAL_WRITE: "user-terminal:write",
  });
  const inspectorWireNames = Object.values(channels);
  for (const wireName of inspectorWireNames) {
    expect(Object.values(IPC).filter(name => name === wireName)).toHaveLength(1);
  }
});

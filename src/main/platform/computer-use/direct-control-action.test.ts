import { describe, expect, it } from "vitest";
import { parseDirectControlAction } from "./direct-control-action";

describe("direct desktop control commands", () => {
  it("accepts only named calculator keys, never arbitrary clicks", () => {
    expect(parseDirectControlAction({ app: "calculator", kind: "press", key: "7" }))
      .toEqual({ app: "calculator", kind: "press", key: "7" });
    expect(parseDirectControlAction({ app: "calculator", kind: "press", key: "equals" })).not.toBeNull();
    expect(parseDirectControlAction({ app: "calculator", kind: "press", key: "history" })).toBeNull();
    expect(parseDirectControlAction({ app: "calculator", kind: "press", key: "7", hwnd: 100 })).toBeNull();
  });

  it("accepts the editor surface and bounded Unicode text, not menu actions", () => {
    expect(parseDirectControlAction({ app: "notepad", kind: "focus-editor" }))
      .toEqual({ app: "notepad", kind: "focus-editor" });
    expect(parseDirectControlAction({ app: "notepad", kind: "type", text: "流萤 🍡" }))
      .toEqual({ app: "notepad", kind: "type", text: "流萤 🍡" });
    for (const text of ["", "x\u001by", "x\u0000y", "x\r", "x\ny", "x".repeat(257)]) {
      expect(parseDirectControlAction({ app: "notepad", kind: "type", text })).toBeNull();
    }
    expect(parseDirectControlAction({ app: "notepad", kind: "click", target: "save" })).toBeNull();
  });

  it("rejects arbitrary apps, malformed commands, and injected approval or target data", () => {
    for (const action of [
      null, [], "click", { app: "explorer", kind: "focus-editor" },
      { app: "notepad", kind: "type", text: "hi", approved: true },
      { app: "notepad", kind: "focus-editor", x: 50, y: 100 },
    ]) expect(parseDirectControlAction(action)).toBeNull();
  });
});

it("does not accept destructive controls or known credential locations as desktop actions", () => {
  for (const target of ["send", "pay", "delete", "确认转账"]) {
    expect(parseDirectControlAction({ app: "notepad", kind: "click", target })).toBeNull();
    expect(parseDirectControlAction({ app: "calculator", kind: "press", key: target })).toBeNull();
  }
  for (const text of ["C:\\Users\\Test\\.SSH\\id_rsa", "%USERPROFILE%/.aws/credentials", "~/.gnupg/private-keys-v1.d", "D:/work/.env.local", "C:/Windows/System32/config/SAM"]) {
    expect(parseDirectControlAction({ app: "notepad", kind: "type", text })).toBeNull();
  }
  expect(parseDirectControlAction({ app: "notepad", kind: "type", text: "D:/work/docs/notes.txt" })).not.toBeNull();
});

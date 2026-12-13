import fs from "node:fs";
import { expect, it } from "vitest";
import { IPC } from "../../shared/ipc-channels";

it("does not publish shadow channels, register handlers or expose preload methods", () => {
  expect(Object.entries(IPC).filter(([key, value]) => /shadow/i.test(key + value))).toEqual([]);
  for (const file of ["src/main/app/default-dependencies.ts", "src/preload/memory-user.ts"]) {
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/shadow/i);
  }
});

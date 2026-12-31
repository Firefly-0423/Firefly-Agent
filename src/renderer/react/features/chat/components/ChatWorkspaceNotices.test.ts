import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { PluginBorrowingBanner, RunRecoveryNotices } from "./ChatWorkspaceNotices";
import { t } from "../../../i18n";

const view = (patch: Partial<Parameters<typeof RunRecoveryNotices>[0]>) =>
  renderToStaticMarkup(createElement(RunRecoveryNotices, {
    interruptedRun: null, sessionTakeover: null, isRunning: false,
    onResume: vi.fn(), onTakeover: vi.fn(), ...patch,
  }));

test("shows interrupted progress and a resume control when idle", () => {
  const markup = view({ activeSessionId: "desk-session", interruptedRun: { kind: "desktop", desktopMode: "work", runId: "interrupted-job", rounds: 3, todoCount: 5, updatedAt: 1 } });
  expect(markup).toContain("已进行 3 轮");
  expect(markup).toContain("继续此任务");
});

test.each([
  ["unfinished","workspaceNotices.unfinishedRun"],["timeout","workspaceNotices.timedOutRun"],
  ["max_rounds","workspaceNotices.cappedRun"],["model_interrupted","workspaceNotices.modelInterruptedRun"],
  ["unconfirmed_effect","workspaceNotices.unconfirmedRun"],["process_interrupted","workspaceNotices.interruptedRun"],
] as const)("renders the actual work/code reason %s and a single explicit continue control",(reason,key)=>{
  const markup=view({interruptedRun:{kind:"work_code",mode:"work",runId:"old",rounds:2,todoCount:1,updatedAt:1,reason}});
  expect(markup).toContain(t(key,{rounds:2}));
  expect(markup).toContain(t("workspaceNotices.resumeTask"));
});
test("has no takeover warning on the welcome screen or for another session", () => {
  expect(view({})).not.toContain("正在运行的任务");
  expect(view({ activeSessionId: "current", sessionTakeover: { sessionId: "different" } })).toBe("");
});

test("suppresses recovery controls during an active run", () => {
  expect(view({ isRunning: true, interruptedRun: { kind: "desktop", desktopMode: "chat", runId: "paused", rounds: 6, todoCount: 1, updatedAt: 1 } })).toBe("");
});

test("renders borrowing banner with plugin name and stop button", () => {
  const html = renderToStaticMarkup(createElement(PluginBorrowingBanner, {
    entries: [{ id: "b-1", pluginId: "demo-plugin", pluginName: "示例插件" }],
    onStop: vi.fn(),
  }));
  expect(html).toContain("〔示例插件〕正在借用流萤思考");
  expect(html).toContain("停止");
});

test("renders nothing for PluginBorrowingBanner when no entries are active", () => {
  expect(renderToStaticMarkup(createElement(PluginBorrowingBanner, {
    entries: [],
    onStop: vi.fn(),
  }))).toBe("");
});

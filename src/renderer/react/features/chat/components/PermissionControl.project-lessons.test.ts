// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PermissionControl } from "./PermissionControl";
import { OpenWorkspaceMenu } from "./OpenWorkspaceMenu";

vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("antd", async () => {
  const react = await import("react");
  return {
    Popover: ({ open, onOpenChange, content, children }: any) => react.createElement("div", null,
      react.cloneElement(children, { onClick: () => onOpenChange(!open) }), open ? content : null),
    Switch: ({ checked, disabled, loading, onChange, "aria-label": label }: any) => react.createElement("button", {
      type: "button", role: "switch", "aria-label": label, "aria-checked": checked,
      disabled: disabled || loading, onClick: () => onChange(!checked),
    }),
  };
});

const projectLessonGrant = vi.fn();
const legacyLessonGrant = vi.fn();
const saveGovernanceSettings = vi.fn();
const setPermissionLevel = vi.fn();
const bind = (root: string, profileId = "model-a") => ({ sessionId: "same-session", workspaceRoot: root, bindingKey: root, profileId });
const target = (bindingId: string, profileId = "model-a") => ({sessionId:"same-session", bindingId, profileId});
const off = { write: false, read: false, revision: 1, scopeNonce: "main-scope-a", target: target("root-a") };
let host: HTMLElement, root: Root, modelChanged: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("workspaceFiles", { projectLessonGrant });
  vi.stubGlobal("openInApp", { projectLessonGrant: legacyLessonGrant, listApps: vi.fn(async () => ({
    ok: true, preferred: "explorer", apps: [{ id: "explorer", name: "Explorer" }],
  })) });
  vi.stubGlobal("settings", { saveGovernanceSettings, setPermissionLevel,
    listModelProfiles: async () => ({ profiles: [{ id:"model-a", model:"Model A" }, { id:"model-b", model:"Model B" }], defaultModelProfileId:"model-a" }),
  });
  vi.stubGlobal("modelConfig", { onChanged: (listener: () => void) => { modelChanged = listener; return () => { modelChanged = undefined; }; } });
  projectLessonGrant.mockReset().mockResolvedValue(off);
  legacyLessonGrant.mockReset().mockResolvedValue(off);
  saveGovernanceSettings.mockReset().mockResolvedValue({ autoModeClassifierEnabled: true });
  setPermissionLevel.mockReset();
  host = document.body.appendChild(document.createElement("main")); root = createRoot(host);
});
afterEach(async () => {
  await React.act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
});
const render = async (scope?: ReturnType<typeof bind>) => { await React.act(async () => root.render(
  React.createElement(PermissionControl, { projectScope: scope } as never))); };
const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const click = async (node: HTMLButtonElement) => { expect(node).toBeTruthy(); await React.act(async () => node.click()); };
const toggle = (op: "Read"|"Write") => button(`[role="switch"][aria-label="permission.lesson${op}"]`);

it("keeps the top-right Open Workspace menu limited to opening methods", async () => {
  await React.act(async () => root.render(React.createElement(OpenWorkspaceMenu, { sessionId: "same-session" })));
  await click(button(".ff-open-workspace__chevron"));
  expect([...host.querySelectorAll('[role="menuitem"]')].map(node => node.textContent)).toEqual(["openWorkspace.appExplorer"]);
  expect(host.querySelector('[role="menuitemcheckbox"]')).toBeNull();
  expect(legacyLessonGrant).not.toHaveBeenCalled();
  expect(projectLessonGrant).not.toHaveBeenCalled();
});

it("shows a passive workspace hint without requesting a grant on the Work/Code welcome shield", async () => {
  await render();
  await click(button(".ff-permission-control"));
  expect(host.textContent).toContain("permission.lessonBindFirst");
  expect(toggle("Read")).toBeNull();
  expect(toggle("Write")).toBeNull();
  expect(projectLessonGrant).not.toHaveBeenCalled();
});

it("sets neither project permission optimistically and keeps the two operations and Auto Mode independent", async () => {
  let finish!: (value: unknown) => void;
  projectLessonGrant.mockResolvedValueOnce(off).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(bind("root-a"));
  await click(button(".ff-permission-control"));
  await click(toggle("Write"));
  expect(toggle("Write").getAttribute("aria-checked")).toBe("false");
  expect(toggle("Read").getAttribute("aria-checked")).toBe("false");
  expect(projectLessonGrant.mock.calls).toEqual([["same-session"],["same-session",{ op:"write", enabled:true, revision:1, scopeNonce:off.scopeNonce }]]);
  const writeOn = { ...off, write: true, revision: 2, scopeNonce: "main-scope-write" };
  await React.act(async () => finish(writeOn));
  expect(toggle("Write").getAttribute("aria-checked")).toBe("true");
  expect(toggle("Read").getAttribute("aria-checked")).toBe("false");
  await click(button('[aria-label="permission.governanceAutoMode"]'));
  expect(saveGovernanceSettings).toHaveBeenCalledExactlyOnceWith({ autoModeClassifierEnabled: true });
  expect(projectLessonGrant).toHaveBeenCalledTimes(2);
  expect(setPermissionLevel).not.toHaveBeenCalled();
  projectLessonGrant.mockResolvedValueOnce({ ...writeOn, read: true, revision: 3, scopeNonce: "main-scope-read" });
  await click(toggle("Read"));
  expect(projectLessonGrant).toHaveBeenLastCalledWith("same-session", { op: "read", enabled: true, revision: 2, scopeNonce: writeOn.scopeNonce });
  expect(toggle("Write").getAttribute("aria-checked")).toBe("true");
  expect(toggle("Read").getAttribute("aria-checked")).toBe("true");
});

it("drops late approvals after same-session workspace and model changes and refreshes a rejected click without reapplying it", async () => {
  let finish!: (value: unknown) => void;
  const fromB = { ...off, revision: 2, scopeNonce: "main-scope-b", target: target("root-b") };
  const fromModel = { ...off, revision: 2, scopeNonce: "main-scope-model", target: target("root-b", "model-b"), needsReview: true };
  projectLessonGrant.mockResolvedValueOnce(off).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(fromB).mockResolvedValueOnce(fromModel);
  await render(bind("root-a"));
  await click(button(".ff-permission-control"));
  await click(toggle("Read"));
  await render(bind("root-b"));
  await render(bind("root-b", "model-b"));
  await React.act(async () => finish({ ...off, read: true, scopeNonce: "stale" }));
  expect(toggle("Read").getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("permission.lessonNeedsReview");
  projectLessonGrant.mockResolvedValueOnce(null).mockResolvedValueOnce(fromModel);
  await click(toggle("Read"));
  expect(projectLessonGrant.mock.calls.slice(-2)).toEqual([["same-session", {
    op: "read", enabled: true, revision: fromModel.revision, scopeNonce: fromModel.scopeNonce,
  }], ["same-session"]]);
  expect(toggle("Read").getAttribute("aria-checked")).toBe("false");
  projectLessonGrant.mockResolvedValueOnce({ ...fromModel, scopeNonce: "renewed-config" });
  await React.act(async () => modelChanged?.());
  expect(projectLessonGrant).toHaveBeenLastCalledWith("same-session");
});

it.each([
  { sessionId: "another-session", bindingId: "root-a", profileId: "model-a" },
  { sessionId: "same-session", bindingId: "another-project", profileId: "model-a" },
  { sessionId: "same-session", bindingId: "root-a", profileId: "another-model" },
])("does not show actionable permissions for a Main response outside the visible target: %j", async target => {
  projectLessonGrant.mockResolvedValueOnce({ ...off, target });
  await render(bind("root-a"));
  await click(button(".ff-permission-control"));
  expect(toggle("Read")).toBeNull();
  expect(toggle("Write")).toBeNull();
  expect(host.textContent).toContain("permission.lessonUnavailable");
  expect(projectLessonGrant).toHaveBeenCalledExactlyOnceWith("same-session");
});

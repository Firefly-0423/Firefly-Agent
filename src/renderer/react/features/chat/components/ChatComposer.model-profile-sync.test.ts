// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChatComposer } from "./ChatComposer";

vi.mock("./DesktopAsrButton", () => ({ DesktopAsrButton: () => null }));
vi.mock("./PermissionControl", () => ({ PermissionControl: () => null }));
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (asset: string) => asset }));

type Mode = React.ComponentProps<typeof ChatComposer>["mode"];
let root: Root, host: HTMLElement, receive: (() => void) | undefined;
let profiles: Array<{id: string; provider: string; model: string; displayName: string}>;
let defaultModelProfileId: string | undefined;
let effort: "medium" | "high";
const reasoning = vi.fn(async () => ({
  providerKey: "OpenAI", providerId: "openai", model: profiles[0]?.model ?? "",
  modelProfileId: defaultModelProfileId ?? null,
  preference: { mode: "on" as const, effort },
}));
const listProfiles = vi.fn(async () => ({ profiles, defaultModelProfileId }));
const listen = vi.fn((listener: () => void) => { receive = listener; return () => { receive = undefined; }; });
const noOp = () => {};
beforeEach(() => {
  profiles = []; defaultModelProfileId = undefined; effort = "high"; receive = undefined;
  listen.mockReset(); listen.mockImplementation(listener => { receive = listener; return () => { receive = undefined; }; }); reasoning.mockClear(); listProfiles.mockClear();
  vi.stubGlobal("React", React);
  vi.stubGlobal("chat", { getEnabledStickers: vi.fn().mockResolvedValue([]), getReasoningState: reasoning });
  vi.stubGlobal("settings", { listModelProfiles: listProfiles });
  vi.stubGlobal("modelConfig", { onChanged: listen });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
});
afterEach(async () => { await React.act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

async function render(mode: Mode, activeModelProfileId?: string) {
  await React.act(async () => root.render(React.createElement(ChatComposer, {
    mode, docked: true, attachments: [], value: "", onChange: noOp, onSubmit: noOp,
    onSelectModelProfile: noOp, activeModelProfileId,
    onChooseWorkspace: noOp, onChooseFiles: noOp, onRemoveAttachment: noOp, onScreenshot: noOp,
  })));
}
const button = () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!;
const effortText = () => button().querySelector(".ff-model-effort__effort")?.textContent;
const modelName = () => button().querySelector(".ff-model-effort__model")?.textContent;

test.each(["chat", "work", "code"] as const)("updates the %s model and effort after a save without window focus", async mode => {
  await render(mode);
  expect(button().classList.contains("ff-model-effort--empty")).toBe(true);
  profiles = [{ id: "local-qa", provider: "OpenAI", model: "gpt-5", displayName: "Saved QA model" }];
  defaultModelProfileId = "local-qa";
  await React.act(async () => receive?.());
  expect(modelName()).toBe("Saved QA model");
  expect(effortText()).toMatch(/高|High/i);
  effort = "medium";
  await React.act(async () => receive?.());
  expect(effortText()).toMatch(/中|Medium/i);
  expect(listen).toHaveBeenCalledTimes(1);
});

test("a late start-up catalog and reasoning snapshot cannot restore the empty or previous model", async () => {
  let staleProfiles!: (value: Awaited<ReturnType<typeof listProfiles>>) => void;
  let staleReasoning!: (value: Awaited<ReturnType<typeof reasoning>>) => void;
  listProfiles.mockImplementationOnce(() => new Promise(resolve => { staleProfiles = resolve; }));
  reasoning.mockImplementationOnce(() => new Promise(resolve => { staleReasoning = resolve; }));
  await render("code");
  profiles = [{ id: "new", provider: "OpenAI", model: "gpt-5", displayName: "Newest model" }];
  defaultModelProfileId = "new";
  await React.act(async () => receive?.());
  expect(modelName()).toBe("Newest model");
  expect(effortText()).toMatch(/高|High/i);
  await React.act(async () => {
    staleProfiles({ profiles: [], defaultModelProfileId: undefined });
    staleReasoning({ providerKey: "OpenAI", providerId: "openai", model: "gpt-5", modelProfileId: "past", preference: {mode: "on", effort: "medium"} });
  });
  expect(modelName()).toBe("Newest model");
  expect(effortText()).toMatch(/高|High/i);
});

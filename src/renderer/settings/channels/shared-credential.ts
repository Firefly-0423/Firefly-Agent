import { t } from "../i18n";
import { showConfirm } from "../shared/modal";
import type { SettingsApi } from "../shared/types";

export function bindSharedCredential(bridge: Pick<SettingsApi, "channelsSaveConfig" | "channelsGetConfig">) {
  const editor = document.querySelector<HTMLFormElement>("form#channels-shared-secret-editor");
  const input = editor?.querySelector<HTMLInputElement>("input#channels-shared-secret");
  if (!editor || !input) return { update: (_configured: boolean): void => {}, readFailed: (): void => {} };
  const edit = document.querySelector<HTMLButtonElement>("#channels-shared-secret-edit");
  const save = document.querySelector<HTMLButtonElement>("#channels-shared-secret-save");
  const cancel = document.querySelector<HTMLButtonElement>("#channels-shared-secret-cancel");
  const clear = document.querySelector<HTMLButtonElement>("#channels-shared-secret-clear");
  const status = document.querySelector<HTMLElement>("#channels-shared-secret-status");
  const feedback = document.querySelector<HTMLElement>("#channels-shared-secret-feedback");
  let configured: boolean | undefined;
  let loadFailed = false;
  let generation = 0;
  let editing = false;
  let pending = false;

  const failure = (visible: boolean): void => {
    if (!feedback) return;
    feedback.hidden = !visible;
    feedback.textContent = visible ? t("settings.status.saveFailed") : "";
  };
  const render = (): void => {
    editor.hidden = !editing;
    if (edit) {
      edit.hidden = editing;
      edit.disabled = pending || (configured === undefined && !loadFailed);
      edit.setAttribute("aria-expanded", String(editing));
      edit.textContent = t(loadFailed ? "settings.credentials.channelRetry" : configured ? "settings.credentials.channelReplace" : "settings.credentials.channelSet");
    }
    if (clear) {
      clear.hidden = editing || configured !== true;
      clear.disabled = pending || configured !== true;
    }
    input.disabled = pending;
    if (save) save.disabled = pending || !input.value.trim();
    if (cancel) cancel.disabled = pending;
    if (status) {
      status.dataset.configured = String(configured === true);
      status.textContent = t(loadFailed ? "settings.credentials.channelLoadFailed" : configured === undefined ? "settings.credentials.channelLoading"
        : configured ? "settings.credentials.channelConfigured" : "settings.credentials.notConfigured");
    }
  };
  const closeEditor = (focus: boolean): void => {
    editing = false;
    input.value = "";
    render();
    if (focus) edit?.focus();
  };
  const apply = async (sharedSecret: string): Promise<void> => {
    if (pending) return;
    pending = true;
    failure(false);
    render();
    try {
      const result = await bridge.channelsSaveConfig({ sharedSecret });
      configured = Boolean(result?.hasSharedSecret);
      closeEditor(false);
    } catch {
      failure(true);
    } finally {
      pending = false;
      render();
      if (!editing) edit?.focus();
    }
  };
  edit?.addEventListener("click", async () => {
    if (pending) return;
    if (loadFailed) {
      const before = generation;
      pending = true;
      render();
      try {
        const latest = await bridge.channelsGetConfig();
        if (generation === before) update(Boolean(latest?.hasSharedSecret));
      } catch { /* The retry action stays available. */ }
      finally { pending = false; render(); }
      return;
    }
    if (configured === undefined) return;
    editing = true;
    failure(false);
    render();
    input.focus();
  });
  input.addEventListener("input", render);
  editor.addEventListener("submit", event => {
    event.preventDefault();
    const value = input.value.trim();
    if (editing && value) void apply(value);
  });
  editor.addEventListener("keydown", event => {
    if (event.key === "Escape" && !pending) {
      event.preventDefault();
      event.stopPropagation();
      closeEditor(true);
    }
  });
  cancel?.addEventListener("click", () => closeEditor(true));
  clear?.addEventListener("click", async () => {
    if (pending || !configured || editing || !await showConfirm({
      title: t("settings.credentials.channelClear"), message: t("settings.credentials.channelClearConfirm"),
      confirmText: t("settings.credentials.channelClear"), dangerous: true,
    })) return;
    await apply("");
  });
  function update(available: boolean): void {
    ++generation;
    configured = available;
    loadFailed = false;
    render();
  }
  render();
  return { update, readFailed: () => { if (configured === undefined) { loadFailed = true; render(); } } };
}

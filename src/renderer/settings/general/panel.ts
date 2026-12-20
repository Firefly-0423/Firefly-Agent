import type {} from "../../global";
import { t } from "../i18n";
import { selectButtons } from "../shared/option-group";
import type { GeneralSettings } from "../shared/types";
import { desktopSaveStatus, languageSelect, launchAtLoginInput, toastSoundEnabledInput } from "./dom";

type UiLanguage = "zh-CN" | "en";
const normalizeUiLanguage = (language: unknown): UiLanguage => language === "en" ? "en" : "zh-CN";
const applyLanguageSelection = (language: UiLanguage): void => {
  selectButtons(languageSelect, ".language-option", option => option.dataset.lang === language);
};

// 桌面与系统：两个开关同样选择即保存；失败时回滚开关并显示提示。
function setDesktopSaveStatus(text: string, cls = ""): void {
  desktopSaveStatus.textContent = text;
  desktopSaveStatus.className = `save-status ${cls}`.trim();
  desktopSaveStatus.hidden = !text;
}

function bindDesktopSwitch(input: HTMLInputElement, save: (checked: boolean) => Promise<unknown>): void {
  input.addEventListener("change", async () => {
    const next = input.checked;
    try {
      await save(next);
      setDesktopSaveStatus("");
    } catch {
      input.checked = !next;
      setDesktopSaveStatus(t("settings.panel.general.desktopSaveFailed"), "is-error");
    }
  });
}

/** 绑定通用面板的语言选择、桌面开关并读取当前版本号。 */
export function initGeneralPanel(): void {
  bindDesktopControl();
  // 通用设置只有语言一项：选择即保存（main 端 saveGeneralSettings 与既有配置合并，单项保存不会覆盖其他字段）。
  languageSelect.querySelectorAll<HTMLButtonElement>(".language-option").forEach((button) => {
    button.addEventListener("click", async () => {
      const previous = normalizeUiLanguage(languageSelect.querySelector<HTMLButtonElement>(".language-option.is-active")?.dataset.lang);
      const language = normalizeUiLanguage(button.dataset.lang);
      applyLanguageSelection(language);
      try {
        await window.settings!.saveGeneral({ language });
      } catch {
        applyLanguageSelection(previous);
      }
    });
  });

  bindDesktopSwitch(toastSoundEnabledInput, checked => window.settings!.saveGeneral({ toastSoundEnabled: checked }));
  bindDesktopSwitch(launchAtLoginInput, checked => window.settings!.saveGeneral({ launchAtLogin: checked }));

  // 版本号：设置页底部与“关于”卡片共用 appUpdate 状态里的 currentVersion。
  void window.appUpdate?.getState().then((state) => {
    document.querySelectorAll<HTMLElement>("[data-app-version]").forEach((el) => {
      el.textContent = state.currentVersion;
    });
  }).catch(() => {});
}

/** 用单次 `getGeneral()` 结果回填通用面板状态。 */
export function hydrateGeneralSettings(config: GeneralSettings): void {
  toastSoundEnabledInput.checked = config.toastSoundEnabled !== false;
  launchAtLoginInput.checked = config.launchAtLogin === true;
  applyLanguageSelection(normalizeUiLanguage(config.language));
}

function bindDesktopControl(): void {
  const row = document.getElementById("desktop-control-row");
  const group = document.getElementById("desktop-control-modes");
  const status = document.getElementById("desktop-grant-status");
  const scope = document.getElementById("desktop-control-scope");
  const revoke = document.querySelector<HTMLButtonElement>("#desktop-control-revoke");
  const api = window.settings;
  if (!row || !group || !status || !revoke || !api?.getDesktopGrant || !api.selectDesktopControlMode || !api.revokeDesktopControl) return;
  const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>("button[data-control]"));
  const { getDesktopGrant, selectDesktopControlMode, revokeDesktopControl } = api;
  let timer: number | undefined;
  let pending = false;
  let visibleModes = new Set<string>();
  const refresh = async (mode?: string) => {
    if (pending) return;
    pending = true;
    window.clearTimeout(timer);
    buttons.forEach(button => { button.disabled = true; });
    revoke.disabled = true;
    try {
      const value = mode === "revoke" ? await revokeDesktopControl()
        : mode === "readonly" || mode === "foreground" || mode === "background" ? await selectDesktopControlMode(mode)
        : await getDesktopGrant();
      visibleModes = new Set(["readonly", ...value.availableModes]);
      row.classList.toggle("is-hidden", value.availableModes.length === 0 && value.grantStatus !== "active");
      for (const button of buttons) {
        button.classList.toggle("is-hidden", !visibleModes.has(button.dataset.control ?? ""));
        const selected = button.dataset.control === value.mode;
        button.classList.toggle("is-active", selected);
        button.setAttribute("aria-pressed", String(selected));
      }
      if (scope) scope.hidden = !visibleModes.has("background");
      revoke.hidden = value.mode === "readonly";
      status.textContent = value.mode !== "readonly" && !visibleModes.has(value.mode) ? "当前环境不可使用所选的桌面控制模式。"
        : value.grantStatus === "readonly" ? "只读，不操作键鼠"
        : value.grantStatus === "pending" ? "首次执行桌面命令时请求授权，批准后 24 小时内有效"
        : "已授权至 " + new Date(value.expiresAt).toLocaleString();
      if (value.grantStatus === "active") timer = window.setTimeout(() => void refresh(), Math.max(100, value.expiresAt - Date.now()));
    } catch (error) {
      status.textContent = String(error).includes("DESKTOP_CONTROL_REVOKE_NOT_PERSISTED")
        ? "已停止控制，保存失败，重启前请重试撤权" : "未能确认桌面授权状态，请重试";
      revoke.hidden = false;
    } finally {
      pending = false;
      buttons.forEach(button => { button.disabled = !visibleModes.has(button.dataset.control ?? ""); });
      revoke.disabled = false;
    }
  };
  buttons.forEach(button => button.addEventListener("click", () => void refresh(button.dataset.control)));
  revoke.addEventListener("click", () => void refresh("revoke"));
  // Approval occurs in Work/Code, not in this window. Re-read on return.
  window.addEventListener("focus", () => void refresh());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
  void refresh();
}

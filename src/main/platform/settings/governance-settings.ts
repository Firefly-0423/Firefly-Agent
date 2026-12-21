import * as fs from "fs";
import * as path from "path";
import { getStorageContext } from "../../base/storage/storage-context";

export interface GovernanceSettings {
  autoModeClassifierEnabled: boolean;
}

const DEFAULT_GOVERNANCE_SETTINGS: GovernanceSettings = {
  autoModeClassifierEnabled: false,
};

const SETTINGS_FILE_NAME = "governance-settings.json";

function settingsFilePath(): string {
  return path.join(getStorageContext().configRoot, SETTINGS_FILE_NAME);
}

function normalizeGovernanceSettings(raw: unknown): GovernanceSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_GOVERNANCE_SETTINGS };
  }
  const value = (raw as Record<string, unknown>).autoModeClassifierEnabled;
  if (typeof value !== "boolean") {
    return { ...DEFAULT_GOVERNANCE_SETTINGS };
  }
  return { autoModeClassifierEnabled: value };
}

/**
 * 读取独立的 L7 治理设置（与冻结的 permission.ts 分离）。
 * 缺失、损坏或包含非法字段类型时安全回退为默认关闭（false）。
 */
export function getGovernanceSettings(): GovernanceSettings {
  try {
    const filePath = settingsFilePath();
    if (!fs.existsSync(filePath)) {
      return { ...DEFAULT_GOVERNANCE_SETTINGS };
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return normalizeGovernanceSettings(parsed);
  } catch {
    return { ...DEFAULT_GOVERNANCE_SETTINGS };
  }
}

/**
 * 保存独立的 L7 治理设置。
 * 严格校验 `autoModeClassifierEnabled` 必须为 boolean，拒绝非法类型写入。
 */
export function saveGovernanceSettings(partial: Partial<GovernanceSettings>): GovernanceSettings {
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
    throw new TypeError("GOVERNANCE_SETTINGS_INVALID");
  }
  const current = getGovernanceSettings();
  let nextAutoMode = current.autoModeClassifierEnabled;
  if ("autoModeClassifierEnabled" in partial && partial.autoModeClassifierEnabled !== undefined) {
    if (typeof partial.autoModeClassifierEnabled !== "boolean") {
      throw new TypeError("GOVERNANCE_AUTO_MODE_MUST_BE_BOOLEAN");
    }
    nextAutoMode = partial.autoModeClassifierEnabled;
  }
  const next: GovernanceSettings = { autoModeClassifierEnabled: nextAutoMode };
  const filePath = settingsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");
  return next;
}

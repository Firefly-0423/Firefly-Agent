import { isLocalModelEndpoint } from "../../../shared/custom-endpoint-state";
import { DEFAULT_TIMEOUT_SETTINGS } from "../../../shared/timeout-types";
import { getTimeoutSettings } from "../../platform/settings/timeout-manager";
import type { VendorConfig } from "./types";

export const LOCAL_CONNECTION_TEST_TIMEOUT_MS = 60_000;

export function resolveConnectionTestTimeoutMs(cfg: Pick<VendorConfig, "provider" | "baseUrl">): number {
  const configured = getTimeoutSettings().testTimeout;
  if (isLocalModelEndpoint(cfg) && configured === DEFAULT_TIMEOUT_SETTINGS.testTimeout) {
    return LOCAL_CONNECTION_TEST_TIMEOUT_MS;
  }
  return configured;
}

export function formatConnectionTestTimeoutError(timeoutMs: number, cfg: Pick<VendorConfig, "provider" | "baseUrl">): string {
  const seconds = Math.round(timeoutMs / 1000);
  if (isLocalModelEndpoint(cfg)) {
    return `连接超时（${seconds}s），模型可能还在加载，可稍后重试或调大测试超时`;
  }
  return `连接超时（${seconds}s）`;
}

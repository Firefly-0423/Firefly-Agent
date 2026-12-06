import type { ReactNode } from "react";
import { ConfigProvider, theme as antdTheme } from "antd";
import { FeedbackProvider } from "../../components/feedback/FeedbackProvider";
import { useChatAppearance } from "../../hooks/useChatAppearance";
import { useUiTheme } from "../../hooks/useUiTheme";
import { isDarkUiTheme } from "../../../../shared/ui-theme";

interface AppProvidersProps {
  children: ReactNode;
}

/** antd draws its own surfaces (inputs, popovers, menus), so it needs to know which theme is active. */
const ANTD_TOKENS = {
  "pearl-white": { colorPrimary: "#4d4e69", colorBgBase: "#f5f6f9", colorTextBase: "#3d3e55" },
  "firefly-dark": { colorPrimary: "#10b981", colorBgBase: "#1f1f1f", colorTextBase: "#e6e6e6" },
} as const;

/** antd sizes its own controls; keep them on the type scale (tokens.css): body 13, small 12, large 14 at 16px, never under 12. */
export function antdFontTokens(uiFontSize: number): { fontSize: number; fontSizeSM: number; fontSizeLG: number } {
  const step = (ratio: number) => Math.max(12, Math.round(uiFontSize * ratio));
  return { fontSize: step(0.8125), fontSizeSM: step(0.75), fontSizeLG: step(0.875) };
}

export function AppProviders({ children }: AppProvidersProps) {
  // 主题状态初始化后再挂反馈层，保证 Token 就绪
  const uiFontSize = useChatAppearance();
  const uiTheme = useUiTheme();
  const dark = isDarkUiTheme(uiTheme);
  return (
    <ConfigProvider
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: { ...ANTD_TOKENS[uiTheme], ...antdFontTokens(uiFontSize), borderRadius: 12, fontFamily: "inherit" },
      }}
    >
      <FeedbackProvider>{children}</FeedbackProvider>
    </ConfigProvider>
  );
}

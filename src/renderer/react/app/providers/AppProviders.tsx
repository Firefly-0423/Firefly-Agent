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
  "firefly-white": { colorPrimary: "#0c8570", colorBgBase: "#f6f7fa", colorTextBase: "#1f2233", colorBgContainer: "#fcfdfe", colorBorder: "#dfe3ec", colorError: "#b42338" },
  "firefly-dark": { colorPrimary: "#10b981", colorBgBase: "#1c1e24", colorTextBase: "#eef0f5", colorBgContainer: "#24272f", colorBorder: "rgba(255, 255, 255, 0.12)", colorError: "#f28b82" },
} as const;

/** The same height ladder and radius as the self-drawn controls (ui/controls.css), so antd controls line up with them; text size comes from antdFontTokens. */
const ANTD_SHARED_TOKEN = {
  borderRadius: 10,
  borderRadiusSM: 8,
  borderRadiusLG: 12,
  controlHeightSM: 28,
  controlHeight: 32,
  controlHeightLG: 36,
  fontFamily: "var(--rb-font-sans)",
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
        token: { ...ANTD_TOKENS[uiTheme], ...ANTD_SHARED_TOKEN, ...antdFontTokens(uiFontSize) },
        components: { Switch: { trackHeight: 24, trackMinWidth: 44, handleSize: 18 } },
      }}
    >
      <FeedbackProvider>{children}</FeedbackProvider>
    </ConfigProvider>
  );
}

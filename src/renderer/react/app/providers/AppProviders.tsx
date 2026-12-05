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
  "pearl-white": { colorPrimary: "#2d7a5f", colorBgBase: "#f5f6f9", colorTextBase: "#3d3e55", colorBgContainer: "#fafbfc", colorBorder: "#cfd2dc", colorError: "#b42338" },
  "firefly-dark": { colorPrimary: "#10b981", colorBgBase: "#202020", colorTextBase: "#e6e6e6", colorBgContainer: "#1b1b1b", colorBorder: "rgba(255, 255, 255, 0.14)", colorError: "#f28b82" },
} as const;

/** The same height ladder, radius and 13px text as the self-drawn controls (ui/controls.css), so antd controls line up with them. */
const ANTD_SHARED_TOKEN = {
  borderRadius: 10,
  borderRadiusSM: 8,
  borderRadiusLG: 12,
  controlHeightSM: 28,
  controlHeight: 32,
  controlHeightLG: 36,
  fontSize: 13,
  fontFamily: "inherit",
} as const;

export function AppProviders({ children }: AppProvidersProps) {
  // 主题状态初始化后再挂反馈层，保证 Token 就绪
  useChatAppearance();
  const uiTheme = useUiTheme();
  const dark = isDarkUiTheme(uiTheme);
  return (
    <ConfigProvider
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: { ...ANTD_TOKENS[uiTheme], ...ANTD_SHARED_TOKEN },
        components: { Switch: { trackHeight: 24, trackMinWidth: 44, handleSize: 18 } },
      }}
    >
      <FeedbackProvider>{children}</FeedbackProvider>
    </ConfigProvider>
  );
}

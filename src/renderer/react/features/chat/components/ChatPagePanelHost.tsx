import type { ChatPagePanel } from "./ChatPageNavigation";
import { ModelModePanel } from "./ModelModePanel";
import { PluginModePanel } from "./PluginModePanel";
import { ScheduledTaskPanel } from "./ScheduledTaskPanel";
import { SkillModePanel } from "./SkillModePanel";
import { ToolModePanel } from "./ToolModePanel";

export function ChatPagePanelHost({ panel: selection }: { panel: ChatPagePanel }) {
  if (selection === "model") return <ModelModePanel key="model" />;
  if (selection === "plugin") return <PluginModePanel key="plugin" />;
  if (selection === "scheduled") return <ScheduledTaskPanel key="scheduled" />;
  if (selection === "skill") return <SkillModePanel key="skill" />;
  if (selection === "tool") return <ToolModePanel key="tool" />;
}

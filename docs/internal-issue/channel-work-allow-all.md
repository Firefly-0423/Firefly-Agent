# 外部渠道私聊开启工具后采用 `work` 与 `allow_all` 直接执行

状态：本地修复待合并（B6）
日期：2026-11-16

## 原有现象

在飞书、QQ（NapCat）、官方 QQ 机器人或微信等外部渠道接入中，除了 QQ 与官方 QQ 机器人群聊被强制限制为 `chat` 模式外，其余满足准入的外部渠道会话只要开启工具（`toolSandbox !== "off"`），就会进入 `work` 执行模式并直接赋予 `permissionMode: "allow_all"`；所有开放给渠道的工具会绕过桌面审批直接执行，远程用户可能触发文件读写或命令操作，与 1.2.0 规划的渠道只读收口目标不符。

## 原有触发条件（修复前）

1. 在设置中配置并启用外部渠道（非 QQ / 官方 QQ Bot 群聊场景，例如私聊），并将 `toolSandbox` 设为非 `"off"`。
2. 观察 `src/main/features/channels/agent-policy.ts` 的 `resolveChannelAgentPolicy`（第 12–21 行）：
   - `groupRestricted` 仅当 `channel` 为 `"qq"` 或 `"qqbot"` 且 `chatType === "group"` 时为 `true`；
   - 当 `toolsAllowed = !groupRestricted && toolSandbox !== "off"` 为 `true` 时，直接返回 `executionMode: "work"` 与 `permissionMode: "allow_all"`（仅 `includeInteractiveTools: false`）。
3. 运行经 `enforceChannelAgentPolicy` 后不经过桌面审批卡确认即可执行可用工具。

## 影响范围

- **受影响范围**：开启了远程工具的外部渠道私聊（以及非 QQ/QQ Bot 的其他符合条件群聊）与相关用户指南 / 免责声明（`legal/disclaimer.zh-CN.md` ④、`docs/user-guide/`）。
- **已有限制**：QQ 与官方 QQ 机器人群聊已被强制限定为 `chat`；渠道不可选择 `code` 模式；交互类工具被置为 `includeInteractiveTools: false`。

## 根因

1. 当前 `resolveChannelAgentPolicy` 在代码层尚未引入 1.2.0 规格要求的“渠道默认 Chat、Work 仅放行 `fs-read`、拒绝在外部平台发起/等效审批”的收紧策略。
2. 根据 `docs/superpowers/plans/docs-and-engineering.md`（全局约束）与 `docs/superpowers/plans/docs-and-engineering-progress.md`（未完成项 B6），渠道文档当前先如实披露“开启工具后为 `work` + `allow_all`”的现状与风险，等待独立渠道收紧施工合入后再更新策略与文档。

## 当前状态

- 渠道不再继承桌面工具或使用 `allow_all`；仅在 Main 授予当前会话和当前轮次的附件权限时暴露附件计数工具。
- QQ 与官方 QQ 机器人群聊仍仅聊天。不会读取本机文件、运行命令、发起交互审批或委派伙伴。
- 合并状态与验证记录见 B6 施工进度。

## 相关文件

- `src/main/features/channels/agent-policy.ts`（`resolveChannelAgentPolicy`、`enforceChannelAgentPolicy`）
- `docs/superpowers/plans/docs-and-engineering-progress.md`（未完成项 B6、验收待办）
- `docs/superpowers/plans/docs-and-engineering.md`（全局约束）
- `docs/superpowers/specs/plugin-sdk-1-2-0.md`（§7.4 外部渠道的模式）
- `legal/disclaimer.zh-CN.md`（第 ④ 条渠道 Work 说明）

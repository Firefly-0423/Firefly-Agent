# 桌面审批：拒绝并查看摘要实施计划
日期：2026-12-12

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**状态：** [Issue #225](https://github.com/Firefly-0423/Firefly-Agent/issues/225) 方向已确认；本地实现和整仓复验已完成，待独立实机验收。
**目标：** 在符合条件的桌面审批中拒绝原请求，停止本次运行后续动作，并显示已有操作摘要。
**架构：** 由 Main 核验会话、运行、调用和请求归属，在同一权限结算临界点锁住后续调度并拒绝。仅在发起窗口以内存方式展示 Main 生成的有限摘要。
**技术栈：** TypeScript、Electron IPC、React、Vitest、隔离 Electron 实机验收。
**规格：** [拒绝并查看操作摘要](../../design/desktop-approval-preview.md)。

## 当前实现

- 主进程将选择绑定到活动会话、页面、运行和工具调用；仅独占的内置写入动作符合条件。先取走待处理请求、撤销监听，再中止本运行并拒绝。沿用原有调度器补齐未执行结果。
- 新入口只接到聊天卡片和 settings 审批桥；提醒窗没有可信摘要，保留原“查看审批”。不提供文件计数或差异。
- 新增合成测试覆盖结算竞争、跨会话、取消、后续调度和工具结果配对，以及延迟回执不能解锁新卡。真实桌面和重启验证尚未完成；构建和整仓结果见联合验收记录。

## 本地验证记录（2026-12-12，133c9d34）

主运行与界面缺少新选择时先红；延迟回执解锁后继卡的用例也先红。修正后的合成回归为 **18 文件、651 项通过**，未使用真实账号或模型。

```powershell
node node_modules/vitest/vitest.mjs run --maxWorkers=2 ChatPage.regression.test.ts ComposerSlot.interaction.test.ts chat-page-normalizers.test.ts preload-channel-mapping.test.ts preload-exposure-surface.test.ts permission.contract.test.ts permission.test.ts firefly-agent-approval.test.ts tool-round-approval-origin.test.ts approval-review.test.ts approval-review.acceptance.test.ts layering.test.ts src/renderer/toast/toast.test.ts session-runtime-state.test.ts agui-bridge.test.ts
foreach ($x in "main","preload","renderer") { node node_modules/typescript/bin/tsc -p "tsconfig.$x.json" --noEmit }
node scripts/verify/storage-boundary.mjs
git diff --check
```

三端类型检查均退出 0；存储边界 74 项、42 文件通过；差异检查通过。上述单路验证未包含构建及整仓；最新结果见[联合验证记录](docs-and-engineering-progress.md#225-联合验证)。真实桌面、安装、重启和远程 CI 未覆盖，不据此视为生产放行。

## 全局约束

- 仅前台桌面、单一且可安全停止的主运行、具有可信结构化摘要的内置写文件审批。
- 新选择与允许及普通拒绝分开；不改外部渠道、自动审批、旧授权、MCP、定时任务或权限等级。不新增模型请求、文件访问或副作用。
- 不显示或持久化原参数、路径、文件名、内容、命令、会话名或凭据。不能核验则不提供入口。已执行、在途或未知结果不声称撤销。
- 保留独立工作树，不在本地合并至开发分支。

## 审查重点

- 跨窗口竞争：允许先胜则不显示已拒绝，停止先胜则不会批准。
- 单轮多个动作：尚未起动的第二个动作不能绕过停止标记；已开始的不声称回滚。
- 应答丢失：呈现结果未确认，不自动重试或退化成允许。
- 失效的卡和刷新：不能操作新一轮审批，也不保留旧摘要。
- 内容隔离：摘要无路径或原参数；不进入模型输入、记忆、持久记录或新增日志。

## 施工包 1：Main 结算与停止

- [ ] 在 src/main/platform/permission/permission.test.ts 和 permission.contract.test.ts 加入两端同时提交、过期、重复、只读或无运行归属用例；先确认新增断言确因缺少新结算动作失败。
- [ ] 在 src/shared/permission-approval.ts 设计独立的类型化动作和回执：成功仅返回固定标签与可选有界计数；失败区分失效、状态未确认和不符合资格。不得让现有布尔字段接收对象或字符串。
- [ ] 在 src/main/platform/permission/permission.ts 增加单一终态结算，源窗口、会话、运行、工具调用必须与 pending 请求匹配。在线性化点以内锁住原运行后续调度再拒绝；若无法确保两步结合则保持不可用。Main 持有边界，Renderer 不得自行停止另一轮运行。
- [ ] 在 src/main/agent/runtime/firefly-agent-approval.test.ts 和 src/main/agent/loop/tool-round-approval-origin.test.ts 锁定同轮第二动作与后续模型轮均零次，新发起需新授权；允许、普通拒绝之前的运行路径保持不变。运行变更必须保持已有工具结果配对及取消所有权。
- [ ] 运行以上定向文件与 src/main/layering.test.ts；必须无失败。

## 施工包 2：双入口与摘要生命周期

- [ ] 在 src/main/features/chat/approval-review.acceptance.test.ts 及 src/main/platform/toast/approval-review.test.ts 先加双端赢家与无摘要场景；在 ComposerSlot.interaction.test.ts、ChatPage.regression.test.ts、src/renderer/toast/toast.test.ts 加键盘、重复点击及通信中断断言。确认新用例先失败。
- [ ] 在 src/preload/window-shell.ts、聊天审批卡、ChatPage 和提醒窗添加与普通同意/拒绝并列的独立动作。仅可信回执后显示“已拒绝，未开始的操作已停止”；摘要没有执行按钮且不会延续刷新或会话切换。
- [ ] 在包含敏感占位符的测试里断言摘要、节点属性与新增日志没有原参数。另一端只移除已结算待审批卡，不跨窗口显示摘要。
- [ ] 运行定向测试、Main/Renderer 类型检查、构建、存储边界、差异检查。Windows 隔离 Electron 验证聊天卡和提醒窗、双端竞争、切会话和重启；使用假模型和临时工作区，核对原动作与后续动作均未执行。
- [ ] 开 PR 前跑整仓并在进度文档或评审评论记真实命令、实机步骤和未测项，不自行推送或合并。

**回退：** 单独撤销审批新动作的实现；不添加存储格式、长效授权或历史迁移。

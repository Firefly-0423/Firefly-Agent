# L5 功能入口（`src/main/features`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：把能力接到用户面前：聊天窗口桥接、会话存储与会话 IPC、外部渠道、定时任务、主动聊天、插件、诊断入口。
- **不负责**：装配（属于 `app`）。

## 引用规则

- 可以引用：本层内部，以及 `base`、`platform`、`model`、`tooling`、`conversation`、`knowledge`、`memory`、`agent`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 模块

| 目录 | 职责 |
|---|---|
| `channels/` | 外部聊天渠道（QQ / 飞书等）的适配器、准入与策略。外部消息的模式和工具范围改动先开 Issue。 |
| `chat/` | 聊天窗口与运行之间的桥接（AG-UI 事件）。事件顺序的改动先开 Issue。 |
| `diagnostics/` | 诊断与仿真入口，不随安装包运行。 |
| `memory/` | 记忆管理界面的 IPC。 |
| `music/` | 音乐工具的登记与冒烟入口。 |
| `plugins/` | 插件宿主（host）与插件面板（panel）。清单字段、能力、生命周期和隔离边界的改动先开 Issue。 |
| `proactive/` | 主动聊天。 |
| `scheduler/` | 定时任务的存储、引擎与 IPC。 |
| `sessions/` | 会话存储、待发队列、会话与窗口相关 IPC。 |
| `settings/` | 设置窗口的 IPC 与通用设置生效流程。 |

## 验证

- 最近的测试：`pnpm test src/main/features`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件
- P1-3B [闲置会话整理](../../../docs/superpowers/plans/p1-3b-idle-compaction.md) · [施工进度](../../../docs/superpowers/plans/p1-3b-idle-compaction-progress.md)

- [桌面审批拒绝与摘要（#225）](../../../docs/superpowers/plans/desktop-approval-preview.md)

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。
- Work / Code 末轮编辑重发：[施工计划](../../../docs/superpowers/plans/work-code-last-turn-edit.md)。
- 1.2.0 插件市场（#147）：[施工计划](../../../docs/superpowers/plans/plugin-marketplace-v2.md)。
- AG-UI 附件授权衔接修复：[施工计划](../../../docs/superpowers/plans/run-lifecycle-fix.md)、[验证报告](../../../docs/superpowers/plans/run-lifecycle-fix-progress.md)。
- 运行中插入的提交与恢复（#96）：[施工计划](../../../docs/superpowers/plans/queue-insert-commit.md)、[验证报告](../../../docs/superpowers/plans/queue-insert-commit-progress.md)。
- 运行中插入的模型说明（#96 后续 PR 2）：[施工计划](../../../docs/superpowers/plans/queue-insert-framing.md)、[验证报告](../../../docs/superpowers/plans/queue-insert-framing-progress.md)。

- 插件仅保留本地导入和已安装管理：[施工计划](../../../docs/superpowers/plans/local-extension-intake.md)。

- P2-1 Code 只读独立审查：[施工计划](../../../docs/superpowers/plans/p2-1-code-review-confirmation.md)。

- P2-1 多工作树宿主只读预检：[施工计划](../../../docs/superpowers/plans/p2-1-mainline-contract-plan-effort.md#coder-多工作树宿主只读预检不切写入)。
- P2-1 双 Code 任务试点：[施工计划](../../../docs/superpowers/plans/p2-1-code-write-pilot.md)。
- 检查器 A/B：[终端独立施工](../../../docs/superpowers/plans/ui-user-terminal.md)、[侧聊独立施工](../../../docs/superpowers/plans/2026-12-26-side-chat-v1.md)。
- FireflyHarness H1：[施工计划](../../../docs/superpowers/plans/harness-h1-prompt-owner.md) · [进度](../../../docs/superpowers/plans/harness-h1-prompt-owner-progress.md)。
- FireflyHarness H1-3A：[公开推理状态隔离施工计划](../../../docs/superpowers/plans/harness-h1-public-reasoning.md)。

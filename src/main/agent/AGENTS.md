# L4 智能体运行（`src/main/agent`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：一次运行的全过程：组装提示词与上下文、调用模型、调度并执行工具、伙伴委派、MCP、后台模型任务。
- **不负责**：窗口、渠道、定时触发、会话列表。这些属于 `features`。

## 引用规则

- 可以引用：本层内部，以及 `base`、`platform`、`model`、`tooling`、`conversation`、`knowledge`、`memory`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 层内顺序

`src/main/layers.json` 规定了本层子模块的顺序（低 → 高）：`services` / `tasks` / `sandbox` / `mcp` → `review` / `tools` → `loop` → `memory-runtime` / `runtime`。低的模块不能引用高的模块，同一组内可以互相引用；由 `src/main/layering.test.ts` 检查。

## 伙伴身份

普通委派的真实角色、权限上限和两个独立入口见[伙伴身份与执行](../../../docs/superpowers/plans/h4-companion-identities.md)。不要用同一个执行身份配上多个显示名。

## 模块

| 目录 | 职责 |
|---|---|
| `loop/` | 运行循环（agent loop）：模型轮次、工具调度、压缩、上下文管理、执行台账、恢复、运行存档，以及会话记录的写入口和上下文物化。对上层只通过 `run-ports.ts` 里的接口（运行设置与事件、记忆运行、委派范围、伙伴执行请求）。运行终态、取消 / 超时 / 错误的区分、重试策略的改动先开 Issue。入口是 `agent-loop.ts` 的 `runAgentLoop`（原 Harness，1.2 规格第 0 部分改名）。 |
| `mcp/` | MCP 接入与管理。 |
| `memory-runtime/` | 把记忆接进一次运行：记忆运行时、各入口的接入（桌面、渠道、后台）、运行捕获、会话记录适配、模型计数。 |
| `review/` | 工作区改动审查。 |
| `runtime/` | 运行入口（`agent-runtime.ts`、`firefly-agent.ts`、`chat-loop.ts`）、运行与循环之间的适配器（`adapter/`）、受控响应、运行输入类型、伙伴会话、排队消息插入（`pending-adjustment.ts`）。 |
| `sandbox/` | 命令沙箱。 |
| `services/` | 后台模型客户端、向量索引服务等。 |
| `tasks/` | 伙伴会话注册与任务人设。 |
| `tools/` | 内置工具及其登记（`tool-registration.ts`，含早期记忆工具 `legacy-memory-tools.ts`）、命令执行策略、计划模式、校验运行器。新增工具（尤其写文件、执行命令、联网）先开 Issue。 |

## 验证

- 最近的测试：`pnpm test src/main/agent`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件
- P1-3B [闲置会话整理](../../../docs/superpowers/plans/p1-3b-idle-compaction.md) · [施工进度](../../../docs/superpowers/plans/p1-3b-idle-compaction-progress.md)

- P0-4A 保护目标与 Hooks：[规格](../../../docs/superpowers/specs/p0-4a-file-denials-and-hooks.md)、[施工计划](../../../docs/superpowers/plans/p0-4a-file-denials-and-hooks.md)、[进度](../../../docs/superpowers/plans/p0-4a-file-denials-and-hooks-progress.md)。

- [桌面审批拒绝与摘要（#225）](../../../docs/superpowers/plans/desktop-approval-preview.md)

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。
- P2-1：[伙伴外观与能力路由](../../../docs/superpowers/specs/p2-1-capability-routing.md)、[施工计划](../../../docs/superpowers/plans/p2-1-capability-routing.md)、[进度](../../../docs/superpowers/plans/p2-1-capability-routing-progress.md)。
- 记忆运行准入修复：[施工计划](../../../docs/superpowers/plans/run-lifecycle-fix.md)、[验证报告](../../../docs/superpowers/plans/run-lifecycle-fix-progress.md)。
- 运行中插入的提交与恢复（#96）：[施工计划](../../../docs/superpowers/plans/queue-insert-commit.md)、[验证报告](../../../docs/superpowers/plans/queue-insert-commit-progress.md)。
- 运行中插入的模型说明（#96 后续 PR 2）：[施工计划](../../../docs/superpowers/plans/queue-insert-framing.md)、[验证报告](../../../docs/superpowers/plans/queue-insert-framing-progress.md)。
- P1-2 后续：[工件与每轮上下文实施门禁](../../../docs/superpowers/plans/2026-12-18-p1-2-artifact-context.md)。

- P1-2 PR 1B：[单写入者与冷恢复](../../../docs/superpowers/plans/p1-2-cold-owner.md)、[进度](../../../docs/superpowers/plans/p1-2-cold-owner-progress.md)。

- P1-3A 上下文预算与整理：[验证记录](../../../docs/superpowers/plans/p1-3a-context-policy-progress.md)。

- P2-1 Code 只读独立审查：[施工计划](../../../docs/superpowers/plans/p2-1-code-review-confirmation.md)。

- P2-1 编排主线：[派单、计划与 Effort](../../../docs/superpowers/plans/p2-1-mainline-contract-plan-effort.md)。

- P2-1 双 Code 任务试点：[施工计划](../../../docs/superpowers/plans/p2-1-code-write-pilot.md)。

- P2-1 三月七独立桌面上下文：[施工计划](../../../docs/superpowers/plans/p2-1-desktop-operator-window.md)。
- P3-1 A： [exact attachment version pair](../../../docs/superpowers/plans/2026-12-24-p31-exact-attachment-version-pair.md)。

- 检查器终端与侧聊 V1：[共享施工计划](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1.md) · [施工进度](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1-progress.md)。
- 检查器 A/B：[终端独立施工](../../../docs/superpowers/plans/ui-user-terminal.md)、[侧聊独立施工](../../../docs/superpowers/plans/2026-12-26-side-chat-v1.md)。
- FireflyHarness H1：[施工计划](../../../docs/superpowers/plans/harness-h1-prompt-owner.md) · [进度](../../../docs/superpowers/plans/harness-h1-prompt-owner-progress.md)。
- FireflyHarness H1： [最小环境披露施工计划](../../../docs/superpowers/plans/harness-h1-environment-minimization.md)。
- FireflyHarness H1-3A：[公开推理状态隔离施工计划](../../../docs/superpowers/plans/harness-h1-public-reasoning.md)。

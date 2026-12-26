# L1 平台服务（`src/main/platform`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：桌面平台能力和与用户交互的通道：设置、权限与审批、窗口、提醒、更新、截图、语音、浏览器、Git、音乐、贴纸。
- **不负责**：模型调用、会话内容、记忆、运行循环。这些能力不知道“一次对话”是什么。

## 引用规则

- 可以引用：本层内部，以及 `base`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 模块

| 目录 | 职责 |
|---|---|
| `browser/` | 浏览器控制与代理。 |
| `command-sandbox/` | 命令沙箱的严格通道：每次执行的策略推导（`policy.ts`，纯函数）、辅助进程线协议与结果分类（`protocol.ts`）、持久收据（`receipts.ts`）、串行客户端（`client.ts`）、Windows 离线 MXC 后端（`windows.ts` 纯逻辑：能力判定、解释器选择、路径映射；`mxc-host.ts`：产物与固定提交核对、辅助进程启动、串联执行）；目前只有测试和开发探针脚本调用，生产 shell 派发不经过这里，设计见 `docs/design/command-sandbox.md`。 |
| `git/` | Code 模式的 Git 服务与 IPC。 |
| `interaction/` | 向用户提问（`user-choice.ts`、`ask-card.ts`）、提醒事件（`toast-events.ts`）和当前聊天目标（`active-chat-target.ts`）。 |
| `lsp/` | 语言服务客户端。 |
| `music/` | 音乐服务。 |
| `permission/` | 权限档位（只读 / 请求审批 / 完全访问）与审批流程。任何放宽权限的改动先开 Issue。 |
| `protocols/` | 自定义协议处理（界面字体等）；协议的统一注册在 `app/protocols-bootstrap.ts`。 |
| `schedule/` | 定时任务的公共类型（`schedule-types.ts`），供运行层和功能层共用。 |
| `screenshot/` | 截图助手的生命周期与调用。 |
| `settings/` | 通用设置与设置门面、超时设置。模型档案在 `model/config`，设置窗口的 IPC 在 `features/settings`。 |
| `speech/` | 语音识别（asr）、音频播放（audio）和对应服务封装（mossland）。 |
| `toast/` | 提醒窗口。 |
| `updater/` | 应用更新。 |
| `windows/` | 窗口创建、状态与激活请求。 |

## 验证

- 最近的测试：`pnpm test src/main/platform`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件

- [桌面审批拒绝与摘要（#225）](../../../docs/superpowers/plans/desktop-approval-preview.md)

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。
- 命令沙箱：[施工计划](../../../docs/superpowers/plans/command-sandbox.md)、[施工进度](../../../docs/superpowers/plans/command-sandbox-progress.md)。
- 电脑操作 B 包：[施工计划](../../../docs/superpowers/plans/computer-use-driver.md)、[施工进度](../../../docs/superpowers/plans/computer-use-driver-progress.md)。
- 电脑操作 C 包：[安全与停机进度（C1）](../../../docs/superpowers/plans/computer-use-safety.md)。

- P2-1 多工作树宿主只读预检：[施工计划](../../../docs/superpowers/plans/p2-1-mainline-contract-plan-effort.md#coder-多工作树宿主只读预检不切写入)。
- P2-1 双 Code 任务试点：[施工计划](../../../docs/superpowers/plans/p2-1-code-write-pilot.md)。

- 检查器终端与侧聊 V1：[共享施工计划](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1.md) · [施工进度](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1-progress.md)。
- 检查器 A/B：[终端独立施工](../../../docs/superpowers/plans/ui-user-terminal.md)、[侧聊独立施工](../../../docs/superpowers/plans/2026-12-26-side-chat-v1.md)。

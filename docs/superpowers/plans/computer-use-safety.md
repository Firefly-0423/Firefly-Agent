# 电脑操作 C 包施工计划与进度（C1）

署名：hotaru
状态：C1 完成，输入保持禁用；C2 待接续
分支：`feat/computer-use-safety`

## C1 已完成内容

1. **租约与派发安全门（`src/main/platform/computer-use/lease-gate.ts`）**
   - 每个 Windows 会话只允许一个活跃租约，绑定可信来源（`work` / `code`）、`conversationId`、`runId`、目标窗口身份（`hwnd`、`pid`、`processStartTime`、`windowsSessionId`）、授权代次与有效期。
   - 严格按 §4.1 顺序派发：`校验运行和租约 → 核实窗口与快照 → 检查审批覆盖 → 投递前复核 → 消费单次派发许可`。
   - 在安全门内部直接拒绝 §5.2 禁止来源（`scheduler`、`plugin-background`、`channels`、`chat`、`partner-subrun`），均断言 `dispatchCount === 0`。
   - 支持运行取消、所有者窗口消失、锁屏/会话切换、驱动异常、应用退出、设置收紧、过期与急停撤权；在途撤销时丢弃迟到结果。
   - C1 结束时 `inputEnabled` 默认保持 `false`。

2. **统一急停路径（`src/main/platform/computer-use/emergency-stop.ts`）**
   - `globalShortcut`（默认 `Alt+Shift+X`）与状态横幅「停止」共用同一 Main 路径：同步关闭安全门（推进代次并结束租约）→ 取消在途请求 → 通过 `emergencyStop()` 回收驱动进程树。
   - 快捷键注册失败或状态横幅未存活时，`isInputAvailable()` 返回 `false`，无法授予输入权限。
   - 已接入 `shutdown` 协调器（`stopActiveWork` 阶段）与 `powerMonitor`（`lock-screen` / `suspend`）。

3. **Windows Job Object 进程树监督（`native/src/bin/firefly-cua-supervisor.rs`、`src/main/platform/computer-use/job-supervisor.ts`）**
   - 在不修改 `native/Cargo.toml` 依赖和特性的前提下，新增 `firefly-cua-supervisor` 二进制，通过 `kernel32` FFI（`CreateJobObjectW`、`SetInformationJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、`AssignProcessToJobObject`、`TerminateJobObject`）监督 Cua 驱动及其后代进程。
   - `SessionDriver` / `CuaBackend` 在受监督时于退出确认后报告 `processTreeReaped: true`。
   - 实测临时目录中的卡死子进程/孙进程回收：`keyPress -> revoke` 约 0.03ms，`revoke -> processExit` 约 2010ms（含 MCP stdio 传输层等待 EOF 后强杀的时间）。

4. **常驻急停状态横幅（`src/main/platform/computer-use/stop-banner.ts`、`src/main/platform/windows/create-computer-use-banner-window.ts`、`src/renderer/computer-use-banner/`）**
   - 屏幕边缘常驻置顶小横幅（`showInactive()` + `focusable: false`），在 Firefly 失焦时仍可见，支持浅色与深色主题 token。
   - 支持六种状态：`观察中`、`等待审批`、`正在操作`、`已暂停`、`结果未知`、`已停止`。
   - 点击「停止」先进入 Main 撤权路径，仅在驱动确认不再派发后才显示「已停止」并自动收起。

5. **组合根装配（`src/main/app/default-dependencies.ts`、`src/main/platform/settings/`）**
   - 新增默认关闭的 `computerUseEnabled` 总开关；按组合根路径装配 `createCuaComputerUseDriver({ resourcesDirectory: process.resourcesPath, manifestPath })`，保持输入禁用。

## C2 待办清单

- 实现 UIA 硬底线检测（密码框、验证码、UAC 安全桌面/完整性级别、支付界面）并在观察出口与投递入口拦截。
- 实现目标窗口原生接管监听（仅目标窗口内的点击、按键、拖动、切前台等触发暂停；监听失效或来源不明按接管处理）。
- 在干净 Windows 交互桌面上完成真实安装包与固定驱动全链路验收后，再评估开放输入能力。

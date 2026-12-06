# 电脑操作 C 包施工计划与进度（C1）

署名：hotaru
状态：C1、C2a（审批授权、自恢复停止、租约期快捷键、监督器打包）、C2b（四条硬底线与目标窗口接管监听）完成；输入保持禁用，待接入电脑操作工具（C3）后真机回归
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

## C2b 已完成内容（hotaru）

1. **密码框硬底线（`src/main/platform/computer-use/password-floor.ts`）**
   - 在观察出口与投递入口检查 UI Automation `IsPassword` 及焦点控件属性，剥离控件值、`elementRef` 与敏感名称，拒绝键入、粘贴、按键、点击及自绘未知控件；审批后普通字段转为密码框时在投递前复核拦截。
2. **UAC / 安全桌面 / 提权目标硬底线（`src/main/platform/computer-use/elevation-floor.ts`）**
   - 检查交互桌面是否为当前用户 `Default` 桌面、是否存在提权提示，以及目标进程完整性级别是否高于驱动；任一不满足即拒绝观察与投递并立即撤销租约，使旧租约和快照永久失效。
3. **验证码与支付硬底线（`src/main/platform/computer-use/sensitive-flow-floor.ts`）**
   - 仅限首版白名单已核验应用（记事本、计算器、资源管理器），不依据窗口标题或模型输出推断；无法可靠分类的控件、弹窗与未知自绘区域一律拦截并交还用户。
4. **目标窗口原生接管监听（`native/src/bin/firefly-cua-takeover.rs`、`src/main/platform/computer-use/takeover-listener.ts`）**
   - 在不修改 `native/Cargo.toml` 依赖与特性的前提下，通过 `user32` / `kernel32` FFI 监听目标窗口的点击、滚轮、聚焦按键、切前台、移动、最小化与关闭；鼠标经过目标窗口、其他窗口操作及驱动自身事件不触发暂停；落点不明、来源不明或监听异常均按接管处理，立即撤权并作废快照，恢复前须重新观察。

## C2 审查记录与 C3 接入待办（hotaru）

C2 审查时补的两处：
- 授权弹窗的「能做什么、怎么停」由界面固定写出，只有目标应用名取自请求；模型写进工具参数的说明文字不会出现在弹窗里。
- 首版白名单里的未打包应用只认 Windows 目录本身的可执行文件；同名文件放在用户目录或别的盘不算。

目前仍是可单独测试的模块，还没有电脑操作工具调用它们。C3 接入时要做到：
- 工具的权限检查走 `ensureComputerUseConversationGrant`，同一对话已有授权就不再弹窗；`tool-dispatcher` / `tool-runtime` 对 `computer_use` 的「总要审批」不能变成每一步都问一次，也不能和授权弹窗重复问。
- 四条硬底线的结果接到派发门的 `hardFloorBlocked` 与 `recheckBeforeDelivery`；提权类底线（UAC / 安全桌面）命中时调用撤权接口。
- `VerifiedAppIdentity` 由 Main 从进程路径和包身份取得，不接受调用方或模型给的值。
- 授权目前按对话记录、不区分目标应用；弹窗里写的是第一次的应用名。C3 要决定同一对话换应用时是否再问一次。
- 在干净 Windows 交互桌面上完成安装包与固定驱动的全链路验收（含真实急停与进程树回收）后，再评估开放输入。

## 审查修正与 C2 待办（hotaru）

已修正：
- 监督器先把自己放进 Job Object 再启动驱动，驱动派生的所有进程从出生起就在作业内，不再有「先启动、后加入」的空档。
- 派发门只接受自己签发过的许可；调用方用可读的代次自行拼出的许可会被拒绝。
- 「急停快捷键已注册、停止横幅存活、驱动处于进程树监督下」作为输入前置条件接入派发门，任一不满足即 `input-disabled`。
- 关闭总开关走 `settings-tightened`，不再记为应用退出。

交给 C2（C2a 已完成项）：
- **审批来源**（已完成）：已移除调用方传入的 `ApprovalCoverage`，改为由主进程审批流程（`src/main/platform/computer-use/grant-flow.ts`）通过现有审批卡片向用户询问（含目标应用、可做操作、急停方式），用户同意后写入 `ComputerUseLeaseGate` 的当前对话 24 小时授权；换对话、急停、关闭总开关或重启应用后需重新询问，模型参数、`allow_all` / `full`、定时/插件/渠道/Chat/伙伴均无法授予或跳过。
- **自恢复停止与耗时缩短**（已完成）：撤权后 `SessionDriver.emergencyStop()` 立即终止监督器进程（不再等待约 2 秒的 MCP stdio EOF），实测 `revoke -> processExit` 由约 2010ms 缩短至数毫秒；若未确认退出，主进程持续轮询并尝试终止进程树，确认退出后横幅从「已撤权 · 未确认退出」切为「已停止」并自动收起，超过 10 秒仍未退出则提示具体进程名与手动结束指引。
- **快捷键占用**（已完成）：急停全局快捷键改为仅在活跃租约期间注册、租约结束或撤权时注销，并验证 Electron `globalShortcut` 消费语义（不向下传递）。
- **打包**（已完成）：`firefly-cua-supervisor.exe` 已通过 `scripts/build/cua-supervisor.mjs`、`scripts/verify/cua-supervisor.mjs` 与 `electron-builder.yml`（`extraResources` → `bin/firefly-cua-supervisor.exe`）接入 Windows 打包与产物校验，同时保留无监督器时输入不可用的前置条件。

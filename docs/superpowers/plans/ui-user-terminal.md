# 用户终端与后台任务施工计划

日期：2026-12-26
状态：施工中
规格：经负责人批准的独立 A 线终端计划；基线 `30588ed612af11741839f87bf06a60fdc357af27` / `a97d9255a590c2d47edc428bc2a07636816fe8b9`（dev 1ecd26d5 + UI fb411890）。本次先验收宿主契约与 owner，不代表 native/实机/组合已验收。

**目标：** 保留新 UI 原有右侧终端画布和后台任务布局，接入用户亲自打开的真实交互式 PowerShell；后台任务只展示真实可信归属的 Agent job 状态及停止。
**架构：** renderer 小型 `window.workspaceTerminal` → preload 封闭 DTO → 主进程会话边界 → L1 终端 owner → 固定可信 Windows ConPTY 辅助程序。终端只供用户操作、区别于模型 run_shell；C 线串行接入现有主窗口/工作区授权/权限代次/前景会话/CUA 互斥及共享注册。
**不改的东西：** P0-2、既有 shell 权限与审批、Chat/Work/Code 权限语义、插件、P2-5 原 CUA 行为、6 个冻结文件、P3-1 20ms 及性能 STOP、UI 分栏和主题语义。未批准第三方依赖不得新增或安装；未批准不启实机、不跑真实模型、不推送、不发布。

## 全局约束
- 仅 Windows 受支持环境、Work/Code、full 权限、当前真实 host 工作区绑定、可信所属 mainFrame 文档、显式用户启动后 native modal 确认（默认取消）；初始 cwd 是已授权目录，不宣称终端是 OS 沙箱，不提升系统账号权限。DTO 不接受 cwd、env、command、shell、bindingId 或权限声明。
- 任何权限、会话、工作区绑定、账号、模式、前景或文档代次失效，立即同步切断输出与输入、永久退役该 PTY；native 终止实际 job tree 可能异步，清理未知不得伪称 settled。仍可通过原可信 renderer 仅确认显示清除（不是授权）；真实旧文档消失等价清屏。权限恢复不复活。
- Main 所有手动终端与任何 CUA 待审批、活跃、未收尾动作严格互斥。终端从批准 modal 前取得排他槽；只有确认实际 process/helper 退出且旧屏幕缓冲清除（或未披露正文/真实文档已消失）才释放。不能证明同步挂点或真正树回收则 STOP，不用轮询/renderer 按钮代替安全边界。
- 帧/事件小 DTO：open/write/resize/read/close/changed/listJobs/stopJob，Main 生成 opaque ID。通知只发状态/cursor/清屏握手，不推送原文。1 active PTY、单 write/chunk 16 KiB、read 64 KiB、ring 1 MiB、输入队列 64 KiB、cols 2–300/rows 2–200。无跨 pane/session/profile、持久化终端文字或模型/插件调用路径。只保证该新通道不是 Agent 权限旁路，不声称同 OS 账号任意代码的 OS 级隔离。后台 job 独立元数据，不提供命令、日志正文、路径或任意 ID 停止。
- 用户最新 UI `TerminalWorkspacePanel.tsx` 的 header/canvas/sidebar/CSS 保留；去掉自动 create/cwd、伪 PS prompt、历史 tasks 假实时状态。分屏/切 tab 只是隐藏，不把 hidden 或 activeTabId 当关闭/授权；真正 close/revoke/离开会话触发实际回收和清屏。

## 文件清单
### 新建
- `docs/superpowers/plans/ui-user-terminal-progress.md`
- `src/shared/user-terminal-types.ts` / tests，`src/preload/user-terminal.ts` / tests，`src/main/platform/user-terminal/` 的 owner、transport、buffer / tests，`src/main/features/sessions/user-terminal-ipc.ts` / tests，受信任 native helper 与真实 job receipt 专属文件。
### 修改
- A 独占 `src/renderer/react/features/chat/components/TerminalWorkspacePanel.tsx` / CSS 与专属 tests，真实 run_shell 后台元数据入口仅经既有权限成功后窄接缝（如涉及冻结或 P0-2，停止此项）。
- C 独占 `src/shared/ipc-channels.ts`、preload/index/global.d.ts、default-dependencies、ChatPage/Inspector、i18n、owner signal/CUA/文档索引和构建/包注册的串行胶水；不改六冻 browser-request-policy.ts / browser-startup-config.ts / electron-browser-guest.ts / permission-policy.ts / permission.ts / bootstrap.ts。不得重复注册或层级例外。

## 施工包 A
### A1：DTO、Owner、Mock transport（本轮）
- [ ] 新增封闭 DTO/parser：非法类型、未声明字段、非法 base64/长度、无效光标/尺寸必须拒绝。先 RED 再 GREEN：`node node_modules/vitest/vitest.mjs run src/shared/user-terminal-types.test.ts`。
- [ ] `terminal-owner.test.ts` 先 RED：不可信/错 owner/错 scope、未确认、并发 open、modal/prepare/start 待决时撤销、输出与输入的前后重验、同 ID 复用拒绝、clear ack/文档失效与 native 清理双条件释放、未证实/throw/timing 真实退出不得标 settled。再 GREEN：owner 注入 `captureAccess/current/signal/documentGone/tryAcquireExclusive/confirmUser/emitChanged/transport`；精确读取和退出，不持久化。验证 `node node_modules/vitest/vitest.mjs run src/main/platform/user-terminal/terminal-owner.test.ts`。
- [ ] buffer/cursor：启动输出无丢序、<=1MiB 的确定性丢头、读分页、过错/失效清空；backpressure/通知合并，在 owner 定向测试验。
- [ ] C 实际权限、工作区、CUA guard 装配与同步撤销 tests；A 不擅自改共享文件；如无可靠证明不开放真实终端。

### A2：Windows native transport（随后、协调实际 fixture）
- [ ] 官方 Windows ConPTY RPC 和私有匿名管道，不执行 PATH；固定 SystemDirectory PowerShell，NoProfile/NoLogo、host 最小环境，不传凭据。独立 Rust feature/binary/构建校验，现有 windows crate，不扰旧 command-host。
- [ ] helper prepare 不启动 PowerShell，只有 host 重验后的 commit；原子 Job Object 归属（PROC_THREAD_ATTRIBUTE_JOB_LIST 或可证等价）、KILL_ON_JOB_CLOSE、无 breakaway/额外句柄；close drain/workers、Main EOF/helper crash/root exit/取消/输出压力下实际成员数0、退出与资源收尾 proof。未证实保持 unsettled/锁死，不能 taskkill 裸PID替代；官方参考：Microsoft creating-a-pseudoconsole-session / job-objects / ClosePseudoConsole。先 RED 合成 fixture，真实 Windows 验证另与主线协调。
#### A2 私有 wire 与原生收尾证据
- 先完成纯 TypeScript 协议与注入 transport 的 TDD（无 spawn）：1 字节 tag + 4 字节 LE 长度，按 tag 限额、拒绝未知/截断。独立控制 stdin 与数据 fd3；Main 先 PREPARE（真实 root + viewport），重验后唯一 COMMIT；输入单帧 16 KiB、未确认最多 64 KiB/128 帧，对严格有序 seq+bytes ACK ；resize 同时最多一项。撤权切断新输入、先丢弃未送数据，再发 STOP 并关闭控制通道。已被 OS 接收的用户输入及外部副作用不作撤回承诺。
- REAPED 只由可信 helper 发定长8字节二进制凭据：版本、flags、exitCode-present、reserved、exitCode:u32LE。必须有外层归属、内层 Job active=0、根确知未创建/已实际退出、保留成员进程句柄已退出、ConPTY 已关闭、输入终止和输出已排水。Main 还必须看到 clean helper process close（正常退出、stdout drained）及无帧残片，始能返回 settled；异常、取消过程中未确认、假回执、超时全为未知，禁止用裸PID或重试代替。
- Windows 实施候选：受信任 helper 自身先加入 unnamed outer KillOnClose Job，验证所属，默认继承并禁止 breakaway，若既有 Job/嵌套不支持直接失败；inner shell job 创建时 JOB_LIST + CREATE_SUSPENDED，只有 IsProcessInJob 同时证 outer/inner 后才 ResumeThread。正常 close 保留 helper 控制内层，用 TerminateJobObject + inner ActiveProcesses=0 + root/已观察成员实际 process handles signal，独立 input/output worker 持续 drain ConPTY，最后 close 并发出回执；outer 防 helper/Main 崩溃的已归属成员泄漏，未知启动阶段或无回执不宣布 settled。不可保证与 Job 无归属的外部 broker 或同账号任意程序。官方参考：[ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session)、[Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects)、[UpdateProcThreadAttribute](https://learn.microsoft.com/en-us/windows/desktop/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)、[Node stdio](https://nodejs.org/api/child_process.html#optionsstdio)。Windows fd3 具体可用性以及 handle 所有权（CRT fd 与 DuplicateHandle）须真实实机证明；不支持时拒绝，不回退单通道或普通 pipe fake PTY。
- 纯 Rust wire 用标准库测试互操作、控制状态和 proof 门（直接 rustc --test、仅测试可执行，不 Cargo、不 Windows API）；实际 helper 编译/运行、受信任 artifact hash/包发布/普通用户实机另行门禁。
### A3：Agent 后台任务独立元数据
- [ ] 原 `shell-job-manager` 现只有 executionScope root/runRef 不能证明会话/绑定；只在可信 direct desktop `run_shell` 实际权限通过、job 成功创建处由 host 记录 metadata-only origin；C 核对真实 AGUI session/epoch/binding，排除 legacy/scheduler/plugin/delegate。列表和 stop 逐次实查，opaque token、不送模型、不篡改旧执行授权；没 proof 显示 unavailable，不冒充。
### A4：renderer/preload IPC 与组合
- [ ] 可信 mainFrame 窗口、schema、拒绝任意 channel。UI 显式 start、真实 PTY 状态与输入、read cursor、bounded old output loss；授权撤销立即清空；清屏握手不能授予权限。现有依赖无 xterm，先单列官方小依赖/许可/lock/兼容方案待批准，不新增未经授权包，不用伪终端替代。
- [ ] 真实后台任务状态与停止；保留布局/主题；A+B+共同胶水组合验收。
**验收：** 不依赖 mock 作为实际进程/权限证据；exact HEAD/tree 的真实 Windows native+dev 版实机、原三模式安全功能和所有 TDD 定向、layering.test.ts零例外、六冻结哈希、typecheck/build/全量 Windows CI（单 runner 顺序）均报告实测证据；未完成/未实测明确单列。
**回退：** 按施工 doc、DTO/owner、native、jobs、panel 颗粒 commit 可单独回退，无新增持久用户数据。共享注册串行与 C 一起回退，禁止破坏既有工具或迁移。

## 验收清单
- [ ] 拒绝非 full/非当前 workspace/错误 renderer/旧绑定/重放及所有临界撤权；互斥含 pending/active/unreaped 和已披露屏幕；输出无注入/日志/跨 pane。
- [ ] Windows 非管理员实机真实 PS 交互（Read-Host、Unicode/ANSI、Ctrl+C/resize），嵌套子进程、Main/helper崩溃、进程压力/退出可验证，支持环境与包 helper 路径确认。
- [ ] 真实 Agent job 列表和 stop 测试/用户手动验收。
- [ ] 完整组合实测无支付模型调用，所有冻结及原工作流门禁无变化。验收全完成后负责人另决定推送/PR。

## 待负责人决定
xterm 官方必要依赖及其版本/许可证/锁；实际 GUI/原生进程/真实安装验收窗口均需协调，不自行安装、不改现有用户正在操作的程序。


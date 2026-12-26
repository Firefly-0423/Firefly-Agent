# 右侧检查器后端 V1 共享契约

状态：施工中（仅本地，未验收）

基线：真实 dev `1ecd26d5ff805e1825687fad7f0406706d898d98`，合并用户已提交 UI `fb4118901e0f17ca617236763876bf892bdd0a6d` 后得到 `30588ed612af11741839f87bf06a60fdc357af27` / tree `a97d9255a590c2d47edc428bc2a07636816fe8b9`。两父顺序为 dev、UI；无未提交 UI 修改参与。保留用户现有终端/侧聊样式、卡片/标签（ID 和 kind 分别为 `terminal`、`sidechat`）、分屏布局和主题，不在主对话/权限面板新增无关入口。

## 安全边界

- 终端是用户手动操作的本地 PowerShell PTY，不是模型、Agent、插件命令执行入口，也不是 OS 沙箱。仅 Windows、真实 Work/Code 当前会话、全权模式、宿主存在有效且隔离的当前工作区绑定；显式启动之前不创建进程。默认取消的宿主确认框说明当前系统帐号的实际权限、工作区仅为启动目录。拒绝、不确定或撤权立即停止；不从 renderer 的 cwd/环境/ID 推导权限或提升系统权限。
- 手动终端、CUA 持有进程内同一宿主排他插槽。提交准备开始（即 native modal 之前、CUA 首个 async authorize 之前）抢占插槽；拒绝、失败、取消、异常、正常结束、真实 doc 销毁均需处理。终端只有实际进程树回收且原画面清空/原 doc 已消失才能释放；清屏 ACK 不证明权限或 OS 回收。CUA 未回收绝不启动终端，反向同理。不得开绕路 API。
- 后台 Agent job 独立，读取和停止仅当当前 host 已证明 session/workspace/binding/account 同真实 creation receipt 的归属；用户在只读、逐次确认、全权三档均可查/停止当前自己已存在的 job（取消是收紧，不是执行或提权），降档后持同有效 binding 的新捕获可停止旧合法 job。撤权、换会话、错账户/新 binding 不可查新列表。展示最少 metadata，不给原始命令、日志正文、路径、环境或 raw PID；无证据则不可用，不伪造 live 状态。手动 PTY 仍仅 full，不改变原 Agent stop。
- 侧边聊天 V1 是独立临时 F0 Chat；只允许自然语言 user/assistant 文本，零工具、零附件、零 workspace、无副作用；复用现有 AGUI/Agent 循环，不另造模型调用、SQLite、记忆或持久主对话。不读写主会话 transcript/F1/F2、项目经验、世界书、计划、TTS、Proactive、文件或插件；禁由 renderer history 作为对话真实来源。Main 唯一签发 run、turn、scope、sequence；对同 intent 只执行一次，取消精确匹配，失败无隐式重送。主会话/Mode/账号/窗口生命周期必须隔离并通报 host；不允许通过 generic CHATS/AGUI 猜测内层 session ID 或转去通用任务入口。
- React hidden/split/切检查器标签保留同 scope 实例，不能当成安全 cleanup。切主会话/Mode/关闭 tab 立即停止对应 owner；render 同步不展示旧 parent panel 或在新 parent 自动创建。所有 IPC 只接受预期主聊天窗口 MainFrame，完全验证 DTO；scope 绑定 Main page/account/profile/session/mode/workspace grant 与真实代次；权限不依赖 render state。窗口 navigate/destroy、注册释放、shutdown 兜底。已失效的数据及晚事件永不复活。
- 维护现有 #258/#259 安全与非性能证据，六冻结文件/P0-2/严格附件预算、全套分层/进程边界完全不动；不添加依赖、不更改原有 CI 门槛、不发真实模型付费请求，初期不做全量实机或发布。

## 共享 wire 注册（C 唯一写入）

| API | IPC 常量组 | 请求/通知 |
| --- | --- | --- |
| `window.workspaceTerminal` | `USER_TERMINAL_*` | `open/write/resize/read/close/listJobs/stopJob`；`changed` 仅发唤醒元数据 |
| `window.sideChat` | `SIDE_CHAT_*` | `open/send/status/cancel/close`；`event` 为受限文本状态 |

A 专属终端 DTO 形状：`TerminalReply<T>` 判别的 ok/value 或 safe code。`open({sessionId,cols,rows})` → host `terminalId,phase,settled,lastSeq,exitCode`（不返 cwd、env、PID）。`write({terminalId,dataBase64})` 16 KiB 上限，`resize({terminalId,cols,rows})`，`read({terminalId,afterSeq})` 返回至多64 KiB、有界1 MiB ring、seq 单调、lostBeforeSeq/hasMore；先订阅后open/read(0)，changed 不含正文。close 允许 host clearToken 同文档确认，先撤销再回收；未回收不报已结束。listJobs/stopJob 只使用 host scope sessionId 与 opaque jobToken。A 定义 shared 专属 DTO 类型、Main owner/PTY/job 元数据及现有 panel；C 配置 native confirmation、排他 owner、session/permission generation/document revoke 注入和桥接。

B 专属 side DTO 形状：`open(parentSessionId)` → opaque sideId/generation/host snapshot；`send({sideId,generation,intentId,text})` → host runId+assistantTurnId；`status({sideId,generation})` → canonical bounded user/assistant snapshot/seq/phase/safeCode；`cancel({sideId,generation,intentId,runId?})` pre-ACK 按 original intent，ACK 后必须匹配 runId；`close({sideId,generation})` revoke/abort/settle；`event` 只允许 sideId/generation/intentId/runId/assistantTurnId/seq/type/白名单文本字段，不能 raw AGUI trace/tool/reasoning。订阅先于open/send，旧 scope 与乱序/gap 用 canonical status 回补，不重送。B 定义 DTO、host owner/真实 AGUI 接入及现有 panel；C 配置生命周期与桥接。

共同代码只定义明确 DTO 入口；专属接口完成前不在 preload/App 装配假实现，不开放裸 invoke/cwd/history。A/B 不同时改 registry/preload/index/global.d.ts/组装根/ChatPage/检查器/i18n/共用文档索引；C 在各专属本地提交完成并独立复核后串行合成，再注册公开入口。

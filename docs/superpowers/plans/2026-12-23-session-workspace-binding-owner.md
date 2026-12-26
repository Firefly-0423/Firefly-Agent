# 会话工作区唯一授权记录 Implementation Plan
> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让已授权会话在短门上不读聊天正文也能查到真实当前绑定，换绑/撤权立即失效，旧数据只能提示重选。
**Architecture:** 既有 Main chatsStore 唯一操作拥有者，内部 scoped owner 是记录本身，不是外加 allow cache。其他层通过现有注入方向取同一宿主权威；普通消息 JSON 和 catalog 仅做投影。先证进程态，再独立证明真实持久恢复，不能从前者推后者。
**Tech Stack:** TypeScript / Node、Electron Main、Vitest、Windows 隔离 profile；不安装依赖/系统服务、不接付费模型。
**Spec:** `docs/superpowers/specs/2026-12-23-session-workspace-binding-owner.md`。

## Global Constraints
- 旧 W1 红和两份未签草稿独立封存，不物理揉进此分支。不碰旧P3-4树、P0-2/六冻、F1；不更改工具授权/guard、项目后台读写开关、显式附件、原20ms/2048工作/32KiB发送预算及检索性能止损。
- 在每一变化前先写可区分的RED、保留现已绿正反控、记录精确命令/退出/原件/HEAD/tree；本设计提交不写产品或测试。每个阶段本地独立颗粒提交，禁止推送。各层修改前读对应AGENTS，层次图不许反向依赖。
- 这是权威本身，不可从历史消息、catalog、renderer传入 bindingId、输入的路径、返回对象副本反推。不可用表示不能证明授权，不等同零结果/授权成功。现有起点 `039156ca`。

## Review Focus
1. 真实换绑 A→B→A / A→A、撤后重选和同 ID 会话重建；已发票永远不复活。2. 权威控制 vs 仅显示字段 vs 下游传入的历史快照，间接调用也要逐项核。3. 主记录写入之前/之后、catalog 或通知失败时分别对外承诺什么。4. 正常重启与“恢复旧授权快照”不是同一件事；二者都必须有正/负控。5. 大会话、损坏/缺失/不同 owner 与模式切换不得把热查变成全库扫描或默认授权。

## B0 验证基线、所有权和参考定位（禁止更改数据）
- 生产基线：`src/main/features/sessions/chats-store.ts` 的 loadCatalog/read、save/change、create/delete、get/set/clearWorkspaceBinding 与 onWorkspaceBindingChanged；`chats-ipc.ts` 的 CHATS_SET_WORKSPACE/DELETE/PICK，以及 **CHATS_OPEN_WORKSPACE 直接 listSessions().some(workspaceRoot)**；`src/main/agent/runtime/run-local-retrieval.ts` 原绑定事件观察器。
- 安全消费者至少覆盖：`agent/runtime/agent-runtime.ts`、`agent/memory-runtime/main-default-memory.ts`、`app/default-dependencies.ts`、`features/chat/{agui-bridge,work-code-turn-edit}.ts`、`features/plugins/host/plugin-v2-services.ts`、`features/sessions/{workspace-files-ipc,workspace-task-write-preflight,code-write-pilot,open-in-app}.ts`、`platform/git/git-service.ts`、`memory/context/project-names.ts`。部分需要正文做非授权工作，不宣称它们因此完全不读正文；授权路径本身另测零正文I/O。按实际 UI/API 实现核 clear，不虚称有新按钮。
- 只读盘点：逐一追 `git grep -n -E 'workspaceBinding|workspaceDisplayName|getWorkspaceBinding|setWorkspaceBinding|clearWorkspaceBinding|listSessions\(' -- src/main src/shared src/preload src/renderer scripts/verify/data-migration`，加根别名、解构、callback/DI 与备份/导入/索引重建。列实际用途“授/撤／可支配／显示”，间接根如 opts.getSession、openWorkspace、projectOf 不遗漏。以后再跑同清单对照无旧授予者。
- R0 生产恢复能力盘点：`base/storage/storage-context.ts`/单实例约束给作用域不等于不可回滚；`platform/security/host-credential-vault.ts` 是 safeStorage 封装的同机文件，不是持久最新性凭证。列当前真实写者、应用备份/恢复、外部恢复到先前授权快照的边界；仅经证实可独立持有当前记录且不随应用配置/聊天备份回滚的单一宿主存储可候选。当前未证明此类现成适配器。
- [ ] 标记“开发可完成 B1/B2／发布必需 B3”；若只能把可回滚副本作为权威、无可证的持久所有权，记录 R0 BLOCK：不写自制加密/跨账户系统存储，不承诺无感升级。拆出 B3 的基础设施决策单独审，不能用新数据库的名字代替证据。

## B1 一份真实进程态绑定，写侧先撤后授
**Files:** `src/main/features/sessions/{workspace-binding-owner.ts,chats-store.ts,chats-store.test.ts,workspace-binding-owner.test.ts}`；IPC仍走原授权入口。
**Interfaces:** 模块私有 `WorkspaceBindingOwner`。构造时注入实际宿主profile/store身份；本地会话由 create/可信初始化注入不复用的 incarnation。 `peek(sessionId): Readonly<ConversationWorkspaceBinding>|undefined` 返回冻结快照而非能力；`capture(sessionId): {binding:Readonly<ConversationWorkspaceBinding>, current:()=>boolean}|undefined` 闭包只验证此 store 确实仍持有同一 owner/会话/代次（不等于文件授权）。`beginChange(sessionId): Transition` 立即使旧记录和票不可用，`publish(t,binding): boolean` 仅认仍为最新且主体未变的宿主 transition；delete/clear/dispose不能受旧异步完成影响。消费者不得构造 transition，public API不暴露授权变更能力。绑定/目录必须通过现有产线验证。UI仍回原数据类型。
- [ ] RED：经真实 picker 后端写操作与真实 store（离线合成目录）取正票；同根 A→A，清除→重选，删除→重新创建、换 store/profile 后旧票都为 false，新票可用。改原 chat JSON 路径或 identityId、写消息/改标题不能授/撤旧权限，也不能把旧 scope 转给别的用户。
- [ ] RED：针对同一长聊天，记录真实 fs open/read；明确授权与热 peek/capture/current 操作分离，热核验0次会话正文、0次catalog全扫。对象副本、监听器失败不能充当判断。未签身份/不支持模式/跨账号都以现有入口拒绝，合法同主体成功。
- [ ] GREEN：在原 chatsStore 接唯一 owner 与宿主真实 mode/ownership 生命周期，不把所有会话 JSON 预加载为已授权。保存/互斥顺序按 spec；明确 set/clear/delete 与会话 JSON 独立失败时 UI 新状态，原生通知/身份判断不由普通消息提交触发。临时会话数据只在原临时域且无新授权。
- [ ] 验证例：`pnpm exec vitest run src/main/features/sessions/workspace-binding-owner.test.ts src/main/features/sessions/chats-store.test.ts src/main/features/sessions/chats-ipc.test.ts`，先RED后GREEN，分别留测试/实现 commit。无可靠保存时仅有进程态不得部署为正常持久体验。

## B2 统一消费者、只读投影、迁移与故障
**Files:** B0列出的实际消费者，组合根按需注入 `getWorkspaceBinding`，把授权所需的宽 `getSession` 读改为精确小接口；业务确需历史时可另读已净化的会话。store read/getSessionPage/listSessions 仅输出owner投影；catalog不再能被普通消息 save反向提升。CHATS_OPEN_WORKSPACE 若须按路径判已有授权，核实际活动绑定，而非原始catalog行；不改多会话有效的现有行为。
- [ ] RED：给两个合法工作区不同的合成标识。真实 Git/project-lessons/plugin/Agent/IPC 路径用真实宿主源+离线受控边缘：raw旧路径/旧catalog即使存在也不触发获准操作，真正选中则各自成功。包括路径打开、编辑/写入审批、异步后台消费；显示数据不得给 remote/channel 主体授桌面能力，不新增原本不存在的清除UI。
- [ ] RED：在独立 profile 迁入旧历史，不能因此绑定；提示重选→正常选择一次→同一进程内后续不重复弹；保留原记录和聊天。故障在权威写之前/之后、写正文之前/之后、索引/通知/删除失败分别列预期：绝不复活旧票，报告真实已授权/已撤或不确定，不谎报可恢复。被删除/替换会话用同路径、同时间也不能接旧记录。重复重试必须是新显式授权或等效幂等操作，而非重建。
- [ ] GREEN/验收：替换 B0 的每个真实授权调用和已声明导入出口，UI显示新投影；禁止先上线新搜索而旧 Git/Memory/插件仍授权。覆盖原按层测试和 `pnpm exec vitest run src/main/layering.test.ts`、Main tsc。检视所有 `getSession().workspaceBinding` 残留系已确认的可信净化投影或纯显示，否则STOP。独立提交原始红、切换、门禁。

## B3 可信持久恢复（不能只靠新增JSON；不可默认放行）
- [ ] 只有R0发现可复验的**唯一**可信最新记录适配器才写实现。最小接口 `WorkspaceBindingPersistence.loadCurrent(owner,sessionIncarnation): Bound|Unbound|Unknown`，`replaceCurrent(owner,expectedRevision,next): Committed|Unknown`。小记录（拟每条编码上界8KiB）：schema、profile/真实owner域、会话generation、mode、不可复用bindingId、规范化workspace/display/boundAt、live/revoked状态、当前revision；root/编码超限须明确失败，不截断。权威本体一次提交、不作两份可恢复grant；持久化前与业务副作用的时序、宕机时何状态可证明须先书面冻结。
- [ ] 受控进程A新绑定→显式正常关闭；进程B同隔离profile/同主体重开，可在当前独立记录可证时恢复绑定，但 A 的运行票、缓存、历史观察不能恢复。先撤权再还原旧聊天/旧catalog/旧授权载荷、换profile/错账号/新会话、残缺更新均不授。机器级完整回滚无保证；若可接受范围内的备份也无法区分旧物，必须拒绝自动恢复并标持久门失败。
- [ ] 真实文件故障/进程退出点至少区分“请求未被确认/授权事务已提交/显示投影未刷新”；正常恢复与撤权反照均需具体结果。若缺最新性前提则将正常重启也需重选明示，提交未放行报告，不用模拟provider+正控代签。未经批准不创建平台服务/密钥/Windows凭据，不接真实个人资料。
- [ ] B3通过后才测同料长/短会话的授权读字节、最后门工作/耗时；另跑原W1、真实源读、撤权、完整广搜/原scope、SDK依据和六冻结。与P3-4隔树组合、开发版GUI、完整全量、沿用原性能止损及发布另签。此计划既不是搜索性能结论也不是 PR 资格。

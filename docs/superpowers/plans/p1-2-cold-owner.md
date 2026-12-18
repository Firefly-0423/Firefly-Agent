# P1-2 PR 1B 施工计划

日期：2026-12-17

状态：施工中（1.2.x 同根切换准备提审，正式发布未放行）

基线：dev `c9da1b61` (#241)，继承 `e2c0425d` (#240) 的 1A 契约。[已批准规格](../specs/p1-2-cold-owner.md) · [验证记录](p1-2-cold-owner-progress.md)

**目标**：将 1.2.x 的正式启动切到受控 SQLite 排他写入，同根保留旧会话作为首次导入源。一旦初始化失败，不能改走 JSONL。
**架构**：主进程单实例锁 → 候选恢复/首次导入 → 一条长连接提交排他写 → 开放业务 → 停机关闭。恢复只接受主进程掌握的同一库谱系、已关闭的数据库副本，不增加运行中替换入口。
**不改**：不加系统级隔离、不改业务数据目录代际、不在 IPC 下发数据库或恢复路径，不改高阶 UI、工件、上下文或命令续跑。仅用临时合成数据。

## 文件与施工包

一个包只改变“谁拥有会话轨迹”这个跨层契约。若把历史读取、业务写入和回退分包启用，可能读到旧 JSONL 或产生两个写入者；因此一起交审，正式启用另设门禁。

- [x] B1 基础与会话。新增 `base/storage/cold-files.ts`、`conversation/transcript/sqlite-transcript-{owner,restore}.ts` 与 owner 测试；修改 `base/identity/data-migration.ts`、`conversation-transcript-store.ts`、`sqlite-transcript-fixture.ts`。先以真实第二连接、旧快照/残尾、回退、删除与临时会话写出拒绝/兼容测试，再接共用同卷发布、排他短事务与恢复。验证：`pnpm exec vitest run src/main/conversation/ src/main/base/identity/`。
- [x] B2 主进程与票据。新增 `app/transcript-startup.ts`，修改 `app/{application,default-dependencies}.ts` 和 application 测试；修改 `agent/loop/transcript-sink.ts`、`agent/memory-runtime/` 的 run capture、来源、调整与结算入口、`memory/sources/settings-user-source-provider.ts` 和 `memory/history/native-history-provider.ts` 及关联测试。验证锁前拒绝、恢复冻结、授权变更、写票据重放、工具对和历史读取的一致性。
- [x] B3 崩溃回归。新增 `scripts/verify/session-events/sqlite-owner-crash.mjs`；用编译后的 Main 和 Electron 子进程验证替换各阶段中断后可回到旧库。复现命令与文件边界见验证记录。
- [x] B4 索引与静态核对。同步文档索引和五层施工链接；记录默认插件、业务子进程和只读历史 helper 的边界。
- [x] B5 安装版双向门禁：旧正式版与候选分别独立安装，使用原 exe 文件名和同一有效测试根；先开旧后开新、先开新后开旧，分别验证次实例退出且无写入、首实例继续写。两份 exe 和 ASAR 的 SHA、PID 与结果见[验证记录](p1-2-cold-owner-progress.md)。这是同根切换，异根组不适用；1.3 迁根时才重启异根验证。以 [Electron second-instance 说明](https://www.electronjs.org/docs/latest/api/app#event-second-instance)为依据，不以快捷方式或假进程代替。
- [x] B6 组合根同根切换：`app/default-dependencies.ts` 在实际持有主实例锁后调用 `app/transcript-startup.ts` 唯一 SQLite 启动入口。没有配置或命令行选择器，也不因打开或导入失败退回 JSONL。先加使用真实 SQLite/JSONL 的正式组合根用例：成功追加只写库，损坏归档拒绝且不改旧文件。验证：`pnpm exec vitest run src/main/app/default-dependencies.test.ts src/main/app/application.test.ts`。
- [ ] B7 审查与最终产物放行：尚需 High 独立代码复审、CI 及来源可追溯的正式候选包。在隔离环境中从 Chat / Work / Code 实际操作新增、工具回传、回退和重启；单一路径可见完整历史，没有旧日志新增或工具重放。不得将 B5 的隔离包视作最终产物。

## 回退

未部署切换版时可撤回本包；已经切换的目录不能只回退程序、删除 SQLite 或用旧客户端打开。新版启动校验旧源是否分叉，旧版并不识别这项门禁。若切换后需排障或回退，先停写、保全同根旧档、活动库及恢复现场，再以验证过的离线备份或支持 SQLite 的修复版处理。旧 JSONL 不含切换后的新增事件，不能把它当成完整备份；本包未实现 SQLite 转回 JSONL 的用户可用工具。

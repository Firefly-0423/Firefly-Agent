# P1-2 PR 1B 施工计划

日期：2026-12-17

状态：施工中（候选实现，正式切换未放行）

基线：dev `e2c0425d` (#240)。[已批准规格](../specs/p1-2-cold-owner.md) · [验证记录](p1-2-cold-owner-progress.md)

**目标**：在同一条受控会话写入口验证 SQLite 排他接管和冷恢复。默认发布版仍走 JSONL，直到真实双开验收通过并复审。
**架构**：主进程单实例锁 → 候选恢复/首次导入 → 一条长连接提交排他写 → 开放业务 → 停机关闭。恢复只接受主进程掌握的同一库谱系、已关闭的数据库副本，不增加运行中替换入口。
**不改**：不加系统级隔离、不改业务数据目录代际、不在 IPC 下发数据库或恢复路径，不改高阶 UI、工件、上下文或命令续跑。仅用临时合成数据。

## 文件与施工包

一个包只改变“谁拥有会话轨迹”这个跨层契约。若把历史读取、业务写入和回退分包启用，可能读到旧 JSONL 或产生两个写入者；因此一起交审，正式启用另设门禁。

- [x] B1 基础与会话。新增 `base/storage/cold-files.ts`、`conversation/transcript/sqlite-transcript-{owner,restore}.ts` 与 owner 测试；修改 `base/identity/data-migration.ts`、`conversation-transcript-store.ts`、`sqlite-transcript-fixture.ts`。先以真实第二连接、旧快照/残尾、回退、删除与临时会话写出拒绝/兼容测试，再接共用同卷发布、排他短事务与恢复。验证：`pnpm exec vitest run src/main/conversation/ src/main/base/identity/`。
- [x] B2 主进程与票据。新增 `app/transcript-startup.ts`，修改 `app/{application,default-dependencies}.ts` 和 application 测试；修改 `agent/loop/transcript-sink.ts`、`agent/memory-runtime/` 的 run capture、来源、调整与结算入口、`memory/sources/settings-user-source-provider.ts` 和 `memory/history/native-history-provider.ts` 及关联测试。验证锁前拒绝、恢复冻结、授权变更、写票据重放、工具对和历史读取的一致性。
- [x] B3 崩溃回归。新增 `scripts/verify/session-events/sqlite-owner-crash.mjs`；用编译后的 Main 和 Electron 子进程验证替换各阶段中断后可回到旧库。复现命令与文件边界见验证记录。
- [x] B4 索引与静态核对。同步文档索引和五层施工链接；记录默认插件、业务子进程和只读历史 helper 的边界。
- [ ] B5 安装版门禁：同一个有效的测试 `userData`、相同 exe 文件名，分别独立保留旧版、候选二进制。先开旧后开新、先开新后开旧各测一轮：第一实例可继续写，第二实例未触发会话或迁移写；异目录旧实例占用时另测迁移拒绝。以 [Electron second-instance 说明](https://www.electronjs.org/docs/latest/api/app#event-second-instance)为依据。记录两个安装 exe 的路径和文件名、产品版本或哈希、有效测试用户目录、启动顺序、第二进程结果和两侧数据变化。不得以两个指向升级后同一程序的快捷方式、改名 exe 或命令行假进程替代。
- [ ] B6 复审与放行：满足全部门禁后才改默认来源；正式版通过 Chat / Work / Code 实跑新增、工具回传、回退和重启；单一路径可见完整历史且没有旧日志新增或工具重放。

## 回退

当前候选没有切换正式写入源，撤回本包即可。已运行候选的隔离目录在确认为可丢弃前保留旧日志、备份及现场；严禁用旧客户端继续写已经接管的目录，或直接删库切回 JSONL。正式切换后若需回退，须先停写并校验完整离线备份，不能把旧日志当成新增事件的副本。

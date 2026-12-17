# P1-2 PR 1B 施工进度

日期：2026-12-17

状态：施工中（1B 候选待复审、正式安装版双开未验）。基线 `e2c0425d` (#240)，本地分支 `feat/p12-1b-cold-owner`，见[规格](../specs/p1-2-cold-owner.md)和[施工计划](p1-2-cold-owner.md)。

## 已接通与边界

- 真实应用启动顺序是 `normal-main → prepareBeforeReady → requestSingleInstanceLock → whenReady → application.start → startPersistence → startShell`。后启动者不进持久化钩子。默认组合根传 `legacy`，候选只在受控测试中选择，不能由环境变量、命令行、Renderer 或插件切换。
- 首次迁移在私有暂存目录复用 1A 合并快照与增量、隔离残尾；导入失败不发布。重启对照旧源摘要，发现旧版后来新增或改写旧日志就停止，不合并岔路。UI 编辑/重新生成走原 `turn_rewind` 完整事件，物理审计序号连续，不执行旧工具。临时会话仍只在内存。
- 活动库使用 `session-events/active/events.sqlite`。第二条连接在第一次业务写前即被拒，关库后可取得写锁。短事务只同步执行：同连接重新读取前序编号和记录 ID，复核主进程及授权，消费当前写入票据，同步提交事件和头指针；不等待审批或模型。业务历史检索按原预算在租约内读同一库，不能把旧文件身份当作本轮证据。
- 现有正式产品无运行中恢复入口。Main 的 `stageSqliteRestore` 只接受同一谱系的离线会话库字节，校验并持久化意图后冻结新写入，不热替换。下次冷启动先校验，再把旧库连目录改名备份、发布副本、重开校验并取得写锁，最后删除意图。意图尚在时重启优先校验、恢复旧库，证据不足停止。保留旧代及异常候选以便排障。不是 P0-4 整个用户目录的恢复程序，不把合成备份工具接到用户数据。
- 同一用户权限进程仍可能直接改文件。排他只用于防并发误写，不能防篡改；新旧目录不同一律不导入，直到有跨目录所有权证据。

## 默认插件 / 子进程只读核对

- `scripts/plugin-marketplace/build.mjs` 声明五个当前打包目录，不是旧市场全量清单。插件宿主 `plugin-v2-services.ts` 将数据根加入保护范围，剥离 `openMemoryRun`、`controlledResponses`，给插件的是 `plugin-data/<id>`；`src/plugins/v2/host/index.ts` 以插件自己的工作目录和清理后的环境启动。没有把会话库连接或写票据交给插件。
- `memory/core/worker-client.ts` 给记忆 Worker 的是另一个 `memory/data/memory.sqlite`。旧轨的历史检索 helper（`desktop-memory-backend.ts`、`production-memory-backend.ts`）和可选历史存在性诊断（`native-history-presence-process.ts`）确实能收到旧历史根作为只读输入，不等于获得新库写权。SQLite 检索测试断言旧 helper 读取次数为零。旧插件全量盘点单独进行，不作为本包门槛。

## 验证（Windows，临时合成数据）

- `pnpm exec tsc -p tsconfig.{main,preload,renderer}.json --noEmit`（逐端执行）、`pnpm run check:storage-boundary`（73/42）、`pnpm run build` 通过。构建有既有大包提示。
- `node --test scripts/verify/data-migration/restore.test.mjs`：9/9 通过，仅合成离线恢复。
- Electron 43.7.0 / Node 24.21.0 / SQLite 3.53.4：备份前、备份后、发布后、重开后分别终止子进程，4/4 重启读取旧库、继续写入、再重启成立，旧日志写入 0；另复验 1A 导入与回退未提交中断 2/2。
- `pnpm exec vitest run src/main/conversation/ src/main/agent/loop/transcript-sink src/main/agent/memory-runtime/ src/main/memory/history/ src/main/app/ src/main/base/identity/ src/main/layering.test.ts src/main/features/sessions/ src/main/memory/context/held-transcript-ticket.test.ts src/main/memory/sources/settings-user-source-provider.test.ts`：定向 93 个文件，1,608 通过，0 失败，1 跳过。跳过项为 Windows 工作区编辑器创建文件符号链接缺少权限（EPERM），未为此修改系统权限。非仓库全量测试。
- 精确断言复跑：`pnpm exec vitest run src/main/conversation/transcript/sqlite-transcript-owner.test.ts src/main/memory/history/native-history-provider.test.ts src/main/app/application.test.ts src/main/layering.test.ts src/main/agent/memory-runtime/default-run-capture.test.ts`，5 文件 105/105，包含 10 项分层和 16 项 owner 测试；与上面定向结果重叠，不累加。
- 按[覆盖清单](../../engineering/test-coverage-map.md)构建历史读取 helper，E 盘合成根独立执行 `pnpm run test:memory-history-zero-write`，12/12 通过。该套件验证旧轨只读/取消，不代替新旧产品双开。

构建后在工作树根的 PowerShell 进程内复现：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$exe = (Resolve-Path node_modules/electron/dist/electron.exe).Path
foreach ($pair in @(@('owner','conversation-transcript-store'),@('transcript','sqlite-transcript-fixture'))) {
  $script = (Resolve-Path "scripts/verify/session-events/sqlite-$($pair[0])-crash.mjs").Path
  $module = (Resolve-Path "dist/main/main/conversation/transcript/$($pair[1]).js").Path
  $result = Start-Process -FilePath $exe -ArgumentList @("`"$script`"", "`"$module`"") -Wait -PassThru -WindowStyle Hidden
  if ($result.ExitCode -ne 0) { throw "SQLite crash probe failed" }
}
```

## 未验与放行条件

没有在日用机安装、卸载或替换用户程序，也没有访问真实资料。编译的 Main + Electron Node 子进程并不是正式安装版。需在可回滚的独立 Windows 环境中验证：

1. 旧正式版先开，候选后开；同目录第二实例不得开始恢复或迁移。交换顺序，旧版不能写旧日志。分别检查现役库、旧日志、待恢复意图和第二进程退出结果。
2. 如果数据目录不同，保持旧目录被占用，新版不得迁移；当前候选连旧版空闲时也不允许跨目录导入。
3. 按产品入口确认冷恢复中断回退、旧票据不可重放、事件库与 JSONL 零双写，然后再决定是否放行默认切换。1B 未过这道门，不按正式切库验收完成计。

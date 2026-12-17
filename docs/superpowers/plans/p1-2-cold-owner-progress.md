# P1-2 PR 1B 施工进度

日期：2026-12-17

状态：施工中（1.2.x 同根正式切换待独立审查与最终产物验证）。基线 `c9da1b61` (#241)；初始基线 `e2c0425d` (#240) 的已审 `d94edaf0` 补丁（复基后 `bc91552d`），切换分支 `feat/p12-1b-sqlite-cutover`，见[规格](../specs/p1-2-cold-owner.md)和[施工计划](p1-2-cold-owner.md)。

## 已接通与边界

- 真实应用启动顺序是 `normal-main → prepareBeforeReady → requestSingleInstanceLock → whenReady → application.start → startPersistence → startShell`。后启动者不进持久化钩子。已审候选原本默认保留 JSONL；同根切换分支让正式组合根直接启用 SQLite，并移除存储后端选择器。不能由环境变量、命令行、Renderer 或插件选回旧轨；同一启动入口也用于原有隔离档位，隔离档位仍使用自己的测试数据根。
- 首次迁移在私有暂存目录复用 1A 合并快照与增量、隔离残尾；导入失败不发布。重启对照旧源摘要，发现旧版后来新增或改写旧日志就停止，不合并岔路。UI 编辑/重新生成走原 `turn_rewind` 完整事件，物理审计序号连续，不执行旧工具。临时会话仍只在内存。
- 活动库使用 `session-events/active/events.sqlite`。第二条连接在第一次业务写前即被拒，关库后可取得写锁。短事务只同步执行：同连接重新读取前序编号和记录 ID，复核主进程及授权，消费当前写入票据，同步提交事件和头指针；不等待审批或模型。业务历史检索按原预算在租约内读同一库，不能把旧文件身份当作本轮证据。
- 现有正式产品无运行中恢复入口。Main 的 `stageSqliteRestore` 只接受同一谱系的离线会话库字节，校验并持久化意图后冻结新写入，不热替换。下次冷启动先校验，再把旧库连目录改名备份、发布副本、重开校验并取得写锁，最后删除意图。意图尚在时重启优先校验、恢复旧库，证据不足停止。保留旧代及异常候选以便排障。不是 P0-4 整个用户目录的恢复程序，不把合成备份工具接到用户数据。
- 删除时同笔提交活动库删除及旧源意图（文件/目录身份和 SHA-256）。清理只删除已验证的两个固定文件，逐步中断可续；不递归删除。被 Windows 文件共享锁占住只留下待办，其他会话照常可写。原档被替换、修改、出现未知文件，或完成后同名目录重现，只冻结冲突会话的写入并保留现场，不重读旧档。关闭候选后若旧版删除或移动一份尚无删除意图的旧归档，停止 SQLite 启动并保留旧/现役数据，需单独选择恢复策略，不自动复活或静默回退。跨删除代际的数据库备份不接受，避免冷恢复把已删会话还原（不是备份物理抹除，也不支持自动合并旧备份）；只有待恢复事务确认后才重试旧源清理。
- 同一用户权限进程仍可能直接改文件。排他只用于防并发误写，不能防篡改；新旧目录不同一律不导入，直到有跨目录所有权证据。

## 默认插件 / 子进程只读核对

- 初审时 `scripts/plugin-marketplace/build.mjs` 声明五个打包目录。随后合入的 #241 移除正式构建中的离线目录，仅保留外部插件的本地导入；1B 没恢复这些打包入口。插件宿主 `plugin-v2-services.ts` 将数据根加入保护范围，剥离 `openMemoryRun`、`controlledResponses`，给插件的是 `plugin-data/<id>`；`src/plugins/v2/host/index.ts` 以插件自己的工作目录和清理后的环境启动。没有把会话库连接或写票据交给插件。
- `memory/core/worker-client.ts` 给记忆 Worker 的是另一个 `memory/data/memory.sqlite`。旧轨的历史检索 helper（`desktop-memory-backend.ts`、`production-memory-backend.ts`）和可选历史存在性诊断（`native-history-presence-process.ts`）确实能收到旧历史根作为只读输入，不等于获得新库写权。SQLite 检索测试断言旧 helper 读取次数为零。旧插件全量盘点单独进行，不作为本包门槛。

## 验证（Windows，临时合成数据）

- `pnpm exec tsc -p tsconfig.{main,preload,renderer}.json --noEmit`（逐端执行）、`pnpm run check:storage-boundary`（73/42）、`pnpm run build` 通过。构建有既有大包提示。
- `node --test scripts/verify/data-migration/restore.test.mjs`：9/9 通过，仅合成离线恢复。
- Electron 43.7.0 / Node 24.21.0 / SQLite 3.53.4：备份前、备份后、发布后、重开后分别终止子进程，4/4 重启读取旧库、继续写入、再重启成立；额外在删除提交后首个文件前、释放第一个文件后、移除旧目录后终止子进程，3/3 重启不会找回已删历史，其他会话继续写、其旧日志未改变。Windows 真共享锁再验 1/1：锁住旧日志时新轨正常重启、无双写；释放后于下次冷启动清理。另复验 1A 导入与回退未提交中断 2/2。这里只验证进程中断，不声称断电或双正式安装版实测。
- `pnpm exec vitest run src/main/conversation/ src/main/agent/loop/transcript-sink src/main/agent/memory-runtime/ src/main/memory/history/ src/main/app/ src/main/base/identity/ src/main/layering.test.ts src/main/features/sessions/ src/main/memory/context/held-transcript-ticket.test.ts src/main/memory/sources/settings-user-source-provider.test.ts`：定向 93 个文件，1,618 通过，0 失败，1 跳过。跳过项为 Windows 工作区编辑器创建文件符号链接缺少权限（EPERM），未为此修改系统权限。非仓库全量测试。
- 精确断言复跑：`pnpm exec vitest run src/main/conversation/transcript/sqlite-transcript-owner.test.ts src/main/memory/history/native-history-provider.test.ts src/main/app/application.test.ts src/main/layering.test.ts src/main/agent/memory-runtime/default-run-capture.test.ts`，5 文件 115/115，包含 10 项分层和 26 项 owner 测试；与上面定向结果重叠，不累加。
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

## 安装版同根双开与正式启动切换

- 2026-12-17，隔离 Windows VM 标准账号，官方 1.2.2 与 `0e111763` 各自安装，运行原名 `Firefly_Agent.exe`；两套已安装 EXE 和 ASAR 的 SHA-256 与验收清单分别吻合。每组两个版本共享同一个有效的隔离测试 `userData`。
- A（旧先新后）：候选唤回第一实例，旧版 PID 8108 不变，候选退出 0；未建 SQLite，旧版后续消息正常落盘。
- B（新先旧后）：候选 PID 3644 不变，旧版退出 0；退出后查到 SQLite 共 5 条，其中 3 条导入，双开后新增标记 1 条。旧 JSONL 和快照文件集合及 SHA-256 不变，重开新版可读两轮会话。INFO 就绪行被安装版默认 WARN 阈值过滤；实际库与进程结果证明接管，不为这行补跑。
- 异根 C 组未运行、对本包不适用。旧版与 1.2.x 新版有效正式 `userData` / `dataRoot` 仍是同一 `%APPDATA%\Firefly-1.2.0`；测试包改用独立槽，不能证明另根被占用时拒迁。1.3 真迁根保留其独立实装验收，不纳入本包。
- 正式组合根回归使用真实临时数据库、真实旧源字节和可控的 Electron 锁替身。切换前两项按预期失败（未建库、不报告损坏），切换后与应用启动/退出套件一起 34/34。冷恢复、票据和锁竞争自动化与上面的 VM 证据分开，VM 未做恢复命令或断电测试。

- 在 #241 基线重跑：Main / Preload / Renderer typecheck、构建、存储边界与差异检查通过；正式组合根、1B owner、外部扩展接线和分层等共 39 文件，713/713 通过（分层 10/10）。前序 e2c0425d 基线上的扩展定向回归为 93 文件，1,620 通过、1 条 Windows 文件符号链接权限跳过，不和复基后的结果相加。
- 复基后用同一构建的 Electron 43.7.0 / Node 24.21.0 / SQLite 3.53.4 再验：4 个冷恢复终止点、3 个删除中断点、Windows 文件共享锁及 2 个导入/回退终止点均通过；冷备恢复脚本合成测试 9/9。两者都不是正式安装 UI 验收。

## 未验与放行条件

没有在日用机安装、卸载或替换用户程序，也没有访问真实资料。尚需独立审查和 CI，并以含正式入口的最终候选包跑 Chat / Work / Code 新增、工具返回、回退、重启读回和零双写。上述 VM 证据针对已审的同根候选和原版互斥，编译的 Main 与 Electron Node 子进程也不是最终安装包。验收前不应发布，不应启动 1C。

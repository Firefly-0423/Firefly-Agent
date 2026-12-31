# L3 记忆（`src/main/memory`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：记忆的提取、存储、召回，以及每轮对话的上下文组装。
- **不负责**：运行循环、渠道、会话窗口。需要这些信息时由上层传入。

## 引用规则

- 可以引用：本层内部，以及 `base`、`platform`、`model`、`tooling`、`conversation`、`knowledge`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 层内顺序

`src/main/layers.json` 规定了本层子模块的顺序（低 → 高）：`core` → `sources` → `policy` → `recall` → `history` → `context` → `database` → `legacy`。低的模块不能引用高的模块，同一组内可以互相引用；由 `src/main/layering.test.ts` 检查。

## 模块

| 目录 | 职责 |
|---|---|
| `context/` | 上下文仓库、预算、附件投影、会话权威等记忆侧的上下文能力。把记忆接进一次运行的部分在 `agent/memory-runtime`。 |
| `core/` | 记忆库核心：事务、加密、记录编解码、worker 客户端，以及各子模块共用的小件（抽取契约、请求构造、输出校验、模型传输、预算、敏感信息筛查、来源提供者、时间解析、上下文归属）。最底层，不引用其他记忆子模块。 |
| `database/` | 记忆数据库的入口：把各子库聚合成一个仓库（`repository.ts`），以及数据库 worker 线程（`worker.ts`，由 `core/worker-client.ts` 按路径启动）。 |
| `history/` | 历史（H）库：读取、索引、排序；原生历史来源、记录账本。 |
| `legacy/` | 早期记忆库与 Obsidian 导出；通过 `rag-recall-source.ts` 把自己登记给检索模块。 |
| `policy/` | 事实与偏好的提取和裁决策略。 |
| `recall/` | 召回与事实选择。 |
| `sources/` | 记忆来源（桌面用户、原生历史等）与来源登记。 |

影子抽取已退役。`database/schema.ts` 保留 `shadow_records` 的原始建表步骤和索引，数据库版本仍为 12，以兼容旧库；打开数据库时会幂等清空该表中遗留的影子记录。运行时、worker 和 repository 不再提供该表的读写或导出操作。自然抽取沿用 `core/extraction-*` 与 `policy/natural-transport-limits.ts`，不读取旧影子开关或记录。

## 验证

- 最近的测试：`pnpm test src/main/memory`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。
- 授权生命周期修复：[施工计划](../../../docs/superpowers/plans/run-lifecycle-fix.md)、[验证报告](../../../docs/superpowers/plans/run-lifecycle-fix-progress.md)。
- 运行中插入的提交与恢复（#96，来源凭据只读核对）：[施工计划](../../../docs/superpowers/plans/queue-insert-commit.md)、[验证报告](../../../docs/superpowers/plans/queue-insert-commit-progress.md)。
- F1 启动恢复（仅隔离验收）：[施工计划](../../../docs/superpowers/plans/2026-12-10-firefly-memory-f1-recovery.md)。
- P1-2 PR 1B：[单写入者与冷恢复](../../../docs/superpowers/plans/p1-2-cold-owner.md)、[进度](../../../docs/superpowers/plans/p1-2-cold-owner-progress.md)。

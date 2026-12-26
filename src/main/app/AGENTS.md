# L6 组合根（`src/main/app`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：创建各模块并注入依赖，决定启动与退出的顺序。`src/main/index.ts` 是进程入口。
- **不负责**：业务逻辑。其他层不引用本层。

## 引用规则

- 可以引用：本层内部，以及 `base`、`platform`、`model`、`tooling`、`conversation`、`knowledge`、`memory`、`agent`、`features`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 文件

本层没有子目录：`application.ts`、`default-dependencies.ts`、各阶段的 `*-bootstrap.ts`、`shutdown.ts` 等装配文件直接放在这里。

## 验证

- 最近的测试：`pnpm test src/main/app`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件
- P1-3B [闲置会话整理](../../../docs/superpowers/plans/p1-3b-idle-compaction.md) · [施工进度](../../../docs/superpowers/plans/p1-3b-idle-compaction-progress.md)

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。
- P1-2 PR 1B：[单写入者与冷恢复](../../../docs/superpowers/plans/p1-2-cold-owner.md)、[进度](../../../docs/superpowers/plans/p1-2-cold-owner-progress.md)。

- P2-1 Code 只读独立审查：[施工计划](../../../docs/superpowers/plans/p2-1-code-review-confirmation.md)。

- P2-1 双 Code 任务试点：[施工计划](../../../docs/superpowers/plans/p2-1-code-write-pilot.md)。

- 检查器终端与侧聊 V1：[共享施工计划](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1.md) · [施工进度](../../../docs/superpowers/plans/2026-12-26-inspector-backends-v1-progress.md)。

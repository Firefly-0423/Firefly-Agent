# L3 知识（`src/main/knowledge`）

通用约定见仓库根目录 `AGENTS.md`，开发流程见 `docs/contributing/development-workflow.md`。本文只写这一层特有的规则。

## 职责

- **负责**：文档索引与检索、知识工作区、技能安装与市场、社交上下文与关系记录。
- **不负责**：运行循环、记忆库。

## 引用规则

- 可以引用：本层内部，以及 `base`、`platform`、`model`、`tooling`、`conversation`。
- 不能引用更高的层，类型引用也不行。上层的东西要用时，让上层在启动时传进来（函数或接口），或者把共用类型下沉。
- 规则由 `src/main/layering.test.ts` 检查，层级表在 `src/main/layers.json`。没有例外清单：出现越层引用测试就失败。

## 模块

| 目录 | 职责 |
|---|---|
| `rag/` | 文档解析、切分、向量与重排、世界书。 |
| `relationship/` | 关系日志。 |
| `skills/` | 技能的扫描、安装、市场与外部来源。 |
| `social/` | 社交上下文的提取与编译。 |
| `stickers/` | 贴纸资源、描述与向量检索。 |
| `workspace/` | 知识（学习）工作区的读写与进度。 |

## 验证

- 最近的测试：`pnpm test src/main/knowledge`
- 依赖方向：`pnpm test src/main/layering.test.ts`
- 类型检查：`pnpm run build:main`（或 `pnpm exec tsc -p tsconfig.main.json --noEmit`）
- 涉及落盘路径时：`pnpm run check:storage-boundary`

## 施工文件

- 分层设计：`docs/design/main-process-layering.md`
- 施工计划与进度：`docs/superpowers/plans/main-process-layering.md` 及同名 `-progress.md`
- 本层的功能施工计划在 `docs/superpowers/plans/` 下，开工前在这里补上链接。

- 旧预设退役、保留本地与外部技能：[施工计划](../../../docs/superpowers/plans/local-extension-intake.md)。

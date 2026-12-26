# FireflyHarness H1 · 唯一上下文装配施工计划

状态：第 1 颗粒定向验收通过，待 Max 独立审查
日期：2026-12-26
规格：Notion「FireflyHarness｜独立收敛专项 H-1～H-3」https://app.notion.com/p/43e6cd00e468812aa12dc7b6c53aa1c3（21:08 开工批准；本轮仅第 1 颗粒）。

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans + superpowers:test-driven-development；每步先 RED 后 GREEN，独立审查后进入下一颗粒。

**目标：** 同一个宿主环境与时间事实只按其来源进入模型一次；普通与定时共用已有 prompt 分层，稳定 system 与 tools 不随动态事实变化。
**架构：** L4 现有 `adapter/prompt-builder.ts` 负责合成受信槽；`composePromptLayers` 和 L2 序列化保持现状。无工具 Chat、带工具 Chat、Work/Code 和 scheduler 只选既有运行循环，不再各自生产完整 system。时间 policy 是固定宿主策略，时间戳与间隔是动态用户侧数据。
**不改：** P0-2 冻结六文件、F1 普通/legacy、严格附件、授权和能力清单、cache epoch、CUA、UI、Skills/tool schema、Golden 原 36×3 固定分母。不开新 Agent Loop、新 permission owner、第二账本或兼容重复 fallback。H1 颗粒 2（最少环境字段）与 3（原生 reasoning continuation）等独审后另办，H2/H3 不提前开始。
**技术：** TypeScript、Vitest、现有 OpenAI-compatible SDK 序列化；仅离线合成输入与供应端替身，禁止真实 provider 和网络。依赖锁不变、不安装。

## 源码依据和文件清单

- `build-options.ts:304,314–316,420–436,493–494` 同一环境数据双写、静态时间 policy 被动态字符串夹带；保留原时间事实，仅把环境放 `runtimeEnvironmentContext`，其余动态事实仍在 `soulRuntimeContext`。
- `src/main/model/text/chat-time-context.ts:116–127` 输出 `dynamicTimeContext` 与原 timestamps / clean history；导出固定 `INTERNAL_CONTEXT_POLICY`，不再拼装可重复的 policy+动态时间字符串。
- `src/main/agent/runtime/adapter/prompt-builder.ts:43–84` 保留原 `buildAgentLoopPromptLayers` 入口，提取同一 typed 槽 owner `buildRunPromptLayers(config, kind: "agent"|"chat")`；静态策略只在 owner 加一次。动态事实独立保留，不用 prefix.includes 做去重。普通工具 Chat 保留可用控制工具策略；纯 Chat 不加 TODO、Work harness 或 tool_usage。
- `firefly-agent.ts:263–270` / `chat-loop.ts:133–165`：沿用无工具 Chat 的运行循环和 `composePromptLayers`，使用共同 owner 的 plain Chat 层；使用量记录/压缩按该层，保留旧的直接调用入口仅为同一 owner 的 typed 输入转换。
- `agent-runtime.ts:335–365` 返回真正 `FireflyRunOptions` 兼容既有 profile 字段，soul=mode prompt，tool=原 scoped Skill（strict 仍空），environment=独立动态槽、plugin=原动态槽、messages 仅原任务。 `src/main/features/scheduler/scheduler-runner.ts:183–209` 直接消费 typed options，不再拆消息/复制同 system；effectiveTools、reserve、strictPermit、取消、background memory 留原路。
- 测试：新 `src/main/features/scheduler/harness-context-wire.test.ts`（真实 runtime/实际序列化，合成 transport/环境）；近邻原 `build-options.test.ts`、`agent-runtime.test.ts`、`adapter/prompt-builder.test.ts`、`agent-loop-adapter.test.ts`、`chat-loop.test.ts`、`chat-time-context.test.ts`、`scheduler-runner.test.ts`、`scheduler-reservation-history.test.ts`。旧人为双槽重复串的断言改成 typed slot 独立、不丢失同含义动态事实；旧 policy 双写期待改为静态一次、动态一次。p24 原有 Skill wire 预算断言不降低。

## 施工包 H1-1
- [x] RED：普通 Work/Code/有工具 Chat 的两次合成只读工具→第三轮终答；真实无工具 Chat 三次连续问答；定时 Work 三轮及 scheduled Chat 既有模式/权限近邻（后者不是三轮 wire）；检查每个真实序列化请求唯一 persona、内部时间策略、环境标记（动态 user，system 无）、原始任务/工具结果顺序、稳定 system/tools 逐字节不变，Work-only policy 不进入纯 Chat；定时 strict 既有拒绝/空 Skill 回归。
- [x] RED：独立动态事实恰与稳定身份子串相同也不得丢失；未带 timestamp→带 timestamp 时固定 policy 保持同一 system；日期间隔及 timestamp 严格保留。
- [x] 执行新 fixture 及目标 RED，记录失败原因；仅预期重复/缺失可进入 implementation，环境/权限/意外红立即 STOP。
- [x] GREEN：移除重复所有权，消费 typed scheduler 选项；共享 owner 负责固定 policy / 运行动态槽，保持实际许可与 schema 路径不变。
- [x] 同一新 wire fixture + 近邻回归（单 runner），Main `node node_modules/typescript/bin/tsc -p tsconfig.main.json --noEmit`，`node node_modules/vitest/vitest.mjs run src/main/layering.test.ts --maxWorkers=1`，相应文档校验；锁/冻六/Golden blob 不变。全量 CI、真实 provider、实机不在本颗粒验收范围。
- [ ] 只提交与本颗粒有关文件（用户 noreply 元数据、无 Co-authored-by），保留 RED/GREEN 日志、归档哈希、exact HEAD/tree；Max 独立验收后再开始 H1-2。

## 批准的预算边界
2026-12-26 21:33 用户批准：真实正常 Chat 请求预算完整计入稳定 system 与唯一动态层，不为原 250 物理窗放宽估算或缩小政策。原例独立拒绝（可先发 compact 请求，但后续普通请求 0），另合成 1024 窗校验原始 opaque 续传；compact 专用 API 保留原 persona 指令。用量分桶保留实际 provider 合计与估算分配，不直接比较估计桶和已缩放桶。原两项回归红档不覆盖。

## 回退
逐颗粒 revert owner 实现与成套测试；无迁移/新数据格式、无新增依赖、无远端副作用。

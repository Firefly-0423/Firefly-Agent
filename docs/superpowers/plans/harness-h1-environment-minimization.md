# FireflyHarness H1 · 第二颗粒最小环境披露施工计划

状态：施工中
日期：2026-12-26
批准：Notion FireflyHarness H-1～H-3（21:08），22:05 用户确认 Work 允许必要的已授权根路径。
基线：a5a388ef2a6dd0b66abf5e7aad4dd3e8e40ed6a6。

**目标：** 模型只收到当前任务必要的环境事实；有效工作区和执行能力不因提示词最小化而改变。
**不改：** 原授权、实际 tool/MCP registry/schema 和权限、严格附件、F1/legacy、UI/CUA、冻结6、Golden 固定分母、缓存 epoch、H1-1 真实会话 timestamps/间隔；没有新模型调用、依赖、路径解析工具或额外探测。
**接口：** L4 环境 owner 接收 mode、宿主选档的图像能力、用户显式称呼与时区、当前实际有效工具、Main 捕获的原 workspaceAuthority、当前日期时间/图像是否相关。禁止调用 Electron 用户目录 getter、os.userInfo/os.release、MCP 枚举来拼环境。Mode 与工具不是 renderer 自报授权。时间相关按明确时间/日期引用；保留既有会话时间语义，不让模型猜钟。天气默认城市由既有宿主天气工具处理；生日/性别/城市不提前送，用户的明确原文照旧。
**根路径：** Work/Code 的活授权逻辑名称可用；只有实际有效原生绝对路径工具（read_file/list_dir/read_image/str_replace；Code 另包含 run_shell 执行定位）且原 binding 有 live directory proof 才附根一次。排除 plugin/MCP 同名、拒绝工具、陈旧/无/遗留投影，Chat 即使含工具也不披露 workspace 根。Work 仅逻辑名+OS family（及上述确有定位需求的唯一根）；Code 同样仅必要路径和真实命令解释器类型，Windows run_shell 默认 cmd，bash 在执行时宿主核可用，不探路径、不运行 probe。保持提示的原目录边界说明。现有 host 工具执行使用 resolvedWorkspaceRoot 和原 permit，绝不改变。
**定时：** 真实 runner 将已选 effectiveTools 传回 duration 不变的 scheduler builder，普通定时无 desktop live binding，不能注入泛机器目录/伪根；strictPermit 原 gate、任务、tool IDs 不变。仅已有明确授权来源才允许根，不新增 strict workspace 权限。

## 施工（单包）
- [x] RED：真实环境 producer 合成 OS/目录/MCP/人口信息哨兵，Chat 无工具/工具、Work/Code 的活根/无定位工具/无根/撤权/同名插件/拒绝工具；只保留显式选定称呼一项、任务时间相关时钟，当前实际工具/天气契约不变。
- [x] RED：真实 build-options→FireflyAgent/现有 SDK 和 createAgentRuntime→scheduler runner 实际三轮离线序列化（在 H1-1 夹具复用现有严格 fake transport）：系统/工具字节稳定、唯一动态环境、哨兵缺失、活授权根在必要模式出现一次、无根/撤权/旧投影不披露。既有 H1-1 5组 wire 不降低；无真实网络/账号数据。
- [x] GREEN：只改 environment.ts、build-options.ts、agent-runtime.ts 与 scheduler runner 的字段接缝；仍用 H1-1 typed 动态 owner，无新 loop/ledger/tool。移除旧 workspaceContext 独立重复 producer；保留 resolvedWorkspaceRoot 内部事实，不变更授权。迁移旧 test 对默认生日/城市/性别/无关时钟/legacy 根的期待（用户已确认隐私与工具口径）。
- [x] 单runner 同一真实 wire + environment/build-options/agent-runtime/scheduler runner/prompt近邻，Main noEmit 与 layering，冻结/lock/Golden 对齐，diff check。无全量/真实 provider/实机/新依赖。
- [x] 颗粒 commit（canonical noreply，无 Co-authored-by），保存 RED/GREEN exact 证据，Max review（待独立复核） 后再做 H1-3。

本颗粒源码、定向证据与独立颗粒提交已完成，独立 Max 复核待执行；H1-3 尚未开始。

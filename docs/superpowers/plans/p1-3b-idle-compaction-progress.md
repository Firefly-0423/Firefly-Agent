# P1-3B 闲置会话整理进度

日期：2026-12-18
状态：施工中（3B，待合版）

- Windows 独立分支 `feat/p1-3b-rebuild` 基于 `64c05160147b3b179e0a2fd7414c47d238710b01`，未动日用工作树和 AppData（测试用独立临时目录）
- 第一小步 B1/可信 IPC/DTO：`bf37b403`；先 RED，后 Windows 定向 22/22；Windows bundle 与 Library 回读哈希一致
- B2：正式 owner 入口、批准的显式摘要路径、重放前新租约和双阶段快照复核。测试先见正式接口缺失导致 12 RED，再在 3A `9e63ace0` + 3B 隔离验证副本 Windows 定向复验 12/12
- 重叠项：`MainDefaultMemoryOptions.lifecycleHooks` 只保留一次；同时保留 3A `summary` 预算/熔断/hooks 参数和 B `checkpointProjection`，测试末尾保留双方新增场景
- 3C 桌面全链路、打包验收与全量 CI 尚未做

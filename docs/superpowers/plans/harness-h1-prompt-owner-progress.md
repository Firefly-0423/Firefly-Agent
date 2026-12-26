# FireflyHarness H1 · 施工进度

状态：第 1 颗粒定向验收通过，待独立源码审查
日期：2026-12-26
施工计划：[H1 唯一上下文装配](harness-h1-prompt-owner.md)。

- 基线 `1ecd26d5ff805e1825687fad7f0406706d898d98` / tree `ddc9edcfe0c9e690509df679ccebe11487bc9952`；#258/#259 已合并，真实 dev CI 51925602774 success。
- 远端与历史 Golden 36×3（108/108）fixture 与 6 冻结文件、2 锁一致；历史成绩不冒充本轮结果。
- 独立 runner 从同包与锁、已验历史 P34 工作树拷贝 75,756 文件/1,537,311,677 B，源/目标均 0 reparse；7 个关键入口与内部锁 SHA256 核等。直接 Node 执行，不通过 pnpm exec 或重新安装。
- H1-1 已实现：普通 Options 动态环境唯一 owner、时间策略恒定不混动态、纯 Chat 同一装配 owner、定时输入分槽而非复制 system。既有 AgentLoop、权限、严格场景、工具/schema 与缓存机制均保持；固定策略现在完整计入纯 Chat legacy 正常请求预算及用量分类。专用 native compact API 仍用原 persona，未改变窗口参数。
- 历史 STOP（21:19）：合成 test root 包含 synthetic production，原 owner 正确拒绝；5 skips/0实际fixture请求。经用户21:25确认只修目录后真正 RED，5/5 目标失败；真实 Work/Code/工具 Chat 动态环境 2→1，普通纯 Chat 固定 policy 0→1，定时 system persona 2→1。另 typed source 子串被旧 prefix.includes 吞掉真实 RED 1/1。
- 第一轮核心 GREEN：5/5。紧邻 186/188（21:30）曾有两项旧预算/用量语义红，保留失败证据；Max 独立指出 250 物理窗约 173 可用，真实原完整 187 已超，不能用少算来伪绿。21:33 用户批准真实估算口径，250负控后续正常wire 0，1024正控送原 opaque，usage 360+12=372、两阶段分桶合计一致。
- 最终 10 文件 **189/189（0 fail / 0 skip）**，真实 15 个合成 SDK 发送帧；system、tools实际序列化字节一致性（含 raw body 锚定）、可变动态环境和固定时间 policy、原任务/工具配对全部通过。0 真实网络或 provider。原 scheduler strict 对照、预算和 Skills 门仍通过。
- Main noEmit 0 diagnostics；layering **12/12**，包含原分层/凭证/治理扫描；guidance **13/13**。六冻、pnpm/Cargo锁 8/8 同远端 checkout blob，Golden 目录及固定样本与基线无差异（本轮未重跑108）。
- 证据日志 SHA256（独立测试报告归档均保留）：fixture STOP `12E9EA1B960FC7B7B931FE9CC0571AD46BA8312D28F63791D2374A98442854B4`；真实 RED `EAFCBE806A9FD0C4559225B61660853D365F90FF86E909436415241797ED31BC`；typed RED `2DBAA85ADA2F5C48CC0F81D02BBF85BBE3756D3C05AB3DCC6462D652309309A5`；初始 wire GREEN `0286F54AA759704ECCBE3132B63C8C78214F326810365E588CAB83EAF0E4A76A`；旧 compact RED `CE1BC3C31DAB70AA9F7E59202669E8334FCA72289C78CDEBAC179F6CCE21091D`；最终 compact `2000C64BF43D08BBC0C9B7D1F13A81E12ECFE29C88573E0E03FB85E9A6FD7888`；layering `8072DAB0F102F47797613FE1C6651D8BEA20BCE8EADA653FCF3B476779DB6896`；guidance `77F808C9DD3C9F025EE876421C0D6D1C302932F1483B10739469B2B5573ED0A9`。
- 未完成：Max 独立源码复核。真实 provider、实机、安装版、全量未验。H1-2/H1-3 与 H2/H3 尚未施工；无推送。
- 产品与测试颗粒已提交 6c5a434031f0e0671e9a653539bad17f287aee98 / tree 162585f522dace7f9924e27eb885d84aa49546c9；15 文件（7 产品、8 测试），+359/-96。作者与提交者均为用户规范 noreply、无共同作者。

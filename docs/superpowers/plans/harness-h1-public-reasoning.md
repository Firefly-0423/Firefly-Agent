# FireflyHarness H1-3A · 公开推理状态隔离

状态：A颗粒代码与定向验收完成，待独立 Max
日期：2026-12-26
基线：4bea6821d8f1462a2ab0b3d63ea02a4b4fbaabbf

目标：公开事件、展示快照、旧历史 IPC、重连和任务 trace 只保留既有真实推理状态与耗时，不披露原私有正文。沿用现有 agent loop 与状态事件，不新增 UI、Prompt、模型、库或权限；保持原 canonical transcript、native rawAssistant 和供应商工具配对私有路径不动。H1-3B 来源绑定、DeepSeek 必要原生续传另行确认。

施工：
- [x] RED：agent-loop、纯 Chat 真流式/回退，event mapper 和真实 AGUI 转发（原生与嵌入 think），不公开私有 delta，保留原 start/end、计时、正文、工具及 run ID。
- [x] RED：真实 Main display checkpoint/final、历史 IPC 与 finished run-status；旧存储里的 reasoning 在投影副本被移除，原数据和 canonical 不改。
- [x] RED：任务 trace 有真实 start/end，长流和失败保留阶段状态，不落私有内容。
- [x] GREEN：实施上述窄边界，实际定向复验，原 canonical/tool-pair/private 重放回归仍绿。
- [x] 诊断 dump 采用建豪已批准的 metadata-only；旧原始诊断文件不删除。
- [x] 单 runner：Main/Renderer noEmit、layering、guidance、冻结6+双lock+Golden 文件不变；不跑全量、不实机、不外部模型、不推送。
- [x] 原子 commit、记录实际证据；独立 Max 复核待执行，H1-3B 不开工。

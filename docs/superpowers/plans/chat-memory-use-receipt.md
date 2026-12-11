# 这一轮参考了什么（第一阶段）

日期：2026-12-11

**范围**：桌面端普通持久聊天。只展示成功答复发出时实际带入的已确认记忆条数、历史匹配条数，以及历史检索是否未完整覆盖。不声称模型确实依据了这些信息。

- [x] Main 从最终选入请求的快照生成条数，发请求成功后才公开给 Chat。
- [x] 复用终态上下文用量事件，拒绝未经验证的字段。不传记忆原文、历史片段或来源 ID。
- [x] 普通聊天答复下显示可展开的说明，支持中文和英文。临时会话、渠道消息和流式中的答复不显示。
- [x] 验证 Main、共享边界、渲染及用量事件的联合回归。

**后续**：展示具体来源需要点开时重新校验权限和当前历史；被删除、遗忘或回退的来源不可再打开。不要把历史原文复制一份进回执。

2026-12-11 (UTC+8): 326 targeted tests passed in 6 files; Main and Renderer type checks and storage boundary check passed. Windows Electron verification: `node scripts/verify/natural-memory-electron-ui.cjs --memory-use-receipt` (isolated profile, synthetic model transport). It checks the displayed count against the real request, the incomplete-history label, keyboard expand/collapse, and the existing memory confirm/correct/forget flow across restarts. No packaged-install validation.

# 这一轮参考了什么（第一阶段）

日期：2026-12-11

**范围**：桌面端普通持久聊天。只展示成功答复发出时实际带入的已确认记忆条数、历史匹配条数，以及历史检索是否未完整覆盖。不声称模型确实依据了这些信息。

- [x] Main 从最终选入请求的快照生成条数，发请求成功后才公开给 Chat。
- [x] 复用终态上下文用量事件，拒绝未经验证的字段。不传记忆原文、历史片段或来源 ID。
- [x] 普通聊天答复下显示可展开的说明，支持中文和英文。临时会话、渠道消息和流式中的答复不显示。
- [x] 验证 Main、共享边界、渲染及用量事件的联合回归。

**后续**：展示具体来源需要点开时重新校验权限和当前历史；被删除、遗忘或回退的来源不可再打开。不要把历史原文复制一份进回执。

2026-12-11 (UTC+8): 326 targeted tests passed in 6 files; Main and Renderer type checks and storage boundary check passed. Windows Electron verification: `node scripts/verify/natural-memory-electron-ui.cjs --memory-use-receipt` (isolated profile, synthetic model transport). It checks the displayed count against the real request, the incomplete-history label, keyboard expand/collapse, and the existing memory confirm/correct/forget flow across restarts. No packaged-install validation.

## #221 复审修复验证（2026-12-12）

- 历史片段提示只由最终请求选入的历史证据产生，与检索覆盖不足提示相互独立；计数不再暗示单条记忆经过人工确认。
- 定向测试覆盖 Main、共享回执、渲染和事件边界：7 个文件，393 项通过；Main/Renderer 类型检查、存储边界检查、开发版构建及 `git diff --check` 通过。
- Windows Electron 43.7 独立配置运行 `node scripts/verify/natural-memory-electron-ui.cjs --memory-use-receipt`：通过实际聊天、记忆确认、重启，在答复下按 Enter 展开回执，核对计数、中文文案和覆盖不足提示，再收起；更正和遗忘重启后仍生效。片段提示由新增 Main 与渲染回归验证，本次实机未构造长会话片段。
- 未重新运行本地整仓、未验安装包，未在包含 #220 的开发分支重跑实机；没有使用个人数据或远程模型。

# P1-3B 闲置会话整理施工计划

日期：2026-12-18
状态：施工中
规格：已确认的 P1-3B 分工与 3A/3C 契约，基线 64c05160

**目标：** 用户实际重开会话时，只有非临时、非运行、闲置至少 60 分钟、有效上下文估算超过 200,000 token 且有尚未覆盖的新轮次，才尝试使用显式绑定的摘要档。停在同一页直接发送时不先请求摘要、不等待在途整理；只复核已有有效检查点。
**架构：** 可信聊天窗口的顶层 IPC 驱动 Main 默认会话宿主。独立 canonical 身份域的摘要读租约、页面/模型/版本校验与实际原轨迹 compare-and-swap 一起限制模型出站和发布。下一轮用真实 memoryRun 重新签发授权，只投影相同的受控历史前缀并保留尾部。
**不改：** 不做后台定时轮询、不修改原始 SessionEvent，不向会话或长期记忆库写入生成的检查点正文，不改变休眠任务、旧受控路径、临时聊天或 UI。检查点仅存在当前 Main 内存，重启不恢复。

## 文件

- Main：`src/main/agent/memory-runtime/{conversation-compaction,desktop-conversation-compaction,conversation-transcript-adapter,default-run-capture,main-default-memory}.ts`
- 接线：`src/main/features/sessions/chat-ui-ipc.ts`、`src/main/app/default-dependencies.ts`
- 契约：`src/shared/conversation-compaction.ts`，读/手动/编辑/取消由 3C 的 IPC/Preload/Renderer 连接

## 施工包 B

- [x] B1：先验证时间、水位、运行与新轮次边界及可信顶层窗口防重复，再实现
- [x] B2：真实默认 Main owner 覆盖原始历史不变、授权摘要、下一轮复核、编辑版本、取消/过时/撤权、同页直发
- [x] B3：从组合根接活动会话切换、输入和停止，不能阻塞正常发送

## 验收

- [ ] 3A+3B 环境通过定向、三端类型、分层和存储边界；记录首次失败及复测
- [ ] 3C 联调验证桌面可读、编辑、取消、重开并发送；全量 CI 和打包版交集成阶段

## 旧边界和回退

- 基线的事实解析器拒绝单条超过 100,000 字符。本包不绕过，负测必须零模型出站、原会话无写；多条正常尺寸累积超过 200K 单独覆盖
- 回退 UI/组合根接线及 Main 派生模块，不涉及数据迁移

# F1 启动恢复验收施工单

基于 e79e9f99，沿用桌面批量整理设计 C1/C2：四轮一批、当前有效分支、逐会话对账、授权代次与尝试令牌在 Worker 事务内验证。

1. 真 Worker 测试先覆盖两个会话、隔离会话、未发／未知／已保存三态与重复唤醒。
2. Main 从可信会话目录发现队列，只处理已有授权代次；发出请求前和模拟写入前，在当前持久 transcript 读租约内对账。假模型响应不占住租约。
3. 复用 Worker 事务，记录一条隔离模拟写入，确认重启后只写一次，正式候选与事实表不变。
4. 新恢复入口仅在 test/smoke 的受信注入下可用；不引入真实模型、设置开关或用户数据迁移。正式写入和开启属于后续阶段，必须再验来源/目标撤销与 UI 授权。
5. 运行定向、内存与分层测试、TypeScript、存储边界、diff 检查，归档边界与结果。

## 启动恢复原型（C2 接线之前）

- 启动恢复在以 C1 提交 `e79e9f99` 为基础的独立工作树中验收。
- `main-batch-recovery.ts` 枚举 Main 已知会话并复用批次状态机。每次发送、保存回复、应用前都重新获取会话租约；不为无队列的会话补建基线。等待模型时不持有租约。重复唤醒合并并补扫。
- 隔离的 Worker 在同一个事务中写模拟记录、完成标记与命令回执。测试强制完成标记写入失败，重开核实模拟写入没有残留，然后成功恢复一次。关后重开会拒绝旧回复。
- 仅 test/smoke 受信入口；并未接真实供应商、正式候选/事实表或设置开关。正式上线前须接候选来源凭据、目标修订/遗忘代次与人工确认事务，用统一授权闸门处理关闭与发起的竞态，并做实际桌面验收。现有 F0/F2 与单轮记忆行为不变。

## 验证记录

- 加入两个启动恢复回归后先确认失败，接线后通过。
- 记忆相关回归：30 个测试文件，731 通过、1 跳过；最终改动后的 Worker / Intake / Backend / 层级 28 项通过，Main 启动恢复单项再过。
- Main TypeScript（noEmit）、存储边界、diff 检查通过。
- 不是整仓 CI，也未运行打包版或真实模型。

## C2 本地试用接线

- 新增只在隔离 smoke 开放的「每四轮整理一次」设置。独立授权代次，默认关闭。不改变原有自动记住语言/回复风格的设置，也不向远程模型发批次请求。关闭与一次性发送走同一道 Main 闸门；Worker 提交时还会核对代次。
- 默认启动不变。另可用 `pnpm start -- --f1-preview` 启动隔离试用（默认使用该工作树的 `output/f1-preview-profile`）；显式数据目录必须先创建。试用只允许 HTTP loopback 模型，并拒绝重定向。真实模型可配置指向已有本地 llama.cpp。
- Main 发给模型的是四段用户原话，不包含助手的话。Worker 重新核对四条来源和待写条目的证据，先放在独立加密候选表，旧版不会把它显示成普通待确认项。确认才写入正式记忆。回退、来源失效、撤权重开以及目标已有记录都不让旧候选偷偷写回。
- `FIREFLY_VERIFY_F1_QWEN=1` 加跑 Windows 本地模型验收：四轮使用合成对话，其中仅批次抽取请求连接 127.0.0.1:18084；真实模型回包进隔离 SQLite，随后走设置确认。普通 CI 不依赖本地模型。真实验证不会接触任何个人对话或云端供应商。
- 已有 #219 时，后续 PR 以上游 #219 分支为基底，不重复它的改动。普通版的正式启用、远程模型预算和发布不在本试用包。

### C2 验收结果

- 本地 pnpm 定向回归：36 个文件，803 通过、1 个仅非 Windows 的用例跳过。
- 本地 Qwen 试用：同一组 4 条合成消息跑通 Main → 本机模型 → 隔离候选 → 设置确认；复跑/撤权拒绝分别由同组回归覆盖。接受一整个 JSON 代码块，不接受前后夹杂说明。
- Main 类型检查、存储边界、差异检查通过；隔离 Electron 窗口已启动。没有做生产用户数据和安装包验证。开工前恢复版的整仓 pnpm 17,066 通过、19 跳过，不能当作此版完整 CI。

## 接入最新开发分支

- 保留 #214 的影子抽取退役和遗留数据清理，F1 复用共享的抽取请求、范围检查与传输；成功轮次仍在批次路由与单轮路由之间二选一。
- 保留隔离试用限制：只允许 HTTP 本机回环地址、不跟随重定向、独立开关关闭后旧候选失效、确认才写入正式记忆。
- 回滚测试从固定的旧提交读取完整的 Worker 源码依赖，不与当前已退役的文件混编。该本地验证要求历史提交可读，不改变生产数据结构。

### 接入验证记录

- 本地完整 pnpm test：1,236 个测试文件通过，17,083 项用例通过、20 项跳过、0 项失败；本轮显式开启历史 Worker 回滚测试。
- Main 类型检查、存储边界和开发版构建通过。独立数据目录启动 Electron；本机 Qwen 用合成对话验证抽取与设置端确认，非回环地址未发送请求。
- 未验证安装包，也未在桌面逐步手点完整流程。试用入口之外仍不开放 F1 批整理。


### Retiring unconfirmed F1 preview candidates

- Disabling the independent F1 switch discards that owner's unconfirmed batch suggestions. It does not forget confirmed facts or other owners' candidates. Starting a replacement transcript incarnation, or reconciling a rewind that invalidates an entire batch, discards that queue's obsolete suggestions.
- A committed source deletion/revision change or forget barrier removes matching pending source revisions in the same SQLite writer transaction. A temporary source reservation alone does not delete them. Recovery must not recreate them, whether the model result was already applied or merely saved.
- These guarantees concern logical removal from the live SQLite table, not secure erasure of disk pages, backups, or retroactive migration of profiles already left stale by older preview builds. They do not enable F1 in ordinary launches.

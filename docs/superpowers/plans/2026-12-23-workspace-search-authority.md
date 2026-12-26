# 工作区受限检索首发 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 正常受管工作区广搜/小搜第一次送模得到原本合法、带时点的完整观察，末门不按文件个数回盘。

**Architecture:** 在既有 read lease 内识别真实工作区权威，在同一次受管采集时证明所有输出来源。在现有 observation/witness 上固定“纯工作区”或“原严格”投影；共用一个 Main 发送栅栏和一个消费资格。无新执行器/服务，不改变本地原始回执。

**Tech Stack:** Windows、TypeScript、Node 24、Vitest、Electron Main、SQLite、现有 FFS1/Node 和协议适配器；零新依赖。

**Spec:** [冻结产品口径](../specs/2026-12-23-workspace-search-authority.md)；起点 0be675c2/tree f1bf4690，dev c08e27b8。规格与计划三审前不写红测/生产。 16:02 再确认：方向对齐 Codex/Claude 的权限分工，不冒称实现相同。星期日旁路风控沿用现有可选设置，只能收紧：不开启也必须执行基础授权，开启也不能代替主体、工作区、安全政策与一次性末门；不得强制开启或增加一档权限。

## Global Constraints

- 原三档权限、所有真实读取/解析/交接/工具返回时的授权不变；不给模型/插件签权，不跨文件/await 复用授权结果。主代理是流萤，星期日是治理组件；不是新的可委派安全角色。
- 整批协作 20ms/2048 work/32768 B 不放宽。计算/策略/磁盘核验不搬到全局 Main 锁。不得偷换投影、扩大权限、假装 OS 隔离、先扫后过滤、靠 watcher/stat 无变化给许可。
- 保留 0be675c2 原两份34/35与既有83项读端验收档，不把改变合同报成修复旧合同。仅按新决议透明迁移相关普通 ignore 测试；严格/安全反例不删不 skip。
- 不动 P0-2 及六冻结（含 permission.ts、permission-policy.ts、bootstrap.ts）、执行后端、F1/legacy、P3-4、FireflyHarness H1–H3。原 Worktree 与证据原封不动。离线 synthetic profile，无收费模型、VM、安装、写系统权限或推送。
- 唯一实施者写本工作树；Max 核架构/去冗，安全审核真实权威/读取/末门，独立验收员复核原件并独占性能实验。每阶段本地小 commit，保存原命令、退出码、逐案日志、实体与blob；有阻断停在本阶段。

## Review Focus

1. 工作区清除但附件还在，或 A→B→A；复合 lease.current 不能当工作区授权（W1）。
2. 根内手选限行、混合非命中、前瞻/数量、partial/零命中可能泄出权限边界（W2）。
3. 普通规则在采集时丢失/矛盾，检索结束后变化，显式保密政策撤销，是不同事件（W1–W3）。
4. 合法小搜、238同料广搜须真送完整体；不得调整路径/用节选代替或移到prepare重新扫（W3/W5）。
5. 后续轮/恢复/重试绝不重新消费，普通无观察行为不误伤，可用入口/真实SDK分别验证（W3/W4）。

## W0｜源事实与预先停止条件

已核 Notion P3-1「15:52–15:57」决议；仓内 AGENTS、分层与既有观察合同。Codex 254fb636 采纳的是宿主授权、受限工具执行、能力不能表达就拒；不复制其 Windows 实现。

- [ ] 复核旧头/新树/六冻结：实体 SHA 与旧签据相同；HEAD 与 dev blob 相同。W0 无软件测试或性能结论。
- [ ] 生产输入所有权审计：`agent/runtime/{agent-runtime,build-options,run-local-retrieval}.ts` 的真实 workspaceBindingEpochReader/可选 workspaceCurrent 与 toolModeRevocation；`protected-file-targets.ts` 固定名称、系统/存储根和真实 canonical 处理；`base/storage/storage-context.ts` 的一次初始化仅证明存储对象本身不变。列清真实审批、账号、可变安全配置、覆盖范围与不可复用撤销代次；冻结 permission.ts 的 getCurrentLevel 当前值本身不是 ABA 证明。无生产权威可证的模式严格/拒。若普通 Windows workspace 也没有可认证据，W1 立即 STOP，不做假 provider、永久固定 epoch 或永久全拒。

## W1｜权威：仅原绑定根可认票

**Files:** `src/main/agent/runtime/{build-options,agent-runtime,run-local-retrieval,run-local-retrieval.test}.ts`；`src/main/agent/tools/protected-file-targets.ts`；`src/main/tooling/registry/tool-context.ts`。

**Proposed interface:** `LocalRetrievalAccess.captureWorkspaceReadAuthority?(toolId:"search_text"|"search_code"): WorkspaceReadAuthority | undefined`；`WorkspaceReadAuthority = Readonly<{current(b:SearchDisclosureBudget):SearchPolicyState}>`。承载真实宿主签发的、仅该工具/运行/会话/账号可信的对象身份；结构类型/回调/JSON 不代表签发。仅由正式 scoped lease 为已准入动作获取，同身份与当前活动工作区及其 epoch 配对。不得由附件存活返回 true。末门允许常数次核对绑定根/真实根物理身份，不逐文件。

- [ ] 在真实工作区绑定通知、正式 capability/审批与保护策略所有者上写 RED：原根合法→换绑/清除/同值复绑、仅附件有效、工具禁用后再开、相关显式政策收紧/恢复、取消/异主；每项有原合法正控。运行 `node scripts/testing/run-tests.mjs src/main/agent/runtime/run-local-retrieval.test.ts --maxWorkers=1`。
- [ ] 在**既有真实生产所有者**里维护或读取可证明覆盖全部适用范围的策略身份；固定项逐项说明不变依据，动态项每一成功政策变更同步令旧票永久失效。不能观测的 externally mutable/reparse 安全根、真实平台 ACL 撤销若产品要求持续可读且不能证明、没有持续授权依据的单次审批，一律不签。不得为了新票改变冻结权限服务。生产正控不可只用伪造的 `current:()=>true`。
- [ ] 同命令 GREEN，保存真实正/负源；提交 `feat(search): bind first disclosures to live workspace authority`。不符合 W0 能力则仅报告缺口，不写生产。

## W2｜收集时锁定完整结果的来源

**Files:** `src/main/agent/tools/{authorized-text-search,authorized-text-search.test,governed-read-search.test}.ts`、`src/main/agent/loop/observe-retrieval.ts`、上述 tool-context。
**Interface:** 现有 `recordSearchObservation(at,strictPolicy,excerpt?,fullRuleBytes?,workspaceAuthority?)` 可选尾字段只由已验证同一 lease/tool 的、不可从 JSON 构造的 authority 提供；起始取得，结束完整归并后再决定是否附上。

- [ ] RED：纯工作区有真实获准 read/matcher/2个命中；相同路径通过手选、根内/根外、独立行、已撤原选择、lookahead 贡献、非命中或来源不明的数/路径、空/partial、达到限额——比较真实读取和原搜索结果，不能只看 visible hits。分别覆盖文本与实际 Office/PDF、笔记和代码。
- [ ] 确定来源：检查原始选择而不是经过筛选后为空的 `listDocuments()`，用此次遍历/授权/所有结果归并记录真实类别；`doc.source` 是遍历起点，不是认证本身。首版保守要求全部受控根、原始精确选择为空、无可能来自其他源的拒绝说明/不明数据，举证负结果和 partial 的整个域；不能确定即保留旧严格。采集内普通 ignore 前后事实冲突不能签，缺失与拒读不相等，不用 cache hit 作为权限来源。
- [ ] 运行 `node scripts/testing/run-tests.mjs src/main/agent/tools/authorized-text-search.test.ts src/main/agent/tools/governed-read-search.test.ts --maxWorkers=1`，保留 RED→GREEN和限制/投影证据；提交 `feat(search): attest governed workspace result provenance`。

## W3｜持久 Work 首次请求：证明在签包前定，实际发送时验

**Files:** `src/main/agent/loop/{observe-retrieval,scoped-retrieval-evidence,search-observation}.ts`、`src/main/agent/memory-runtime/{main-memory-runtime.test,main-default-memory.test}.ts`；仅必需时接线 main-memory-runtime.ts。现有 dispatcher 与 SDK check/release 归属不移动。

- [ ] 先 RED：合法两份64B规则/两个匹配与无 paths 多目录广搜，真实 Work→dispatcher→SQLite→本地 SDK 实际第二包。完整体逐字段等于已脱敏原回执，含顺序、完整或部分属性、准确计数；正文/时点不入 system。观察从 project/preview/count/prepare 到真实 send 的逐对象 metadata、open/read 及规则开销，不得让它在更早阶段发生来造“末门快”。另保留单次真实 read、原本地回执严格审计和精确附件对照。
- [ ] 三种分界单独 RED：①采集内已观察到普通规则矛盾拒票；②签发后普通 .gitignore 改动，首次只送当时观察，新查按新规则；③显式保护/撤权收紧晚到、ABA、多个兄弟中一张失效，旧包不送不换新包，重新授权新查正常。另保留规则语义不能确定→严格、不能安全核对则不披露。写明旧 strict 红档/原断言和哪些语义被取代。
- [ ] `recordSearchSource` / `SearchSendFrame` 只增加宿主证据变体，不再注册第二个 token。纯根模型投影优先原完整体而不是旧16对象/普通规则字节的节选阈值；SQLite/普通审计仍走原全admit，精确/混合沿旧严格。区分模型帮手与原 currentStoredRetrievalMessage 的严格 bind(current)，绝不为加速改写本地回执。宿主 active actor/源权限/工具/原 root epoch/显式政策/取消/请求 digest 及唯一消费照旧在实际发送点核，整包任何失败即停；prepared 后不切换投影、自动重询或重放，保持原脱敏及信任标签。
- [ ] `node scripts/testing/run-tests.mjs src/main/agent/memory-runtime/main-memory-runtime.test.ts -t "governed read" --maxWorkers=1`，再去掉 -t 验全文件；reader五文件原83项 + 新用例、layering、Main tsc、六冻。保留精确头、日志、已知未证；提交 `feat(search): authorize first workspace observations at disclosure`。W3 三审后才扩入口。

## W4｜入口、恢复与四协议

- [ ] 在 `src/main/features/plugins/host/plugin-v2-governed-search.acceptance.test.ts`、上述真实 Main 测试、`src/main/model/providers/prepared-model-call.test.ts` 各自 RED→GREEN（已有绿为正控）。逐项覆盖持久 Code/Work、双 opt-in 临时 Chat、真实 plugin direct 主体；未取得同等工作区/显式政策证明的入口保留旧严格，列清单。两个真实频道主体仍无桌面权限，同 SQLite 冷重启/换绑旧内容不可恢复，重新授权后正常。不要捏造临时Work/Code。
- [ ] 真实 SDK 序列化本地 capture：OpenAI Chat-compatible、Responses、Anthropic、Google 分列，Ollama native 另标未测/真实可复核结果；每一项对照合法首发、失效零旧包、503与400/422重试/降级不多发，普通无观察按原语义。实际测到哪一层只签哪一层。每个新增接线独立 test/fix commit。

## W5｜最终门与回滚

- [ ] 唯一精确候选与原 B0 dev c08e27b8：238份固定同料、无 paths、同完整工具和模型投影（不是节选），Windows 冷/热、非模型、无原生/无LSP分组，准确性/分母、查询和实际首次发送端到端分别计量、RSS 峰值与主线程/交互。原热 p95 同时多 >25% 且 >10ms，或峰值RSS多 >16MiB/主线程额外 >20ms；任何授权/准确性疑问、合法完整体未送达、其他既有门禁不通过亦停。旧9eff仅正确性参考，绝不当慢基准；不报告样本不足的p95。
- [ ] 真正 Windows 开发版启动/退出/隔离 profile 重启；实测普通三模式、绑定/撤权、鼠标和输出无额外卡顿。独立全量、再在独立组合树同 P3-4 全量复验，结果如实呈现；两边都绿后才按已有授权分 PR，不代合并/发版。
- [ ] 只退役纯工作区首发的逐对象复核路径，不删除混合/附件/原审计仍在用的严格实现。回滚按以上本地颗粒 commit 逆序，恢复旧严格或明确不可用，绝不能为回滚放宽权限。
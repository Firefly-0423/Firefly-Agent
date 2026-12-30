# 命令沙箱施工计划

> **历史归档（2026-12-30）**：本文保留此前 MXC 方案、实施与验收记录；该独占后端和新包分发已退役，不应照此重新接入、构建或分发。现行受限 AI Shell 使用 Anthropic SRT 0.0.84；独立严格无人值守 Shell 无执行能力时明确拒绝，不降级到普通 SRT/Full/手动终端。现行说明见用户指南。

日期：2026-11-28
状态：施工中（第 1 步已完成，待审查）
规格：[docs/design/command-sandbox.md](../../design/command-sandbox.md)
负责人：`hotaru`

**目标：** 给 `run_shell` 增加一条严格、离线、按次容器化的执行通道，作为无人值守工作区授权启用 Shell 的前提；第一版只覆盖 Windows 11 x64。
**架构：** L1 `src/main/platform/command-sandbox/` 放策略、协议、收据与后端机制；L4 `src/main/agent/sandbox/` 做运行到执行的适配；调度结算在 L5，装配在 L6。严格通道与旧版 SRT 通道并存，选择严格后永不回退。
**不改的东西：** 第 10 步之前生产路径仍是旧版沙箱；完全访问档位的直接通道；审批流语义；默认 `shell` 取值（缺省与 `cmd` 仍是 CMD）；`FIREFLY_SRT` 对旧版通道的含义。

## 全局约束

- 不新增运行时依赖，直到第 3 步需要时按依赖流程单独评审（MXC 固定在 `28fbad40e17415c3c08eed8a4bbba0aac48725f5`）。
- 不读取其他产品的数据；不复制外部项目代码。
- 平台层只引用 `base` 与 `platform`（`src/main/layers.json`）。
- 放宽权限与沙箱规则的改动先开 Issue（开发流程 §6）。

## 文件清单

### 新建（第 1 步）
- `docs/design/command-sandbox.md`
- `docs/superpowers/plans/command-sandbox.md`、`command-sandbox-progress.md`
- `src/main/platform/command-sandbox/policy.ts`、`policy.test.ts`
- `src/main/agent/tools/builtin-tools/run-shell-legacy-plan-baseline.test.ts`

### 修改（第 1 步）
- `src/main/agent/sandbox/sandbox-exec.test.ts`（旧版档位映射基线）
- `docs/design/README.md`（索引）、`src/main/platform/AGENTS.md`（模块表）

## 施工包

每个步骤一个提交，一个 PR。

### 步骤 1：冻结旧版合同并定义严格策略
- [x] 1.1 旧版回归基线：`sandbox-exec.test.ts`、`run-shell-legacy-plan-baseline.test.ts`
  - 验证：`vitest run src/main/agent/sandbox src/main/agent/tools/builtin-tools`
- [x] 1.2 策略推导与测试：`policy.ts` / `policy.test.ts`
  - 验证：`vitest run src/main/platform/command-sandbox`
- [x] 1.3 设计文档、计划与进度、索引
**验收：** 策略表驱动测试、旧版基线、分层与类型检查通过；没有任何生产调用方。
**回退：** revert 该提交；无数据。

### 步骤 2：辅助进程协议与持久收据
文件：`platform/command-sandbox/{protocol,client,receipts}.ts`，`app/core-bootstrap.ts`。
- [ ] 2.1 帧协议与校验；2.2 持久收据（启动前写意图）；2.3 假辅助进程测试；2.4 服务只在测试与探测中可达。
**验收：** 畸形帧、伪造或过期收据、启动前持久化失败、EOF、防重放、权限持有均有测试。

### 步骤 3：Windows 离线 MXC
文件：`platform/command-sandbox/{windows,mxc-host}.ts`、`native/` 辅助程序、构建脚本、依赖与许可记录。
- [ ] 3.1 源码与产物固定；3.2 能力拒绝；3.3 精确的只读/读写映射；3.4 解释器选择；3.5 有界 I/O 与取消；3.6 无默认代理。
**验收：** 开发构建只经探测脚本启动。

### 步骤 4：Windows 原生验收（容器、生命周期、归因）
文件：`scripts/verify/command-sandbox/{windows-probe,unattended-acceptance}.mjs`、原生 helper 夹具、`platform/command-sandbox/mxc-host.ts` 及测试。
**验收：** 按负责人 2026-11-28 的围堵合同，围堵已验收、进程树退出与清理已确认时，`denialCoverage: "unavailable"` 按普通结果结算；可信拒绝即使退出码为 0 仍失败并暂停周期任务。资格逐 Windows 完整构建（含 UBR）、逐解释器，绑定 MXC 提交、helper/DLL 哈希与策略/根绑定版本。必测失败、缺证据不生成 `unattended-acceptance.json`，删除旧记录并非零退出；跳过的解释器不合格。
**入口：** `node scripts/verify/command-sandbox/windows-probe.mjs native/.cache/mxc/stage --unattended-acceptance`。独立验收 CLI 在 CommandRoot 持有无删除共享句柄时启动；普通 helper 只接受匹配记录与合格解释器，Main 不传验收参数。打包与标准用户复验仍属步骤 8。

### 步骤 5：域名代理（后续版本）
### 步骤 6：交互式 Shell 入口接入（带开关）
### 步骤 7：无人值守准入与结算（带开关）
### 步骤 8：Windows 打包与验收

本次施工只交付休眠功能的资源分发；生产启用保留在步骤 11。

- [x] prepare：复用清单匹配的 stage；缺失或不匹配时完整构建；从已验证 checkout 的 blob 复制并校验许可证。
- [x] 验收记录：复用 `makeRecord` 的必测矩阵契约，核对版本、时间戳与当前产物哈希；输出 valid/missing/stale，删除 stale 文件。
- [x] verify：校验固定提交/仓库、产物大小/哈希、许可证及可选验收记录；错误非零退出。
- [x] 两条 Windows package 入口在 electron-builder 前 prepare/verify，之后校验 unpacked 资源；精确 allowlist 分发四个必需文件和可选记录。
- [x] 临时目录假产物测试覆盖复用、重建、记录删除/保留、篡改拒绝；electron-builder 实际复制测试覆盖可选记录与无关文件排除。
- [ ] 沙箱外真实构建、NSIS 安装、标准用户完整矩阵、签名及旧版升级验证；补齐既有逐 crate 许可发布要求。

验证命令及环境限制记录于同名施工进度；本次改动不提交。
### 步骤 9：Linux 离线
### 步骤 10：Linux 代理与分发
### 步骤 11：启用合格配置
各步骤范围、文件与验收见设计文档第 9 节；开工前在这里展开成任务。

## 验收清单（全量）
- [x] 步骤 1 的策略与基线测试
- [ ] 步骤 2–11（见各步）
- [ ] 真机验证：打包版在标准用户下完成越界读写、链接、后代进程、取消、辅助进程死亡探测
- [ ] 严格启动失败时旧版与直接通道零启动（步骤 11）

## 回滚方案
关闭新的严格准入并对账进行中的执行；旧版通道保持原状。

## 待负责人决定
- 步骤 5 是否进入第一版之后的哪个版本。
- Linux 首个目标发行版（步骤 9 开工前）。
- 旧版 SRT 通道的退役时间（步骤 11 前）。

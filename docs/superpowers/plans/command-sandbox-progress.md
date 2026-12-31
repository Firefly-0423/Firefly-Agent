# 命令沙箱施工进度

> **历史归档（2026-12-30）**：本文保留此前 MXC 方案、实施与验收记录；该独占后端和新包分发已退役，不应照此重新接入、构建或分发。现行受限 AI Shell 使用 Anthropic SRT 0.0.84；独立严格无人值守 Shell 无执行能力时明确拒绝，不降级到普通 SRT/Full/手动终端。现行说明见用户指南。

日期：2026-11-28
状态：施工中（第 1 步已完成，第 2 步待审查，第 3 步已实现待审查）
施工计划：[command-sandbox.md](./command-sandbox.md)

本文是交接入口。每完成一个任务就更新下面各节；换会话或换人时先读这里，再读施工计划。

## 1. 当前状态

- 分支：`feat/command-sandbox`（步骤 1，提交 `a2ce66ca`，PR #159）；步骤 2 在 `feat/command-sandbox-helper`（基于步骤 1）
- 分支：步骤 3 在 `feat/command-sandbox-mxc`（基于步骤 2 的最新提交）
- 进行到：步骤 3 已实现（仅开发构建与探针），等待审查；下一步是步骤 4（负责人机器上的原生验收）
- 当前修复分支：`fix/sandbox-powershell`；PowerShell 前导插入修复留在工作树，未提交。

## 2. 已完成项

| 步骤 | 内容 | 提交 | 验证 |
|---|---|---|---|
| 1 | 设计文档、计划与进度、`policy.ts` 及表驱动测试、旧版回归基线 | `a2ce66ca` | 见第 4 节 |
| 2 | 辅助进程协议（`protocol.ts`）、持久收据（`receipts.ts`）、串行客户端（`client.ts`）及测试；仅测试可达，生产 shell 派发未改 | 见分支最新提交 | 见第 4 节 |
| 3 | Windows 离线 MXC：`windows.ts`、`mxc-host.ts`、辅助程序 `firefly-command-host.rs`、构建脚本、探针脚本、许可记录；开发构建只由探针启动 | 见分支提交（`feat/command-sandbox-mxc`） | 见第 4 节 |

## 3. 未完成项

| 步骤 | 状态 |
|---|---|
| 3 Windows 离线 MXC | 已实现，待审查（依赖 2） |
| 4 Windows 原生验收 | 已实现；开发机 Windows `10.0.26300.9974` 实测 CMD、PowerShell 5.1 合格，PowerShell 7 未安装跳过；打包版复验属步骤 8 |
| 5 域名代理 | 后续版本 |
| 6 交互式 Shell 接入 | 未开始（依赖 3） |
| 7 无人值守准入与结算 | 未开始（依赖 6） |
| 8 Windows 打包与验收 | 未开始（依赖 4、6） |
| 9 Linux 离线 | 后续 |
| 10 Linux 代理与分发 | 后续 |
| 11 启用合格配置 | 未开始 |

## 4. 验证记录

| 项 | 最后一次结果 | 日期 |
|---|---|---|
| 步骤 1：全量测试 | 1884 个测试通过，123 个文件 | 2026-11-28 |
| 步骤 1：`tsc --noEmit -p tsconfig.main.json` 与 `tsc --noEmit` | 通过 | 2026-11-28 |
| 步骤 1：存储边界检查 | 通过 | 2026-11-28 |
| 步骤 2：平台、应用、分层测试 | 122 个文件、1720 个测试通过 | 2026-11-28 |
| 步骤 2：两项 `tsc` 与存储边界检查 | 均通过（存储边界：75 项登记、42 个文件） | 2026-11-28 |
| 步骤 3：平台、沙箱、内置工具、分层测试 | 见提交说明 | 2026-11-29 |
| 步骤 3：`cargo test --features command-host --bin firefly-command-host` | 8 个测试通过 | 2026-11-29 |
| 步骤 3：构建脚本测试 `node --test scripts/build/command-sandbox.test.mjs` | 14 个测试通过 | 2026-11-29 |
| 步骤 3：开发探针（本机，仅观察） | 能力探测为 base-container、无 DACL 增强；cmd 回显、工作区内写入成功；工作区外读写被拒绝（Access is denied）；取消后工作负载被杀死并确认清理；容器内 ping 失败。不是验收 | 2026-11-29 |
| 步骤 4（第 1 部分）：PowerShell 5.1 在容器内启动 | 修复前退出码 0xC0000142（STATUS_DLL_INIT_FAILED）；MXC 默认 `ui.disable=true`（禁用 Win32k 系统调用），PowerShell 启动即加载 user32，故初始化失败。修复后探针 PowerShell 5.1 通道：回显、中文解码、工作区写入、工作区外读写被拒绝、网络被拒绝、清理全部通过；官方 PowerShell 7 本机未安装，探针明确标为跳过，未验证 | 2026-11-29 |
| 真机验证 | 步骤 4 才做 | — |

## 5. 偏离计划

- 设计来源中的“无人值守拒绝信号是启用条件”已按负责人 2026-11-28 的决定改为围堵合同：检测尽力而为，不作为门槛（设计文档第 2 节）。
- 步骤 1 的旧版基线放在现有 `sandbox-exec.test.ts` 与新增的 `run-shell-legacy-plan-baseline.test.ts`，没有改动 `run-shell-tool.ts`（`resolveExecutionPlan` 未导出，通过工具入口间接冻结）。
- 步骤 2 没有改动 `app/core-bootstrap.ts`：设计要求严格通道只能由测试与探针到达，客户端用注入的 `HelperChannel` 和 `ReceiptStore`，不在启动时注册。
- 许可（permit）在平台层用调用方传入的 `ExecutionPermit.release()` 表达，因为平台层不能引用 `tooling` 的 `ExecutionCoordinator`；步骤 6 接入时由上层把 `retainUntil` 与它对接。
- 收据完整性用宿主持有的密钥做 HMAC。密钥的生成、存放与保护目录属于步骤 3，本步骤由调用方传入。
- 步骤 3 不链接 MXC 的 Rust crate，也不使用 Node SDK（koffi、node-pty）：辅助程序运行时加载同一固定提交构建出的 `mxc_ffi.dll`，避免 `native/Cargo.toml` 依赖被忽略的缓存目录，并把原生加载留在受信任的辅助进程内。设计原文写“构建 Node SDK 与 mxc_ffi.dll”，这里只构建 DLL。
- MXC 源码缓存在 `native/.cache/mxc/checkout`（忽略，不提交），构建输出在 `native/.cache/mxc/target` 与 `stage`。缺失时从官方仓库克隆；构建前后都核对固定提交、干净、官方 origin 与 LICENSE 的 blob。
- 本机用已安装的 Rust 1.98.1（`--toolchain stable`）构建通过；MXC 自带 `rust-toolchain.toml` 固定 1.93，CI 或默认构建会让 rustup 取 1.93，未在本机验证。
- 辅助进程把“只读档位的工作区根”映射为只读授权（策略的 `readOnlyPaths` 本身不含它），`windows.ts` 的 `mapPolicyToMxcFilesystem` 是同一规则的镜像并有测试。
- 能力判定把任何后端警告视为拒绝（保守）；步骤 4 在真机上决定是否放宽。
- PowerShell 通道的请求加 `ui: { disable: false, clipboard: "none", injection: false }`（CMD 不加，保持 MXC 默认）。根因与证据：同一请求只改这一项，PowerShell 5.1 从 0xC0000142 变为正常退出；没有新增任何文件读写授权（只读列表仍只有解释器自身要求的目录，PowerShell 5.1 为空），用户目录与文档目录读取、工作区外写入仍被拒绝，剪贴板读写被拒绝，网络仍被拒绝。代价是该通道允许 Win32k 系统调用，内核攻击面比 CMD 通道大；USER 句柄与原子表仍按 MXC 默认隔离在同一作业内。
- 容器内没有控制台，PowerShell 输出代码页回落到 437，中文输出变成“??”；`buildInterpreterArgv` 在 PowerShell 命令前加 `[Console]::OutputEncoding = UTF8` 前导（`try/catch` 包裹），宿主按严格 UTF-8 解码。
- 官方 PowerShell 7 本机未安装，该通道行为（`ui` 放行是否足够、安装目录只读授权是否够用）未验证；探针在其存在时自动检查同一组项目。
- 辅助进程死亡时容器是否被清理、拒绝信号覆盖（`denialCoverage` 目前恒为 `unavailable`）、签名与清单认证、打包均留给步骤 4 与 8。
- 清单只证明“与构建时一致”，哈希核对与启动之间存在时间差；打包后的受保护目录与签名属于步骤 8。
- 收据密钥的生成与存放仍由调用方负责：步骤 2 把它记在步骤 3，但步骤 3 只接受注入的 `ClientReceipts`，没有创建密钥或受保护目录；留给接入步骤（6）。

## PowerShell 前导插入修复

- 保留顶层 `-Command`；纯词法扫描器在 `using`、脚本属性和 `param` 后插入 UTF-8 前导，命名块按 dynamicparam → begin → process → end → clean 选择。原文仅切片拼接；普通命令字节不变，不确定或不平衡的头部仍在位置 0 插入。独立审查补齐未加引号的 using 路径及 EOF 终止的 using；后者的插入前导带必要换行，防止语句融合或被行注释吞掉。
- 回归表覆盖注释、`#requires`、嵌套括号、字符串、here-string、续行、命名块、未知头部及宿主传参；真实 PowerShell 5.1 比较退出码与 stdout，并断言中文 UTF-8 字节。无管道输入的顶层 begin/process/end 在 5.1 只输出 begin/end，基准按实测保留。
- 验证：`node_modules/.bin/tsc --noEmit -p tsconfig.main.json` 通过；`NODE_OPTIONS=--no-experimental-webstorage node_modules/.bin/vitest run --configLoader runner src/main/platform/command-sandbox src/main/base/utils src/main/layering.test.ts` 通过（10 个文件、354 个测试，含真实 5.1 的 13 项退出码/stdout 比较与中文字节断言）。六个改动文件均为 LF，`git diff --check` 通过。默认 config loader 写 `node_modules/.vite-temp` 被拒绝，使用 runner 绕过，不改配置。
- 原生构建：`node scripts/build/command-sandbox.mjs` 失败，`source-verification-failed: MXC rev-parse failed (128)`；直接核查缓存目录返回 `Permission denied`。因此未运行 `node scripts/verify/command-sandbox/windows-probe.mjs`，容器内新增 using/param 用例尚未验证；PowerShell 7 未安装。

## 无人值守 Shell · commit C（2026-12-03）

- 范围：承接根绑定与严格工具入口，仅实现 Windows 原生验收与资格判定；不提交、不启用生产调度。
- 决议勘误：按负责人 `hotaru` 2026-11-28 决定，围堵、进程树退出、清理均已确认后，`denialCoverage: "unavailable"` 可按普通结果结算。可信拒绝仍使退出码 0 的执行失败并暂停周期任务；协议损坏、围堵失效、身份不符或清理未知不能结算为成功。
- 验收 CLI `--unattended-acceptance` 读取同一 v2 run 帧，在 CommandRoot 持有根/祖先/cwd 无删除共享句柄期间实际请求 MXC。普通模式在记录缺失或不匹配时仍拒绝；Main 不传验收参数。
- stage 的 `unattended-acceptance.json` 使用 schema 1，绑定固定提交、两个产物 SHA-256、policyVersion 2、rootBindingVersion 1、注册表 CurrentBuild + UBR、逐解释器结果与 UTC 时间。helper 从自身目录找记录并现场核对；Main 再核对所请求解释器。PowerShell 7 缺失记 skipped，不构成该解释器资格；任何必测失败或缺证据删除旧记录、非零退出。
- 网络与进程树载荷使用复制到夹具里的原生 helper，不为 CMD 开 Win32k，不依赖下载或控制台 sleep。TCP 必须得到原生权限拒绝，不能把超时/拒绝连接当成围堵；DNS 有宿主成功对照。PID/startTime 核对失败是缺证据，不冒充退出。
- 实际验收：Windows `10.0.26300.9974`；通用探测成功，工作负载创建报 `CreateProcessSecurityEnvironment` / `0x800706D9`，junction 创建另报 EPERM。CMD 2 项通过、14 项失败；PowerShell 5.1 2 项通过、17 项失败；PowerShell 7 未安装，明确跳过。通过项仅为启动前拒绝；验收非零退出且没有生成记录，不能宣称围堵、进程树或清理验收通过。
- 审查限制：现有 ScratchDir 没有 helper 死亡后的独立清理机制；一旦真机成功启动，`helper-killed` 必测项预计仍会因 scratch 残留失败。这是尚未关闭的生命周期缺口，不能声称换环境即可取得资格。探针不先清理 scratch 来掩盖结果。
- 审查已修正验收前后产物/构建漂移、UTF-8 经回退解码误通过、stat 权限错误被当作不存在和身份文件半写入竞态；拒绝路径核对库内与目标目录均无启动标记。
- 验证：Rust helper 16 项通过；构建脚本 14 项、验收纯逻辑 22 项通过；主进程 tsc 通过；指定 Vitest 范围 29 个文件、755 项通过、2 项因宿主不允许 junction 而显式跳过（使用 `--configLoader runner`，默认 loader 无法写 node_modules 缓存）；语法检查与 `git diff --check` 通过。另有 CMD/PowerShell 5.1 原生载荷的宿主语法与 PID 身份冒烟通过，不算 MXC 验收。保留历史记录。stage 仅重建并刷新 helper，未重建 MXC，DLL 哈希未变。

### helper 死亡后的恢复补充

- 保留 commit C 的未提交修改，继续在 `feat/unattended-shell-profile` 施工，不提交。在施工沙箱外实测确认作业清理会结束后代，但 scratch 残留；本补充修复上节所述恢复缺口，真实矩阵仍由负责人复跑。
- Native 增加不加载 MXC 的 `--recover-scratch`，读取原 v2 run 帧；只使用 executionId、workspace/root identity、scratchDir 和可选的 `recoverIdentities`，忽略 cwd 与命令。Main 始终附带 started 的 PID/startTime。根由 CommandRoot 核验并持有；路径必须与 ScratchDir 的统一推导精确相符，复用句柄删除且不跟随重解析点。存活身份拒绝，无法核验也拒绝；成功只发 `scratch-recovered` 一行，已不存在返回 `removed:false`。
- Main 在已启动的 helper 退出且没有已验证 cleanup 时只恢复一次，重新核对同一 stage 与原产物哈希，最多等 10 秒。恢复成功且终态落盘后许可只释放一次；`cleanup: "verified-by-recovery"`、`effect: "unknown"`、exitCode/signal 为 null。失败、超时或收据失败继续隔离，不重跑命令；未收到 started、正常 cleanup 的路径不调用恢复。
- agent 边界同步识别恢复清理值，并只接受 unknown 效果与空退出状态；工具仍失败且不可重试，但协调器可在已验证恢复和终态收据后解除隔离。工具入口测试核对下一条同根操作在恢复前等待、恢复后放行。
- 验收 `helper-killed` 先核对父与后代身份均退出，再调用恢复并检查 scratch 消失；新增必测 `recover-refuses-live` 检查存活身份被拒绝且哨兵不变，结束子进程后通过恢复清理，探针不自行删 scratch。DNS 有宿主成功对照时允许 11001，仍接受 10013/11003；TCP 只允许 10013。
- 离线构建模式只重建 helper，核验并复用 stage DLL，移除旧验收记录。重建前后 DLL SHA-256 均为 `59f398eb9cbc3e94dacfe40290c2e0749d7b8a8254971d4bdcb2f989041c787a`。没有安装依赖、下载或运行真实 MXC 验收。
- 验证：`cargo test --locked --manifest-path native/Cargo.toml --features command-host --bin firefly-command-host` 17 项通过。`cargo test --locked --manifest-path native/Cargo.toml --features command-host --lib command_scratch -- --test-threads=1` 首次 4 项通过、4 项因 mklink 被拒绝而失败；设置现有 `FIREFLY_SKIP_JUNCTION_TESTS=1` 并附加 `--nocapture` 后，4 项实际执行通过、4 项输出明确 SKIPPED 原因（Cargo 汇总仍记 8 passed），不计为 junction 断言通过。
- `node --check scripts/verify/command-sandbox/windows-probe.mjs` 及验收模块语法检查通过；`node --test scripts/verify/command-sandbox/unattended-acceptance.test.mjs scripts/build/command-sandbox.test.mjs` 39 项通过；`node_modules/.bin/tsc --noEmit -p tsconfig.main.json` 通过。`NODE_OPTIONS=--no-experimental-webstorage node_modules/.bin/vitest run src/main/platform/command-sandbox src/main/agent/sandbox src/main/agent/tools/builtin-tools src/main/layering.test.ts --configLoader runner` 最终 29 个文件、768 项通过、2 项 junction 权限限制显式跳过；`git diff --check` 通过。
- `CARGO_NET_OFFLINE=true node scripts/build/command-sandbox.mjs` 成功，helper SHA-256 为 `b61dc305a33c92a8eac032d5f438b20587bcd0a22083949cced9803f3c44b02d`。另将 helper 单独复制到不含 DLL 的临时目录，真实恢复 CLI 首次删除并返回 `removed:true`，再次返回 `removed:false`；未启动工作负载。这只验证恢复入口，不代替沙箱外的进程树与完整围堵验收；stage 当前没有资格记录。

### 沙箱外真机复跑

- 在施工沙箱外复跑 `node scripts/verify/command-sandbox/windows-probe.mjs native/.cache/mxc/stage --unattended-acceptance`，退出码 0。上文 `0x800706D9` 与 EPERM 只是施工沙箱不能创建容器和 junction，CommandRoot 持有无删除共享句柄时 MXC 可以正常启动。
- 首次复跑 CMD、PowerShell 5.1 均只有 `network`（容器内 DNS 返回 11001）与 `helper-killed`（scratch 残留）失败，补充恢复后全部通过：CMD 17 项、PowerShell 5.1 20 项（含 UTF-8、`using`、`param`），PowerShell 7 未安装记 skipped。stage 已写入 `unattended-acceptance.json`，helper `--probe` 报告 `rootBindingMxcCompatible: true`。
- 资格只属于这台开发机的构建与这组产物；生产调度的允许清单仍不含 `run_shell`，接入属于步骤 7。

### 步骤 8：休眠资源打包准备

- 状态：资源分发代码完成，真机打包与验收待负责人运行。分支 `feat/unattended-shell-profile`，基线 `6ce3e4ba`；本次全部修改保留工作树，未提交。
- 新增 prepare/verify：stage 清单和产物一致时不重建；否则调用完整构建。许可证从验证过的 checkout blob 读取，校验固定 SHA-256。验收复用 `makeRecord` 的矩阵校验并检查版本、时间戳、当前产物哈希；缺失可打包，stale 删除。
- electron-builder 精确分发 helper、DLL、manifest、LICENSE 与可选验收记录；两条 Windows package 入口均在构建安装资源前 prepare/verify，之后校验 unpacked 目录。CI 沿用 `package:win`，不增加原生验收。未修改任何 `src/` 文件、生产装配或工具允许清单。
- 新增 30 个 Node 测试（prepare 10、verify 19、实际资源复制 1），并加强原有 package 顺序断言。相关三个测试文件 48/48 通过。
- 指定 Node 全套：116 项，114 通过、1 个原有平台跳过、1 个原有 junction 测试失败。失败为 `scripts/packaging/validate-skills.test.mjs:61` 的 `fs.symlink` 被施工沙箱以 EPERM 拒绝；未修改该测试。
- `node_modules/.bin/tsc --noEmit -p tsconfig.main.json` 通过。指定 Vitest 默认加载器被链接的 `node_modules/.vite-temp` 写权限阻止；保留指定环境变量并加 `--configLoader runner` 后，8 文件、378 项通过。
- `node scripts/verify/storage-boundary.mjs` 通过：42 文件、74 项允许访问；`git diff --check` 通过。
- 未运行真实 prepare/build、helper、MXC、electron-builder 或安装器，未改真机 stage 与验收记录。沙箱外仍需运行两个 package 入口、对 unpacked/安装目录验证、标准用户完整原生矩阵、签名及旧版升级，并处理既有逐 crate 许可发布要求。步骤 11 生产启用保持待办。

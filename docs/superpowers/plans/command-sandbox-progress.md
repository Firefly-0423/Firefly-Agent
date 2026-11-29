# 命令沙箱施工进度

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
| 4 Windows 原生验收 | 未开始（依赖 3） |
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

# 命令沙箱（严格通道）设计

- 状态：设计提案（负责人已确认四项决定，2026-11-28；第 1 步随本文提交）
- 日期：2026-11-28
- 负责人：`hotaru`

> **范围原则**：本文只规定新增的“严格通道”。在第 11 步启用之前，生产路径继续走现有的旧版沙箱（`src/main/agent/sandbox/sandbox-exec.ts`），已有交互式 Shell 的行为一律不变。选择严格通道后，任何失败都不得回退到旧版或直接执行。

## 1. 目标与范围

### 1.1 目标

给 `run_shell` 增加一条由 Firefly 自己决定可读写范围的执行通道：每条命令在独立的系统容器里运行，容器内只能访问本次授予的目录，不能联网。这条通道是“无人值守工作区授权”（插件定时任务在授权文件夹内自动执行命令）启用 Shell 的前提，也供交互式的“只读”和“请求审批”档位选用。

### 1.2 后端

Windows 使用微软 MXC `ProcessContainer`，从固定的源码提交 `28fbad40e17415c3c08eed8a4bbba0aac48725f5` 构建，每次执行创建一个容器（后续步骤实现）。选择严格通道后，后端缺失、能力不满足或辅助进程失败，都直接拒绝，不回退到旧版 SRT 通道或直接执行；`FIREFLY_SRT=0` 同样不能触发降级。

### 1.3 本版不做

- 域名白名单与代理：第一版沙箱命令完全离线（第 5 步另行评估）。
- macOS、Linux、Windows 10、Windows ARM64 的严格通道：全部拒绝（Linux 在第 9、10 步以 bubblewrap 单独推进）。
- 受管工作区副本：不为隔离硬链接复制工作区。
- 改变完全访问档位：它继续使用现有直接通道。

## 2. 负责人决定（2026-11-28）

1. **无人值守 Shell 的安全合同是“围堵”。** 越界访问必须被围堵住；后端给出可信的拒绝信号时，本次运行记为失败并暂停周期任务；没有可信信号时，这次运行仍然被围堵并按普通结果记录，不声称“什么都没有尝试过”。越界检测是尽力而为，不是启用条件。
2. **工作区内已存在的硬链接按工作区内处理。** 授予一个文件夹，等于授予其中所有文件名，包括指向工作区外同一文件对象的硬链接。这是已知限制，授权界面和文档必须写明；不做受管副本。
3. **网络：** 第一版沙箱命令完全离线，没有域名代理；域名白名单放到后续版本。
4. **范围：** 第一版仅 Windows 11 x64。受限通道支持官方安装的 PowerShell 7（不含 Microsoft Store / WindowsApps 版本）、CMD、PowerShell 5.1。Store 版 PowerShell 和 Git Bash 只能在完全访问档位使用。macOS、Linux、Windows 10、ARM64 拒绝严格通道（Linux 之后单独做）。

## 3. 平台与解释器矩阵

| 宿主 | 严格通道 | 拒绝代码 |
|---|---|---|
| Windows 11 x64（构建号 22000 起） | 提供（后续步骤逐构建验证） | — |
| Windows 10 或构建号缺失 | 拒绝 | `host-windows-version-unsupported` |
| Windows ARM64 | 拒绝 | `host-architecture-unsupported` |
| macOS、Linux、其他 | 拒绝 | `host-platform-unsupported` |

| 解释器 | 受限通道 | 要求 |
|---|---|---|
| CMD | 支持 | 位于 `<系统目录>\System32\cmd.exe` |
| PowerShell 7 | 支持 | 官方安装，位于 `<Program Files>\PowerShell\7\pwsh.exe` |
| PowerShell 5.1 | 支持 | 位于 `<系统目录>\System32\WindowsPowerShell\v1.0\powershell.exe` |
| PowerShell 7（Store / WindowsApps） | 仅完全访问 | `interpreter-full-access-only` |
| Git Bash | 仅完全访问 | `interpreter-full-access-only` |
| 其他 | 不支持 | `interpreter-unsupported` |

解释器路径必须与上表的固定位置逐字相符（不区分大小写）；WindowsApps 别名或复制到别处的可执行文件被 `interpreter-not-official-install` 拒绝。

## 4. 职责与接口

### 4.1 分层与位置

策略与后端机制放在 L1 `src/main/platform/command-sandbox/`，只引用 `base` 与 `platform` 内部（本层规则见 `src/main/platform/AGENTS.md`）。运行到执行的适配（L4 `src/main/agent/sandbox/`）、授权与调度结算（L5）、服务注入与启动清理（L6）由后续步骤接入。第 1 步只新增纯函数，没有任何调用方。

### 4.2 策略推导（本步骤交付）

`policy.ts` 导出：

- `deriveCommandSandboxPolicy(request)`：由一次运行的资源请求推导每次执行的不可变策略，成功返回 `{ ok: true, policy }`，拒绝返回 `{ ok: false, code, detail }`。纯函数，无 I/O，路径按 Windows 语义（`path.win32`）处理，结果与宿主无关。
- `evaluateSandboxHost(host)`、`interpreterLaneFor(kind)`：平台矩阵与解释器矩阵。

请求包含：策略来源（现有 `AgentFileAccessLevel`，或“无人值守工作区”档）、宿主事实、主进程持有的规范工作区根、可选 `cwd`、执行标识、运行时只读目录、解释器、受保护路径（Firefly 数据目录、安装目录、辅助程序路径）和请求的域名。

### 4.3 档位映射

| 来源 | 工作区 | 可写范围 | 网络 |
|---|---|---|---|
| `read-only` | 只读 | 仅本次临时目录 | 全部拒绝 |
| `per-action`（审批后） | 读写 | 工作区根 + 临时目录 | 全部拒绝 |
| 无人值守工作区档 | 读写 | 工作区根 + 临时目录 | 全部拒绝 |
| `full` | — | 不进入严格通道（`full-access-is-direct`） | — |

无人值守工作区档是运行本地的策略，不新增全局 `AgentFileAccessLevel`。

### 4.4 输出策略

`CommandSandboxPolicy` 固定字段：`version`、`lane: "strict"`、`fallback: "never"`、档位、执行标识、工作区根与访问方式、`cwd`、临时目录（`<工作区>\.firefly-sandbox-tmp\<执行标识>`）、排序去重后的只读路径、可写路径、`network: { mode: "deny-all" }`、解释器。路径列表是冻结的。

### 4.5 路径规则

- 只接受盘符绝对路径；UNC、设备路径（`\\?\`）、相对路径、`..` 段、备用数据流、保留设备名、尾部点或空格、8.3 短名一律以 `invalid-path` 拒绝；盘符统一为大写，比较不区分大小写。
- 整个磁盘根目录不能作为工作区（`workspace-too-broad`）。
- `cwd` 必须在工作区内，按路径段比较，不会因名字前缀相同而放行（`cwd-outside-workspace`）。
- 工作区与受保护路径任何方向的包含或相等都拒绝（`workspace-overlaps-protected-path`）。
- 运行时只读目录与工作区重叠（`runtime-path-overlaps-workspace`），或与受保护路径重叠（`runtime-path-overlaps-protected-path`），拒绝；被其他只读目录覆盖的条目去掉。
- 非空域名请求一律拒绝（`domain-access-unavailable`）。

## 5. 状态与副作用

策略推导没有状态、没有 I/O、没有持久化。临时目录只是策略里的一个路径；创建、清理和收据属于第 2 步及以后。第 1 步不改动任何现有文件的运行行为，只给旧版映射补回归测试。

## 6. 关键路径

| 路径 | 行为 |
|---|---|
| 正常 | 宿主合格、解释器合格、路径规范且不重叠 → 返回策略；后续步骤启动容器执行，使用策略里的路径。 |
| 失败 | 任何一项不满足 → 带稳定代码的拒绝，调用方不得启动命令，也不得改走旧版或直接通道。 |
| 取消 | 策略阶段无可取消的工作；取消与超时由第 2、3 步的辅助进程和执行契约处理（取消时终止容器内进程树并确认清理）。 |
| 重试 | 策略是纯函数，同样的输入得到同样的结果；重试不改变策略。执行层不自动重放（第 2 步的收据区分“未启动”和“结果未知”）。 |
| 越界与围堵 | 越界访问被容器拒绝；可信信号存在时失败并暂停周期任务，不存在时按普通结果记录（决定 1）。 |

## 7. 后端与围堵的限制

- 硬链接：工作区内已存在的硬链接按工作区内处理（决定 2）。通过硬链接，命令可以读写工作区外的同一文件对象。授权界面需提示，不做受管副本。
- 越界检测尽力而为：stdout/stderr 只作诊断，不作为越界证据；只有后端或可信预检给出的事件才能把运行记为失败。
- 离线只约束沙箱内的命令；命令输出仍会作为工具结果进入模型上下文。

## 8. 验证

- 策略：`pnpm test src/main/platform/command-sandbox`（档位映射、只读/读写、临时目录、解释器矩阵、宿主矩阵、路径别名、重叠、网络默认）。
- 旧版回归基线：`src/main/agent/sandbox/sandbox-exec.test.ts` 的 “Legacy permission-level contract baseline”，以及 `src/main/agent/tools/builtin-tools/run-shell-legacy-plan-baseline.test.ts`（档位 × 沙箱结果 → 执行通道，含 `per-action` 在沙箱 disabled 时直接执行这一既有行为）。
- 依赖方向：`pnpm test src/main/layering.test.ts`；类型检查：`pnpm exec tsc -p tsconfig.main.json --noEmit`；落盘边界：`pnpm run check:storage-boundary`。
- 原生与打包验收（第 4、8 步）：真实容器里的越界读写、链接、后代进程、取消、辅助进程死亡；打包版在标准用户下重复。

## 9. 十一步施工计划

每一步一个提交；第 10 步之前生产调度保持旧版路径。详细任务见 [施工计划](../superpowers/plans/command-sandbox.md)，进度见 [施工进度](../superpowers/plans/command-sandbox-progress.md)。

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | 冻结旧版合同并定义严格策略（本文、策略模块、回归基线） | 策略表驱动测试与旧版基线通过，无调用方 |
| 2 | 辅助进程协议与持久收据 | 假辅助进程覆盖畸形帧、伪造或过期收据、启动前持久化失败、EOF、防重放 |
| 3 | Windows 离线 MXC | 源码与产物固定、能力拒绝、精确的只读/读写策略、解释器选择、有界 I/O、取消、无代理 |
| 4 | Windows 离线与越界信号的原生验收 | 容器、生命周期、归因三类验收；信号缺失时只影响无人值守资格 |
| 5 | 逐次执行的域名代理（后续版本） | 端点强制、放行与拒绝、私有地址拦截、代理死亡清理；探测失败则能力保持关闭 |
| 6 | 两个交互式 Shell 入口接入（带开关） | 显式与默认 CMD、方言协商、审批绑定、计划模式、超时、前后台共用启动器；生产仍用旧版 |
| 7 | 无人值守准入与结算（带开关） | 计时器与立即运行共用关口、旧行、降级与撤销、可信越界信号使运行失败并暂停 |
| 8 | Windows 打包与验收 | `package:win:dir`、`package:win`、签名与哈希、标准用户、旧版升级 |
| 9 | Linux 离线（bubblewrap） | 挂载、命名空间、EOF 前不放行、清理 |
| 10 | Linux 代理与分发 | 套接字与中继测试、缺少依赖时的行为 |
| 11 | 启用合格配置 | 合格的 Windows 主机先开放交互式严格档位；无人值守 Shell 仅在合同通过后启用；失败的严格启动零回退 |

## 10. 回退

第 1 步只新增未被引用的模块、测试和文档，`git revert` 该提交即可，不留数据。

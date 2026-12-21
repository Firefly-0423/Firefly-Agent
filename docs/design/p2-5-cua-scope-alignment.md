# P2-5 CUA 收敛范围对齐与蓝图归档

基线：`origin/dev@879dae8b`（分支 `feat/p2-5-cua-convergence`）

## 1. 四级降级路由判定顺序

确定性路由判定器 [cua-route-advisor.ts](../../src/main/platform/computer-use/cua-route-advisor.ts) 定义并强制以下优先顺序：

1. `L1_STRUCTURED`：受治理的结构化接口（API / CLI / LSP / MCP）。
2. `L2_BROWSER_CDP`：受治理的内置浏览器 CDP 通道。
3. `L3_BACKGROUND_UIA`：受治理的后台 UIA 通道（不抢焦点、按窗口绑定）。
4. `L4_FOREGROUND_VISION`：仅在显式批准且前三层不可用时使用的前台视觉兜底。

硬约束：
- 仅依据调用方提供的目标类型、能力与既有授权作纯判定，全部走既有治理执行链，`governedExecutionRequired: true`、`elevatesPrivilege: false`（L1–L3 不赋予更高权限）。
- 目标为 `desktop_window` 或 `preferBackground: true` 且后台不可用/未授权时，100% 返回 `state: "background_unavailable"` 与 `fallbackBlocked: true`，绝不自动切至 `L4_FOREGROUND_VISION`。
- `intent === "shell_gui_simulation"` 一律拒绝（`reasonCode: "shell_gui_simulation_forbidden"`），明确禁止用 Shell 模拟桌面 GUI 操作。
- 每次判定均输出结构化 `reasonCode`、`reason`、`rejectedTiers` 供审计记录。
- 工具描述同步声明该优先顺序：[desktop-control-tool.ts](../../src/main/agent/runtime/desktop-control-tool.ts)（不改动权限或执行契约）。

生产执行按具体操作匹配通道。工具运行时在权限复核通过后，按 Main 注册的工具实现选择 L1（本轮接入 `read_file`、`write_file`、`lsp`、`fetch_url`）。右侧浏览器服务在会话、动作和目标授权检查通过后选择 L2，DOM 写入还要求当前运行的有效观察快照。桌控 owner 使用实际桌控授权选择 L3 或 L4。四层共用判定器，动作失败后不会跨通道重发。

对同一个明确的观察目标，工具调度前先绑定到受治理接口：`observe + target=file + path` 走 `read_file`，`observe + target=browser_page + browserId` 走 `browser_workspace`。原调用 ID 与目标绑定不变。模型历史保留原始声明及厂商原生回放数据，结果用原工具名配对，执行记录保留实际工具和结果。工具缺失、授权失败或目标失效都不改成整屏采集。整屏观察继续要求前台授权，审计记录 `full_display_observation` 与低层排除原因。后台窗口观察继续绑定用户选中的窗口，后台授权失效时不转为整屏。像素写入与结构化写入无等价关系，因此不跨通道改写或重放写入动作。

## 2. 已覆盖项与源码 / 测试证据

| 蓝图项 | 实现与边界说明 | 源码 / 配置证据 | 测试证据 |
| --- | --- | --- | --- |
| 24h 会话授权与单次任务后台授权 | 主进程内存权威，持久授权 TTL 固定 24h（`ttl = 24 * 60 * 60 * 1000`），三月七后台任务授权 `DESKTOP_TASK_TIMEOUT_MS = 180_000` 且仅存内存；过期/切换模式立即撤销并触发 `AbortController`。 | [desktop-control-grant.ts](../../src/main/platform/computer-use/desktop-control-grant.ts) | [desktop-control-grant.test.ts](../../src/main/platform/computer-use/desktop-control-grant.test.ts) |
| `0.73.1` 禁抢焦点约束 | 固定 `cua-driver` 版本 `0.73.1`（`ae2bd1d0ffc2eedb327f4169e220c1bdb059bbc1`）；`backgroundCommand` 强制 `scope: "window"`、`delivery_mode: "background"`，禁止带 `element_token` 的 `scroll`（规避 `scroll.rs` 抬窗恢复分支），仅放行已证明 PostMessage 路径的 Chromium `Button` 点击及非 Web `Edit`/WPF `set_value` 文本输入。 | [cua-protocol.ts](../../src/main/platform/computer-use/cua-protocol.ts) / [cua-v0.73.1.json](../../src/main/platform/computer-use/cua-v0.73.1.json) / [background-executor.ts](../../src/main/platform/computer-use/background-executor.ts) | [cua-driver.test.ts](../../src/main/platform/computer-use/cua-driver.test.ts) / [background-executor.test.ts](../../src/main/platform/computer-use/background-executor.test.ts) |
| 原生急停与析构抬键 | `Held` 实现 `Drop`，在 EOF、失焦、拖拽中断或 panic 时通过 `release_pending` 逆序重发最多 3 次抬键并设置 `RELEASE_FAILED` 标记；配合原生接管监听与紧急停止控制链。 | [firefly-desktop-input.rs](../../native/src/bin/firefly-desktop-input.rs)（`impl Drop for Held` / `release_pending`） | `firefly-desktop-input.rs` 内置单测 `release_pending`；[emergency-stop.test.ts](../../src/main/platform/computer-use/emergency-stop.test.ts) / [takeover-listener.test.ts](../../src/main/platform/computer-use/takeover-listener.test.ts) |
| 红点临时标记 | 前台单击成功（`delivered` / `confirmed`）后仅在内存中暂存 `lastClick` 坐标，下一次抓帧时调用 `mark_click` 绘制裁剪且不遮挡中心的圆环回执，随帧消费即清空（`this.lastClick = undefined`），不落盘整屏原图。 | [foreground-executor.ts](../../src/main/platform/computer-use/foreground-executor.ts) / [firefly-desktop-input.rs](../../native/src/bin/firefly-desktop-input.rs)（`pixels` / `mark_click`） | `click_ring_is_clipped_and_does_not_obscure_the_center`；[foreground-executor.test.ts](../../src/main/platform/computer-use/foreground-executor.test.ts) |
| `app.isPackaged` 门禁 | 仅在 `win32`、非打包（`packaged: false`）且 `development` 配置下开放桌面控制模式；`tool-runtime` 与 `run-preparation` 同步校核 `app.isPackaged === false`。 | [desktop-control-availability.ts](../../src/main/platform/computer-use/desktop-control-availability.ts) / [default-dependencies.ts](../../src/main/app/default-dependencies.ts) / [tool-runtime.ts](../../src/main/agent/runtime/adapter/tool-runtime.ts) / [run-preparation.ts](../../src/main/agent/runtime/adapter/run-preparation.ts) | [desktop-control-availability.test.ts](../../src/main/platform/computer-use/desktop-control-availability.test.ts) |
| 四级降级路由判定器 | `L1_STRUCTURED` → `L2_BROWSER_CDP` → `L3_BACKGROUND_UIA` → `L4_FOREGROUND_VISION` 纯判定器，严禁后台失败自动切前台与 Shell 模拟 GUI，并输出结构化审计原因。 | [cua-route-advisor.ts](../../src/main/platform/computer-use/cua-route-advisor.ts) / [desktop-control-tool.ts](../../src/main/agent/runtime/desktop-control-tool.ts) | [cua-route-advisor.test.ts](../../src/main/platform/computer-use/cua-route-advisor.test.ts) / [desktop-control-tool.test.ts](../../src/main/agent/runtime/desktop-control-tool.test.ts) |

## 3. 延期项（本轮明确未实现）

以下蓝图项未在 `feat/p2-5-cua-convergence` 中实现，列为后续阶段延期项：

- `0–1000` 归一化坐标合同（当前前台仍使用编码图像原图像素 `x,y`，见 `foreground-executor.ts` 的 `imageSize` / `physicalAction`）。
- `zoom_region` 局部放大观察动作。
- `click_and_type` 及复合批处理动作（当前单步单动作执行、每次回传新观察）。
- 可插拔 Grounder / SoM（Set-of-Mark）弱视觉辅助定位层。

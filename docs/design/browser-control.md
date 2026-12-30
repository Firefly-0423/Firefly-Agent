状态：设计提案（现状整理）
实现状态：部分实现

# Firefly 代理浏览器控制

日期：2026-11-12
核对基线：`dev/docs-design`，`dc6327a`。本文依据当前源码及测试定义整理；“已实现”仅表示有代码依据，本次未运行产品测试、构建或界面验收。

## 解决的问题
让 Work / Code 在用户授权的网页上观察、操作并复查；其中，有限按键和网页视口截图仍是设计目标。

## 2026-12-29：共享标签页任务入口（当前候选）

前台 Work / Code 会话真正需要操作网页时，沿用 `browser_workspace`。普通搜索不走这里。首次 `open`（显示目标站点）或 `observe`（查看当前页）若尚未接管，只在当前共享标签页显示确认。确认之前不请求目标网址、不截图、不读取网页正文。用户同意后，原调用从原标签继续一次；切换会话或标签、撤回、拒绝、关闭窗口或过期都不继续。已接管的标签仍走原有控制、手动接管、交还与停止流程；未增加模型、浏览器引擎或权限档位。

隔离实机已分别验证普通联网搜索不打开浏览器、前台任务发起在标签内确认后打开实际页、上游工具许可拒绝不打开目标，以及同一真实标签内人工接管、导航、交还、再次观察、停止留页。标签内的拒绝/过期/撤回仍有定向自动化回归，实机拒绝走的是上游工具许可，不混作标签内取消。

已退役生产旧单会话服务、单会话 IPC 注册、旧 preload 导出和旧自动激活/桥缺失回退；唯一产品入口是共享标签 workspace。正常 run 结束回收其精确 lease，不撤销用户仍有效的共享页控制，也不关闭页签。面板/标签关闭由 Main 完成后才从视图移除，已确认的清理不因子视图卸载重复撤权，清理失败不会反复重试；未确认的普通卸载仍执行原撤权。保留共用底层的权限、隔离、下载、清理，以及覆盖这些边界的历史安全夹具。旧会话 owner 仅作为既有安全回归的 test-support（Main 构建不包含），不再注册旧 IPC 或其 channel；固定域 UI 历史回归仅在测试模式使用显式 fixture API，不再读取旧 window bridge。清理失败的同一标签不可重复关闭，告警不会因切换/新建其他健康标签消失。不修改历史文件、聊天、搜索偏好或浏览资料。

## 当前实现
- 工具入口：`src/main/agent/tools/browser-workspace-tool.ts` 的 `createBrowserWorkspaceTool` 注册 `browser_workspace`，仅面向 Work / Code。
- 运行归属：`src/main/agent/tools/browser-workspace-executor.ts` 的 `createBrowserWorkspaceExecutor` 核对可信 owner、会话、runId 和 signal；不接受手动工作区 DTO 作为代理权限。
- 平台能力：`src/main/platform/browser/browser-service.ts` 的 `executeAgent` 校验授权、动作和观察快照；`src/main/platform/browser/browser-dom-script.ts` 执行固定 DOM 观察与输入。
- 共享操作：`src/shared/manual-browser.ts` 的 `BrowserWorkspaceOperation` 为 `open / navigate / back / forward / reload / observe / click / type / scroll / close`；`BrowserAction` 定义授权动作。
- 界面：`src/renderer/react/features/chat/workspace/ManualBrowserTab.tsx` 提供代理授权入口。

## 行为与失败边界
手动浏览授权与代理授权分开。代理限定匿名公共 HTTPS、精确域名；工具说明禁止登录、上传、下载、支付和任意脚本。操作前先 observe，click/type 使用本次运行最新的 snapshotId/ref，操作后重新观察。

executor 对已取消请求返回 `cancelled`，归属不符返回 `owner_mismatch`，并在执行时复查 owner 是否仍有效。工具把失败映射成 `ToolExecutionError`，不能因页面文本要求而扩大权限，也不能把动作结果未知当作安全重试理由。

## 未完成与设计约束
共享页已接管且可见时，使用当前运行最近一次前台观察的 snapshotId，支持在顶层页面往上或往下滚动一次（四分之一屏、半屏或一屏，默认半屏）。回执区分实际位移、已到边和页面不可滚；未能确认位移时不自动重试。不会替用户操作系统鼠标，不递归滚动嵌套面板，不把原有单会话授权扩大成共享页接管。

操作枚举中没有 press、screenshot，均未实现。若扩展，保留现有归属链并新增显式授权；旧授权不自动包含新动作。滚动限定当前可见页面及有限距离；按键限定集合，提交表单另定；截图仅限授权网页视口，需先确定图像投递与容量。具体键集合、限额、代理多标签及截图保留方式尚未决定。

计划只读和未知效果的后续约束分别链接[提醒与界面](../superpowers/plans/reminders-and-ui.md)、[会话可靠性](../superpowers/plans/conversation-reliability.md)，不另建权限系统。现有回归入口：`src/main/agent/tools/browser-workspace-executor.test.ts`、`src/main/agent/tools/browser-workspace-tool.test.ts`、`src/main/platform/browser/browser-service.test.ts`；真实焦点、网络和输入未验证。

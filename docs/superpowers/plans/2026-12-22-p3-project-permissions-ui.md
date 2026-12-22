# 当前项目经验权限的入口与作用域

基线：`0696c228c2c0f5a80786042b9801640e56141ee8`。本地独立工作树，不改 P3-2 修复回执或 P0-2。右上角只保留打开方式；Work/Code 用现有左下盾牌中的「当前项目的经验权限」。Chat 无该区，未绑定工作区只显示提示。写入项目经验与向当前模型提供经验仍是两个独立的明确选择，不联动全局权限、Auto 或工具审批。

## 1. 先证实 Main 拒绝旧授权动作

- 测试：真实 `workspace-files-ipc` handler 验证原窗口主帧、仅允许精确字段，读只有 session，写要携带一次性 `scopeNonce` 加现有 `revision`；旧四字段、额外字段、无令牌或转交另一会话均不准写。现有 `PROJECT_LESSON_GRANT` channel 不变，不增加授权入口。
- 测试：真实 Main 默认内存和 SQLite journal，读 A 后换到同会话同 revision 的 B，交换至同根另一模型，及同毫秒模型选择往返，原点击一律拒并确认 journal 不变；已有 nonce 不可重用，读写独立。用可控等待把切换放在读返回前或 CAS 投递前，要求失败闭合。主进程签发和验证，不接受 renderer 自报项目、权限或模型。
- 实施：`main-default-memory.ts` 复用 active page、物理工作区和 persisted binding ID、Main 的已选择配置/目的端 revision；对 session 内选择变化另用 Main 不回退的过程内代次。短期有界、一次性 nonce 只带回 renderer（不带真实路径、凭据、scope 内部值）；绑定 journal revision。`project-lessons.ts` 只在显式 grant 路径把 `check` 带到资源 await 后、SQLite CAS 请求投递前；投递为授权操作线性化点，原项目/配置在写入请求中已固定，迟回包不能成为新项目的授权。继续用原 CAS 与结果返回，不触 repair/dispatcher/学习生成。

## 2. 先写渲染回归，再移动入口

- 用真实 React 组件验证打开方式不查询/显示/更改权限；盾牌 Work/Code 渲染两项，Chat 隐藏，无绑定只提示。打开和当前绑定、模型变化时读取实际 snapshot；Async 旧结果被丢弃，等 Main 成功才显示变化。拒绝时重读，不自动重放旧同意。全局/Auto 切换不影响项目开关。
- 修改 `OpenWorkspaceMenu`、`PermissionControl`、`ChatComposer` 和 `ChatPage` 窄装配、必要样式/i18n。桥方法从 `openInApp` 移到 `workspaceFiles`，原 IPC 契约收紧；更新 preload channel 等真断言。

- 复审收口：Main 已有前台依赖用于最终投递，对同屏切换再加项目权限专用的 active signal（不变更共用 page owner）。旧模型回包不能覆盖当前会话的工作区、消息或新模型。工作区只从宿主当前已保存的绑定取真实 generation，切换等待期间关闭项目权限控件。权限结果只带公开 session/binding/profile 标识，与显示候选和公开模型名单严格比较；匹配才显示项目、模型及开关。这份握手不授予权限，Main nonce、物理根、目的端与 journal CAS 仍为裁决点。

## 3. 冻结后离线实机

- 单 worker 定向跑 Main owner/IPC、preload、渲染、分层，主进程类型及实际开发版构建。使用新测试 profile、合成项目和本地 stub，通过真正 Electron renderer/IPC 看箭头和盾牌，独立验证 Work/Code/Chat 及两项开关。旧可见实例、真实活动配置、日志、凭据、项目均不接触。
- C 正式出数期间不启动安装/测试/构建；未实际完成的门单独报告。仅本地颗粒提交，用户 Git 作者、不加共同作者、不推送。

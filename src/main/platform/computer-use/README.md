# 电脑操作私有驱动（B 包）

这里只导出平台契约和工厂，不注册通用 MCP、模型工具、插件接口或 renderer IPC。
平台装配将 `createCuaComputerUseDriver({ resourcesDirectory, manifestPath })` 换成
`createFakeComputerUseDriver()` 即可替换后端；生产组合根留给 C 包。
切换前须 `close()`，再枚举、绑定、观察。旧实例的引用不能在新实例使用。

## 当前能力

真实后端只开放 `listApplications`、`listWindows`、`observe`。列表是可信本机选择器数据；
观察投影是平台数据，仍须通过 C/D 的敏感流程与模型出口审查。
`click`、`typeText`、`pressKey`、`scroll` 当前拒绝为 `safety-not-validated`；
`captureWindow` 为 `unsupported`；可选 `launch`、`focus` 未实现。
替身可用 `actionResult` 模拟四种结果状态并消费一次快照，绝不投递系统输入。

首次探测或枚举时启动；一个实例只允许一个在途请求。取消先失效代次，再由 SDK
取消并关闭直接子进程。迟到结果不产生快照；协议异常、工具变更和崩溃也作废会话。
发现最多 32 页、250 个工具；stdio 缓冲上限 1 MiB，单次 SDK 请求超时 10 秒，
窗口/节点最多 250 个。文字块只验证、不转发；严格投影 structuredContent，拒绝非文字块。

`close`/`emergencyStop` 的 `processExited` 仅表示直接子进程已核验退出。
失败时保留所有权并禁止替换；`processTreeReaped` 始终为 false。
Windows Job Object、整个执行链停止与时限由 C 验收。

## 固定版本与核验来源

- 二进制：`vendor/cua-driver-manifest.json` 的 0.73.1。启动前核对精确清单、大小与 SHA-256，拒绝符号链接和目录 junction；固定哈希同时约束 PE 内容。调用者须传可信资源根目录。
- 参数：实测 `cua-driver.exe --help` 和 `mcp --help`，使用 `mcp --direct --embedded --text-only`，不连接外部 daemon。
- 遥测：环境设置 `CUA_TELEMETRY=off`、`CUA_DRIVER_RS_TELEMETRY_ENABLED=0`。除 SDK 固定系统环境白名单外，不继承任意宿主变量。
- 映射：`cua-v0.73.1.json` 从固定二进制 `describe <name>` 的 `input_schema` 提取，去除字符串 description/title 元数据，保留字段及限制。更新产物时逐项重核，不自动接受新版本。
- 关键工具：`list_apps`、`list_windows`、`get_window_state`。缺失或语义 schema 失配则失败。
- 可选映射：`click`、`type_text`、`press_key`、`scroll`、`launch_app`、`bring_to_front`。失配即移出内部接受清单；匹配也不解锁输入。
- `list-tools` 另发现浏览器、脚本、剪贴板、录制、配置、更新等工具，均无平台调用出口。

来源：[CLI 文字模式](https://cua.ai/docs/cua-driver/reference/cli/serve-and-configure)、
[固定提交 Windows 工具源码](https://github.com/trycua/cua/tree/ae2bd1d0ffc2eedb327f4169e220c1bdb059bbc1/libs/cua-driver/rust/crates/platform-windows/src/tools)、
[遥测开关](https://github.com/trycua/cua/blob/ae2bd1d0ffc2eedb327f4169e220c1bdb059bbc1/libs/cua-driver/rust/crates/cua-driver/src/telemetry.rs)。
SDK 1.32.2 的 client/stdio、shared/stdio、client/index 已直接核对锁定安装源码。

## 验证

PowerShell（默认 Vite 加载器向只读 junction 写临时配置，故使用 native）：

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'
& node_modules/.bin/vitest.cmd run --configLoader native src/main/platform/computer-use src/main/layering.test.ts src/main/agent/mcp
& node_modules/.bin/tsc.cmd -p tsconfig.main.json --noEmit
git diff --check
```

真实二进制用例只启动、握手、发现 schema 和正常关闭，不观察用户桌面或发送输入。
非 Windows x64 或缺少产物时，用例名显示明确跳过原因。

## C 包交接

装配可信资源路径及 Main 退出清理；窗口/进程启动身份及 Windows 会话绑定；
安全门、原生接管监听、单次许可签发与实际投递边界；进程树监督与停止时限；
持久配置对固定后端的影响及网络/缓存行为。经过真机验收后再实现私有动作映射，
不可仅因 schema 匹配就启用输入。截图留给 F。

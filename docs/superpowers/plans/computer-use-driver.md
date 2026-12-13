# 电脑操作 B 包施工计划

状态：已完成（实现与验证；提交被沙箱阻止）
日期：2026-12-06
规格：负责人指定 `output/computer-use-design-draft-v2.md` §2、§4.3、§7 B（外部设计参考，不参与构建）。

目标：建立平台私有驱动契约、替身和固定 Cua 0.73.1 的文字观察适配器。
架构：平台契约管理 Firefly 引用及连接代次；独立 SDK stdio 连接校验工具映射并投影结果，不使用通用 MCP 注册路径。

## 全局约束

- 仅当前工作树；无依赖变化、无 CI 变化、无推送或 PR。
- 使用现有 SDK 1.32.2，直接运行 node_modules/.bin 工具。
- 原生标识、工具名、原始响应留在适配器；输入及截图在 C/F 包验收前拒绝。
- 沿用 AGENTS.md 的质量要求，不新增质量门或降低阈值。

## 文件清单与任务

- [x] B1：`driver.ts`、`session-driver.ts`、`fake-driver.ts` 与公共契约测试。先验证代次、取消、单次快照、输入状态及拒绝无副作用，再实现引用管理。
- [x] B2：`cua-driver.ts`、`cua-protocol.ts`、`cua-integrity.ts`、版本映射 JSON、Node stdio fixture 和协议测试。验证握手、分页、schema、消息上限、混合内容、取消、崩溃及迟到响应，实现独立 SDK 连接和严格投影。
- [x] B3：真实二进制握手冒烟、完整指定验证与独立质量审查通过；暂存被工作树外 Git 索引权限拒绝，未提交。

验证：`NODE_OPTIONS=--no-experimental-webstorage node_modules/.bin/vitest run src/main/platform/computer-use src/main/layering.test.ts src/main/agent/mcp`；`node_modules/.bin/tsc -p tsconfig.main.json --noEmit`；`git diff --check`。

## 验收与回滚

B1/B2 共享一套 ComputerUseDriver 契约；未知工具无调用出口、普通 MCP 列表不受影响。拒绝异常内容且不回传原始错误。所有变更可按 B 包提交整体回退，无持久化格式。

## C 包交接

默认装配留给 C。C 负责真实窗口身份、许可签发与实际投递边界、安全策略和进程树监督；B 只报告直接子进程关闭，不能声称进程树已回收。F 实现本机截图隐私处理。

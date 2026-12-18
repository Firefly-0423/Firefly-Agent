# Work / Code 末轮编辑重发施工计划

状态：施工中
日期：2026-12-18
规格：docs/superpowers/specs/work-code-last-turn-edit.md

> **For agentic workers:** Use superpowers:executing-plans / TDD; each test should fail for the expected missing contract before production changes.

**目标：** 简单复用 Chat 的末轮编辑交互让两个工作模式编辑重发；保障原轮和改稿不会因不成功的接纳丢失。
**架构：** Work / Code 的页面把精确末轮和工作区标识交给既有 AG-UI 启动边界。Main 的会话守卫决定是否接受，现有事件写入路径追加回退并物化新轮；旧分支仍可审计，不复用运行授权。
**不改：** Chat 入口与行为、数据目录/格式、工具权限与审批、计划执行语义、安装器。

## 施工包 A：同一入口、两种工作模式
- [ ] A1 末轮解析与按钮：last-turn-actions.test.ts / ChatPage.test.ts 先验证 Work 和 Code 成功终态、错误配对、运行中、外部、插入、附件；原 Chat 断言保持。
- [ ] A2 Main 新运行受理：agui-bridge.test.ts / 真实合成 SQLite 验证只有当前最后一轮、工作区未变且无活动运行/计划/队列才追加回退；不带旧续跑/审批；拒绝、忙碌竞争、失败保留原轮和改稿。
- [ ] A3 UI 运行入口回归：用普通模式的真实按钮/动作走改稿成功与拒绝；Work 及 Code 保持模式，不变工作区，不向另一会话写；观察恢复、旧事件保留；不要把 Vitest 当 Windows 实机。
- [ ] 验证：上述文件、sqlite-transcript-owner、AgentRunController、主进程分层、主/预加载/渲染类型、相关存储门禁与 git diff --check。最终 Windows 包和独立 High 复核另记。

回滚：整包还原；不恢复或删除任何已经生效的合法会话事件，不重放旧工具。

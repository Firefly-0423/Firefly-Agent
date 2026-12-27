# Firefly 文档

- [检查器终端与侧聊 V1](superpowers/specs/2026-12-26-inspector-backends-v1.md) · [共享施工计划](superpowers/plans/2026-12-26-inspector-backends-v1.md) · [施工进度](superpowers/plans/2026-12-26-inspector-backends-v1-progress.md)
- [本机用户终端 A](superpowers/plans/ui-user-terminal.md) · [A 独立进度](superpowers/plans/ui-user-terminal-progress.md)
- [独立侧边聊天 B](superpowers/specs/2026-12-26-side-chat-v1.md) · [B 施工计划](superpowers/plans/2026-12-26-side-chat-v1.md) · [B 独立进度](superpowers/plans/2026-12-26-side-chat-v1-progress.md)

- [P1-3B：闲置会话整理](superpowers/plans/p1-3b-idle-compaction.md) · [施工进度](superpowers/plans/p1-3b-idle-compaction-progress.md)
- [P2-1 双 Code 任务试点](superpowers/specs/p2-1-code-write-pilot.md) · [施工计划](superpowers/plans/p2-1-code-write-pilot.md) · [验证记录](superpowers/plans/p2-1-code-write-pilot-progress.md)
- [P2-1 三月七独立桌面上下文](superpowers/specs/p2-1-desktop-operator-window.md) · [施工计划](superpowers/plans/p2-1-desktop-operator-window.md) · [验证记录](superpowers/plans/p2-1-desktop-operator-window-progress.md)
- [P2-1：伙伴外观与能力路由](superpowers/specs/p2-1-capability-routing.md) · [施工计划](superpowers/plans/p2-1-capability-routing.md) · [验证记录](superpowers/plans/p2-1-capability-routing-progress.md)

- [P1-2 PR 1B：单写入者与冷恢复](superpowers/specs/p1-2-cold-owner.md) · [施工计划](superpowers/plans/p1-2-cold-owner.md) · [验证记录](superpowers/plans/p1-2-cold-owner-progress.md)

按用途分目录。写作与施工流程见 [contributing/development-workflow.md](contributing/development-workflow.md)，环境、构建与测试说明见 [contributing/development.md](contributing/development.md)。

| 目录 | 放什么 |
| --- | --- |
| [design/](design/README.md) | 设计文档：一个功能解决什么问题、现在怎么实现、边界与未完成的部分（如[桌面审批拒绝摘要](design/desktop-approval-preview.md)） |
| [specs/](specs/) | 已经实现、有测试守着的对外行为规格 |
| [superpowers/plans/](superpowers/plans/) | 施工计划与进度文档（每个施工包一份计划、一份进度） |
| [superpowers/specs/](superpowers/specs/) | 施工前的功能规格 |
| [refactor/](refactor/) | 做过的重构记录：为什么做、前后结构、怎么验证、涉及的 PR |
| [internal-issue/](internal-issue/README.md) | 已知问题记录：现象、触发条件、根因、当前状态 |
| [references/](references/) | 查阅用的参考：支持的模型与协议、运行机制、各家模型服务的错误归类 |
| [plugins/](plugins/) | 插件开发文档 |
| [user-guide/](user-guide/index.md) | 用户指南 |
| [contributing/](contributing/) | 参与开发的流程与约定 |
| [qa/](qa/) | 验收清单与验收记录 |
| [reports/](reports/) | 评审与验证报告 |
| [security/](security/) | 安全与依赖风险登记 |

根目录下还有：

- [MAINTAINERS.md](MAINTAINERS.md)、[CONTRIBUTORS.md](CONTRIBUTORS.md)：维护者与贡献者；
- 免责声明：[中文](../legal/disclaimer.zh-CN.md)、[English](../legal/disclaimer.en.md)；
- 浏览器、插件发布与校验、外部技能兼容等专题说明（`browser-tools.md`、`plugin-*.md`、`external-skills-compatibility.md` 等），之后归入上面的分类。

- [P1-3A 上下文预算与整理](superpowers/plans/p1-3a-context-policy-progress.md)
- [FireflyHarness H1 唯一上下文装配](superpowers/plans/harness-h1-prompt-owner.md) · [施工进度](superpowers/plans/harness-h1-prompt-owner-progress.md)
- [FireflyHarness H1 最小环境披露](superpowers/plans/harness-h1-environment-minimization.md) · [施工进度](superpowers/plans/harness-h1-environment-minimization-progress.md)
- [FireflyHarness H1 公开推理状态隔离](superpowers/plans/harness-h1-public-reasoning.md) · [施工进度](superpowers/plans/harness-h1-public-reasoning-progress.md)

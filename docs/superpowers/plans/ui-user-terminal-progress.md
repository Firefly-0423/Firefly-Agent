# 用户终端施工进度

日期：2026-12-26
状态：施工中（A1）
基线：30588ed612af11741839f87bf06a60fdc357af27 / tree a97d9255a590c2d47edc428bc2a07636816fe8b9
计划：[用户终端与后台任务](./ui-user-terminal.md)

- A 独立工作树建立，精确基线与共同线核验一致，原 UI/旧 dev 不动。
- 仅开工 DTO 与主进程 owner mock/TDD，等待共享依赖与定向测试时段。
- 所有真实 native/GUI/Agent job/整仓及组合验收未开始，不得据此视作交付。

## A1 第一轮（17:20）
- 两个 TDD 新文件先写。未实现的 RED：真实 Vitest 两套件 import 因新 DTO 模块不存在而失败，退出 1，0 cases collected；不能将它误写成 22 条行为断言红。
- GREEN：DTO 5/5 + owner 17/17，0 failures，0 unhandled errors，退出 0。mock transport 证实 host owner 状态与隔离约束，不代表真实 Native PTY/Job、真实 CUA/权威绑定/权限、IPC/preload 或 GUI 接线。
- 测试版本的4个未跟踪文件哈希逐一与归档复核。提交前仅去除末尾多余空行以通过 diff --check（最终字节与 GREEN 归档不同，待最后窄复验/组合确认，不能冒充该提交已重跑）。
- 两生产文件 strict ES2022 commonjs noEmit 窄 TypeScript 检查通过，0 diagnostics，退出 0。正式完整门禁仍未运行。
- 颗粒提交：820f9e5c DTO；9ac36912 owner；计划 20a8fa03。均用户 Serendipity-wu02 noreply 作者，不推远端。
- 工具链：已验证原锁定依赖的独立复制，直接 node 启动 Vitest/tsc；隔离工作树不要调用可能进行自动安装的 pnpm exec。未新增依赖、未启动任何真实进程/GUI、未消耗模型。
- C 线实际 captureAccess 使用中央共享监听，不逐次注册资源，A 只在 owner 生命周期释放自己的 AbortSignal listener（如真实装配无法证明则单独 RED）；六冻结及 P0-2 未触碰。
- 仍待：真实 native transport/Job proof、Agent job host-owned 元数据、preload/IPC/UI 接线、明确批准 xterm 官方版本与打包兼容、共同基线组合及真实 Windows 全验收。

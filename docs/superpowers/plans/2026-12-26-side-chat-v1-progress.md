# 侧聊 V1 施工进度

日期：2026-12-26。B 工作线从 30588ed6 / a97d9255 开工。

## B1 owner 与普通入口防旁路
- bfa6b3e1：spec + plan。a84b0b93 / 4ab03743：Main owner 与纯 DTO；ba31375b / 4734f26e：私有真实 sessionId 的普通入口拒绝及同步父模型选择修订通知。
- 首次直接 Node RED：owner模块尚未实现，suite导入失败、exit1。实现后同测试 **23/23，0失败0跳过**。
- 普通入口真实行为 RED：6失败、170按名称过滤（已知私有ID可普通AGUI派发、被设为前台、直接读取临时聊天、普通状态泄露、普通会话改动以及缺父选档观察者）；针对窄修后同6/6通过、170过滤跳过。纯合成 fixture，不使用真实模型。
- exact ba31375b 未过滤近邻六文件 **240/240，0失败0跳过**（AGUI121、chats-ipc36、foreground41、owner23、chat-ui10、run-status9）。Main TSC --noEmit exit0/0诊断；layering.test.ts 12/12通过，零例外。
- 复现：本地锁定依赖直接 `node node_modules/vitest/vitest.mjs run <paths> --maxWorkers=1`，`node node_modules/typescript/bin/tsc -p tsconfig.main.json --noEmit`。首次 pnpm exec 因跨盘pnpm版本自动试图下载/重建依赖被立即中止，记录为环境 STOP、未运行测试。共享线在B独立目录重新复制可信同锁定依赖并核对，再以 direct Node执行。未改变 tracked package/lock、未改全局store配置；不以该STOP当产品RED。
- B1未开放 sideChat IPC、大模型或 UI真实回复。Stage2 仅在 Main 验证/签发的同document、同parent、同profile载体下接现有AGUI与F0，不能依靠 UUID难猜或临时标签代替独立权限。
- 后续独立的 document authority 由共享线注入（崩溃/导航即时撤销、旧页面密钥不可复活）。现有普通运行、主会话 active target、旧授权与 P0-2/F1/20ms 保持不动。完整组合回归/实机/真实外部provider均未验收。

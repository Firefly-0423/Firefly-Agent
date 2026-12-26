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


## B2–B5 与窄复核
- 81b5f132：宿主真正 document epoch 与 WeakMap 租约，新增 3 个预期 RED，owner 全 26/26 GREEN。bcf69b80：现有 Main F0 双运行独立授权，目标 2/2 GREEN，真实合成 wire 两轮仅自己的 F0，主准入仍活；无记忆/历史命令增加。
- 46c0c5c5：同一个 AGUI owner/FireflyAgent 运行入口，目标 RED 缺入口，GREEN 1/1；普通取消与侧聊取消隔离，终态由 Main 实际保存后结算。623a30dd：真实 saved-profile options + FireflyAgent ChatLoop + MainMemoryRun + SDK synthetic SSE（OpenRouter/OpenAI-compatible）；目标 GREEN 1/1，两个真实合成成功请求与第三个恶意 tool_call 安全失败，无工具执行、额外模型、F1/F2、主上下文或公开 side-session 统计/trace。未验证其他 native transport 组合。4cec34be 上既有 AGUI 122/122、layering 12/12；Main/Renderer 类型检查在后续候选均有实测，最终 exact 单列。
- 2d2ff328：专属 IPC，真实 existing volatile Chat/transcript store，初次 4 RED 缺模块→4/4 GREEN。fed6703e：用户原 CSS/布局保持，UI 原假接口 3 RED→3/3 JSDOM GREEN，主机状态、事件序号、无重发、Stop、Close + fresh generation。Windows executor transport STOP 无进程结果，确认重连前未盲重跑。
- f123ac14：真实 RED 发现侧聊 volatile display 保留 raw reasoning/custom（原 canonical transcript 已文本化、未公开）；单点 GREEN 1/1，仅过滤侧聊 display，可见文本和普通主会话 reasoning 保留，未改 adapter/协议。
- 0ac3beec：恢复冻结取消协议，双 RED→2/2 GREEN；ACK 前原 host intent 可取消，ACK 后缺/错/旧 run 必拒，准确匹配才取消；UI 实际 ACK runId 在 status 延迟时仍有效。该候选 Main/Renderer noEmit 均 exit0。
- 0e849fa0：实际 IPC contract scanner 旧动态 helper 无 handle 识别的 RED→1/1 GREEN，五条 literal handler + 同一 outbound channel，原 guard/逐项注册回滚保留。
- 7c5c2666：Max 复核已知私有 ID 的普通 TTS 与 channel bind 真 RED2→2/2 GREEN；TTS 进入服务前拒、普通正控保留；channel 真实隔离 binding 文件字节未改、getSession 0 调用、普通正控实际落盘。
- 03f1cd8b / a52b1efa：同 parent 但模型/账户等失权时，添加原 document 仍有效方可收到的 metadata-only revoked 控制（同一 SIDE_CHAT_EVENT，无 run/intent/正文），旧 doc/crash 不发；UI 即刻清屏，旧 ACK/status/帧不复活，无自动重开。目标四个 RED + 两个旧正控→6/6 GREEN，其中 idle、已 ACK、late open ACK、lost-document、oversize 等真实局部证据。C 独立负责 chat-only preload 严格投影、doc-only authority 与实际组合。

## 固定预算口径（不外推性能）
- 16 KiB 用户主动发送、32 已完成问答或 256 KiB 累计文本、前 ACK 128 事件/128 KiB 是本 V1 的会话/可见投影/继续发送门禁；输出超限显式截断并取消或要求 Clear，不创造后续 intent。真实测试在现有 volatile Chat 与 ephemeral canonical transcript 先存一条 >256 KiB 合成完整答后，status 截断、nextIntentId 缺失、伪造后续 send 拒绝（ingress 仍一次），Clear 真正关闭后清除两份 volatile 状态。
- 非流式完整 provider 回复或大 delta 仍可能先在宿主/现有 F0 或 display 暂存；不是每条助手物理 buffer 16 KiB 的硬限，更不是整进程 RSS 或系统内存硬限。未做实际 RSS/大规模性能验收，不重构 ChatLoop/provider，也不放宽原 20ms 严格附件门槛。
- 上述均为独立 Windows 本地真实代码路径的合成/静态证据；未启动真实外部付费模型，未作完整组合全量、开发版实机、安装版、发布或远端推送。最终组合必须实际验证同时开的主任务/侧聊与真实宿主撤权。

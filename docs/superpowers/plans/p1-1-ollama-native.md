# P1-1：可选 Ollama 原生协议

日期：2026-12-16

状态：本地实现与验证完成，待独立复审

**目标：** 在保存的本地 Ollama 档案明确选择后，Main 通过原生 `/api/chat` 提供 NDJSON 文本、基础工具续轮、取消、错误及真实用量；不替换任一旧档案。

- Notion P1-1 已核对，原基线 Ollama 为 OpenAI 兼容。此追加按 12-16 用户指示独立本地交付，不更改 Notion、远程、P0-2、OpenRouter 或 P1-2。
- 规范：[API](https://github.com/ollama/ollama/blob/main/docs/api.md)、[Chat](https://docs.ollama.com/api/chat)、[Tool calling](https://docs.ollama.com/capabilities/tool-calling)、[运行中的模型](https://docs.ollama.com/api/ps)。
- 本地连接限定 Main 授权设置入口、明确选择保存、数字回环、固定 API 路由、拒绝重定向；不把这一权限传给工具、插件或网页，不持久化额外凭据。仅真实本地 Ollama 的无鉴权接口；每次发送历史前用独立直连的同源 `/api/show` 只查型号，拒绝 Ollama Cloud 标记、云别名、无法确认本地的路由。该检查不声称能约束被修改的守护进程，或跨两个 API 原子固定模型别名。
- 模型相关能力不承诺：工具与思考取决于所选模型；本次不实现远程 Ollama 接入或安装/下载模型。

## 文件及施工包

1. `api-endpoint.ts`、模型配置/目录/设置 IPC、设置 Renderer：独立协议与选项；旧默认值保留。先覆盖固定端点/旧档原样/恶意参数零出站。
2. `ollama-adapter.ts`、`sdk-stream/runtime.ts`、`prepared-model-call.ts`：冻结原生请求、终态完成前不交工具调度、复用取消和准备好的网络边界；合成 NDJSON 覆盖跨块、续轮、异常 EOF、错误及取消。
3. `ollama-show.ts`、Main model registry/counter 与 Agent 入口：显式 `num_ctx` 或同模型实际加载 `/api/ps`。前者是用户申请值，不是分配证明；后者由 Main 保留本轮来源，不接受裸通用窗口值作为来源。两者都把有效预算锁在同轮 `options.num_ctx`，且输出上限按 `options.num_predict` 纳入；不把架构/默认值当分配，不默认 32768。绑定原生摘要沿用同一规则并在发送前量取原生请求字节，冷模型容量未知、预算过小或绑定变化均拒绝且不改投。请求发出前，已有 `/api/show` 本地证明也会核对 `general.architecture` 对应的 `<arch>.context_length`：超出时提示调低，无法确认上限时说明未知并拒发；上限不是已分配量。终态 token 取实际 `*_eval_count`。
4. 三端类型、构建、分层/存储、协议回归和同提交 Windows Alpha。可用时只对已运行且明确获准测试的已加载模型发送一个合成请求；否则用独立回环替身证明界面链路，不拉、启动、下载模型。老的直接 fetch 辅助任务若不走 Main 准备边界，不会借该原生档案发送内容。

回滚：回退本地追加提交即可恢复 217bac51；旧档案格式不变；若提前创建追加档案，先在 UI 改回 Chat Completions 再回退。

## 本地证据

- Windows 隔离 `pnpm run dev` 启动，独立 0 档案、0 会话的窗口就绪。以同代码构建的独立 Electron Alpha 通过实际设置 UI 保存原生档、测试连接、打开临时聊天并显示合成 NDJSON 回复；原兼容档仍通过 `/v1/chat/completions`。
- 4,096 的合成档若低于已有固定预算会明确拒绝且零聊天外发；32,768 档为显式测试设置，不代表默认值。实测本机现有 Ollama 无已加载模型，未加载、下载或运行真实模型。
- Main / Preload / Renderer 类型检查、构建、分层、存储边界通过；受影响矩阵 60 文件 829 个用例，Main 正常产品链 175 个用例（含 Chat / Work / Code 及 Work 原生工具续轮）均通过。

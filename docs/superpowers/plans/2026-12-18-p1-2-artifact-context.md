# P1-2 工件与每轮上下文实施门禁

以已合入 1B 的 dev 及实机验证过的 B7 产品改动为基线；只把 B7 产品版本及编辑框审查后的本地改动带入，不包含验收包专用 CI 或工作流。按工件 → 编译顺序，完成精确树独立 High 之前不推远端。

1. **工件底座**：保留原始 SQLite 事件/旧句柄的兼容性；现有工具结果管理扩展独立字节读取路径。大于 4 KiB 的工具结果进会话所属工件目录，只暴露紧凑句柄；拒绝其它会话、未授权范围以及损坏内容。4 KiB 档与读取的开始、结束均保 UTF‑8 边界，返回实际下一个偏移；有界按偏移读，禁止预读整份。暂态展开有共享单轮硬上限，下一轮卸载，不持久化展开片段；临时会话不落盘，删除会话清理其工件；保留兼容的 read_tool_result Unicode 码点接口。DOM 和图像在已有工具边界纳管，不能放宽来源授权。
2. **每轮 ContextCompiler**：保持原始记录不变，构造 ScopeFilter → ArtifactHandle → CacheAwareClear (30K 候选才批量清除) → Compaction → AnchorReinject。保护最近工具结果、在途异步任务，抑制连续三次瘦身不奏效的重复触发。稳定系统段、工具、Skills 明确排序/会话稳定，动态路径和报错放尾区；不把工具下线/撤权假装成稳定配置。
3. **验收**：工件生命周期、分段真读、跨会话拒绝、UTF‑8、单轮预算及下一轮卸载；对各已有模型适配器的最终序列化请求验证稳定前段逐字节一致。真实供应商 cache hit 若无法经授权实测，报告为未实测，不以字节稳定代替 85%。运行相关回归、三端类型检查、分层、存储路径护栏及 High。排除高阶 UI、Shell 续跑、1.3 数据迁移与发行。


## 工件与现有安全边界
已授权、原本会持久化的工具结果统一按字节阈值处理（包括输出中的网页 DOM 与图像编码）。Main 的全屏桌面观察不是普通工具结果：它的存活证明要求只用于当前屏幕和运行，原代码明确禁入会话、摘要及诊断。该特殊观察保持内存态和原有授权，不作为可跨轮读取的磁盘工件。

新读取在实际模型请求中只展开一次，留在历史中的只是回执与句柄；内存记忆组装路径只允许给已授权的同运行、同会话、同调用、同范围回执附加它。旧码点工具保留，新的工件优先用字节读取；不绕过工具禁用或撤权。


## Implementation boundaries and evidence

- Work, Code and Chat share the Main workspace/session/admission boundary. The compiler projects already authorized canonical units and does not edit their source, replay old tools/permissions, or touch SQLite schema.
- An artifact larger than 4 KiB gets one conversation-and-owner-bound file and an opaque persisted receipt. A live run can request at most 4 KiB per range and 16 KiB total. Text is read at a file offset, checked per touched integrity block and aligned on UTF-8 character boundaries. Read expansion belongs only to the next prepared model frame and is never copied to the transcript, recovery checkpoint or request diagnostics. Whole-body screening at capture fails closed for credential-bearing artifacts rather than revealing split values on separate pages; the app-owned original remains unchanged. This uses Firefly's existing credential classifier, not complete DLP. Temporary chat remains memory-only and authorized session deletion owns cleanup. Child and strict grants that do not authorize `load_artifact` keep the former non-artifact storage path; they cannot use the legacy model API to bypass an artifact handle.
- CacheAwareClear rewrites only old successful paired results, in one request projection when reclaimable estimate reaches 30K. Recent four invocation groups and in-flight/unknown jobs stay protected through final Main budget admission, not only the projection; an over-budget protected set is refused instead of being silently evicted. User answers, private tool pages and opaque provider windows are not batch-cleared. Batch slimming never overwrites legacy recovery checkpoint rows; explicit compaction retains its existing checkpoint semantics. The three-attempt no-benefit fuse is per live run, not a long-lived cache setting. Existing hard-limit/admission paths remain authoritative; the ordinary legacy runner will not keep sending above its estimate after exhausting the fuse. Context budgeting may still decline a request that cannot fit; the compiler never silently authorizes a tool or invents results.
- The Main-authored stable prefix holds static persona, fixed safety instructions, the enabled catalog and normalized tool definitions. Workspace, clock, recent failures, coverage, restored summary and current task are request data, not stable prefix. Genuine changes to profile, permissions, enabled skills or tools remain immediately effective and may legitimately change the cache namespace. In-flight model calls do not change their registry snapshot.
- Wire checks take the exact outgoing UTF-8 bytes from synthetic egress for OpenRouter/OpenAI-compatible, OpenAI Responses, Anthropic, Gemini native, and Ollama native, streaming and non-streaming. Identical system/tool prefix with workspace and dynamic suffix changed is not a provider-side cache hit-rate measurement; an authorized live sample is still required for the 85% target. No provider account, credentials, or VM is used here.

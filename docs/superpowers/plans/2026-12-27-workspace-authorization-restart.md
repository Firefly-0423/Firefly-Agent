# Work / Code：正常重开后继续使用已选工作区

基线：`1ecd26d5ff805e1825687fad7f0406706d898d98`。范围：Work/Code 普通持久会话，Windows 同一用户、同一 Firefly profile、同一笔仍有效的原选择。不是从旧聊天恢复权限，也不恢复模型审批、终端、未完成操作、记忆许可或附件。第一次升级没有可信来源，仍须选一次。无变更的正常退出和重开必须能恢复，不能用“始终重选”通过正例。

## 为什么不是直接保存路径

现有 Main 的 workspace-binding-owner 是本次进程独有的 Map。旧聊天与 catalog 不是授权者。旧的独立 WinCred 方案只在退出写一个 seal；如果异常退出时该系统操作尚未结束，后来即使已撤权，不能仅凭进程死亡证明旧写入一定不会生效。这里不是报告 Windows 已出现这种错误，而是避免依赖没有文档保证的行为。

## 两个固定用途，同一组授权

- A：每次启动生成一次全新的运行号；只在启动写，已确认写入之前不能成为可写入授权的主实例，退出绝不回写 A。A 本身不能授权。
- S：仅在明确、不可逆的正常退出且所有授权变更已冻结后，写该次 A 和**完整**冷记录的摘要。不得重试旧号。S 与本 profile 的 A、完整记录及会话/目录的当前身份都吻合才是候选。
- 在新进程开始对外提供授权前，先确认新 A 已写入、消费旧 S 并确认 S 实际不存在。一次性消耗、未发生有效封存时重选；读取错误不作“不存在”解释。
- 延迟旧 S 不能写回 A。反过来，延迟启动写入的运行没有确认 A，不可能生成它自己的 S。一次异常可能少恢复一次，但不能从旧资料重新授予已撤的权限。这里用既有 Windows Credential Manager，不用另一库/守护进程，也不枚举真实凭据。
- 仍只有一个可生效的 Main。Electron 原有单例仅在部分同登录情形有实测。需要 Windows 跨登录会话同一 profile 的排他证据，且别名映射和物理根替换不得令同一权威分裂。失败在此止损，不把模型试验当实机证明。

## 实施 / 验收顺序

1. 先在独立、无真实凭据的内存模型中复演旧单 target 的迟写，再验证双用途协议：正常正例、旧资料、撤销、延迟启动/退出/删除、未知读写及一次消费。红例验证设计差异，不声称现有仅内存产品有此漏洞。
2. Windows 独立小试使用随机专用 target/test profile：两个固定用途，真实启动/退出进程，严格区分 NOT_FOUND 和错误；主实例与异登录竞争（条件不具备明确记录）。只清理本次实验的确切目标。单个正常 WinCred 调用不证明迟写边界。
3. 小试证实关口后接现有 Main Owner；按存储身份核对 Work/Code 会话是否存在且是同一代，验证所选根是同一目录对象；消耗后创建新运行内的绑定，不复活旧许可。单独覆盖没发过第一条消息的会话。不可验证的边界不能猜测。
4. 隔离资料打开真正的开发版，分别验证 Work、Code 选目录→任务→从菜单正常退出→重开同一会话→直接读取合成标记；撤销后还原应用数据、根替换、身份切换则不能恢复。GUI 单独协调，截图只含合成资料。开发版、安装版、旧版迁移与 Release 分开记。

Windows 契约：[CredWriteW](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credwritew)、[CREDENTIALW](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw)、[跨会话内核对象](https://learn.microsoft.com/en-us/windows/win32/termserv/kernel-object-namespaces)、[CreateEventW](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-createeventw)、[DuplicateHandle](https://learn.microsoft.com/en-us/windows/win32/api/handleapi/nf-handleapi-duplicatehandle)。完整 Windows 回滚或恶意同系统身份进程不在旧任务承诺内。

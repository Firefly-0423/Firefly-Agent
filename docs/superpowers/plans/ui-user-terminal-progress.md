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

## A2（17:45）
- TS protocol/transport 先 RED 缺新 module；首轮 13/13 绿，窄 tsc 一处 TS2367（同步 launcher 回调可改变 phase，编译器窄化遗漏），保留旧实际结果。以 isStopping() 明示真实动态检查并补同步 launcher 撤销负例；最终 14/14 绿、两生产文件 strict/ES2022/commonjs/noEmit 0 diagnostics。提交 cddac96e。
- Rust std-only 6 tests：先 rustc --test 缺 wire module 退出 1；实现后 compile 0，以单独 scratch 测试可执行运行 6/6（零失败/忽略）。提交 2d793de8。未执行任何真实 native helper。
- Windows helper +现有 windows 0.62.2 必要 features：root批准仅一次离线静态 cargo check --locked --offline --features user-terminal --bin firefly-user-terminal（独立 target-dir、单 build job）实测 exit 0，35.00s，测试专用 phase() 一处 dead_code warning，Cargo.lock SHA-256 前后相同 6CE974236DC9317E2803F36324018765412269EB9E9240390E86163DF664100F。没有新增 crate、联网、链接或执行真实 helper/PowerShell。静态编译不是 Windows PTY/Job 回收/真实控制fd兼容性或安装验收，均待分别验证。
- 真实 helper 设计已落源码：原生门内 outer Job 先验证自身、inner 创建态/成员验证、StopGate 线性化 STOP vs Resume、输入/控制物理分流、固定普通用户 PowerShell、实际根/已观察成员句柄+inner active=0+outer仅helper+ConPTY/worker清理后才REAPED。不满足门槛时无凭据，继续保持 unknown/排他锁，不能改用 PATH/spawn 或假停止。
- A3 已获负责人批准仅真实 run_shell 创建附加 metadata-only 归属观察和最小只读/取消端口；原授权、sandbox、shell_job 输出行为、日志和实际 Job 终止语义保持，真归属失效不得展示。手动 PTY full-only；用户当前可信 Work/Code 同实际账号/绑定任一已有权限档可取消自己的既有 job（降档是收紧），不得读取原日志、命令、路径/PID。未实施 A3。

## A3（18:00）
- RED 三新文件：旧 manager 3实际用例因未实现 captureHostBackgroundJob 失败；origin/jobs owner 两个模块尚不存在（未收集）。GREEN 三文件14/14、0 failures/unhandled。manager测试在已有真实record上模拟Child/日志fixture，断言新metadata不走stat/open/read日志，复用已有取消逻辑只在原进程+日志生命周期确认结束才processSettled；无真实进程。旧 manager mock suite 43/43 通过；完整 Main tsc -p tsconfig.main.json --noEmit 退出0、0 diagnostics。
- 9a931621：仅原 run_shell assertAllowed+startShellJob+retainCompletion 成功接缝之后 metadata observer；要求原 live LeafPermit/同一 direct main actor/all execution scope/原 workspaceAuthority 检查，真实 manager exact completion 对象私有能力，原 stop 实现同样的 requestJobStop 助手，旧 shell_job 日志/命令输出保留原语义。
- d50df14a：独立用户 job owner，实际C scope port同账户/绑定/会话/模式，原始创建归属永久不重新贴标。任一已知权限档的合法用户 fresh capture 可取消原 job，不开放新执行。撤权/错owner/new binding拒绝，legacy无owner不列。内部 opaque control不下发原ID/PID/路径/命令；cap128且 over-cap explicit truncated，不自动kill Agent job，owner dispose仅释放metadata。
- 未做 C production glue/native launcher/真实 PTY/实机/包装，独立功能 TDD 不冒充已全链可用。A4已批准专属 IPC/launcher TDD，C独占preload/registry；用户另明确批准 exact @xterm/xterm 5.5.0 单包，C统一核SRI/锁与隔离副本，A不自行下载/安装。

### A4 — verified launcher / IPC / pending opening correction

- Original A4 RED: two suites failed to import the absent implementation (0 collected, exit 1), then A4 GREEN 10/10 (6 fake-child launcher + 4 narrow IPC) exit 0; log SHA256 B6E3FC3A0A1EC31194AE5A25A5F04615B7D7EB69C7D373A011029A5F03FF0DA9 (RED), 3D7718E0329EFDBF7A2FBB2D8F9F4137718908450112E21AFD9634B9DE30FE53 (GREEN). Exact implementation 3cfc3fd92ba79b9e06ddb3d7fc91b4e401b5c70a. No real process execution: bounded fixture bytes, SHA verification, mock child streams and document identity only.
- The separately authorized opening correlation uses a one-time optional UUID echoed by Main, scoped to the actual document; CLOSE is a strict union of ordinary terminal ID/clearance and cancellation-only opening token. A bounded 256 attempt/cancel ledger per document prevents out-of-order delivery or late reuse; no eviction or permission elevation. RED 23 green/4 red (new missing token behavior, one capacity case vacuously passes before the feature), GREEN 27/27 and full Main noEmit exit 0 on exact 61d8859d9d6e8857b2bae621f86cc886bb1c9f10. Log SHA256 5CE9126D427776E3227450C849FEE8A107F9AD881BC3C3CFC7FA21AC0CB874C1 and 955D2CFEBC6EFB1E634918D8756BC73335553A7B7F95C2E00FD36C12E9975387.
- Verification uses the host-owned fixed packaged/dev location, bounded manifest/PE digest, Win11 x64 only, non-elevated helper guard, separate control/input streams, no PATH lookup/fallback. Runtime native FD3/job membership/full reaping has **not** been exercised; helper build/pack, real Windows shell/process-tree acceptance and actual GUI remain separate gates.
- User approved only @xterm/xterm 5.5.0 (MIT; verified tarball and lock by shared line C), plus ordinary PowerShell and lightweight existing Firefly UI theme. ANSI bytes must originate only from actual PTY; no fake prompt decoration, no added agent/Live2D/new package.

### A5 — xterm presentation and scoped job snapshots

- A5 initial RED: actual old UI failed 3/3 (no start/scoped jobs/stop), controller missing module; log SHA256 1D680E57B0C363373E287B57D97B7D9F1B534B3E2F4D1B3BA7F3B8F6BAACDA85. First implementation test 7/9 green, two fixture byte-expectation failures (actual Chinese U+4E2D UTF-8 E4 B8 AD = 5Lit; old fixture 4Lit decoded E0 B8 AD). Preserved red SHA256 F7DB7727DE01B7C14746FFC70275DAF3B46B79BD274EEB23FAF6049FCD523CC8. Corrected fixture and added independent event invalidation regression, final 10/10 passing SHA256 571A5B0255FB3E1E4758D8FC426C58C0A72095C426FB8C1BCD758236DB7B1900. Mock xterm and bridge, not true OS/GUI rendering.
- Exact 927a667aecb783cd78294133eeecf510e8a3ba40 controller + c3c7a7cc65ebcce9d47f79946bc29a73cd741e94 presentation: one correlated explicit opening, no synthetic prompt, raw PTY bytes, bounded reads/writes, actual xterm disposition before clear ACK, blocked OSC52/OSC8 and no addons/clipboard automation. Hidden/split panes do not spawn/close or resize to zero. Authorized user decision: no job polling; fresh host-owned metadata snapshot on existing event/manual refresh/stop, observed invalidation clears and late snapshots cannot repopulate. Renderer full noEmit exit 0, empty log SHA256 E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855.
- Separate scanner visibility fix 530ff7642e321de272decef2f32f83ed178e9dc3: RED existing four runtime pass, new scanner finds no registrations; GREEN five of five incl all seven actual literal registrations. Handler body/permission/DTO behavior unchanged; scanner unchanged. RED/GREEN log SHA256 977C88661DA17C91F525BD71357F9CD7D949D750A99635B762C87FF839AF63E0 / F5DFD7959B23F47651BEDDD0BDF3A3072135E79AE261B970E49E8F8D5584D933.
- Production build and real Windows helper/PTY functionality, stop/process tree proof, ConPTY inherited private input channel, real xterm typography/size/input, clear frame and CUA exclusion on actual desktop must be separately authorized and verified. No actual PowerShell or external model launched, no push/release/old UI modification. No claim of sandboxing manually run commands or reversing their already completed effects.

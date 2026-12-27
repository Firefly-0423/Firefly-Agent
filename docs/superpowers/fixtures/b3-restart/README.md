# 工作区正常重开：独立实验与证据

本目录只操作合成资料。UI、安装版和用户正在打开的流萤不参与；没有模型请求。默认 Main 仍调用不带恢复端口的 Owner。

## 可复现

在仓库根、Windows Node 26 运行，每次一个 worker：

```powershell
node --test --test-concurrency=1 docs/superpowers/fixtures/b3-restart/protocol-probe.test.mjs docs/superpowers/fixtures/b3-restart/owner-restart.test.mjs
node docs/superpowers/fixtures/b3-restart/windows-probe.mjs
```

Windows 脚本用系统 .NET Framework 4 的 C# 编译器生成临时探针。测试目标名前缀固定且每次使用新 GUID，预检两个精确名称不存在；不接受任意目标、不枚举凭据、不启动桌面窗口。只清理该次目标和临时文件，核对两个目标实际均不存在。故障模型延迟已授权的合成操作，并不声称观测到 Windows RPC 自发延迟。

## 本轮执行

| 对照 | 观察 |
| --- | --- |
| 单一退出封存（`c2e250e3`） | 5/7；旧封存迟到与旧资料组合可使模型重新接受旧授权；没有启动确认关口。仅指旧候选设计，已发布产品没有打开持久恢复。 |
| 双用途凭据与不完整资料 | 协议 8/8，含迟到启动/退出、系统保存后的丢回执、未确认消费、损坏资料及重复启动。 |
| 原产品 Owner（`a2a2ebb1`） | 2/9；其中 Work、Code 正常关闭后均未恢复。 |
| 独立端口接入后的实际 Owner（`c16bc79e`） | Owner 12/12，含撤销、被换目录、会话换代、空会话的**模拟可信代次**、冷启动未知、无端口原行为和有界拒绝；与协议合计 20/20。定向严格 TypeScript 检查 exit 0，含仓库原有 `node:sqlite` 声明；非全项目 noEmit。 |
| Windows 真实 WinCred + 实际 Owner（`ee953528`） | 8 个应用测试进程；Work/Code 可再访问同一合成文件，撤 Work 后 Code 仍可访问，原路径替换后拒绝，未封存重开拒绝。真实系统凭据证据与会话身份替身分开；结束后 2/2 精确目标均 NOT_FOUND。 |
| 主实例排他 | 同一 Windows 登录中的两个进程：Global 对象持有时第二个观测到已存在，持有者退出后重新创建成功。**不同 Terminal Services 会话、主进程和 helper 同时终止的交接、真实 GUI 未验。** |

原始日志校验（SHA-256，原始机测记录独立留存）：

```text
5D571F20A0F8DE1AF569ADB2830EF4C3E3FE8A3B196C8592B69F3B6C528BC506 protocol-red.txt
A1F80309FE2494EE605C6D7ACE47B43DBF45DDD211C9E94D6470EE98F137D21A actual-owner-red.txt
0499A20646196601465F272EBB786D1DAD53FAE8FCC7A3926FE62A1E8E9A0942 owner-and-protocol-green.txt
9C5C1A990B4B71C983791663C21D84AB79985DCFBE26BF86276A634DA563E0C3 windows-02-real-owner.txt
63E88C4B15DD960B75B27B09D98FEF8A3812FB7F0EB91CCA9EB59E38E3923F11 owner-typecheck-with-repository-declaration.txt
```

## 下一道门

不在用户当前电脑上创建账号、安装服务或切换桌面。另一个**已准备的**同一测试账号登录会话中，用相同随机 GUID 对照 `WinProbe <GUID> hold lock` / `WinProbe <GUID> try lock`：持有期间第二个应为 existing 且两个会话号不同；持有者输入 close 后应可创建。仅从同一会话开第二窗口不算。另核对跨登录只访问本次实验的两个凭据。未验证真实排他/生命周期、正式会话身份和正常退出链路前，不能启用桌面默认入口或宣布安装版已修好。

## 2026-12-27 follow-up: real existing Main composition, isolated candidate only

* Earlier isolated candidate; now the binary is also an explicit locked Cargo packaging target. A small standalone compile for isolation uses
  `rustc --edition 2024 -C opt-level=2 native/src/bin/firefly-workspace-restart.rs -o native/target/release/firefly-workspace-restart.exe`.
  It uses only fixed isolated Firefly WinCred targets with the actual Windows token SID and canonical isolated profile-path digest, and a Global event HANDLE duplicated non-inheritable into the exact live Main process. No package dependencies or admin elevation added.
* Unpackaged Windows Main, explicit test/smoke profile and `--firefly-workspace-restart-probe` enable the candidate. It is NOT production/default and must be tested using a fresh dedicated isolation root, never an existing user profile, the same root with a baseline/non-probe build, or copied real chats/model secrets. Unknown credential/lock results block recovery; do not fall back to interpreting stale projections.
* The launch path uses actual existing One Workspace Owner, existing chatsStore, SQLite generation (including a new empty canonical session with zero events), and real ShutdownCoordinator. The latter prepares cold bytes before SQLite closes but publishes only after clean controlled before-quit; emergency, failed, aborted or update exits do not seal. File is bounded before read; digest derives from Owner's frozen original bytes, not read-back. A batch of 129 grants is entirely rejected, not truncated; same safe reselect behavior on next launch.
* `node --test --test-concurrency=1 docs/superpowers/fixtures/b3-restart/{record,shutdown,sqlite-witness}.test.mjs` (enumerate files individually on Windows) and `node docs/superpowers/fixtures/b3-restart/native-lifecycle.mjs`.
  In the latter run, four actual fresh Windows processes used the production candidate components and genuine Windows credentials/duplicated handle: both Work and Code restored; clearing Work preserved Code only; abnormal exit did not restore Code; each second claimant was refused while parent remained alive. Actual chatsStore/SQLite/Owner/shutdown were used; Electron app path was a synthetic stub, not renderer/picker/desktop. Both randomly isolated target names confirmed absent after cleanup. Cross-Terminal-Services-login, installed packaging and actual Electron GUI acceptance have not been executed. No production approval derives from these tests.
* To test actual desktop after coordinated permission, compile the matching isolated Main/preload/renderer and native helper; launch the **same** fresh synthetic root with `--firefly-profile=test --firefly-isolation-root=<dedicated root> --firefly-workspace-restart-probe`, choose synthetic directory under it in Work and Code, perform actual menu Quit (not hide to tray), launch again, confirm both retained (no external model/request); revoke Work and repeat, confirm only Code retained. Do not use actual user data. Record screenshots separately. Cross-login proof still requires an already provisioned disposable same-SID test account with two distinct Terminal Services SessionIds; verify actual helper handle blocks the other while first Main is live and new Main can recover only after first ends.

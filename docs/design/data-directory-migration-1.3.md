# Firefly 1.3 数据目录与工作区恢复

## 用户确认的边界

- 1.3.x 使用独立的 Windows `%APPDATA%\Firefly-1.3`。1.2.x 仍使用 `%APPDATA%\Firefly-1.2.0`，历史 1.1.x 的 `%APPDATA%\Firefly` 不自动合并、不写入、不删除。外部项目目录和 Git 文件不搬。
- 首次启动先于 Electron ready 验证目标；旧 1.2 使用真实 Windows Chromium `lockfile`，迁移持有独占写、delete-on-close 的原生句柄到该 Main 实际退出。旧实例仍使用目录时停止，不猜测空闲，不结束旧进程。新目录通过原有 Windows 同盘 no-replace 发布；异常不覆盖旧档。
- 既有 FFCB1 AES-256-GCM 冷备份只覆盖选中的业务文件原字节，Windows 用户范围 DPAPI 保护冷备份密钥及目标证明。备份先独立验真，再写新目录。原目录、未识别内容及可重建缓存完整保留。冷备份全文验证只发生在首次迁移和显式恢复，正常启动认领经过系统保护的目标发布凭证，不再依赖备份仍存在或每次重新扫描备份。备份缺失/损坏不能用于恢复；不会因为旧备份不可用而禁止打开已验证的新档。旧持久 wx 迁移标记不作为锁，也不猜测 PID 或超时删除；原生 Global 进程生命周期 claim 在异常退出由 Windows 自动回收。
- 复制兼容聊天/会话原始账本、历史任务/运行及其附件、记忆`memory/data`、RAG实际数据、用户模型和使用偏好、头像/字体/贴纸、提示词、自建Skills和兼容插件/MCP设置。频道历史媒体 `channels/cache` 可能是历史资料，不等同普通浏览器缓存。未知路径、浏览器Cookie/登录会话、普通缓存/日志、旧授权/审批状态不复制。非兼容扩展原档保留，后续重新连接或安装。
- 市场 Skills 的旧安装只有在来源配置根、已提交状态与完整内容相互核验后才仅保留于旧目录和加密冷备份，不发布到 1.3 活动目录；通过现有确认流程重装，默认停用，不继承启用状态；普通自建 Skills 与其设置照常迁移。无法核验的市场安装停止迁移，不删除旧资料。
- 只迁可验证的 Windows 用户保护 `Local State.os_crypt.encrypted_key` 密文字段，不搬整个 Chromium Local State。已加密的兼容凭据保持原密文；旧明文模型/设置密钥不作为新配置复制。DPAPI 签名的初次迁移凭证仅列明四个原始迁移配置文档SHA。在新Main拿到Global所有权、Electron ready、启动SQLite/普通设置之前，用原Credential Loader逐项验证：有效密文原样，明确不可用的旧值在新档变为空、允许用户重新录入；不记录错误原文或密钥，不碰已变更的新文件，不改变普通loader的失败保护。不能恢复受保护的 SMH 内存密钥时停止，而非伪造已迁移的空记忆。旧浏览器、桌控、工作区及自动任务执行权均不继承；插件/MCP/频道/计划任务停用，待显式重新确认。外部安装目录不重新绑定到任意路径。
- 1.3 默认工作区恢复沿同一个 Workspace Owner、真实 session SQLite 和正常关停。Global 进程生命周期 claim 必须在 SQLite epoch 轮转前生效；与前一个真实 epoch、会话 incarnation、账号/模式和目录身份配对。原封存由受保护系统凭据一次性消费，原授权撤销/目录替换/异常退出都不恢复。升级第一次需选项目，以后的正常退出重开可自动恢复。无新权限体系、数据库、后台服务或模型请求。

## 当前候选与验收状态

1.3 源码已接入现有启动入口；正式包仅在实际版本为 1.3.x 时选择新目录。当前开发包版本仍为 1.2.2，版本发布/安装产品名变更另行确认；无正式发布、安装或覆盖当前用户 profile。

现有 `build:workspace-helper` 同时构建明确的 locked Cargo bin `firefly-workspace-restart`，从 Cargo 可能硬链接的暂存输出复制为单链接 PE；`electron-builder.yml` 放入 `resources/bin`，现有打包验证命令比对实际包与暂存 SHA-256。NSIS 仍不预先创建任何 1.3 数据目录。

合成的真实 Electron 43.7.0 C/D 盘各 6 个独立进程已通过：实际 Windows pre-ready DPAPI/旧 writer 文件锁，1.2 原始资料及 1.1 不改，实际 canonical SQLite Chat、旧 Work 授权不继承、真实 Vault 加密值/模型 API 合成密文、SMH 加密数据库，重启和独立冷备份恢复。额外验收：旧wx标记留原样、真实Model Settings Loader在一个合成坏密文时保留另一可用项、可明确重录后正常重启、缺冷备份仍打开已验证目标、显式恢复拒绝损坏备份；原生异常退出进程claim自动回收，精确失败临时文件清理。实际普通关闭重开前一阶段已用隔离 Work/Code 开发版通过；本次正式包装 GUI、新版本实际安装及不同 Windows 登录 SessionId 的实证仍未完成。不能把同一 Windows 登录的进程互斥当作跨登录实测。

## 可重复合成测试

```powershell
node --test scripts/verify/data-migration/restore.test.mjs
node --test scripts/verify/data-migration/native-bootstrap.test.mjs
node scripts/verify/data-migration/drive.mjs --synthetic
```

合成驱动只使用带随机标记的独立根、固定 helper、唯一配置，真实 Electron 不调用网络模型。每次真实进程退出后才继续。独立 FFCB1 读取器仅供验证合成备份，不是自动生产恢复/替换入口。正式包不得以不受信任的旧目录、旧凭据或旧聊天文件直接授予工作区。

官方机制依据：

- https://www.electronjs.org/docs/latest/api/app/#apprequestsingleinstancelockadditionaldata
- https://www.electronjs.org/docs/latest/api/safe-storage
- https://chromium.googlesource.com/chromium/src.git/+/main/chrome/browser/process_singleton_win.cc
- https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew
- https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata
- https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptunprotectdata
- https://learn.microsoft.com/en-us/windows/win32/termserv/kernel-object-namespaces

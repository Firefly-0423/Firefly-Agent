# 右侧检查器后端 V1 共享施工进度

状态：施工中（C1/C2 已过，C3 Main文档/权限捕获已过，C4 界面生命周期已过；Job scope补充已过，待两条真实后端合成；未验收）

- 真实远端 dev `1ecd26d5ff805e1825687fad7f0406706d898d98`，tree `ddc9edcfe0c9e690509df679ccebe11487bc9952`，两父为已合并 #258 `5575ac8d68f271ea86bdcc361e57fb8548395bbd` 与 #259 `614fd5bb1beee9eb2635a8974faeb2b3b4aa784e`。用户最后提交 UI `fb4118901e0f17ca617236763876bf892bdd0a6d`，tree `3dbb1d8fed446d2ea73d3e79bf97d0d62b355b6f` 干净且继承交接 `294ee45b`；未读取任何未提交内容。
- `30588ed612af11741839f87bf06a60fdc357af27` 仅本地隔离 merge commit，ordered parents dev/UI；预先内存合并树、真实 Git index 与 commit tree 一致 `a97d9255a590c2d47edc428bc2a07636816fe8b9`，4153 entries；185 dev delta / 104 UI delta / 5 overlap，0 conflict、0 unstaged，新增 staged diff --check exit0。旧 CRLF inherited diff check 警告保留且与原dev一致。
- 五 overlap: ChatMessageList.test.ts `df178338`、ChatMessageList.tsx `086b8064`、ChatPage.tsx `72d858f7`、en.json `1c6c540f`、zh-CN.json `d800ac03`；i18n 各1612键 0 duplicate/missing；#258 pending selection generation/owner transfer 和#259 observedCodeCaption/activityVisible 逐源核对。只证明源码合并，无测试或实机结论。
- 六冻结源文件 SHA256保持：browser-request-policy.ts `9ce32fdba4722e49b7c96d27ad7a2058fae3d62a4186d44aac98e49d7e62bdf1`；browser-startup-config.ts `08b61ff4e0f654f1bb236bcf19d6f09d3ddcc8d9b2c21d6052fdb55e800f2701`；electron-browser-guest.ts `07b25a7a1d40e085c4aef4381767e3a89c254c79ed60fd192294bb4825d17a6b`；permission-policy.ts `db2e3e097f656f618275f9de216c89cdf761644238329c74a3231c5ecbd8e3af`；permission.ts `39ee133f4e31de3961c977cfbfb44158e9cd9f883d13ba7ef8104d29da7813f8`；bootstrap.ts `765b21f85aa5f048ebed87c0fb0cf53c7fa3059f34dc3451521d4a58fc523ce1`。
- 原活动 UI / 旧 dev 保持原HEAD及clean，远端仅原dev1ecd，无新推送。A/B/C 分三独立 D 盘路径推进，禁止实机/全量/安装新依赖，窄 runner 单线程调度。此合成验证不替代后端最终独立和组合验收。

未验证：专属实际后端/真实 IPC、真实 Windows UI/PTY/进程树/侧聊真实 provider wire、组合和全量回归、性能、安装版。

## C1 证据
- 2026-12-26 独立直接 Node/Vitest4.1.11（Node26.13.1）RED：精确 registry inspector test 因缺14通道预期失败，原 React handshake 3 tests pass，exit1。新增常量后同列表 GREEN 4/4，2 files、exit0、300ms。commit `9ca5c209232c471d81ffcb39a02ffc8378155e65`，未注册假 handler/未暴露新桥。
- 依赖副本原始复制三份：75,756 regular files、各1.431 GiB、0 mismatch/failure/extra，锁文件及关键bin一致。B 使用 pnpm exec 意外触发自动跨盘安装尝试，立即中止，未运行 Vitest；旧 B node_modules 仅余一状态文件。该 STOP 证据独立保留，不删除或操作其他 store。此后所有窄 runner 直接 Node 调用既有 Vitest，不再使用 pnpm exec，不改变锁/包声明，不宣称 STOP 是产品测试结果。B 异常目录单独可逆保留（仅一状态文件 SHA256 E6D442341C8FFF6331E122F745753131639BD5F03D18F0F8F84C1A56B264314F），再从同可信源复制 75,756 文件，0 mismatch/failed/extras，8 项关键 hash 与源一致，tracked 依赖声明和锁不变；恢复后 B 直接 Node 预期 owner RED、再 GREEN 23/23。

## C2 宿主互斥与许可代次
- RED：实际 desktop-owner 5 新行为违反排他（终端占位仍真实 fixture observe；异步许可/未回收/在飞观察未占位）；2 新许可通知缺失；新 lease module 缺失；原 34 断言通过。不触冻结权限源。
- GREEN：7 个受影响文件（shared lease、许可代次、真实 desktop-owner、既有 adapter / runtime / OTel / approval）137/137 通过，exit0，9.38s。既有 OTel suite 自带前台 fixture p95 输出，不是本次性能验收；没有新正式性能实验、真实桌面或付费模型请求。颗粒 `152933b02a13fe4710ed0b45612da6a2981a5395` 仅实际 setter 结果变化同步通知；`3d185e352aef951a23c2c4dc46b66eb5a5c20182` 只共享宿主排他、唯一实际 CUA 装配和受影响测试。旧 CUA 动作/许可/模式与六冻结文件未改。
- C3 初 RED：主文档与工作区捕获测试缺新真实 module，非产品验收；后续以真实 Main-frame 生命周期注入 A/B，现无新 preload 或 fake handler。

- C3 first GREEN 7/7；补两条明确真实反例 RED：第二次导航后历史 page key 被重签、事件部分注册失败留下监听器；实际 7 pass/2 fail、exit1。增加有界旧页 key 退役表和部分 watcher rollback，最终 9/9、exit0。3个共享 production 文件 strict targeted TypeScript noEmit exit0。commit `4c78fd608e676b21837218b70f333d48efc1ccc4`。
- 终端/侧聊公共 transport 使用已有 preload 生成的固定 `pageTargetKey`（独立参数，不是 renderer DTO）。真正 MainFrame、active session、mode、storage identity，且终端要求 full access、实际 permission generation/isolated workspace grant；中央一次订阅 generation/绑定，捕获按原实时权限和目录校验。开始主文档导航或 crash 只撤权；主文档真正提交并完成显示、或宿主窗口销毁才认可旧文档消失。已退役的 page key 在该 WebContents 内不可再签发；退役表达到上限则拒绝新的捕获而非删老记录。未把这些本地 authority 测试宣称产品 IPC/GUI 验收。

- C4 focused RED：原合成 UI 在切 Mode 或同模式另会话时继续挂载旧 side-chat / terminal，两个新增实际 DOM 用例失败。仅在 ChatPage 增加按真实 session+mode 渲染的两个独立 tab scope，离开时即时不渲染并忘记旧scope；hidden/split/切检查器标签与现有样式不变。随后完整 `ChatPage.inspector-integration.test.ts` 13/13（原11+新2），exit0，commit `eee9897578991ffc368e04907622fe94a8f3d0e8`；只是当前 UI shell 的 lifecycle，不是已接后端或实机验收。
- 2026-12-26 追加用户确认：真实后台 job 最少 metadata/精确取消只需当前 Work/Code host 同账户、同binding/session incarnation，适用于三档；降档不应隐藏已存在合法任务停止入口。取消是收紧权限；不授权新命令，普通 Agent stop 保持；手动 user PTY 仍 full-only。C 单独 Main job capture port 待真实 TDD。
- Job authority RED：9原测试通过、5新case因独立方法缺失失败；单独 Main-only `captureJobScope(requester,sessionId)` 收口三档已知权限、同原工作区binding/账户/session/mode，当前捕获权限代次与真实目录检查；许可变化后旧捕获退休，同有效binding可重新签发用于已存在合法任务的 metadata/取消，不扩大手动执行。GREEN 14/14，exit0；针对该文件 strict tsc 0。commit `56d14ebfb814a2db458a6c290cc3b22202d680b9`。
- 当前 C 共享阶段主/renderer 静态 `node node_modules/typescript/bin/tsc -p tsconfig.main.json --noEmit` 与 `-p tsconfig.renderer.json --noEmit` 均 exit0/无 diagnostics。此检查不包括尚未合成的 A/B 实际后端。已准备 preload窄桥测试（固定文档 key 分离 transport、事件仅白名单、精确 unsubscribe），等待实际专属 types/handler 到位再接，不先暴露不可工作假接口。

# 电脑操作 B 包施工进度

状态：B 包完成，待合并
分支：feat/computer-use-driver-interface
起点：1a61477c，工作树干净。

- 已读取指定设计与现有 MCP 分页、生命周期测试；SDK 与锁文件均为 1.32.2。
- 已运行 prepare-cua-driver.mjs（通过）；CLI 0.73.1 支持 mcp --direct --embedded --text-only。
- 裁定：不接入 app，真实输入、启动、聚焦、截图保持拒绝，避免绕过 C/F 未实现的安全门。
- 已完成契约、结果四态、统一引用与代次、替身（可配置四种动作结果）、私有适配器、精确 schema 映射、启动产物完整性检查。
- 真实适配器当前只开放三项文字读取能力；输入、启动、聚焦、截图不开放。没有接入 app、模型工具、MCP 设置、插件 API 或 renderer。
- 公共契约在 fake 与真实 Node stdio 服务上执行；协议用例覆盖握手、分页、schema 失配、1 MiB 前/等/后边界、混合图文、资源块、取消、崩溃、迟到结果、工具变更、代次、窗口重复枚举及消失、旧进程未确认退出时拒绝重连。
- 真实 0.73.1 二进制的启动、握手、schema 发现和关闭用例已通过；没有观察桌面或发送输入。
- 独立审查发现重复枚举破坏会话问题，已补失败测试并修复；复核及其独立执行的 37 项模块测试通过。

## 最终验证（2026-12-06）

```powershell
$env:NODE_OPTIONS='--no-experimental-webstorage'
& node_modules/.bin/vitest.cmd run --configLoader native src/main/platform/computer-use src/main/layering.test.ts src/main/agent/mcp
& node_modules/.bin/tsc.cmd -p tsconfig.main.json --noEmit
git diff --check
```

- Vitest：20 文件、360 项测试通过（其中电脑操作 37 项，真实二进制未跳过）。
- TypeScript：退出码 0。diff 检查通过。
- 默认 Vitest 配置加载器尝试在只读 node_modules junction 写 `.vite-temp` 导致 EPERM；使用 native 加载器，不改依赖或测试配置。
- `git add` 被主仓 `.git/worktrees/firefly-cu-driver/index.lock` 的 Permission denied 拒绝，未执行 commit，所有改动保持未暂存。没有 push 或 PR。
- 建议拆为 `feat(computer-use): add private Cua driver contract and adapter`（代码/测试）及 `docs(computer-use): document private driver validation and handoff`（文档）。作者邮箱与 Co-Authored-By 按任务指定值。

## 未验证及 C 包入口

没有构建安装包、真机输入/接管/急停或执行进程树验收。`processTreeReaped=false`，不能把直接子进程关闭等同整个执行链停止。
平台装配只需替换驱动工厂，实际 default-dependencies 装配留 C。C 还须实现可信窗口/进程启动身份、Windows 会话、安全门、许可消费、原生监听、进程树监督与退出清理；核验固定后端受持久配置影响及网络/缓存行为。F 负责截图隐私处理。

## 裁定

沿用用户批准的 B 包范围，不重新开启设计评审或外部 Issue/PR。
执行计划以此仓库要求的计划/进度文件记录，未运行技能附带的 Bash 记账脚本；指定工作树和显式禁止推送优先。

## 审查修正（hotaru）

- `cua-integrity.ts` 原先在模块加载时用相对路径导入 `vendor/cua-driver-manifest.json`。编译后文件位于 `dist/main/main/` 下，比源码多一层，构建产物会找不到清单。现改为由组合根传入清单路径、运行时读取并校验结构；新增 `module-boundary.test.ts`，禁止本目录导入 `src/` 之外的文件。
- 交给 C 包：装配时传入 `{ resourcesDirectory: process.resourcesPath, manifestPath: <app 路径>/vendor/cua-driver-manifest.json }`；用户目录含 junction 时祖先目录检查会判定不可用，C 包真机验收需覆盖。

## C1 接续（hotaru）

- C1（租约与派发安全门、统一急停路径、Windows Job Object 进程树监督、常驻急停横幅、组合根装配）已完成并保持输入禁用，详情与 C2 待办见 `docs/superpowers/plans/computer-use-safety.md`。

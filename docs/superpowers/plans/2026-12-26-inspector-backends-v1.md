# 右侧检查器后端 V1 共享装配 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans; verified RED → GREEN → focused commit per task.

状态：施工中（C 共享契约与装配，尚未验收）

**Goal:** 在用户已经提交的终端/侧聊新 UI 上接入真实、受宿主治理的 V1 后端，保持原主对话与任务互不污染。

**Architecture:** C 仅维护共享 wire 注册、主进程装配、owner/互斥 lifecycle、preload 窄桥、检查器切换及翻译。A/B 独立工作树制作专属实现；先过最小定向 TDD，再串行合成完整入口，而非在共享树先接模拟服务。

**Tech Stack:** TypeScript/React、Electron Main/preload、AGUI；现有冻结依赖。

**Spec:** [共享规格](../specs/2026-12-26-inspector-backends-v1.md)。

## Global constraints

- P0-2、冻结6文件、现有 #258/#259、原CI和分层/进程边界一律保持；未另开新依赖、性能诊断、模型支出、Release 或推送授权。
- 精确 base `30588ed612af11741839f87bf06a60fdc357af27` tree `a97d9255a590c2d47edc428bc2a07636816fe8b9`，只在独立工作树；活跃 UI/旧 dev 不写、不拉取、不起测试。
- native terminal 全权且宿主授权工作区，显式真实用户确认，非沙箱；side 独立暂存 F0 Chat、零工具/附件/副作用。两者无事实证明则拒绝，不用占位冒充产品成功。
- 共同装配不得提前暴露不存在的后端；接口 submit 仅真实专属模块供给时开启。
- 终端/侧聊与主会话/账户/配置/授权撤销隔离，state/event 对旧 generation 永不复活；保留样式及现有 ID/kind `terminal`、`sidechat`。

## Review focus
- 真实宿主授权切换并恢复同值，旧 scope 仍失效；任何 renderer 传入路径、history、scope 字段不能提升权限。
- 终端与 CUA 的首次异步之前抢互斥；失败的 close 不释放，late/stale cleanup 不可释放后续 holding owner。
- 隐藏标签/分屏不等于授权撤销；关闭/切 parent/切 mode 一帧内不显示或新建旧 panel。原页面销毁和前景变化不是相同事件。
- Side ACK前重复intent、乱序/漏帧、晚事件、错误、精确取消、generic CHATS/AGUI 绕过；实际 model wire 零工具/附件和主上下文。
- 原#258 owner selection/transfer 与#259 observedCode状态必须在新UI保持；不降低原测试期待。

## Task C1 — 固定 IPC wire 字符串（不注册任何新 handler）
- Files: `src/shared/ipc-channels-inspector.test.ts` (new); `src/shared/ipc-channels.ts`.
- [ ] RED: filter registry exact 14 names and assert global wire name uniqueness; `node node_modules/vitest/vitest.mjs run src/shared/ipc-channels-inspector.test.ts src/shared/ipc-channels-react-window.test.ts --maxWorkers=1` expects inspector group absent and original tests still pass.
- [ ] GREEN: add only SIDE_CHAT_CANCEL/CLOSE/EVENT/OPEN/SEND/STATUS; USER_TERMINAL_CHANGED/CLOSE/LIST_JOBS/OPEN/READ/RESIZE/STOP_JOB/WRITE at sorted registry groups. Existing names unchanged; no generic invoke/exec.
- [ ] Re-run identical tests; commit `feat(ipc): 冻结终端与侧聊专属通道`. A/B consume this one shared commit as needed without editing registry.

## Task C2 — 终端/CUA Main 互斥及权限 generation 观察
- Files: new `src/main/base/lifecycle/interactive-execution-exclusion.ts` and test; `src/main/base/status/observed-permission-generation.ts` and test; `src/main/agent/runtime/desktop-control-owner.ts` and test.
- [ ] RED: terminal slot excludes CUA and repeated terminal acquisition; CUA initial prepare excludes terminal; old release cannot clear a subsequent holder, release idempotent.
- [ ] GREEN: `createInteractiveExecutionExclusion().tryAcquire(kind: "terminal"|"cua"): {release():void}|null` only one live token; lease closure identity, no renderer participation.
- [ ] RED: add subscription to existing observed generation test; accepted level away/back changes invoke listener synchronously as a new generation; rejected/unrelated never change, handler throw/removal/disposal invalidates, observer exception does not suppress later invalidation or setter return.
- [ ] GREEN: observe existing setter result/actual level only; `onPermissionGenerationChange(listener):()=>void`, existing read unchanged; synchronous notify after publish; no new writable/exported permission source.
- [ ] RED: actual `createDesktopControlOwner` injected exclusivity test: if terminal held, no native approval, executor, observe or action; while async authorization pending, terminal denied; after real owner close incomplete/fails, terminal denied; actual reaped and busy invocation ended, terminal granted, retry of old stop must not authorize wrong scope. Include actual existing role/foreground/background fixture.
- [ ] GREEN: acquire one lease synchronously before any async authorization, keep for active CUA until close really confirms and current execute completes; when no active owner, release only at safe end of synchronous preparation+async operation. Wire default dependency using the same gate as A only when A actual Main entry is available. Keep existing CUA actions, routes, retry/approval, frozen files unchanged. All other production call sites audited; existing direct tests use isolated proof fixture.
- [ ] Run narrow lock, generation, desktop-owner current tests and actual composition test; commit granular shared guard(s). If invariant cannot be proven, stop instead of allowing terminal or CUA bypass.

## Task C3 — 合成专属主进程 IPC、生命周期及窄 preload
- Files: `src/main/app/default-dependencies.ts`, `src/main/app/default-dependencies.test.ts`; new dedicated narrow preload terminal/side-chat modules + tests; `src/preload/index.ts`, `src/renderer/global.d.ts`. A DTO `src/shared/user-terminal-types.ts`, B DTO `src/shared/side-chat.ts` consumed only after real committed files exist.
- [ ] RED: composition and IPC wrong sender/frame/session/mode/account/profile, not-ready, changed workspace binding, stale generation, native deny/throw, cancel/dispose/shutdown, unrelated owner unchanged; endpoints absent/deny if backend unready, event route only exact owner. Preload exact methods/channels/unsubscribe; no arbitrary IPC.
- [ ] GREEN: register A/B actual handlers in `registerWorkspaceAndRunIpc` when authoritative services ready, use existing activeChatTargetRegistry foreground signal/subscriptions, actual chatsStore/isolated binding capture, model selection lease/account/profile service; no duplicate owner/AGUI. Need terminal capture access with signal/current/documentGone, CUA same exclusion slot, native modal default cancel; side temporary creation and run lifecycle use only B hook/frozen host ports. Read actual source and use actual types; errors neutral safe.
- [ ] Re-run tests (only affected exact files), composition/main tsc/process-boundary/layering, commit `feat(inspector): 装配宿主受控的终端和侧聊入口`. Do not expose bridge if native backend not proven supported.

## Task C4 — 接入用户现有 UI 和合成验收
- Files: `src/renderer/react/features/chat/pages/ChatPage.tsx` / existing `ChatPageInspector.tsx` / `RightInspector.tsx`; existing lifecycle/integration tests (new if missing); en/zh-CN i18n.
- [ ] RED: user click tab only opens panel not auto-run; valid current parent selected; tab ID/kind stable; hidden/split preserves same owner; close/parent/mode switch invalidates/unmounts synchronously, no old instance/new parent auto-open; verify existing ChatPage session/workspace, inspector, and ChatMessageList behavior.
- [ ] GREEN: retain UI style/ARIA/card layout; render scope at exact current parent/mode, close handler explicit, main authoritative revoke/late ACK cleanup. A native PTY/status controls and B text stream remain their modules; C links localized status strings at exact identifiers advertised by A/B, no placeholder backend promises.
- [ ] Run targeted renderer tests; main tsc, renderer checks, layering/process-boundary, six SHA-256 frozen blob identities; full tests and real built dev GUI only in later separately scheduled approved stage. Explicitly distinguish baseline reports from actual current integration evidence. C final review with two branch hashes and only then integration acceptance.

## Dependency/runner scheduling
- Prior accepted local P3-4 combination dependency snapshot exact package.json blob `2a145306a20a050806d48f3c58d3fce100c1879b` and lock blob `409e17abacec41004fd0fe4102a5bb7faa0a275d` on all three worktrees. Windows lstat enumerated 75,756 real files, 1,537,311,677 bytes, 0 reparse points; no active process matched source. Copies may use verified identical regular files only, not junctions/hardlinks, no package installs/network/new deps, exclude generated Vite cache; verified lock/critical binaries. Preserve source/workspace and isolate all output.
- C coordinates one dependency copy/test runner at a time. Never use pnpm exec in a copied dependency tree: invoke node_modules/vitest/vitest.mjs directly with Node. Narrow explicit file list, `--maxWorkers=1`, no retries until evidence classified, no background app start, original user's desktop not operated. A/B send slot request, exact path/command and finish result. No full regression until coordinator approval.

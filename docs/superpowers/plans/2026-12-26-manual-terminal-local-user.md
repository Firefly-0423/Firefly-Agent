# Manual terminal: independent ordinary-user authorization (revised) Implementation Plan

> **For agentic workers:** execute task-by-task using TDD; independent Max review after local evidence. User's 2026-12-26 20:41 decision preserves the real native confirmation modal.

**Goal:** Separate ordinary manually confirmed PowerShell from AI permission levels and avoid runtime directory probes without weakening actual document/workspace/process lifetime authority.

**Architecture:** Trusted local Chat Main document and process-owned workspace cell determine the manual terminal's logical lifetime. Physical directory proof is startup-only; existing native confirmation, CUA reservation, private transport and reaping/clearance remain authoritative. Existing jobs and Side retain their original requester and permission policies.

**Tech Stack:** Existing Electron / TypeScript / Vitest / Windows native helper (unchanged).

**Spec:** User-approved revised decision; prior Inspector V1 spec `docs/superpowers/specs/2026-12-26-inspector-backends-v1.md` for unchanged ownership/native constraints. The previous preflight STOP (CUA input queue vs process reaping) remains preserved separately; retaining the real confirmation does not prove CUA impossibility.

## Global constraints
- Base exact `1d29694b7cfbd9b4cbc135abedf9bd98472c5874`, tree `b49ea9423efd244beda3b13e0d614724a2e7fe34`; fresh independent worktree. No changes to existing E or integration checkout.
- No new dependencies, CUA/native/Agent/Side/renderer/preload/permission UI/P0-2/H1–3/frozen six changes; no public DTO or IPC enum changes. Existing real native confirmation retained, no fake consent.
- Terminal-only exact local document entry from existing load rule; packaged file path or legitimate dev URL, query/fragment permitted, no URL prefix heuristic. Existing job/Side requester remains unchanged.
- Manual terminal independent of AI permission level/generation. Retain real host session, work/code mode, storage identity, Main document identity, workspace cell, foreground/workspace epochs and host ready.
- Observed authority/root invalidation permanently retires old capture; explicit clear/rebind/deletion/switch/profile change cannot revive. Unobserved external directory replacement is not a runtime probe trigger.
- Only local targeted fake/synthetic tests, TSC/layering/static/frozen checks; single runner, no actual shell/GUI/model/native build/formal full suite/push/merge.

## Review focus
- Exact URL wrong entry, child/guest/foreign frame and old page cannot enter five PTY operations; two job ports and Side remain old authority.
- Read-only/per-action/full and absent AI permission epoch do not affect manually confirmed terminal; jobs still generation-bound.
- Real workspace cell not chat projection; no FS on logical capture/current; root mismatch observed at startup retires original even if restored; new same-root binding distinct.
- Directory changes while real confirmation is pending or after prepare/start fail before helper launch/commit/publication; directory proof count is bounded to startup.
- Runtime input/output/read/resize do not probe directory, but logical loss immediately prevents disclosure/new input and retains CUA cleanup gate.
- No physical human proof claim, no claim of CUA delayed input exclusion; existing native confirmation explicitly retained.

### Commit 1: exact terminal requester and independent AI permission authority
**Files:** `features/sessions/chats-store.ts`, `platform/interaction/inspector-terminal-authority.ts`, `features/sessions/user-terminal-ipc.ts`, `app/inspector-backends.ts` and their named focused tests (paths under `src/main/`), plus this plan.

- [x] RED: actual `captureWorkspaceBindingForTerminal(id,mode)` returns host scope binding + modeless `current` and raw `directoryCurrent`; rejects legacy/empty/wrong mode; observe real root replacement/restore, same-root rebind, clear. Instrument actual directory FS probes to show capture/current pure.
- [x] RED: `authority.captureTerminalRequester(caller,pageTargetKey)` checks exact terminal-only entry, real Main frame and existing document ID; terminal access ignores AI permission transition/uninitialized generation; job scopes retain generation behavior. URI matcher tests exact packaged file/dev rule including wrong origin/path/query/fragment.
- [x] RED: existing IPC literal five terminal calls must route only through internal PTY requester; two job calls unchanged; forged DTO/caller/extra args deny.
- [x] GREEN: `captureWorkspaceBindingForTerminal` returns frozen proof from real processWorkspace scope, not read disk. Separate terminal capture function from existing job capture; `current` in this intermediate commit retains physical proof (no startup gate removed until next commit) and exposes internal startup verifier from original cell. Compose actual native confirmation and existing side/jobs without changes. New internal requester routing only.
- [x] Verify exact narrow RED/GREEN logs, no new channels/tests skipped. Commit.

### Commit 2: bounded startup proof and runtime logical lease
**Files:** `src/main/platform/user-terminal/terminal-owner.ts` and tests, `src/main/platform/interaction/inspector-terminal-authority.ts` and tests, actual composition test `src/main/app/manual-terminal-composition.test.ts`; old `src/main/app/inspector-backends.test.ts` restored exact Commit 1 after fixture-only STOP. No confirmation module changes.

- [x] RED: logical current and startup verifier distinct; observed invalid root sticky, runtime external unobserved replacement still current. Test owner rejects initial invalid root before modal, after approved modal before prepare, after prepare before sole start, after start before running publication; actual deny/error/cancel retained. Exact four startup proofs only in successful attempt, zero further FS verifier calls for N runtime operations; current-loss output and revoke + reap/display clearance.
- [x] RED/near regression: composed actual store/authority/IPC and mock-only transport with real confirmation port; CUA pending excludes terminal, pending/live/closing terminal excludes CUA, old reply doesn't revive, foreign/guest/child/wrong URL cannot open. Confirmation module old tests retained.
- [x] GREEN: expose Main-only `TerminalAccess.startupDirectoryCurrent()`, owner invokes at initial admission, after real confirmation before prepare, after prepare immediately before commit, poststart before running. No startup proof anywhere in read/write/resize/onData; each checks logical current/retirement. Real confirmation always called for legitimate admission; no transport starts on denial/error/cancel. Existing native, CUA, Jobs and Side contracts unchanged.
- [x] Verify full Main/Renderer noEmit, focused tests/near regression, layering/process/IPC contract static, frozen six & lock/native unchanged (source blob check). Preserve RED, no full formal/native/GUI gates. Commit; exact head/tree to Max.

### Stage 1 actual evidence
- RED 14 passed / 12 expected failures / 26 total; missing new authority and old Full/epoch/route behavior, preserved Side/Jobs cases. SHA256 9DAA7162C2ABE36CB5D107FC715F34681655445CAF63892F91085C53373ECFA0.
- GREEN 26/26. Main noEmit initially red TS18047 closure narrowing at two references; stopped and obtained user approval for a local non-null type narrowing (not a non-null assertion or runtime behavior change). Same four-file recheck 26/26 with SHA256 DB722F828E202FDC1B01F4CCC19842F6AA9B1078B3233F6358D2A86562B0DC40; Main noEmit exit 0 (empty log hash E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855). Initial static RED preserved SHA256 2EF568727227B6D857A4FEF35803FAA9EF1FF59B1E700B99A5871BED59692E40.
- The intermediate terminal current remains physically checked. No actual PTY/GUI/CUA/model. Existing confirmation module unchanged; new real-store tests prove logical capture is filesystem-free and actual observed root loss retires the cell.

### Stage 2 actual evidence
- First RED 38 passed / 8 failed of 46: seven intended behavior failures, one unintended shared fixture singleton initialization error. Stopped; obtained explicit user approval to isolate only the added actual manual composition into a separate test file without weakening assertions, then restored the old Side/page matcher test byte-for-byte as Git blob 1257bb35fb5ec1fc8517c1b5a9355d2102b71fb3. Initial RED preserved SHA256 7C20C90EE9D77381DBD154E0ABAA5F09C1F4E6A18D2DAEC4CC9C3ECAD65667C9.
- Isolated four-file RED 38 passed / 8 **expected** behavior failures of 46; actual real composition failed at the old directory recheck after same-path external identity replacement. SHA256 5392D70349041E70B404BDF74DBA6C9876FE806570996E62AC11F1D24CA13A9B. No product implementation altered during fixture isolation.
- Same four-file GREEN 46/46; SHA256 F8958D295943A92A0CED0CD4E85C594C1C94E635F6FB39B61F030BA245A9D034. Four startup checks on successful open; no directory verifier during eight repeated I/O cycles. Actual composed store/IPC test uses real selected directory and same-path replacement; three read/write/resize/onData cycles produced zero realpathSync or statSync calls, then explicit clear caused synchronous stop and CUA remained excluded until independently reaped and renderer-clear ACK. Native transport is a fake, modal is the actual native-confirmation adapter called against a stub dialog.
- Final finite regression 158/158, 17 files, zero skips/failures: 37 CUA-owner mocks, 12 layering, 27 terminal owner, 16 authority, 14 native transport mocks, 1 actual composed manual test, 8 jobs, 2 original composition/matcher, 6 verified launcher synthetic fake-spawn, 6 terminal IPC, 8 IPC contract, 3 real workspace binding, 4 process boundary, 7 original confirmation, 1 Inspector channel, 3 exclusive lease, 3 React-window channel. SHA256 3D5E3AD7BF050F3AACA41FDEDCC8EB27C6AFAF0DAB54A92683A851D308512556.
- Main and Renderer full noEmit each exit 0; empty log SHA256 E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855. Direct node runner, no installation. Exact native and packaging dependencies unchanged; frozen validation separate. No real shell/helper/app/GUI/model, production build, performance benchmark, formal full suite, push or merge. CUA delayed input risk remains an explicit unverified OS/GUI boundary; existing real confirmation was retained, not represented as physical human proof.

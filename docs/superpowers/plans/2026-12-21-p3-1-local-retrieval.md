# P3-1: local retrieval and non-instruction evidence implementation plan

> For implementers: use test-driven-development, executing-plans and verification-before-completion. Work exclusively in the P3-1 worktree. A failed test must fail for the promised behavior, not a missing dependency.

**Goal.** A Windows Work/Code session can find and cite local material without models or network. Historical/external material must not acquire instruction authority because of its container or scheduler.

**Spec.** P3-1 Notion card 4356cd00-e468-81f0-9385-dc2f0c1a582c and the owner's December 21 clarifications. Main baseline bfd1e6b2e794c831d21f01a83cd40f293b5e6eb4 contains PRs #253 and #254. No P3-2 product edits.

**Architecture.** Use the existing governed tool dispatch, workspace binding owner, initial attachment grants, source/actor witnesses, prompt adapter, and captured memory request. The sole shared contract in src/shared/evidence/ identifies data but never grants access. File search is a bounded local operation on currently authorized inputs, with a fixed-distribution native implementation and a nonblocking fallback; no shell or caller-specified executable.

## Invariants and out of scope

- Do not change six frozen SHA guards, P0-2, F1 gate, legacy storage, settings/market UI, Chat plugin-prohibition, prefix mutability, public branch state, release or any unrelated feature. No layering exceptions.
- Source text, names, remembered roles, history tool transcripts or returned evidence IDs confer no authority. Check at admission and on actual disclosure, including replay from cache and retries.
- New grants do not retroactively bless old reference keys. Revoked/expired/account-changed/project-changed/session-changed inputs or replaced files produce no disclosure. Protected roots, directory links, hardlinks/special devices/remote paths retain host denial. Never give an entire folder because one attachment was granted.
- Data transfer excludes secrets, raw protected paths, unbounded file bodies, vendor URLs and credentials. Production never downloads a search binary, embedding model or language server on demand as a fallback.
- No running model scripts or new model-executed code mode. No change to moderator/OS sandbox tiers. No direct base commit or remote push.

## Test-first commits (write tests, witness RED, implement, verify GREEN, review diff)

### A. Signed retrieval scope, vector cost, mode selection
- [ ] Cover old Work/Code imported_docs override and cached result after revocation; ordinary desktop/strict scheduled/child retain narrower authority. Assert no real vector, network or disk read for denied cases.
- [ ] In agent/runtime/{build-options,agent-runtime,firefly-agent,adapter/tool-runtime}.ts propagate a host-owned live binding/attachment authority from the already bound conversation and current run. Restrict relevant retrieval IDs in tool registry visibility **and** on execution/replay. Keep existing Chat opt-in and prohibition on model-facing plugin tools.
- [ ] In knowledge/rag/{index,embedding,reranker}.ts, agent/services/embedding/embedding-index-service.ts, app/default-dependencies.ts and onAgentRunFinished implement scoped, lazy semantic enhancement. Boot/Work/Code must not start inference, download, call external providers, or break ordinary Chat without models. Existing local-index BM25 tests use a known SQLite/JSON fixture where appropriate; do not reset/modify users' data or claim it fixes ingestion.
- [ ] Preserve compatibility of explicit Chat setting and preexisting sticker opt-ins; test setting off, model missing, cache hit, unseen prompt, valid opt-in and model present. Defer fixture-only fake inference to the test service; no real cloud validation.

### B. Scoped source enumeration, document text, native and non-native search
- [ ] Freeze fixtures for code declarations/near misses, Markdown heading/body, real small Office + PDF, Obsidian registered vault, and user-selected file outside workspace with limited lines; include an unbound neighboring file to assert zero returned bytes. Search newly created files from a completely empty index.
- [ ] Full-text search targets receive root+identity+mode+liveness from A, never process.cwd() or model-provided scope. Enumerate from canonical root, clamp original line grant, enforce byte/file/time/result caps, abort promptly, fail closed on replaced paths. Never enter reparse/ignored/protected dirs. Use existing extracted-document format detection and text decoder, not embeddings. Code LSP when bound/available only; Work Obsidian when bound/recognized only. Existing read_file authority outside the *retrieval* path must not silently be expanded.
- [ ] Native backend uses a fixed built and packaged helper with fixed protocol over pipes and no shell, no workspace/PATH executable. Never pass unreviewed directory trees to native search; both paths share enumeration/authorization. Fallback work must not block Electron main and must observe cancellation/deadline even on long input. Test native unavailable, malformed response, abort, deadline, cap, identical line+source reporting, LSP unavailable.
- [ ] Main files: agent/tools/{search-code-tools,fs-tools,lsp-tool,protected-file-targets}.ts and new small retrieval modules; knowledge/workspace existing vault service; knowledge/rag/document-text.ts; native packaging/verify helpers under native/, scripts/build and scripts/verify; prompts/{work_system,code_system,tool_usage}.md. Do not add or silently enable a writing tool in the search path.

### C. Evidence in actual transport and trusted task capture
- [ ] Require the reviewed evidence ref/projection common base. Keep source owners separate: SMH fact/history use existing actor, exact revision/support and backend claim; current attachment uses live grant/scope plus file identity; Worldbook distinguishes fixed product instructions from configurable text; authorized workspace data remains project-scoped.
- [ ] Cover model/context fact and H history projection; agent/runtime/build-options and agent/memory-runtime default/secondary call paths. Serialization escapes delimiters for both text and metadata; preserve original citations/revisions/times, not live tool declarations or a replay of history roles. Use trustworthy owner for cached prefix/suffix and wire retries; never invent an account key from model text. Text-free system policy only. Check at the actual dispatch boundary after preparation, on each provider retry, compressed-window retransmission, and ordinary restart/resume. Revoking cannot undo bytes already transmitted.
- [ ] features/proactive/proactive-{prompt,lifecycle}.ts: build instructionText from the host scheduler candidate only, not all user-role messages; bind files/history as independent evidence. agent/runtime/agent-runtime.ts and features/scheduler/scheduler-runner.ts preserve exactly task.prompt as task source; source proof and wire are separate. Test that a unique historical sentinel exists only in entitled data, never in system/stable prefix/durable task instruction. No model/tool/remote call may originate from data. Preserve old journal/raw source, including masking and revocation in memory capture.
- [ ] Exercise trusted integrations and real adapter request preparation, not only helper snapshots: ordinary Chat + Work/Code, attachment retry after unbind, scheduled/proactive normal and strict cases, native H versus textual evidence, model refusal/unknown result; include host inbound-taint policy with benign quoted-role markers and zero unauthorized leaf calls.

### D. Independently reproducible acceptance (no edits to CI thresholds)
- [ ] Freeze source-locator + line/section gold fixture before implementation measurements; same contents and queries for old/new, no search of any personal directory. Separate code, Markdown, Office/PDF, Obsidian; guard unknown and irrelevant queries, including no-hit recorded separately. Package mode and actual dispatch must be represented. Do not benchmark immediate empty answers as successful.
- [ ] Four explicit Windows runs: baseline bfd1e6b2; candidate with models absent/known trusted native helper; same candidate absent native; same candidate absent LSP. Verify 0 embedding/reranker downloads/loads and 0 extra network attempts by counter/denied transport; no unrelated model chat calls. Report Hits@k/case and correct source+line, erroneous cross-scope returns, raw response P50/P95 including every query (even an empty result), TTFE (first correctly located evidence) P50/P95 with misses reported as censored rather than dropped, cold process vs warmed repeated queries, N, failure denominator/timeout policy, machine/account limitations. Lack of data or slow fallback is not a pass. Separate CPU/CI contention; no unqualified percentage claim.
- [ ] Run focused Windows Vitest, helper Rust tests and real binary integration, protected paths & frozen hashes, layering, relevant memory source/isolation and all target adapter tests, TypeScript main/preload, project build, then unfiltered Windows Vitest. At combined acceptance rebuild in separate worktree without editing either producer. Do not claim a standard-user VM, real cloud, or interactive product use unless actually performed.
- [ ] Record actual RED/GREEN commands/results, comparison baseline, numerical measurements/limits and final Git trees in progress document. Commits use single-author Serendipity-wu02 without trailers. No remote action.

## Review focus

Cached result after workspace binding changes twice without a read; an attachment path that coincides with a workspace path but has narrower line grant; evidence-only user-role message projected as the current proactive instruction; a non-native fallback silently accessing a blocked symlink; an empty answer falsely scored as fast. Test both proof and authenticated source consumption.

## Progress

- 2026-12-21: refreshed online P3-1 card; #254 merged at b49d29ae, #253 at bfd1e6b2; exact initially clean isolated worktree established. Shared production contract is a separate common-base commit; no product changes before its approval.

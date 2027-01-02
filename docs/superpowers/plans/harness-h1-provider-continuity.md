# H1-3B: private provider continuation

Scope: a supplier's native continuation data is not portable conversation history.
Normal answers, tool declarations and their results remain ordinary history. No public display, prompt, independent store or provider call is added.

## Completed history after a model change

The original stop rule below still applies to unverified live continuations. For a new user turn in a tools-enabled thinking request requiring native reasoning, Main now marks earlier assistant rows on the detached request before adding runtime evidence and tails. When the original private fields cannot be authenticated, the serializer quotes only the already projected public answer and paired tool records as historical data. The quote is counted before dispatch. It neither executes the tools nor signs replacement reasoning. No transcript rewrite, credential change, silent model switch or change to the opaque Responses window is involved.

Regression coverage lives in `continuation-origin.test.ts` and `main-default-memory.test.ts`. Check a completed Flash turn followed by two Pro turns, a reopened SQLite conversation, and an unverified current tool continuation that must still stop.

## Original authority

- Use the existing Main model-profile lease. Its registry fingerprint depends on the actual config (including credential) and an in-process salt; profile ID, revision alone or a model name is not proof. A restart is not a renewal of that proof.
- Bind ordinary canonical assistant messages to their host-owned session/actor and message, not to a marker supplied by a renderer or a provider. Only actual adapter responses can originate native material. Keep exact native blocks; never synthesize a signature, encrypted item or private text from generic display thinking.
- Pure Chat and Work/Code enter the same memory-run composition. A scheduler with its own memory host receives a separate session; a direct caller lacking that authority cannot authorize private replay.
- A new profile/model/account/credential/endpoint or unknown old record uses plain ordinary history; if the current protocol requires the original data, stop before sending rather than replaying tools. In particular, DeepSeek documents that thinking requests carrying tools need the original reasoning field for prior assistant turns **even when those turns did not call a tool**. For that case, offer a new conversation or a user-chosen mode change; never switch automatically.

## Independent checks

1. Use local synthetic fixtures and real adapter serializers for Claude Messages, OpenAI Responses, and DeepSeek. Check outgoing bodies rather than UI wording.
2. Preserve the signed/encrypted native items on a proven match. For DeepSeek check streaming and non-streaming exact native field with mixed public/private deltas and a non-DeepSeek compatible provider as a negative.
3. Restore canonical records; changing identity, profile lease, session/message lineage, or native bytes must not send foreign data. Check tool pairing and no repeat dispatch. Re-run H1 public/private separation checks.

Official contracts: [Claude extended thinking and tools](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use), [OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning), [DeepSeek thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/#tool-calls).

## Implementation and scoped validation (Windows, 2026-12-26 local)

- Base H1-A: `50403b2d`. RED fixture/plan: `0576a9a4`; implementation: `f0065d87`; checked source: `994840c86e278e91af7c2db288020f2c79a44b85` (tree `500727e9cf2fde1cc407bf49bda953d241ae239f`).
- The first three tests failed as expected: unsigned Claude display text, unbound Responses ciphertext, and missing DeepSeek continuation. An intermediate 2/3 pass rejected a write at `MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE`: the guard saw the unmarked message while storage saw the marked one. The host now stamps the same immutable payload before the existing guard; no mutation revision, receipt, identity or commit guard was relaxed.
- Near-neighbour history: first 5-file run 54/58. Four tests supplied bare raw arrays or parsed responses directly and could no longer authorize private replay. Their positive fixtures now use actual adapter parse or SDK output, the existing profile registry lease and the counted preparation path, keeping signature/order/tool-argument assertions. A later check was 79/79 plus 2/2 SQLite; its new test-only settings shape and renderer key union were initially type-invalid. After type fixes, the first combined run was 317/323: five fixtures omitted the actual profile list and one new UI test expected an Ollama-specific diagnostic code in the user-facing message. Both were corrected in tests; the original Ollama assertions were unchanged. The four affected files then passed 157/157.
- Final checks were run serially against the clean checked source, using synthetic transports only. The 16-file neighbour group includes all 5 initially affected provider suites, the profile/seal tests, both transcript-sink suites, Main layer checks, H1-A logging, the normal chat loop, SDK stream runtime, and the actionable renderer message. Separate Main+physical-SQLite tests exercise split SSE and non-streaming DeepSeek, attach the original tool result, reopen physical owners and check no incompatible outbound request. In the no-tools mode ordinary text/tool history still reaches the synthetic transport after restart.
- Security scope: the canonical stamp carries only version, canonical row ID and a process-bound digest. It grants no permissions. The existing Main profile lease binds the actual configuration (including credential), observed profile revision, account, actor, transcript incarnation, session and individual row. A newly created registry cannot recover the old verification key. Legacy JSON with no physical lineage confers no private replay. No raw endpoint/key or second copy of canonical private content is stored in the marker. Unbound low-level adapters do not authorize protected vendor bytes.
- Ordinary `/compact` input is distinct from its opaque native output window. The normal Main summary path already projects visible role/text; the direct Responses preparation filters ordinary inputs by provenance. This work does **not** re-sign, split, or claim new cross-account evidence for the existing whole-window protocol. No package/lock/sandbox changes, real provider call, GUI, installer, full-suite acceptance, push or merge.

Final exact-source result: 16 files, 323/323 (23.22s); physical SQLite 2/2 (4.05s, 221 unrelated tests excluded by filter); Main and Renderer TypeScript exit 0. Git status empty before/after.

## Independent reviewer follow-up (2026-12-27 local)

Max identified two raw-array boundaries: unknown-origin Responses message/function items and Anthropic document/text/tool/compaction blocks could still enter the wire. The approved fix reuses the same response receipt and row seal for all actual native assistant arrays, including arrays with no thinking block. Without a verified origin these adapters reconstruct from canonical content/tool declarations. Gemini no longer interprets foreign native parts before authorization; valid canonical tool arguments still work, and malformed JSON is rejected. The existing DeepSeek notice clarifies that further requests stopped and tools were not automatically rerun. The distinct, indivisible Responses compaction window remains unchanged.

- RED `95e02de7a73569e28ea330c60de1ff79276310c0` (tree `aac674eb90b40222a63ea7ef416c3bf264b105f2`): 52/60 (8 expected failures, 2.55s). Actual foreign document/opaque content, item IDs/annotations, differing visible text and tool arguments on the generated wire; no receipt for true ordinary raw arrays and an incorrect early Gemini rejection.
- Product fix `61464e46`; notice fix `493c0cd061c396bb960c1eb2ad17aa5cf47ba380` (tree `e55062bba60567b466b03c65100fd7d74ab39380`). Five suites 163/163, 11.96s, including real provider parser/serializer fixtures preserving native order, source-owned IDs, pairing and compaction/null pause.
- Initial seven near-neighbour suites 243/246, 31.71s. Three old prepared-call fixtures supplied bare raw arrays and expected those arrays to be serialized. No product/count/send guard changes followed. Test-only `45ddfe4a62f8fe33b4be880e71b3d0a9ab1283bc` (tree `c5fc4636be1079ff5870548e05ce6e24b4f0d703`) uses the real adapter parse path and existing profile lease/receipt. A trusted unsupported document remains rejected by the counter; accessors remain uninvoked; mutating the original canonical raw array after counting cannot change the once-frozen SDK body. No-authority assertions verify discarded native material and retained visible history.
- Exact-source seven-suite rerun at clean `45ddfe4a`: 246/246, 39.09s, no skips/failures. Main and Renderer noEmit both exit 0 without diagnostics; git status empty before/after. The preceding five-suite result is separate (only the prepared-call test file differs). Earlier 325 targeted results belong to `994840c8`, not a claim of full-suite coverage of the new head.

Local raw synthetic-fixture evidence (SHA256):
- `H1-3B-review-RED.log` CED9F628B4EF143DB5743C0676F5FF8CBA0283B41FE65BEA79AB3BC30D726413
- `H1-3B-review-GREEN1.log` 90D77ECD2275B44145BAE3E354B6DC1C2A8A236CFD03F96B8A952680081E4577
- `H1-3B-review-near1.log` 8137DB0F402779944F7B32D5022341F0416A3ABD4EB6A0B4D80A8E5D49294429
- `H1-3B-review-near2.log` 0660A67CC4251BFE5EC6A2369F5AA3251B270300ECE85E4B528EA8C9AD3ECEFF

TSC success produced no output file (Tee-Object writes only on input). No full regression, real external provider, GUI, installer, push or merge. These checks are not acceptance of the opaque whole-window protocol.

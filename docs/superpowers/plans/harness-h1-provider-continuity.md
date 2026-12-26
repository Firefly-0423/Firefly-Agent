# H1-3B: private provider continuation

Scope: a supplier's native continuation data is not portable conversation history.
Normal answers, tool declarations and their results remain ordinary history. No public display, prompt, independent store or provider call is added.

## Authority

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

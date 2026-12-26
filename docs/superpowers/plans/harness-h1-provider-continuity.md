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

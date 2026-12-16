# P1-1: Native model providers and model-role routing

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Support Anthropic Messages, OpenAI Responses, and Google GenAI without replacing the compatibility driver; select independent summary and side-classification profiles.
**Architecture:** Protocol adapters own provider wire encoding and opaque replay. Main owns authentication, endpoint validation, cancellations, and profile selection. Prepared sends freeze an exact request and authenticate only within the Main network boundary.
**Spec:** P1-1 product specification (private project workspace).

## Boundaries

- Build on dev `3c6d91a1`; no remote writes, Notion, app version bump, dependency upgrade, P0-2 or day-to-day profile changes.
- Select Google GenAI explicitly; legacy Gemini OpenAI-compatible and Ollama persist unchanged.
- Explicit bindings never fall back across profiles. Unbound preserves behavior; classifier errors do not authorize actions. Do not ship P2-2 or substitute prompt compilers / egress proxies.
- Native optional features only apply to proven endpoints/configurations. Keep opaque replay bound to original protocol/model, no credentials persisted, counted, or logged.
- Distinguish protocol fixtures from real provider and daily Alpha verification.

## Tasks

- [x] Profile/host boundary: red tests for old transport dispatch and explicit Google with exact endpoint, native models listing, host-only header, and no credential redirect. Implement shared endpoint/transport metadata, selected settings, provider parsing, and prepared dispatch.
- [x] Anthropic: red tests for up to four cache points with longer TTL first, opt-in beta/compaction, opaque replay and legacy compatibility; wire beta into Main runtime.
- [x] Responses: red tests for deterministic cache key, actual compact endpoint, encrypted item preservation, provider-bound continuations and error retention. Wire optional native compaction into summary role.
- [x] Gemini: red protocol fixtures for native SSE, function calls and function results, exact opaque thought signature replay, cache handles and usage, safety refusal with no executable tools. Use the existing prepared request boundary and exact endpoint.
- [x] Independent profiles: red tests for selection/persistence, legacy unbound behavior, invalid/unavailable profile, abort, and no classified approval on failure. Add self-contained side classification request, not Auto Mode policy.
- [ ] Run focused fixtures and legacy tests, then main/preload/renderer TSC, layering/storage, build and isolated Alpha only with a non-user profile. Record actual tests and separately track paid/live verification gates.

## Default Main review follow-up

- A bound summarizer takes priority over optional native compaction. The standard desktop context coordinator plans a complete, Unicode-safe batch (including a single large historical turn), reserving fitting space for the rolling checkpoint. Every separate call is one-use, non-retriable, tied to the same saved profile and revalidates the Main lease. It only routes visible same-session historical text, never audit/source evidence, tools, reasoning, attachments or the protected current turn. Any failed, cancelled, partial or oversized batch is discarded with no replacement of canonical history. The final projection is ephemeral; both S and full request admission measure it and the request keeps the exact canonical dependencies for covering history.
- The rolling batch has wire-window headroom, combined 6 MiB wire-input / 100,000 permitted output-token ceilings, up to 96 calls and a three-minute deadline. No automatic repeat or profile fallback. An unknown local window is not guessed; histories that cannot fit those limits are refused before first send.
- Native Responses compaction is an opt-in official-profile feature. It sends one admitted whole window beyond the former fixed character limit, preserves opaque returned items as-is, and does not prune or resend an over-window request. An unbound and non-opted-in profile continues established local extraction. Temporary, delegated and channel audit flows do not use these options.
- Explicit Google caching is opt-in. The approved Main prompt owner proves an exact stable system prefix; a distinct cache operation stores only that prefix and the identical tool policy, then Main recounts cached tokens and claims the new immutable normal request. A dynamic or unverifiable system/tool policy is never removed. Cache creation is attempted at most once per run, includes no conversation history and uses a five-minute provider TTL.
- Gemini consumes native SSE frames; terminal safety is checked before publishing content or tools. A late safety decision cannot leave earlier speculative text in UI.
- The existing saved-profile connection test invokes the classifier only when its notice is accepted by proceeding with that test, using one fixed synthetic input. This is not a tool authorization mechanism or an automatic classifier run.

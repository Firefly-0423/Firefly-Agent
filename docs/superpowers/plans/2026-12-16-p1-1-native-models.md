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

- [ ] Profile/host boundary: red tests for old transport dispatch and explicit Google with exact endpoint, native models listing, host-only header, and no credential redirect. Implement shared endpoint/transport metadata, selected settings, provider parsing, and prepared dispatch.
- [ ] Anthropic: red tests for up to four cache points with longer TTL first, opt-in beta/compaction, opaque replay and legacy compatibility; wire beta into Main runtime.
- [ ] Responses: red tests for deterministic cache key, actual compact endpoint, encrypted item preservation, provider-bound continuations and error retention. Wire optional native compaction into summary role.
- [ ] Gemini: red protocol fixtures for native SSE, function calls and function results, exact opaque thought signature replay, cache handles and usage, safety refusal with no executable tools. Use the existing prepared request boundary and exact endpoint.
- [ ] Independent profiles: red tests for selection/persistence, legacy unbound behavior, invalid/unavailable profile, abort, and no classified approval on failure. Add self-contained side classification request, not Auto Mode policy.
- [ ] Run focused fixtures and legacy tests, then main/preload/renderer TSC, layering/storage, build and isolated Alpha only with a non-user profile. Record actual tests and separately track paid/live verification gates.

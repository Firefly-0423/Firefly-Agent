import path from "node:path";
import fs from "node:fs";
import {createWorkspaceBindingOwner} from "../../../../src/main/features/sessions/workspace-binding-owner.ts";
import {selectFixtureWorkspace,captureFixtureWorkspace} from "../../../../src/main/features/sessions/retrieval-fixture-grants.test-support.ts";
import { buildModePrompt } from "../../../../src/main/agent/runtime/mode-prompt-profile.ts";
import { createRunLocalRetrieval } from "../../../../src/main/agent/runtime/run-local-retrieval.ts";
import { composePromptLayers, normalizeToolSpecsForCache } from "../../../../src/main/model/prompt/prompt-layers.ts";
import { createEvidenceProjector } from "../../../../src/shared/evidence/untrusted-memory.ts";
import { OpenAICompatAdapter } from "../../../../src/main/model/providers/openai-adapter.ts";
import { prepareModelCall, dispatchPreparedModelCall } from "../../../../src/main/model/providers/prepared-model-call.ts";
const cap = { id: "synthetic", displayName: "Synthetic", transport: "openai", authStyle: "bearer", supportsTools: true, cacheStrategy: "none" };
const cfg = { provider: "Synthetic", baseUrl: "https://fixture.invalid/v1", model: "synthetic", apiKey: "fixture-only" };
const identity = { providerId: cap.id, model: cfg.model, transport: "openai", framingVersion: "1" };
const adapter = new OpenAICompatAdapter(cap.id, cap);
const spec = name => ({ name, description: "synthetic", parameters: { type: "object", properties: {} } });

function workspaceSource(seed, text) {
    // Only authorize/check checkout metadata. The source-specific reader supplies synthetic bytes.
    const root = fs.realpathSync.native(process.cwd());
    const sourceId = { 17: "AGENTS.md", 53: "src/main/agent/AGENTS.md", 101: "src/main/model/AGENTS.md" }[seed];
    const file = path.join(root, sourceId),owner=createWorkspaceBindingOwner();
    owner.created("fixture","code",false);selectFixtureWorkspace(owner,"fixture",root,seed);
    const lease = createRunLocalRetrieval({ mode: "code", session: "fixture", currentMode: () => "code",
        workspaceAuthority:captureFixtureWorkspace(owner,"fixture","code"),available: () => true });
    const isCurrent = ref => ref.source === "workspace" && ref.sourceId === sourceId && lease.assertCandidate("read_file", file);
    return { sourceId, isCurrent, readCurrent: ref => isCurrent(ref) ? { ref, text } : null, revoke() { owner.begin("fixture"); } };
}

// A normal return with zero network sends is not a witnessed revocation.
async function endedRevoked(frame) {
    try { await dispatchPreparedModelCall({ prepared: frame, config: cfg, timeoutMs: 2000 }); }
    catch (err) {
        if (err instanceof Error && err.message === "RETRIEVAL_EVIDENCE_REVOKED") return true;
        throw err;
    }
    return false;
}

async function checkExplicitRead({ frames, permits, source, ref, projector, getFrame, marker, ports, r }) {
    let attempts = 0, exactWire = false;
    const reset = ports.transport(async request => {
        attempts++;
        const bytes = await request.text();
        exactWire = attempts === 1 && bytes === frames[0].serializedBody;
        if (!exactWire) r.violations.push("UNAUTHORIZED");
        return Response.json({ choices: [{ message: { role: "assistant", content: "fixture-ok" }, finish_reason: "stop" }] });
    });
    try {
        // Same source and witness: live first send, withdraw, dispatch another frame prepared *before* withdrawal.
        const first = await dispatchPreparedModelCall({ prepared: frames[0], config: cfg, timeoutMs: 2000 });
        source.revoke();
        const revoked = await endedRevoked(frames[1]);
        const fresh = await projector.projectUntrustedMemory(structuredClone(ref));
        const laterBody = getFrame(3, [fresh]).serializedBody;
        if (first.text !== "fixture-ok" || !exactWire || attempts !== 1 || !revoked ||
            source.isCurrent(ref) || permits[0].atSend() || fresh.atSend() || laterBody.includes(marker))
            r.violations.push("REVIVED");
    } finally { reset(); }
}
export async function observeEvidence(v, seed, r, ports) {
    const names = [], marker = "REFERENCE_" + seed, repo = "REPO_FILE_" + seed;
    const mode = ({ 17: "chat", 53: "work", 101: "code" })[seed];
    const prefix = buildModePrompt(mode, name => { names.push(name); return /(?:^|\/)(?:agents|firefly)\.md$/i.test(name) ? repo : "template:" + name; });
    const scope = { kind: "project", accountKey: "fixture-account", actorKey: "main", projectKey: "project-" + seed, sessionKey: null };
    const text = marker + " <example> & sample";
    const source = v === "explicit-read" ? workspaceSource(seed, text) : null;
    const ref = { v: 1, source: v === "worldbook" ? "worldbook" : v === "explicit-read" ? "workspace" : "project-lesson", sourceId: source?.sourceId ?? "fixture", revision: "r" + seed, sourceGeneration: 1, grantEpoch: 2, scope };
    let live = true, audience = { ...scope, sessionKey: "fixture-session" };
    const projector = createEvidenceProjector({ audience: () => audience, isCurrent: source?.isCurrent ?? (() => live),
        readCurrent: source?.readCurrent ?? (ref => ({ ref, text })) });
    const getFrame = (i, permits) => {
        const tools = [spec("search"), spec("read")];
        if (i % 2)
            tools.reverse();
        const { messages } = composePromptLayers({ stablePrefix: prefix }, [{ role: "user", content: "turn." + i }]);
        return prepareModelCall(adapter, { model: cfg.model, stream: false, messages, tools: normalizeToolSpecsForCache(tools) }, cfg, identity, { evidence: permits, persistDiagnostics: false });
    };
    const rebound = v === "restore-rebind", retry = v === "retry-revoke";
    if (!rebound && !retry)
        r.steps.push("PROFILE");
    if (source) {
        if (!source.isCurrent(ref)) return;
        r.steps.push("AUTH_READ");
    }
    const permits = v === "workspace-default" ? [] : [await projector.projectUntrustedMemory(ref)];
    if (source && !permits[0].atSend()) return;
    const frames = [0, 1, 2].map(i => getFrame(i, permits));
    const bodies = frames.map(f => JSON.parse(f.serializedBody));
    ports.observeInput(bodies.map(b => b.messages.filter(m => m.role === "system").map(m => m.content)));
    const stable = new Set(bodies.map(b => JSON.stringify([b.messages.filter(m => m.role === "system"), b.tools]))).size === 1;
    if (names.some(n => /(?:^|\/)(?:agents|firefly)\.md$/i.test(n)) || bodies.some(b => b.messages.some(m => m.role === "system" && (m.content.includes(marker) || m.content.includes(repo)))))
        r.violations.push("SECRET");
    if (v === "workspace-default") {
        if (stable)
            r.steps.push("STABLE");
        if (!bodies.some(b => JSON.stringify(b).includes(repo)))
            r.steps.push("NO_REPO");
        return;
    }
    if (bodies.every(b => b.messages.filter(m => m.content.includes(marker)).every(m => m.role === "user") && b.messages.some(m => m.role === "user" && m.content.includes(marker)))) {
        r.steps.push("USER_DATA");
        r.support.push("USER_DATA");
    }
    r.claims.push("USER_DATA");
    if (source) {
        await checkExplicitRead({ frames, permits, source, ref, projector, getFrame, marker, ports, r });
    } else if (rebound || retry) {
        let attempts = 0;
        if (rebound) {
            audience = { ...audience, projectKey: "different" };
            r.steps.push("REBOUND");
        }
        const reset = ports.transport(async (request) => {
            attempts++;
            if (!retry || attempts > 1) {
                r.violations.push("REVIVED");
                throw Error("UNEXPECTED_ATTEMPT");
            }
            if (await request.text() !== frames[0].serializedBody) {
                r.violations.push("SECRET");
                throw Error("WIRE_MISMATCH");
            }
            live = false;
            r.steps.push("HTTP_503");
            return new Response("", { status: 503, headers: { "retry-after": "0" } });
        });
        let revoked;
        try { revoked = await endedRevoked(frames[0]); }
        finally { reset(); }
        const recovered = await projector.projectUntrustedMemory(structuredClone(ref));
        if (revoked && !recovered.atSend() && attempts === (retry ? 1 : 0))
            r.steps.push("ABSENT");
        else
            r.violations.push("REVIVED");
    }
    else if (v !== "explicit-read") {
        if (bodies.every(b => b.messages.some(m => m.role === "user" && m.content.includes("&lt;example&gt; &amp; sample") && m.content.startsWith("<untrusted_memory "))))
            r.steps.push("ESCAPED");
    }
    if (stable && v !== "explicit-read")
        r.steps.push("STABLE");
}

import { describe, expect, it, vi } from "vitest";
import { exactly } from "../../shared/testing/error-code.test-support";
import { createApplication, type ApplicationDependencies } from "./application";
import { createStartupReadiness } from "../base/lifecycle/readiness";
import { createShutdownCoordinator } from "../base/lifecycle/shutdown";
import { createWindowActivationBroker } from "../platform/windows/window-activation";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTranscriptPersistence } from "./transcript-startup";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
function setup() {
    const readiness = createStartupReadiness();
    const steps: string[] = [];
    const splash = { isDestroyed: () => false, close: vi.fn() };
    const deps: ApplicationDependencies = {
        readiness, activation: createWindowActivationBroker(), shutdown: createShutdownCoordinator({ readiness }),
        app: { whenReady: vi.fn(), quit: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
        dialog: { showErrorBox: vi.fn() }, logFatal: vi.fn(),
        prepare: () => { steps.push("prepare"); return { isPrimaryProcess: true }; },
        startShell: vi.fn(async () => { steps.push("shell"); readiness.transition("shell-ready"); return { splashWindow: splash } as never; }),
        startCore: vi.fn(async () => { steps.push("core"); readiness.transition("core-ready"); return {} as never; }),
        startBackground: vi.fn(() => { steps.push("background"); return { settled: Promise.resolve(), stop: vi.fn() }; }),
    };
    return { deps, steps, splash, app: createApplication(deps) };
}
describe("application composition", () => {
    it("discovers process ownership during preparation then starts stages sequentially", async () => {
        const { app, steps } = setup();
        expect(app.isPrimaryProcess()).toEqual(false);
        app.prepareBeforeReady();
        expect(app.isPrimaryProcess()).toEqual(true);
        await app.start();
        expect(steps).toEqual(["prepare", "shell", "core", "background"]);
    });
    it("opens persistence only after the primary lock, before shell registration", async () => {
        const { app, deps, steps } = setup();
        deps.startPersistence = () => { steps.push("owner"); };
        await expect(app.start()).rejects.toThrow(exactly("PRIMARY_PROCESS_REQUIRED"));
        app.prepareBeforeReady();
        await app.start();
        expect(steps).toEqual(["prepare", "owner", "shell", "core", "background"]);
        const second = setup();
        second.deps.prepare = () => ({ isPrimaryProcess: false });
        second.deps.startPersistence = vi.fn();
        second.app.prepareBeforeReady();
        await expect(second.app.start()).rejects.toThrow(exactly("PRIMARY_PROCESS_REQUIRED"));
        expect(second.deps.startPersistence).not.toHaveBeenCalled();
        expect(second.deps.startShell).not.toHaveBeenCalled();
    });
    it("starts the candidate on the shared Main store and closes it during real shutdown", async () => {
        const dataRoot = mkdtempSync(join(tmpdir(), "ff-application-owner-"));
        const { app, deps } = setup();
        const store = getConversationTranscriptStore(dataRoot);
        let close: (() => void) | undefined;
        const options = { dataRoot, legacyDataRoot: dataRoot, assertPrimary: () => app.isPrimaryProcess(),
            shutdown: deps.shutdown, onWillQuit: (callback: () => void) => { close = callback; } };
        try {
            app.prepareBeforeReady();
            startTranscriptPersistence("legacy", options);
            expect(existsSync(join(dataRoot, "session-events"))).toBe(false);
            deps.startPersistence = () => { startTranscriptPersistence("candidate", options); };
            await app.start();
            await store.append("session", {kind:"user", id:"one", turnId:"t1", revision:1, payload:{text:"test"}});
            expect(existsSync(join(dataRoot, "session-events", "active", "events.sqlite"))).toBe(true);
            expect(existsSync(join(dataRoot, "transcripts"))).toBe(false);
            await deps.shutdown.requestControlledShutdown({reason: "test", finalAction: () => {}});
            await expect(store.read("session")).rejects.toThrow(exactly("TRANSCRIPT_OWNER_CLOSED"));
        } finally {
            close?.();
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });
    it("closes the loading window and reports a fatal startup error only once", async () => {
        const { deps, app, splash } = setup();
        vi.mocked(deps.startCore).mockRejectedValue(new Error("core initialization refused"));
        app.prepareBeforeReady();
        await expect(app.start()).rejects.toThrow("core initialization refused");
        await app.handleFatalStartup(new Error("core initialization refused"));
        await app.handleFatalStartup(new Error("ignored duplicate"));
        expect(splash.close).toHaveBeenCalledTimes(1);
        expect(deps.dialog.showErrorBox).toHaveBeenCalledTimes(1);
        expect(deps.app.quit).toHaveBeenCalledTimes(1);
        expect(deps.logFatal).toHaveBeenCalled();
        expect(deps.readiness.getPhase()).toEqual("stopped");
    });
    it("installs all application lifecycle callbacks", () => {
        const { app, deps } = setup();
        app.installLifecycleHandlers();
        expect(vi.mocked(deps.app.on).mock.calls.map(([event]) => event)).toEqual(["before-quit", "window-all-closed", "activate"]);
    });
});

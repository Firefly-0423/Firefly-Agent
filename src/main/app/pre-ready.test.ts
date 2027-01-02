import { describe, it, expect, vi } from "vitest";
import { prepareBeforeReady } from "./pre-ready";
import { CLI_HOST_LOCK_DATA, type SecondInstanceListener } from "../base/identity/single-instance";

describe("synchronous Electron preparation", () => {
    it.each([true, false])("runs only primary-process setup when lock result is %s", primary => {
        const steps: string[] = [];
        const request = vi.fn();
        let secondInstance!: SecondInstanceListener;
        const result = prepareBeforeReady({
            activation: { request },
            configureDocumentIndex: () => { steps.push("index"); },
            installSingleInstance: listener => { steps.push("lock"); secondInstance = listener; return primary; },
            registerPrivilegedSchemes: () => { steps.push("protocols"); },
            ensureGpuSandboxAcl: () => { steps.push("permissions"); },
        });
        expect(result).toEqual({ isPrimaryProcess: primary });
        expect(steps).toEqual(primary ? ["index", "lock", "protocols", "permissions"] : ["index", "lock"]);
        secondInstance();
        expect(request.mock.calls).toEqual([[{ kind: "chat" }]]);
    });

    it("does not bring the desktop window to the foreground when a CLI host probes the same profile", () => {
        const request = vi.fn();
        let secondInstance!: SecondInstanceListener;
        prepareBeforeReady({
            activation: { request },
            configureDocumentIndex: () => {},
            installSingleInstance: listener => { secondInstance = listener; return true; },
            registerPrivilegedSchemes: () => {},
            ensureGpuSandboxAcl: () => {},
        });
        secondInstance({}, ["electron.exe", "--firefly-cli-host"], "D:\\", CLI_HOST_LOCK_DATA);
        secondInstance({}, ["electron.exe", "--firefly-cli-host"], "D:\\", undefined);
        expect(request).not.toHaveBeenCalled();
        secondInstance({}, ["electron.exe"], "D:\\", {});
        expect(request).toHaveBeenCalledExactlyOnceWith({ kind: "chat" });
    });
});

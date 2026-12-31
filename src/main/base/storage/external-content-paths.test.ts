import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExternalContentPaths, findPromptPath } from "./external-content-paths";
vi.mock("electron", () => ({ app: {} }));
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "content-location-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
function create(file: string) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, "fixture-content"); }
describe("content locations", () => {
    it.each([true, false])("resolves packaged=%s without coupling editable content to asar", isPackaged => {
        const install = join(root, "distribution");
        const user = join(root, "profile");
        const appPath = isPackaged ? join(install, "resources", "app.asar") : install;
        expect(resolveExternalContentPaths({ isPackaged, appPath, executablePath: join(install, "desktop.exe"), userDataPath: user })).toEqual({
            installRoot: install, promptDirectories: isPackaged ? [join(user, "prompts"), join(install, "prompts")] : [join(install, "prompts")],
        });
    });
    it("chooses current user prompts over bundled prompts", () => {
        const user = join(root, "overrides");
        const bundled = join(root, "bundled");
        create(join(bundled, "assistant.md"));
        expect(findPromptPath("assistant.md", [user, bundled])).toEqual(join(bundled, "assistant.md"));
        create(join(user, "assistant.md"));
        expect(findPromptPath("assistant.md", [user, bundled])).toEqual(join(user, "assistant.md"));
        expect(findPromptPath("../private.md", [user, bundled])).toBeNull();
    });
});

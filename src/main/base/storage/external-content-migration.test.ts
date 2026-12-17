import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs, { cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { migrateStagedExternalContent, type StagedContentMigrationInput } from "./external-content-migration";
let root: string;
let input: StagedContentMigrationInput;
let staging: string;
const digest = (text: string) => createHash("sha1").update(text).digest("hex");
const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (file: string) => readFileSync(file, "utf8");
const archives = () => readdirSync(root).filter(name => name.startsWith(".Firefly.content-recovery-")).map(name => join(root, name));
beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "upgrade-content-")));
    const installRoot = join(root, "installation");
    staging = join(root, ".Firefly.content-preserve");
    input = { isPackaged: true, installRoot, manifestFile: join(root, "profile", "content-manifest.json"), promptDirectories: [join(root, "profile", "prompts"), join(installRoot, "prompts")], userSkillDirectories: [join(root, "profile", "skills")] };
    mkdirSync(installRoot);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe("installer content recovery", () => {
    it("recovers modified and added prompts while dropping unchanged shipped content", () => {
        write(join(input.installRoot, "prompts", "identity.md"), "bundled revision two");
        write(join(input.installRoot, "prompts", "voice.md"), "updated bundled voice");
        write(input.manifestFile, JSON.stringify({ prompts: { "identity.md": digest("bundled revision one"), "voice.md": digest("original voice") }, skills: {} }));
        write(join(staging, "prompts", "identity.md"), "bundled revision one");
        write(join(staging, "prompts", "voice.md"), "custom speaking style");
        write(join(staging, "prompts", "personal.md"), "personal instruction");
        migrateStagedExternalContent(input);
        expect(existsSync(join(input.promptDirectories[0], "identity.md"))).toEqual(false);
        expect(read(join(input.promptDirectories[0], "voice.md"))).toEqual("custom speaking style");
        expect(read(join(input.promptDirectories[0], "personal.md"))).toEqual("personal instruction");
        expect(existsSync(staging)).toEqual(false);
    });
    it("compares current shipped content when no previous manifest exists", () => {
        write(join(input.installRoot, "prompts", "policy.md"), "bundled policy");
        write(join(staging, "prompts", "policy.md"), "bundled policy");
        write(join(staging, "prompts", "retained.md"), "no longer bundled");
        migrateStagedExternalContent(input);
        expect(existsSync(join(input.promptDirectories[0], "policy.md"))).toEqual(false);
        expect(read(join(input.promptDirectories[0], "retained.md"))).toEqual("no longer bundled");
    });
    it("does not graft old attachments onto a conflicting custom Skill", () => {
        const destination = join(input.userSkillDirectories[0], "custom-tool");
        write(join(destination, "SKILL.md"), "current user definition");
        write(join(staging, "skills", "custom-tool", "SKILL.md"), "outdated definition");
        write(join(staging, "skills", "custom-tool", "media", "cover.png"), "asset bytes");
        migrateStagedExternalContent(input);
        expect(read(join(destination, "SKILL.md"))).toEqual("current user definition");
        expect(existsSync(join(destination, "media", "cover.png"))).toBe(false);
        expect(read(join(archives()[0], "skills", "custom-tool", "media", "cover.png"))).toEqual("asset bytes");
    });
    it("hashes shipped prompt and nested skill content for the next upgrade", () => {
        write(join(input.installRoot, "prompts", "policy.md"), "official policy");
        write(join(input.installRoot, "skills", "example-tool", "SKILL.md"), "official skill");
        migrateStagedExternalContent(input);
        expect(JSON.parse(read(input.manifestFile))).toEqual({ prompts: { "policy.md": digest("official policy") }, skills: { "example-tool/SKILL.md": digest("official skill") } });
    });
    it("does not run recovery or write a manifest for development builds", () => {
        write(join(staging, "prompts", "custom.md"), "pending recovery");
        migrateStagedExternalContent({ ...input, isPackaged: false });
        expect(existsSync(staging)).toEqual(true);
        expect(existsSync(input.manifestFile)).toEqual(false);
    });
    it("honors the explicit manifest owner and staging opt-out", () => {
        const manifestFile = join(root, "state", "content-manifest.json");
        write(join(staging, "prompts", "private.md"), "pending user override");
        migrateStagedExternalContent({ ...input, manifestFile, allowStagedMigration: false });
        expect(existsSync(manifestFile)).toEqual(true);
        expect(existsSync(input.manifestFile)).toEqual(false);
        expect(read(join(staging, "prompts", "private.md"))).toEqual("pending user override");
        expect(existsSync(join(input.promptDirectories[0], "private.md"))).toEqual(false);
    });
    it("retains malformed manifests and backs up a valid previous manifest", () => {
        write(input.manifestFile, "{broken-json");
        migrateStagedExternalContent(input);
        expect(read(input.manifestFile)).toEqual("{broken-json");
        const previous = { prompts: { "archived.md": digest("archived version") }, skills: {} };
        write(input.manifestFile, JSON.stringify(previous));
        migrateStagedExternalContent(input);
        expect(JSON.parse(read(input.manifestFile + ".bak"))).toEqual(previous);
    });
});

describe("retired installation presets during handoff", () => {
    const previousRelease = join(import.meta.dirname, "../../../../skills");
    const stock = (id: string) => cpSync(join(previousRelease, id), join(staging, "skills", id), { recursive: true });

    it("does not restore proven stock defaults even when the install snapshot is absent", () => {
        stock("diagram");
        migrateStagedExternalContent({ ...input, explicitlyEnabledSkills: new Set() });
        expect(existsSync(join(input.userSkillDirectories[0], "diagram"))).toBe(false);
    });

    it("restores whole edited or explicitly enabled directories, not just files missing from the old snapshot", () => {
        stock("diagram");
        stock("plugin-development");
        const expected = read(join(staging, "skills", "plugin-development", "references", "api-spec.md"));
        const originalDiagram = read(join(staging, "skills", "diagram", "SKILL.md"));
        const originalPlugin = read(join(staging, "skills", "plugin-development", "SKILL.md"));
        write(join(staging, "skills", "diagram", "SKILL.md"), originalDiagram + "\nCustom rule");
        write(input.manifestFile, JSON.stringify({ prompts: {}, skills: {
            "diagram/SKILL.md": digest(originalDiagram),
            "diagram/LICENSE": digest(read(join(staging, "skills", "diagram", "LICENSE"))),
            "plugin-development/SKILL.md": digest(originalPlugin),
            "plugin-development/references/api-spec.md": digest(expected),
        } }));
        migrateStagedExternalContent({ ...input, explicitlyEnabledSkills: new Set(["plugin-development"]) });
        expect(read(join(input.userSkillDirectories[0], "diagram", "SKILL.md"))).toContain("Custom rule");
        expect(existsSync(join(input.userSkillDirectories[0], "diagram", "LICENSE"))).toBe(true);
        expect(read(join(input.userSkillDirectories[0], "plugin-development", "SKILL.md"))).toEqual(originalPlugin);
        expect(read(join(input.userSkillDirectories[0], "plugin-development", "references", "api-spec.md"))).toEqual(expected);
    });
});


it("archives a whole conflicting Skill before a second upgrade, without grafting its attachments", () => {
    const installed = join(input.userSkillDirectories[0], "diagram", "SKILL.md");
    const previous = JSON.stringify({ prompts: {}, skills: { "diagram/SKILL.md": digest("shipped") } });
    write(input.manifestFile, previous);
    write(installed, "Different edit in my profile");
    for (const revision of ["one", "two"]) {
        write(join(staging, "skills", "diagram", "SKILL.md"), "Edit " + revision);
        write(join(staging, "skills", "diagram", "references", revision + ".md"), "attachment " + revision);
        migrateStagedExternalContent({ ...input, explicitlyEnabledSkills: new Set(["diagram"]) });
        expect(read(installed)).toBe("Different edit in my profile");
        expect(existsSync(join(input.userSkillDirectories[0], "diagram", "references"))).toBe(false);
        expect(existsSync(staging)).toBe(false);
        const owners = archives().filter(root => existsSync(join(root, "skills", "diagram", "references", revision + ".md")));
        expect(owners).toHaveLength(1);
        expect(read(join(owners[0], "skills", "diagram", "SKILL.md"))).toBe("Edit " + revision);
    }
    expect(archives()).toHaveLength(2);
});

it("preserves an enabled, self-installed Skill even when its exact bytes were in the startup snapshot", () => {
    const installedRoot = join(input.installRoot, "skills");
    const body = "---\nname: my-tool\ndescription: User-maintained local skill\n---\nMy notes";
    write(join(installedRoot, "my-tool", "SKILL.md"), body);
    write(join(installedRoot, "my-tool", "references", "custom.md"), "My attachment");
    migrateStagedExternalContent(input);
    expect(JSON.parse(read(input.manifestFile)).skills["my-tool/SKILL.md"]).toBe(digest(body));
    mkdirSync(staging);
    renameSync(installedRoot, join(staging, "skills"));
    migrateStagedExternalContent({ ...input, explicitlyEnabledSkills: new Set(["my-tool"]) });
    expect(read(join(input.userSkillDirectories[0], "my-tool", "SKILL.md"))).toBe(body);
    expect(read(join(input.userSkillDirectories[0], "my-tool", "references", "custom.md"))).toBe("My attachment");
    expect(read(join(archives()[0], "skills", "my-tool", "SKILL.md"))).toBe(body);
    expect(existsSync(staging)).toBe(false);
});

it("keeps the verified handoff and old snapshot on an archive failure", () => {
    const source = join(staging, "skills", "my-tool", "SKILL.md");
    const previous = JSON.stringify({ prompts: {}, skills: {} });
    write(source, "synthetic local skill");
    write(input.manifestFile, previous);
    const rename = fs.renameSync;
    const block = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (from === staging) throw Object.assign(new Error("Blocked archive rename"), { code: "EPERM" });
        rename(from, to);
    });
    try { migrateStagedExternalContent(input); } finally { block.mockRestore(); }
    expect(read(source)).toBe("synthetic local skill");
    expect(read(input.manifestFile)).toBe(previous);
    expect(archives()).toEqual([]);
    migrateStagedExternalContent(input);
    expect(read(join(archives()[0], "skills", "my-tool", "SKILL.md"))).toBe("synthetic local skill");
    expect(existsSync(staging)).toBe(false);
});

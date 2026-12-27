import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEnvironmentContext as environment } from "./environment";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
import type { ConversationMode } from "../../../shared/chat-types";

const fixture = vi.hoisted(() => ({ getPath: vi.fn((kind: string) => "H2_PRIVATE_PATH_" + kind),
  userInfo: vi.fn(() => ({ username: "H2_PRIVATE_OS_USERNAME", uid: 123, gid: 456, shell: "H2_PRIVATE_SHELL_PATH", homedir: "H2_PRIVATE_HOME" })),
  release: vi.fn(() => "H2_PRIVATE_OS_RELEASE"), listMcpServers: vi.fn(() => [{ name: "H2_PRIVATE_MCP", connected: true, toolCount: 77 }]),
}));
vi.mock("electron", () => ({ app: { getPath: fixture.getPath } }));
vi.mock("os", async original => ({ ...await original<typeof import("os")>(), userInfo: fixture.userInfo, release: fixture.release }));
vi.mock("../mcp/mcp-manager", () => ({ listMcpServers: fixture.listMcpServers }));
vi.mock("../../platform/permission/permission", () => ({
  getCurrentLevel: () => "read-only", ACCESS_LEVEL_LABEL: { "read-only": "只读", "per-action": "每次审批", full: "完全访问" },
}));
const model = { provider: "H2_PRIVATE_PROVIDER", model: "H2_PRIVATE_MODEL", multimodal: true };
const profile = { callPreference: "H2_EXPLICIT_ADDRESS", nickname: "H2_UNUSED_NICKNAME", birthday: "H2_PRIVATE_BIRTHDAY",
  gender: "male", defaultCity: "H2_PRIVATE_CITY", timezone: "Asia/Tokyo" };
const privateValues = ["H2_PRIVATE_OS_USERNAME", "H2_PRIVATE_SHELL_PATH", "H2_PRIVATE_HOME", "H2_PRIVATE_OS_RELEASE", "H2_PRIVATE_MCP",
  "H2_PRIVATE_PATH_", "H2_PRIVATE_BIRTHDAY", "H2_PRIVATE_CITY", "H2_UNUSED_NICKNAME", "H2_PRIVATE_PROVIDER", "H2_PRIVATE_MODEL", "性别："];
const root = "D:\\H2_AUTHORIZED_ROOT_PARENT\\H2_LOGICAL_PROJECT";
const label = "H2_LOGICAL_PROJECT";
function scope(current = true): WorkspaceRunAuthority {
  return { binding: { workspaceRoot: root, displayName: label, bindingId: "host-cell", boundAt: 1 },
    observedDirectoryKey: () => current, directoryCurrent: () => current };
}
function tool(id: string, risk: ToolDefinition["risk"] = "fs-read", patch: Partial<ToolDefinition> = {}): ToolDefinition {
  return { id, risk, enabled: true, description: "synthetic", name: id, inputSchema: { type: "object", properties: {} },
    execute: async () => "synthetic", ...patch };
}
function render(mode: ConversationMode, tools: ToolDefinition[] = [], authority?: WorkspaceRunAuthority | null, includeCurrentTime = false, includeImageCapability = false) {
  return environment(model, profile, { mode, tools, workspaceAuthority: authority, includeCurrentTime, includeImageCapability });
}
function noPrivate(context: string) { for (const marker of privateValues) expect(context).not.toContain(marker); }
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe("Model environment is a task-scoped projection, not a machine inventory", () => {
  it("keeps only one explicit address and no machine identity, profile inventory or default clock in Chat even with tools", () => {
    const context = render("chat", [tool("read_file"), tool("run_shell", "shell")], scope());
    noPrivate(context);
    expect(context).toContain("H2_EXPLICIT_ADDRESS");
    expect(context.split("H2_EXPLICIT_ADDRESS")).toHaveLength(2);
    expect(context).not.toContain(root); expect(context).not.toContain(label);
    expect(context).not.toContain("操作系统："); expect(context).not.toContain("当前时间："); expect(context).not.toContain("Asia/Tokyo");
    expect(fixture.getPath).not.toHaveBeenCalled(); expect(fixture.userInfo).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled(); expect(fixture.listMcpServers).not.toHaveBeenCalled();
  });

  it("uses explicitly saved nickname only when no address preference was set; no default personal inventory", () => {
    const opts = { mode: "chat" as const, tools: [] };
    const actual = environment(model, { nickname: "H2_CHOSEN_NICKNAME", callPreference: " " }, opts);
    expect(actual).toContain("H2_CHOSEN_NICKNAME");
    expect(actual.split("H2_CHOSEN_NICKNAME")).toHaveLength(2);
    const empty = environment(model, {}, opts);
    expect(empty).not.toContain("## 用户信息"); expect(empty).not.toContain("昵称：");
    expect(empty).not.toContain("操作系统：");
  });

  it("projects one live Work root only with an effective native absolute-path locator", () => {
    const context = render("work", [tool("read_file"), tool("list_dir")], scope());
    noPrivate(context);
    expect(context).toContain("操作系统：Windows");
    expect(context).toContain("项目名称：" + label);
    expect(context.split(root)).toHaveLength(2);
    expect(context).toContain("不得写入桌面");
    expect(context).not.toContain("当前时间：");
  });

  it.each([
    [],
    [tool("search_text")],
    [tool("write_file", "fs-write")],
    [tool("str_replace", "fs-write")],
    [tool("read_file", "fs-read", { enabled: false })],
    [tool("read_file", "fs-read", { pluginMeta: { pluginId: "external", pluginName: "external", toolName: "read_file" } })],
    [tool("read_file", "fs-read", { mcpServerId: "untrusted-external" })],
  ].map(tools => [tools]))("uses only the logical project identity when no effective absolute locator exists (case index %#)", tools => {
    const context = render("work", tools, scope());
    expect(context).toContain("项目名称：" + label);
    expect(context).not.toContain(root);
    noPrivate(context);
  });

  it.each([undefined, null, scope(false)])("never discloses a missing or retired workspace", authority => {
    const context = render("code", [tool("read_file"), tool("run_shell", "shell")], authority);
    expect(context).not.toContain(root); expect(context).not.toContain(label);
    noPrivate(context);
  });

  it("Code with a real shell tool gives its existing interpreter kind and live root, without paths to machine shell binaries", () => {
    const context = render("code", [tool("run_shell", "shell")], scope());
    expect(context).toContain("操作系统：Windows");
    expect(context).toContain("cmd");
    expect(context.split(root)).toHaveLength(2);
    expect(render("code", [tool("search_text")], scope())).not.toContain("命令解释器：");
    noPrivate(context);
  });

  it.each(["Asia/Tokyo", "Asia/Shanghai", "America/New_York"])("uses explicit timezone only when the task needs a current clock: %s", timezone => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-14T12:34:00Z"));
    const context = environment(model, { timezone }, { mode: "chat", tools: [], includeCurrentTime: true });
    expect(context).toMatch(/- 当前时间：\d{4}-\d{2}-\d{2} [周星期]\S? \d{2}:\d{2}（时区 [\w/]+）/);
    expect(context).toContain("（时区 " + timezone + "）");
    expect(context.split("\n").find(line => line.startsWith("- 当前时间："))).not.toMatch(/(上午|下午|AM|PM)/);
    expect(environment(model, { timezone }, { mode: "chat", tools: [] })).not.toContain("当前时间：");
  });

  it.each([undefined, "", "invalid/region", "Foo/Bar"])("resolves invalid task clock timezone without disclosing a user city: %s", timezone => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-14T12:34:00Z"));
    const context = environment(model, { timezone }, { mode: "chat", tools: [], includeCurrentTime: true });
    expect(context).toMatch(/- 当前时间：2026-11-14 [周星期]\S? 20:34（时区 Asia\/Shanghai）/);
    expect(context).not.toContain("默认城市");
  });

  it("reports actual model image capability when a real image tool or image route makes it relevant", () => {
    expect(render("chat")).not.toContain("当前模型是否支持查看图片");
    expect(render("work", [tool("read_image")], scope())).toContain("当前模型是否支持查看图片：支持");
    expect(environment({ ...model, multimodal: false }, {}, { mode: "chat", tools: [], includeImageCapability: true })).toContain("当前模型是否支持查看图片：不支持");
  });
});

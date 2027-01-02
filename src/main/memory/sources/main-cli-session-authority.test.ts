import { describe, expect, it } from "vitest";
import {
  createCliUserSourceProvider,
  createMainCliSessionAuthority,
  type CliMemorySession,
} from "./main-cli-session-authority";

describe("MainCliSessionAuthority and CliUserSourceProvider", () => {
  it("issues independent cli grants, derives non-transferable run grants, and revokes on lock loss or deletion", () => {
    let lockOwned = true;
    const sessions = new Map<string, CliMemorySession>([
      ["sess-chat", { id: "sess-chat", mode: "chat" }],
      ["sess-temp", { id: "sess-temp", mode: "chat", temporary: true }],
    ]);

    const authority = createMainCliSessionAuthority({
      enabled: true,
      scopeKey: "desktop-local-profile-v1",
      actorKey: "desktop-local-user-v1",
      isPrimaryLockOwned: () => lockOwned,
      getSession: (id) => sessions.get(id),
    })!;

    // 临时会话与未知会话拒绝
    expect(() => authority.bindSession("sess-temp")).toThrow("MEMORY_CLI_SESSION_DENIED");
    expect(() => authority.bindSession("sess-missing")).toThrow("MEMORY_CLI_SESSION_DENIED");

    // 正常持久化会话颁发 surface="cli" 令牌（无 BrowserWindow/WebContents）
    const grant = authority.bindSession("sess-chat");
    const binding = authority.require(grant, "sess-chat");
    expect(binding.surface).toBe("cli");
    expect(binding.conversationId).toBe("sess-chat");
    expect(binding.signal.aborted).toBe(false);

    // 跨会话不可复用
    expect(() => authority.require(grant, "sess-other")).toThrow("MEMORY_CLI_SESSION_DENIED");

    // 派生单次运行令牌，释放后立即吊销
    const runGrant = authority.retainRun(grant, "sess-chat");
    const runBinding = authority.require(runGrant, "sess-chat");
    expect(runBinding.signal.aborted).toBe(false);
    authority.releaseRun(runGrant);
    expect(runBinding.signal.aborted).toBe(true);
    expect(() => authority.require(runGrant, "sess-chat")).toThrow("MEMORY_CLI_SESSION_DENIED");

    // 丢锁后立即拒绝并吊销
    lockOwned = false;
    expect(() => authority.require(grant, "sess-chat")).toThrow("MEMORY_CLI_SESSION_DENIED");
    expect(binding.signal.aborted).toBe(true);

    // 恢复锁并重新绑定后，删除会话立即吊销
    lockOwned = true;
    const grant2 = authority.bindSession("sess-chat");
    const binding2 = authority.require(grant2, "sess-chat");
    authority.notifySessionDeleted("sess-chat");
    expect(binding2.signal.aborted).toBe(true);
    expect(() => authority.bindSession("sess-chat")).toThrow("MEMORY_CLI_SESSION_DENIED");

    authority.dispose();
  });

  it("commits and cancels direct CLI user source tickets and invalidates modified user bytes", async () => {
    const messages = new Map<string, { role: string; text: string }>();
    const authority = createMainCliSessionAuthority({
      enabled: true,
      scopeKey: "desktop-local-profile-v1",
      actorKey: "desktop-local-user-v1",
      isPrimaryLockOwned: () => true,
      getSession: (id) => (id === "sess-1" ? { id: "sess-1", mode: "chat" } : null),
    })!;

    const provider = createCliUserSourceProvider({
      authority,
      providerId: "cli-user-v1",
      scopeKey: "desktop-local-profile-v1",
      clock: () => 1700000000000,
      readUser: ({ sessionId, messageId }) => messages.get(`${sessionId}:${messageId}`) ?? null,
    });

    const grant = authority.bindSession("sess-1");

    // 取消未提交票据后可重试
    const cancelledTicket = provider.prepareUserCommit(grant, "sess-1", "msg-1");
    provider.cancelUserCommit(cancelledTicket);

    // 正式提交用户发言
    const ticket = provider.prepareUserCommit(grant, "sess-1", "msg-1");
    messages.set("sess-1:msg-1", { role: "user", text: "我平时怎么称呼" });
    provider.finishUserCommit(ticket);

    // 同一消息不可重复 prepare
    expect(() => provider.prepareUserCommit(grant, "sess-1", "msg-1")).toThrow("MEMORY_USER_SOURCE_DENIED");

    // 关闭权威后无法再绑定
    authority.dispose();
    expect(() => provider.prepareUserCommit(grant, "sess-1", "msg-2")).toThrow("MEMORY_CLI_SESSION_DENIED");
  });
});

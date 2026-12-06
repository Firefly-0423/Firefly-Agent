import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConversationSidebar, sessionAge } from "./ConversationSidebar";
import type { ChatSessionMeta } from "../../../../../shared/chat-types";

vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string, params?: { count?: number }) => params?.count === undefined ? key : `${key}:${params.count}` }) }));
vi.mock("../../../components/feedback/FeedbackProvider", () => ({ useFeedback: () => ({ confirm: vi.fn() }) }));

const t = (key: string, params?: Record<string, unknown>) => `${key}:${params?.count}`;
const now = Date.UTC(2026, 0, 10, 12);
const minutes = (n: number) => now - n * 60_000;

describe("sessionAge", () => {
  it.each([
    ["seconds ago still reads as one minute", 0.5, "sidebar.ageMinutes:1"],
    ["a future timestamp (clock skew) reads as one minute, never negative", -5, "sidebar.ageMinutes:1"],
    ["59 minutes", 59, "sidebar.ageMinutes:59"],
    ["exactly one hour", 60, "sidebar.ageHours:1"],
    ["23 hours", 23 * 60, "sidebar.ageHours:23"],
    ["exactly one day", 24 * 60, "sidebar.ageDays:1"],
    ["six days", 6 * 24 * 60, "sidebar.ageDays:6"],
  ])("%s", (_label, minutesAgo, expected) => {
    expect(sessionAge(t, minutes(minutesAgo), now)).toBe(expected);
  });
});

const props = { listStatus: "ready" as const, onSelect: vi.fn(), onOpenProject: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onTogglePin: vi.fn(), onExport: vi.fn() };

describe("conversation list rows and empty state", () => {
  it("shows each conversation's relative age in a <time> element with its exact timestamp", () => {
    const updatedAt = Date.now() - 3 * 60 * 60_000;
    const sessions: ChatSessionMeta[] = [{ id: "s1", title: "Weekly plan", mode: "chat", createdAt: 1, updatedAt, messageCount: 2 }];
    const html = renderToStaticMarkup(createElement(ConversationSidebar, { ...props, mode: "chat", sessions }));
    expect(html).toContain(`<time class="ff-session-label__age" dateTime="${new Date(updatedAt).toISOString()}">sidebar.ageHours:3</time>`);
  });

  it("leaves out the age of a conversation that has no update time", () => {
    const sessions: ChatSessionMeta[] = [{ id: "s0", title: "Blank", mode: "chat", createdAt: 0, updatedAt: 0, messageCount: 0 }];
    expect(renderToStaticMarkup(createElement(ConversationSidebar, { ...props, mode: "chat", sessions }))).not.toContain("ff-session-label__age");
  });

  it.each([
    ["chat", "sidebar.emptyConversations", "sidebar.emptyConversationsHint"],
    ["work", "sidebar.emptyProjects", "sidebar.emptyProjectsHint"],
  ] as const)("an empty %s list says what is missing and what to do next", (mode, title, hint) => {
    const html = renderToStaticMarkup(createElement(ConversationSidebar, { ...props, mode, sessions: [] }));
    expect(html).toContain(title);
    expect(html).toContain(`<span class="ff-conversation-sidebar__empty-hint">${hint}</span>`);
  });

  it.each(["loading", "error"] as const)("does not show the new-conversation guide while the list is %s", (listStatus) => {
    const html = renderToStaticMarkup(createElement(ConversationSidebar, { ...props, listStatus, mode: "chat", sessions: [] }));
    expect(html).not.toContain("ff-conversation-sidebar__empty-hint");
  });
});

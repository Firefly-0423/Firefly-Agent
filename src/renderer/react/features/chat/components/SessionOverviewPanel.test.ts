import React, { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { ContextUsageSnapshot } from "../../../../../shared/context-usage";
import type { TaskDelegationDisplayRecord } from "../../../../../shared/chat-types";
import type { WorkspaceRunOutput } from "../workspace/workspace-artifacts";
import { SessionOverviewPanel } from "./SessionOverviewPanel";

const usage: ContextUsageSnapshot = {
  phase: "preRequest",
  contextWindowTokens: 1_000_000,
  totalTokens: 210_200,
  categories: [
    { key: "conversation", tokens: 160_500 },
    { key: "tools", tokens: 20_500 },
    { key: "systemPrompt", tokens: 4_300 },
  ],
  messageCount: 12,
  updatedAt: 1,
};

const task = (invocationId: string, status: TaskDelegationDisplayRecord["status"]): TaskDelegationDisplayRecord => ({
  invocationId, taskId: `task-${invocationId}`, description: `job ${invocationId}`, nickname: "小萤", assetFileName: "a.png", status,
});

const output: WorkspaceRunOutput = {
  id: "results:s:r1", sessionId: "s", runId: "r1", messageId: "m1", tools: [],
  tasks: [task("a", "running"), task("b", "completed"), task("c", "failed")],
  files: [{ toolId: "write_file", change: { file: "src/app/main.ts", kind: "modified", insertions: 12, deletions: 3 } }],
};

function render(props: Partial<Parameters<typeof SessionOverviewPanel>[0]> = {}): string {
  return renderToStaticMarkup(createElement(SessionOverviewPanel, { outputs: [], ...props }));
}

describe("SessionOverviewPanel", () => {
  beforeAll(() => {
    // The component reads localStorage for card state; a missing store must not break rendering.
    (globalThis as { React?: unknown }).React = React;
  });

  it("shows real context numbers: percent, used / window and per-category rows", () => {
    const html = render({ usage });

    expect(html).toContain("已用 21%");
    expect(html).toContain("210k / 1M");
    expect(html).toContain("161k");
    expect(html).toContain("76%");
    expect(html).toContain("剩余空间");
    expect(html).not.toContain("按字符估算");
  });

  it("collapses empty sections into a single quiet group at the bottom instead of showing empty cards", () => {
    const html = render();

    expect(html).toContain('data-overview-card="environment"');
    expect(html).toContain('data-overview-card="connectors"');
    expect(html).not.toContain('data-overview-card="tasks"');
    expect(html).not.toContain('data-overview-card="context"');
    expect(html).not.toContain('data-overview-card="changes"');
    expect(html).not.toContain('data-overview-card="outputs"');
    expect(html).not.toContain('data-overview-card="usage"');
    expect(html).toContain('data-overview-empty-group=""');
    expect(html).toContain("暂无内容");
    expect(html).toContain("后台任务 · 上下文 · 变更 · 产出 · 用量");
    expect(html).not.toContain("ff-overview-context__bar");
  });

  it("lists running tasks and counts the finished and failed ones", () => {
    const html = render({ outputs: [output] });

    expect(html).toContain("1 个运行中");
    expect(html).toContain("job a");
    expect(html).not.toContain("job b");
    expect(html).toContain("2 个已结束");
    expect(html).toContain("1 个失败");
  });

  it("shows each running partner's portrait, keeping the plain dot when there is none", () => {
    const partner = { ...task("p", "running"), nickname: "艾利欧", assetFileName: "艾利欧.png" };
    const html = render({ outputs: [{ ...output, tasks: [partner, task("x", "running")] }] });
    expect(html.match(/class="ff-overview-list__avatar"/g)).toHaveLength(1);
    expect(html).toMatch(/<img[^>]*class="ff-overview-list__avatar"[^>]*alt=""/);
    expect(html.match(/ff-overview-list__pulse/g)).toHaveLength(2);
  });

  it("lists changed files with their line counts and a total", () => {
    const html = render({ outputs: [output] });

    expect(html).toContain("main.ts");
    expect(html).toContain("+12");
    expect(html).toContain("−3");
  });

  it("has no memory card; the memory graph lives in settings", () => {
    expect(render({ usage })).not.toContain('data-overview-card="memory"');
  });

  it("lays entry cards out like the folding cards: chevron first, summary at the right edge", () => {
    const css = readFileSync(new URL("./SessionOverviewPanel.css", import.meta.url), "utf8");
    // No `order:` on entry cards (`border:` is fine), and no extra right padding that pulls their summary inward.
    expect(css).not.toMatch(/\[data-entry\][^{]*\{[^}]*(?:^|[\s;{])order\s*:/);
    expect(css).not.toMatch(/\[data-entry\][^{]*\{[^}]*padding-right\s*:/);
    const html = render({ usage, environment: { mode: "chat" } });
    const entry = html.slice(html.indexOf('data-overview-card="environment"'));
    expect(entry.indexOf("ff-overview-card__chevron")).toBeLessThan(entry.indexOf("ff-overview-card__title"));
  });

  it("makes every non-empty folding card a labelled disclosure", () => {
    const html = render({ usage, outputs: [output] });

    // Tasks, context, changes and outputs fold; environment and connectors are one-row entries; empty usage collapses.
    expect((html.match(/aria-expanded="true"/g) ?? []).length).toBe(4);
    expect((html.match(/aria-controls=/g) ?? []).length).toBe(4);
  });
});

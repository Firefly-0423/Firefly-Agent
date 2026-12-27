import * as path from "node:path";
import { app } from "electron";
import type { McpServerConfig } from "./mcp-adapter";

/** Recognize only the old Firefly-owned launcher, never a user MCP merely sharing its ID. */
export function isLegacyPlaywrightBuiltin(config: McpServerConfig): boolean {
  if (config.id !== "playwright-mcp" || config.name !== "Playwright 浏览器" || config.transport !== "stdio"
    || config.command !== process.execPath || config.args?.length !== 5
    || config.args.slice(1).join("\0") !== "--isolated\0--headless\0--browser\0msedge"
    || config.env?.ELECTRON_RUN_AS_NODE !== "1" || Object.keys(config.env).length !== 1
    || Object.keys(config).some(k => !["id","name","transport","command","args","env","enabled"].includes(k))) return false;
  const appRoot = app.getAppPath();
  const root = path.basename(appRoot) === "app.asar" ? appRoot + ".unpacked" : appRoot;
  return config.args[0] === path.join(root, "node_modules", "@playwright", "mcp", "cli.js");
}

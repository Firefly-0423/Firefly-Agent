import * as path from "node:path";
export function resolvePlaywrightMcpCliPath(): string {
  const root = path.dirname(require.resolve("@playwright/mcp/package.json"));
  return path.join(root,"cli.js").replace(`app.asar${path.sep}`,`app.asar.unpacked${path.sep}`);
}

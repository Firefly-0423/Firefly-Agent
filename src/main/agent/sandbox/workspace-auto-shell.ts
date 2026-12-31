import type { ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

export class WorkspaceAutoShellError extends ToolExecutionError {
  constructor(code: string, detail: string) {
    super(code, JSON.stringify({ success: false, errorCode: code, detail,
      effectState: "not_applied", retryable: false }), "permission_denied", false, "not_applied");
  }
}
const codeFor = (code: string): string => code.startsWith("E_") ? code : `E_WORKSPACE_SHELL_${code.replace(/-/g, "_").toUpperCase()}`;
export function refuseWorkspaceShell(code: string): never {
  throw new WorkspaceAutoShellError(codeFor(code), `严格工作区 Shell 拒绝：${code}`);
}

/** The unattended workspace shell has no production execution backend.
 * Preserve its admission checks and fail closed, never fall through to SRT or native Shell.
 */
export async function runWorkspaceAutoShell(input: {
  command: string; cwd?: unknown; shell?: unknown; background?: unknown; timeoutMs: number;
  context: ToolContext; recheck: () => string | undefined;
}): Promise<string> {
  if (input.background === true || input.background === "true") refuseWorkspaceShell("background-forbidden");
  const interpreter = input.shell === undefined ? "cmd" : input.shell;
  if (interpreter !== "cmd" && interpreter !== "powershell7" && interpreter !== "powershell5") refuseWorkspaceShell("interpreter-forbidden");
  const denied = input.recheck();
  if (denied) refuseWorkspaceShell(denied);
  refuseWorkspaceShell("capability-unavailable");
}

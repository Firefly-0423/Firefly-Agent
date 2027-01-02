/** Route before normal identity, storage, plugins or lifecycle modules are loaded. */
import { app, dialog } from "electron";
import { diagnosticSwitchesAllowed, dispatchMainEntry } from "./base/identity/startup-entry";
import { logger, LogTag, setLoggerStderrOnly } from "../shared/logger";
import { CLI_HOST_SWITCH } from "../shared/cli-host-protocol";
dispatchMainEntry(app.commandLine.hasSwitch("firefly-memory-online-once"), {
  diagnostic: () => { void require("./features/diagnostics/memory-online-once/diagnostic-main").startDiagnosticMain(); },
  openrouter: () => { void require("./features/diagnostics/memory-openrouter-once/diagnostic-main").startOpenRouterDiagnosticMain(); },
  cliHost: () => {
    setLoggerStderrOnly(true);
    try { require("./app/cli-host-main"); }
    catch (error) {
      const code = error instanceof Error ? error.message : "CLI_HOST_INTERNAL_ERROR";
      process.stderr.write(`[Firefly CLI Host] 启动失败: ${code}\n`);
      app.exit(1);
    }
  },
  ordinary: () => {
    try{require("./app/normal-main");}
    catch(error){
      const code=error instanceof Error?error.message:"";
      if(!/^(?:FIREFLY_MIGRATION|WORKSPACE_RESTART)_[A-Z_]+$/.test(code))throw error;
      dialog.showErrorBox("Firefly-Agent", "1.3 数据目录或系统凭据暂不可用，原资料未删除。请关闭旧版流萤再重试；若仍失败请联系维护者。\n"+code);
      app.exit(1);
    }
  },
  ignored: () => { logger.warn(LogTag.Runtime, "diagnostic startup switches are ignored in installed builds"); },
}, app.commandLine.hasSwitch("firefly-memory-openrouter-once"), diagnosticSwitchesAllowed(app.isPackaged), app.commandLine.hasSwitch(CLI_HOST_SWITCH));

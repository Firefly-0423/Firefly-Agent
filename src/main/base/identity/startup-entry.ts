/** 一次性诊断启动参数只在开发版生效；安装版忽略它们，按正常启动处理。被忽略的告警放在正常启动之后，那时文件日志已装好。CLI 无窗口宿主开关在开发版与安装版均有效。 */
export function diagnosticSwitchesAllowed(isPackaged:boolean):boolean{return !isPackaged;}
export function dispatchMainEntry(
 diagnostic:boolean,
 paths:{diagnostic():void;ordinary():void;openrouter?():void;cliHost?():void;ignored?():void},
 openrouter=false,
 allowDiagnostics=true,
 cliHost=false,
):void {
 if(cliHost){
  if(allowDiagnostics&&(diagnostic||openrouter))throw new Error("DIAGNOSTIC_MODE_CONFLICT");
  if(!paths.cliHost)throw new Error("CLI_HOST_ENTRY_UNAVAILABLE");
  paths.cliHost();
  return;
 }
 if(!allowDiagnostics){paths.ordinary();if(diagnostic||openrouter)paths.ignored?.();return;}
 if(openrouter){if(diagnostic||!paths.openrouter)throw new Error("DIAGNOSTIC_MODE_CONFLICT");paths.openrouter();}
 else if(diagnostic)paths.diagnostic();
 else paths.ordinary();
}

/** Ambient process environment is parent-owned; only named operating-system inputs cross this boundary. */
const BASE_HELPER_KEYS = ["PATH", "HOME", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;
const WINDOWS_HELPER_KEYS = [
  "SystemRoot", "WINDIR", "SystemDrive", "ComSpec", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_ARCHITEW6432", "NUMBER_OF_PROCESSORS", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
] as const;
const BASE_TOOL_KEYS = [
  "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV",
  "JAVA_HOME", "JDK_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_NDK_HOME", "GRADLE_USER_HOME",
  "PNPM_HOME", "NVM_DIR", "VOLTA_HOME", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN",
  "GOPATH", "GOROOT", "GOBIN", "GOCACHE", "GOMODCACHE", "VIRTUAL_ENV", "DOTNET_ROOT", "DOTNET_CLI_HOME",
  "NUGET_PACKAGES", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
] as const;
const WINDOWS_TOOL_KEYS = [
  "USERNAME", "USERDOMAIN", "PUBLIC", "NVM_HOME", "NVM_SYMLINK",
  "INCLUDE", "LIB", "LIBPATH", "VCINSTALLDIR", "VCIDEInstallDir", "VCToolsInstallDir", "VCToolsVersion",
  "VCToolsRedistDir", "VSINSTALLDIR", "VisualStudioVersion", "DevEnvDir", "VSCMD_VER",
  "VSCMD_ARG_TGT_ARCH", "VSCMD_ARG_HOST_ARCH", "WindowsSdkDir", "WindowsSDKVersion",
  "WindowsSdkBinPath", "WindowsSdkVerBinPath", "WindowsLibPath", "UniversalCRTSdkDir", "UCRTVersion",
  "ExtensionSdkDir", "NETFXSDKDir", "FrameworkDir", "FrameworkVersion", "FrameworkDir32",
  "FrameworkDir64", "FrameworkVersion32", "FrameworkVersion64", "MSBuildSDKsPath", "MSBUILD_EXE_PATH",
  "DOTNET_ROOT_X64", "DOTNET_ROOT_X86", "DOTNET_ROOT_ARM64", "VCPKG_ROOT",
] as const;

type Platform = NodeJS.Platform;
export interface ToolExecutionEnvironmentOptions {
  platform?: Platform;
  /** Main-only: explicit values provided by the owning call site, never selected from the ambient snapshot. */
  approved?: { keys: readonly string[]; values: Readonly<NodeJS.ProcessEnv> };
}

const normalizedKey = (name: string, platform: Platform): string => platform === "win32" ? name.toUpperCase() : name;
const credentialLike = /TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|COOKIE|AUTHORIZATION|(?:^|_)(?:KEY|PASS|AUTH|SESSION)(?:_|$)/i;
const controlledOverride = /^(?:BASH_ENV|ENV|ZDOTDIR|PROMPT_COMMAND|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|PYTHONPATH|PYTHONSTARTUP|GIT_.*|LD_.*|DYLD_.*|.*_PROXY|__PROTO__|PROTOTYPE|CONSTRUCTOR)$/i;
const valueIsSafe = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");

function select(source: Readonly<NodeJS.ProcessEnv>, allowed: readonly string[], platform: Platform) {
  const selected = new Map<string, [name: string, value: string]>();
  const allowedNames = new Set(allowed.map(name => normalizedKey(name, platform)));
  // Match Node's Windows collision rule: the lexicographically first spelling wins.
  for (const name of Object.keys(source).sort()) {
    const key = normalizedKey(name, platform);
    if (!allowedNames.has(key) || selected.has(key)) continue;
    const value = source[name];
    if (valueIsSafe(value)) selected.set(key, [name, value]);
  }
  return selected;
}

export function buildMinimalHelperEnv(source: Readonly<NodeJS.ProcessEnv> = process.env, platform: Platform = process.platform): NodeJS.ProcessEnv {
  const allowed = platform === "win32" ? [...BASE_HELPER_KEYS, ...WINDOWS_HELPER_KEYS] : BASE_HELPER_KEYS;
  return Object.fromEntries(select(source, allowed, platform).values());
}

export function buildToolExecutionEnv(source: Readonly<NodeJS.ProcessEnv> = process.env, options: ToolExecutionEnvironmentOptions = {}): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const allowed = platform === "win32"
    ? [...BASE_HELPER_KEYS, ...WINDOWS_HELPER_KEYS, ...BASE_TOOL_KEYS, ...WINDOWS_TOOL_KEYS]
    : [...BASE_HELPER_KEYS, ...BASE_TOOL_KEYS];
  const selected = select(source, allowed, platform);
  if (options.approved) {
    const exactKeys = options.approved.keys.filter(name =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !credentialLike.test(name) && !controlledOverride.test(name));
    for (const [key, item] of select(options.approved.values, exactKeys, platform)) {
      // An explicit build parameter is not a way to replace the base launcher or user-profile environment.
      if (!allowed.some(name => normalizedKey(name, platform) === key)) selected.set(key, item);
    }
  }
  return Object.fromEntries(selected.values());
}

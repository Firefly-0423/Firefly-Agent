import { describe, expect, it } from "vitest";
import { buildMinimalHelperEnv, buildToolExecutionEnv } from "./child-process-env";

describe("child process environment", () => {
  it("passes only Windows startup values to an internal helper", () => {
    const source = Object.freeze({
      SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATH: "C:\\fixture\\bin", TEMP: "C:\\fixture\\temp",
      JAVA_HOME: "C:\\fixture\\jdk", INCLUDE: "C:\\fixture\\include",
      FIREFLY_TEST_CREDENTIAL: "fixture-only", NODE_OPTIONS: "synthetic-loader",
    });
    expect(buildMinimalHelperEnv(source, "win32")).toEqual({
      SystemRoot: source.SystemRoot, ComSpec: source.ComSpec, PATH: source.PATH, TEMP: source.TEMP,
    });
  });

  it("preserves Windows build tools while excluding unknown values, credentials and loader switches", () => {
    const source = {
      Path: "C:\\fixture\\node", PATHEXT: ".EXE;.CMD", ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)", JAVA_HOME: "C:\\fixture\\jdk",
      ANDROID_HOME: "D:\\fixture\\sdk", PNPM_HOME: "C:\\fixture\\pnpm",
      WindowsSdkDir: "C:\\fixture\\kits", VCToolsInstallDir: "C:\\fixture\\msvc", VSCMD_ARG_TGT_ARCH: "x64",
      INCLUDE: "C:\\fixture\\include", LIB: "C:\\fixture\\lib", MSBuildSDKsPath: "C:\\fixture\\msbuild",
      OPENAI_API_KEY: "fixture-only", AWS_SECRET_ACCESS_KEY: "fixture-only", GH_TOKEN: "fixture-only",
      npm_config__authToken: "fixture-only", fixtureMixedCaseApiKey: "fixture-only",
      HTTP_PROXY: "fixture-only", GIT_CONFIG_COUNT: "fixture-only", NODE_OPTIONS: "fixture-only",
      ELECTRON_RUN_AS_NODE: "fixture-only", BASH_ENV: "fixture-only",
    };
    expect(buildToolExecutionEnv(source, { platform: "win32" })).toEqual({
      Path: source.Path, PATHEXT: source.PATHEXT, ProgramFiles: source.ProgramFiles,
      "ProgramFiles(x86)": source["ProgramFiles(x86)"], JAVA_HOME: source.JAVA_HOME,
      ANDROID_HOME: source.ANDROID_HOME, PNPM_HOME: source.PNPM_HOME,
      WindowsSdkDir: source.WindowsSdkDir, VCToolsInstallDir: source.VCToolsInstallDir, VSCMD_ARG_TGT_ARCH: "x64",
      INCLUDE: source.INCLUDE, LIB: source.LIB, MSBuildSDKsPath: source.MSBuildSDKsPath,
    });
  });

  it("deduplicates Windows keys like Node but respects POSIX case and drops invalid values", () => {
    const source = { Path: "alternate", PATH: "/fixture/bin", path: "other", LANG: "C.UTF-8", HOME: "broken\0path", JAVA_HOME: undefined };
    expect(buildToolExecutionEnv(source, { platform: "win32" })).toEqual({ PATH: "/fixture/bin", LANG: "C.UTF-8" });
    expect(buildToolExecutionEnv(source, { platform: "linux" })).toEqual({ PATH: "/fixture/bin", LANG: "C.UTF-8" });
    expect(buildMinimalHelperEnv({ Path: "/fixture/bin" }, "linux")).toEqual({});
  });

  it("consumes only the intersection of explicitly supplied build parameters and an exact approved list", () => {
    const source = { PATH: "/fixture/bin", BUILD_FLAVOR: "ambient", DEPLOYMENT_MODE: "ambient-only" };
    expect(buildToolExecutionEnv(source, { platform: "win32", approved: {
      keys: ["BUILD_FLAVOR", "DEPLOYMENT_MODE", "PATH", "GIT_CONFIG_COUNT", "BASH_ENV", "OPENAI_API_KEY", "fixtureMixedCaseApiKey", "DEPLOY_KEY", "foo", "__proto__"],
      values: { Build_Flavor: "checked", PATH: "do-not-replace", GIT_CONFIG_COUNT: "fixture-only", BASH_ENV: "fixture-only",
        OPENAI_API_KEY: "fixture-only", fixtureMixedCaseApiKey: "fixture-only", DEPLOY_KEY: "fixture-only", foobar: "not-approved", ["__proto__"]: "invalid" },
    } })).toEqual({ PATH: "/fixture/bin", Build_Flavor: "checked" });
    expect(buildToolExecutionEnv(source, { platform: "linux" })).toEqual({ PATH: "/fixture/bin" });
  });
});

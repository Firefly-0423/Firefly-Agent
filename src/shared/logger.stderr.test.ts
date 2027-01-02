import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogLevel, logger, LogTag, setLoggerStderrOnly, setLogLevel } from "./logger";

describe("logger stderr-only isolation for CLI host", () => {
  const originalLevel = getLogLevel();

  afterEach(() => {
    setLoggerStderrOnly(false);
    setLogLevel(originalLevel);
    vi.restoreAllMocks();
  });

  it("routes info and debug logs to stderr with zero stdout writes when stderrOnly is enabled", () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    setLogLevel("debug");
    setLoggerStderrOnly(true);
    logger.debug(LogTag.Runtime, "cli-debug-line");
    logger.info(LogTag.Runtime, "cli-info-line");
    logger.warn(LogTag.Runtime, "cli-warn-line");
    logger.error(LogTag.Runtime, "cli-error-line");

    expect(stdoutSpy).not.toHaveBeenCalled();
    const stderrText = stderrSpy.mock.calls.map((args) => String(args[0])).join("");
    expect(stderrText).toContain("cli-debug-line");
    expect(stderrText).toContain("cli-info-line");
    expect(stderrText).toContain("cli-warn-line");
    expect(stderrText).toContain("cli-error-line");
  });
});

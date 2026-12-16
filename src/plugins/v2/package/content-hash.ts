import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { within } from "../../../main/base/identity/runtime-profile";
import type { ManifestError, PluginManifestV1 } from "../../../shared/plugin-manifest";
import { inspectPackage, inspectPackageSync } from "./inspect";

function normalizeForCompare(targetPath: string): string {
  return process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function isStrictlyInside(parent: string, child: string): boolean {
  const normParent = normalizeForCompare(parent);
  const normChild = normalizeForCompare(child);
  return normParent !== normChild && within(normParent, normChild);
}

/**
 * Computes a deterministic SHA-256 digest over a validated package directory's file paths and contents.
 * Rejects symlinks, junctions, non-regular files, and any relative path that escapes `packageDir`.
 */
export async function computePackageContentSha256(
  packageDir: string,
  files: readonly string[],
): Promise<string> {
  const resolvedRoot = path.resolve(packageDir);
  const rootInfo = await lstat(resolvedRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new Error(`插件目录不能是符号链接或 junction: ${packageDir}`);
  }
  if (!rootInfo.isDirectory()) {
    throw new Error(`插件目录必须是目录: ${packageDir}`);
  }
  const realRoot = await realpath(resolvedRoot);

  const hash = createHash("sha256");
  for (const relative of [...files].sort()) {
    if (!relative || path.isAbsolute(relative) || relative.includes("\\")) {
      throw new Error(`非法插件相对路径: ${relative}`);
    }
    const segments = relative.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      throw new Error(`插件路径越界: ${relative}`);
    }
    const targetPath = path.resolve(realRoot, ...segments);
    if (!isStrictlyInside(realRoot, targetPath)) {
      throw new Error(`插件路径越界: ${relative}`);
    }
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`插件包内不允许包含符号链接或 junction: ${relative}`);
    }
    if (!info.isFile()) {
      throw new Error(`插件包条目必须是普通文件: ${relative}`);
    }
    const realTarget = await realpath(targetPath);
    if (!isStrictlyInside(realRoot, realTarget)) {
      throw new Error(`插件真实路径越界: ${relative}`);
    }
    const content = await readFile(realTarget);
    hash.update(`${relative}\u0000${createHash("sha256").update(content).digest("hex")};`);
  }
  return hash.digest("hex");
}

export type InspectAndHashResult =
  | {
      ok: true;
      manifest: PluginManifestV1;
      files: string[];
      contentSha256: string;
    }
  | {
      ok: false;
      errors: ManifestError[];
    };

/**
 * Re-validates an installed plugin directory's manifest, package boundary, and deterministic content SHA-256.
 */
export async function inspectAndHashPackage(
  packageDir: string,
  options: { hostVersion: string },
): Promise<InspectAndHashResult> {
  const resolvedRoot = path.resolve(packageDir);
  let rootInfo;
  try {
    rootInfo = await lstat(resolvedRoot);
  } catch {
    return {
      ok: false,
      errors: [{ code: "manifest_missing", path: "", message: `插件目录不存在: ${packageDir}` }],
    };
  }
  if (rootInfo.isSymbolicLink()) {
    return {
      ok: false,
      errors: [{ code: "symlink_not_allowed", path: "", message: "插件目录不能是符号链接或 junction" }],
    };
  }
  if (!rootInfo.isDirectory()) {
    return {
      ok: false,
      errors: [{ code: "invalid_path", path: "", message: `插件路径不是目录: ${packageDir}` }],
    };
  }

  const inspected = await inspectPackage(resolvedRoot, options);
  if (!inspected.ok) {
    return { ok: false, errors: inspected.errors };
  }

  try {
    const contentSha256 = await computePackageContentSha256(resolvedRoot, inspected.files);
    return {
      ok: true,
      manifest: inspected.manifest,
      files: inspected.files,
      contentSha256,
    };
  } catch (error) {
    return {
      ok: false,
      errors: [{
        code: "invalid_path",
        path: "",
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }
}

export function computePackageContentSha256Sync(
  packageDir: string,
  files: readonly string[],
): string {
  const resolvedRoot = path.resolve(packageDir);
  const rootInfo = lstatSync(resolvedRoot);
  if (rootInfo.isSymbolicLink()) {
    throw new Error(`插件目录不能是符号链接或 junction: ${packageDir}`);
  }
  if (!rootInfo.isDirectory()) {
    throw new Error(`插件目录必须是目录: ${packageDir}`);
  }
  const realRoot = realpathSync(resolvedRoot);

  const hash = createHash("sha256");
  for (const relative of [...files].sort()) {
    if (!relative || path.isAbsolute(relative) || relative.includes("\\")) {
      throw new Error(`非法插件相对路径: ${relative}`);
    }
    const segments = relative.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      throw new Error(`插件路径越界: ${relative}`);
    }
    const targetPath = path.resolve(realRoot, ...segments);
    if (!isStrictlyInside(realRoot, targetPath)) {
      throw new Error(`插件路径越界: ${relative}`);
    }
    const info = lstatSync(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`插件包内不允许包含符号链接或 junction: ${relative}`);
    }
    if (!info.isFile()) {
      throw new Error(`插件包条目必须是普通文件: ${relative}`);
    }
    const realTarget = realpathSync(targetPath);
    if (!isStrictlyInside(realRoot, realTarget)) {
      throw new Error(`插件真实路径越界: ${relative}`);
    }
    const content = readFileSync(realTarget);
    hash.update(`${relative}\u0000${createHash("sha256").update(content).digest("hex")};`);
  }
  return hash.digest("hex");
}

/**
 * Synchronously re-validates an installed plugin directory's manifest, package boundary, and content SHA-256.
 */
export function inspectAndHashPackageSync(
  packageDir: string,
  options: { hostVersion: string },
): InspectAndHashResult {
  const resolvedRoot = path.resolve(packageDir);
  let rootInfo;
  try {
    rootInfo = lstatSync(resolvedRoot);
  } catch {
    return {
      ok: false,
      errors: [{ code: "manifest_missing", path: "", message: `插件目录不存在: ${packageDir}` }],
    };
  }
  if (rootInfo.isSymbolicLink()) {
    return {
      ok: false,
      errors: [{ code: "symlink_not_allowed", path: "", message: "插件目录不能是符号链接或 junction" }],
    };
  }
  if (!rootInfo.isDirectory()) {
    return {
      ok: false,
      errors: [{ code: "invalid_path", path: "", message: `插件路径不是目录: ${packageDir}` }],
    };
  }

  const inspected = inspectPackageSync(resolvedRoot, options);
  if (!inspected.ok) {
    return { ok: false, errors: inspected.errors };
  }

  try {
    const contentSha256 = computePackageContentSha256Sync(resolvedRoot, inspected.files);
    return {
      ok: true,
      manifest: inspected.manifest,
      files: inspected.files,
      contentSha256,
    };
  } catch (error) {
    return {
      ok: false,
      errors: [{
        code: "invalid_path",
        path: "",
        message: error instanceof Error ? error.message : String(error),
      }],
    };
  }
}

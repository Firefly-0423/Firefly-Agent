/**
 * Non-native (Tier 0) plugin static import / API guardrail scan.
 *
 * SECURITY BOUNDARY NOTICE:
 * This static scan is a defense-in-depth guardrail ONLY, NOT an OS security sandbox.
 * Static analysis of JS/ESM/CJS source can be bypassed by obfuscation, dynamic evaluation,
 * or computed property/specifier construction (see `runtime/guardrail.ts` for runtime
 * module interception). Untrusted plugins remain gated on P0-2 OS sandbox verification.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ManifestError, PluginManifestV1 } from "../../../shared/plugin-manifest";

const SCANNABLE_JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

export const FORBIDDEN_BUILTIN_MODULES = [
  "fs",
  "fs/promises",
  "child_process",
  "net",
  "tls",
  "dgram",
  "http",
  "https",
  "http2",
  "dns",
  "worker_threads",
  "cluster",
  "vm",
  "inspector",
  "module",
] as const;

export const ALLOWED_BUILTIN_MODULES = [
  "path",
  "url",
  "crypto",
  "buffer",
  "util",
  "events",
  "stream",
  "string_decoder",
  "querystring",
  "assert",
  "zlib",
] as const;

const FORBIDDEN_BUILTIN_SET = new Set<string>(FORBIDDEN_BUILTIN_MODULES);
const FORBIDDEN_PROCESS_APIS = new Set(["dlopen", "binding", "_linkedBinding"]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "else",
  "do",
  "export",
  "default",
]);

interface Token {
  kind: "id" | "string" | "template_head" | "punct" | "number";
  value: string;
  line: number;
}

/**
 * Checks whether a module specifier targets one of the forbidden Node built-ins
 * (with or without `node:` prefix, including subpaths like `fs/promises` or `inspector/promises`).
 */
export function isForbiddenBuiltinSpecifier(specifier: string): boolean {
  const normalized = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  if (FORBIDDEN_BUILTIN_SET.has(normalized)) return true;
  for (const forbidden of FORBIDDEN_BUILTIN_MODULES) {
    if (normalized.startsWith(`${forbidden}/`)) return true;
  }
  return false;
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function canStartRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "id") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") {
    return prev.value !== ")" && prev.value !== "]" && prev.value !== "}" && prev.value !== "++" && prev.value !== "--";
  }
  return false;
}

function tokenizeJs(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  const templateBraceStack: number[] = [];
  let braceDepth = 0;

  while (i < len) {
    const ch = source[i];

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\v" || ch === "\f") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          i++;
          while (i < len && isIdentPart(source[i])) i++;
          break;
        } else if (rc === "\n") {
          break;
        }
        i++;
      }
      tokens.push({ kind: "punct", value: "/", line });
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let value = "";
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") line++;
          value += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (source[i] === "\n") break;
        value += source[i];
        i++;
      }
      if (source[i] === quote) i++;
      tokens.push({ kind: "string", value, line: startLine });
      continue;
    }

    // Template literal
    if (ch === "`") {
      const startLine = line;
      i++;
      let value = "";
      let hasExpr = false;
      while (i < len) {
        const tc = source[i];
        if (tc === "\\") {
          if (source[i + 1] === "\n") line++;
          value += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (tc === "$" && source[i + 1] === "{") {
          hasExpr = true;
          i += 2;
          braceDepth++;
          templateBraceStack.push(braceDepth);
          break;
        }
        if (tc === "`") {
          i++;
          break;
        }
        if (tc === "\n") line++;
        value += tc;
        i++;
      }
      tokens.push({ kind: hasExpr ? "template_head" : "string", value, line: startLine });
      continue;
    }

    // Resume template literal after closing `}` of `${...}`
    if (ch === "}" && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
      templateBraceStack.pop();
      braceDepth--;
      i++;
      while (i < len) {
        const tc = source[i];
        if (tc === "\\") {
          if (source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (tc === "$" && source[i + 1] === "{") {
          i += 2;
          braceDepth++;
          templateBraceStack.push(braceDepth);
          break;
        }
        if (tc === "`") {
          i++;
          break;
        }
        if (tc === "\n") line++;
        i++;
      }
      tokens.push({ kind: "punct", value: "}", line });
      continue;
    }

    if (ch === "{") {
      braceDepth++;
      tokens.push({ kind: "punct", value: "{", line });
      i++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      tokens.push({ kind: "punct", value: "}", line });
      i++;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i])) i++;
      tokens.push({ kind: "id", value: source.slice(start, i), line });
      continue;
    }

    // Number
    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < len && (isIdentPart(source[i]) || source[i] === ".")) i++;
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }

    // Multi-char punctuation
    if (ch === "?" && source[i + 1] === ".") {
      tokens.push({ kind: "punct", value: "?.", line });
      i += 2;
      continue;
    }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      tokens.push({ kind: "punct", value: ch + ch, line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, line });
    i++;
  }

  return tokens;
}

function isMemberAccess(prev: Token | undefined): boolean {
  return prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
}

/**
 * Scans a single JS/ESM/CJS source string for forbidden static imports and low-level process APIs.
 */
export function scanSourceForGuardrailViolations(source: string, relativeFile: string): ManifestError[] {
  const tokens = tokenizeJs(source);
  const errors: ManifestError[] = [];

  const pushImportError = (specifier: string, line: number, via: string) => {
    errors.push({
      code: "guardrail_forbidden_import",
      path: "/native",
      file: relativeFile,
      message: `非原生插件禁止在 ${relativeFile}:${line} 通过 ${via} 引用内置模块 "${specifier}"（需声明 native: true 并通过对应审核）`,
    });
  };

  const pushApiError = (api: string, line: number) => {
    errors.push({
      code: "guardrail_forbidden_api",
      path: "/native",
      file: relativeFile,
      message: `非原生插件禁止在 ${relativeFile}:${line} 调用 ${api}（需声明 native: true 并通过对应审核）`,
    });
  };

  let inImportOrExportClause = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    const next3 = tokens[i + 3];

    if (tok.kind === "punct" && tok.value === ";") {
      inImportOrExportClause = false;
      continue;
    }

    // Static import / export ... from "..."
    if (tok.kind === "id" && (tok.value === "import" || tok.value === "export") && !isMemberAccess(prev)) {
      if (tok.value === "import" && next?.kind === "string") {
        if (isForbiddenBuiltinSpecifier(next.value)) {
          pushImportError(next.value, tok.line, "import");
        }
        inImportOrExportClause = false;
        continue;
      }
      if (tok.value === "import" && next?.kind === "punct" && next.value === "(") {
        if (next2?.kind === "string" && isForbiddenBuiltinSpecifier(next2.value)) {
          pushImportError(next2.value, tok.line, "import()");
        }
        continue;
      }
      inImportOrExportClause = true;
      continue;
    }

    if (inImportOrExportClause && tok.kind === "id" && tok.value === "from" && next?.kind === "string") {
      if (isForbiddenBuiltinSpecifier(next.value)) {
        pushImportError(next.value, tok.line, "import/export");
      }
      inImportOrExportClause = false;
      continue;
    }

    // require("...") / require.resolve("...")
    if (tok.kind === "id" && tok.value === "require" && !isMemberAccess(prev)) {
      if (next?.kind === "punct" && next.value === "(" && next2?.kind === "string") {
        if (isForbiddenBuiltinSpecifier(next2.value)) {
          pushImportError(next2.value, tok.line, "require()");
        }
      } else if (
        next?.kind === "punct"
        && next.value === "."
        && next2?.kind === "id"
        && next2.value === "resolve"
        && next3?.kind === "punct"
        && next3.value === "("
        && tokens[i + 4]?.kind === "string"
      ) {
        const spec = tokens[i + 4].value;
        if (isForbiddenBuiltinSpecifier(spec)) {
          pushImportError(spec, tok.line, "require.resolve()");
        }
      }
      continue;
    }

    // createRequire(...)
    if (tok.kind === "id" && tok.value === "createRequire" && next?.kind === "punct" && next.value === "(") {
      errors.push({
        code: "guardrail_forbidden_import",
        path: "/native",
        file: relativeFile,
        message: `非原生插件禁止在 ${relativeFile}:${tok.line} 使用 createRequire()（需声明 native: true）`,
      });
      continue;
    }

    // process.dlopen / process.binding / process._linkedBinding / process.getBuiltinModule(...)
    if (tok.kind === "id" && tok.value === "process") {
      if (next?.kind === "punct" && (next.value === "." || next.value === "?.") && next2?.kind === "id") {
        if (FORBIDDEN_PROCESS_APIS.has(next2.value)) {
          pushApiError(`process.${next2.value}`, tok.line);
        } else if (
          next2.value === "getBuiltinModule"
          && next3?.kind === "punct"
          && next3.value === "("
          && tokens[i + 4]?.kind === "string"
          && isForbiddenBuiltinSpecifier(tokens[i + 4].value)
        ) {
          pushImportError(tokens[i + 4].value, tok.line, "process.getBuiltinModule()");
        }
      } else if (
        next?.kind === "punct"
        && next.value === "["
        && next2?.kind === "string"
        && next3?.kind === "punct"
        && next3.value === "]"
        && FORBIDDEN_PROCESS_APIS.has(next2.value)
      ) {
        pushApiError(`process[${JSON.stringify(next2.value)}]`, tok.line);
      }
    }
  }

  return errors;
}

/**
 * Scans all `.js`, `.mjs`, `.cjs` files in a non-native (`manifest.native !== true`) plugin package.
 * Skipped when `manifest.native === true`.
 */
export async function scanPackageStaticGuardrails(
  root: string,
  files: readonly string[],
  manifest: Pick<PluginManifestV1, "native">,
): Promise<ManifestError[]> {
  if (manifest.native === true) return [];

  const errors: ManifestError[] = [];
  for (const relativeFile of files) {
    const ext = path.extname(relativeFile).toLowerCase();
    if (!SCANNABLE_JS_EXTENSIONS.has(ext)) continue;
    const fullPath = path.resolve(root, ...relativeFile.split("/"));
    let source: string;
    try {
      source = await readFile(fullPath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      errors.push({
        code: "file_missing",
        path: "",
        file: relativeFile,
        message: `无法读取插件文件 ${relativeFile}: ${reason}`,
      });
      continue;
    }
    errors.push(...scanSourceForGuardrailViolations(source, relativeFile));
  }
  return errors;
}

/** Synchronous sibling of `scanPackageStaticGuardrails` for `checkPackageBoundarySync`. */
export function scanPackageStaticGuardrailsSync(
  root: string,
  files: readonly string[],
  manifest: Pick<PluginManifestV1, "native">,
): ManifestError[] {
  if (manifest.native === true) return [];

  const errors: ManifestError[] = [];
  for (const relativeFile of files) {
    const ext = path.extname(relativeFile).toLowerCase();
    if (!SCANNABLE_JS_EXTENSIONS.has(ext)) continue;
    const fullPath = path.resolve(root, ...relativeFile.split("/"));
    let source: string;
    try {
      source = readFileSync(fullPath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      errors.push({
        code: "file_missing",
        path: "",
        file: relativeFile,
        message: `无法读取插件文件 ${relativeFile}: ${reason}`,
      });
      continue;
    }
    errors.push(...scanSourceForGuardrailViolations(source, relativeFile));
  }
  return errors;
}

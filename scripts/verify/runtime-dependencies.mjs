import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
  "electron",
]);

const RUNTIME_DIST_DIRS = ["dist/main", "dist/preload", "dist/cli", "dist/plugins"];

export function extractPackageName(specifier) {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) {
    return null;
  }
  const pkgName = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
  if (!pkgName || BUILTINS.has(specifier) || BUILTINS.has(pkgName)) {
    return null;
  }
  return pkgName;
}

function walkJsFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkJsFiles(full));
    } else if (entry.isFile() && /\.[cm]?js$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function collectSpecifiers(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specifiers = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const expr = node.expression;
      const isRequire = ts.isIdentifier(expr) && (expr.text === "require" || expr.text === "loadEsm");
      const isRequireResolve =
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "require" &&
        expr.name.text === "resolve" &&
        node.arguments.length === 1;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isRequireResolve || isDynamicImport) {
        specifiers.push(node.arguments[0].text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

export function verifyRuntimeDependencies(repository) {
  const pkgPath = path.join(repository, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const declaredDeps = new Set(Object.keys(pkg.dependencies ?? {}));

  const files = RUNTIME_DIST_DIRS.flatMap((rel) => walkJsFiles(path.join(repository, rel)));
  if (files.length === 0) {
    throw new Error("No compiled runtime JS files found in dist/main, dist/preload, dist/cli, or dist/plugins. Run build first.");
  }

  const requiredPackages = new Map();
  for (const file of files) {
    const relFile = path.relative(repository, file).split(path.sep).join("/");
    for (const spec of collectSpecifiers(file)) {
      const pkgName = extractPackageName(spec);
      if (!pkgName) continue;
      if (!requiredPackages.has(pkgName)) requiredPackages.set(pkgName, new Set());
      requiredPackages.get(pkgName).add(relFile);
    }
  }

  const missing = [];
  for (const [pkgName, usedIn] of [...requiredPackages.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!declaredDeps.has(pkgName)) {
      missing.push({ pkgName, usedIn: [...usedIn].sort() });
    }
  }

  if (missing.length > 0) {
    const details = missing
      .map(({ pkgName, usedIn }) => `  - ${pkgName} (required in: ${usedIn.slice(0, 5).join(", ")}${usedIn.length > 5 ? `, +${usedIn.length - 5} more` : ""})`)
      .join("\n");
    throw new Error(`Missing runtime dependencies in package.json "dependencies":\n${details}`);
  }

  return {
    packageCount: requiredPackages.size,
    fileCount: files.length,
    packages: [...requiredPackages.keys()].sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repository = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  try {
    const result = verifyRuntimeDependencies(repository);
    console.log(
      `Runtime dependencies PASS: ${result.packageCount} external packages across ${result.fileCount} compiled files verified against package.json dependencies`
    );
  } catch (error) {
    console.error(`Runtime dependencies FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}

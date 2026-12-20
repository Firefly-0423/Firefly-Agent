import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 依赖方向测试：src/main 的每个文件只能引用自己所在层和 layers.json 允许的层。
 * 没有例外清单：出现越层引用就失败。修法依次是挪文件、把共用类型下沉、由上层传入或登记，
 * 不要为了过测试放宽 layers.json。
 */
const mainRoot = __dirname;
/**
 * internal（可选）：层内模块（层目录下的一级子目录）的顺序，从低到高分组。
 * 同组模块之间可以互相引用；低组不能引用高组；没列出的模块不受层内顺序约束。
 */
type LayerRule = { level: number; allow: string[]; internal?: string[][] };
const config = JSON.parse(fs.readFileSync(path.join(mainRoot, "layers.json"), "utf8")) as {
  layers: Record<string, LayerRule>;
  sourcePolicy: {
    vault: string; credentialDocuments: string[]; credentialVaultDocument: string; toolExecutor: string; governedToolSymbol: string; toolDispatcher: string; toolDefinition: string; syntheticToolFixture: string;
    governanceEngine: string; permissionHost: string; specialistAgents: string;
  };
};
const { layers } = config;
/** 层内模块所在的组号；不在 internal 里的模块返回 undefined。 */
function internalRank(layer: string, module: string): number | undefined {
  const index = layers[layer]?.internal?.findIndex((group) => group.includes(module));
  return index === undefined || index < 0 ? undefined : index;
}

const codeExtensions = [".ts", ".tsx", ".cts", ".mts", ".js", ".jsx", ".cjs", ".mjs"];
const isTestFile = (file: string) =>
  /\.(test|acceptance)\.[a-z]+$/.test(file) || /\.test-support\./.test(file) || /[\\/](fixtures|testing|test-utils|test-support)[\\/]/.test(file);

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else if (codeExtensions.includes(path.extname(entry.name)) && !/\.d\.[cm]?ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

const relative = (file: string) => path.relative(mainRoot, file).split(path.sep).join("/");
/** 直接放在 src/main 下的文件（index.ts 等入口）按组合根对待。 */
const layerOf = (rel: string) => (rel.includes("/") ? rel.split("/")[0] : "app");

function moduleSpecifier(node: ts.Node): string | undefined {
  let literal: ts.Expression | undefined;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
  else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) literal = node.moduleReference.expression;
  else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) literal = node.arguments[0];
  else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal = node.argument.literal;
  return literal && ts.isStringLiteralLike(literal) ? literal.text : undefined;
}

function collectViolations(): string[] {
  const all = listFiles(mainRoot);
  const present = new Set(all.map((file) => path.normalize(file)));
  const compilerOptions: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true };
  const moduleCache = ts.createModuleResolutionCache(mainRoot, (file) => process.platform === "win32" ? file.toLowerCase() : file, compilerOptions);
  const resolveOnDisk = (from: string, specifier: string): string | undefined => {
    const compilerTarget = ts.resolveModuleName(specifier, from, compilerOptions, ts.sys, moduleCache).resolvedModule?.resolvedFileName;
    if (compilerTarget) return path.normalize(compilerTarget);
    if (!specifier.startsWith(".")) return undefined;
    const base = path.resolve(path.dirname(from), specifier);
    return [base, ...codeExtensions.map((ext) => base + ext), ...codeExtensions.map((ext) => path.join(base, "index" + ext))]
      .find((candidate) => ts.sys.fileExists(candidate));
  };
  const found = new Set<string>();
  for (const file of all) {
    if (isTestFile(file)) continue;
    const from = relative(file);
    const fromLayer = layerOf(from);
    const allowed = layers[fromLayer];
    if (!allowed) { found.add(`${from} -> (目录 ${fromLayer} 不在 layers.json 里)`); continue; }
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
    const check = (specifier: string) => {
      const target = resolveOnDisk(file, specifier);
      if (!target) return;
      const to = relative(target);
      // 测试辅助文件（*.test-support.* 等）只给测试用，生产代码引用它会把测试工具打进安装包。
      if (isTestFile(target)) { found.add(`${from} -> ${to} (引用测试文件)`); return; }
      // src/main 之外的真实目标不参与 Main 层级关系；测试辅助目标已经在上面拒绝。
      if (!present.has(target)) return;
      const toLayer = layerOf(to);
      if (toLayer !== fromLayer && !allowed.allow.includes(toLayer)) found.add(`${from} -> ${to}`);
      if (toLayer === fromLayer) {
        const [, fromModule] = from.split("/"), [, toModule] = to.split("/");
        const fromRank = internalRank(fromLayer, fromModule), toRank = internalRank(fromLayer, toModule);
        if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) found.add(`${from} -> ${to} (层内顺序)`);
      }
    };
    const visit = (node: ts.Node): void => {
      const specifier = moduleSpecifier(node);
      if (specifier !== undefined) check(specifier);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...found].sort();
}

describe("src/main layering", () => {
  it("has no import that goes up or sideways beyond what layers.json allows", () => {
    expect(collectViolations()).toEqual([]);
  });

  it("assigns every directory under src/main to a layer", () => {
    const directories = fs.readdirSync(mainRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(directories.filter((name) => !(name in layers))).toEqual([]);
  });


  it("keeps the seven ranks, ten directories and acyclic explicit allowances", () => {
    expect(Object.fromEntries(Object.entries(layers).map(([name, rule]) => [name, rule.level]))).toEqual({
      base: 0, platform: 1, model: 2, tooling: 2, conversation: 2,
      knowledge: 3, memory: 3, agent: 4, features: 5, app: 6,
    });
    for (const [name, rule] of Object.entries(layers)) {
      const seen = new Set<string>();
      function visit(target: string, chain: Set<string>): void {
        expect(layers[target], name + " has an unknown allowed layer: " + target).toBeDefined();
        expect(layers[target].level, name + " cannot allow a higher layer: " + target).toBeLessThanOrEqual(rule.level);
        expect(chain.has(target), "layer cycle: " + [...chain, target].join(" -> ")).toBe(false);
        if (seen.has(target)) return;
        seen.add(target);
        layers[target].allow.forEach((next) => visit(next, new Set([...chain, target])));
      }
      expect(new Set(rule.allow).size).toBe(rule.allow.length);
      rule.allow.forEach((target) => visit(target, new Set([name])));
    }
  });

  it("lists only existing modules, each once, in a layer's internal order", () => {
    const problems: string[] = [];
    for (const [layer, rule] of Object.entries(layers)) {
      const listed = (rule.internal ?? []).flat();
      for (const module of listed) {
        if (!fs.existsSync(path.join(mainRoot, layer, module))) problems.push(`${layer}/${module} 不存在`);
        if (listed.indexOf(module) !== listed.lastIndexOf(module)) problems.push(`${layer}/${module} 重复`);
      }
    }
    expect([...new Set(problems)]).toEqual([]);
  });
});

const srcRoot = path.dirname(mainRoot);
const {
  vault, credentialDocuments, credentialVaultDocument, toolExecutor, governedToolSymbol, toolDispatcher, toolDefinition, syntheticToolFixture,
  governanceEngine, permissionHost, specialistAgents,
} = config.sourcePolicy;

type Origin = { module: string; members: string[] };
const unwrap = (value: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isNonNullExpression(value)
  || ts.isSatisfiesExpression(value) || ts.isAwaitExpression(value) || ts.isTypeAssertionExpression(value)
    ? unwrap(value.expression) : value;

/** Look at declarations, not variable spellings: a local/injected safeStorage isn't Electron. */
function sourcePolicyFindings(fixtures?: Record<string, string>): string[] {
  const rel = (file: string) => path.relative(srcRoot, file).split(path.sep).join("/");
  const virtual = new Map(Object.entries(fixtures ?? {}).map(([file, source]) => [path.join(srcRoot, file), source]));
  const files = (fixtures ? [...virtual.keys()] : listFiles(srcRoot)).filter((file) => !isTestFile(file));
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (file) => virtual.get(path.normalize(file)) ?? readFile(file);
  host.fileExists = (file) => virtual.has(path.normalize(file)) || fileExists(file);
  host.getSourceFile = (file, target) => {
    const content = host.readFile(file);
    return content === undefined ? undefined : ts.createSourceFile(file, content, target, true);
  };
  const program = ts.createProgram(files, options, host);
  const checker = program.getTypeChecker();
  const findings = new Set<string>();
  const documentNames = credentialDocuments.map((file) => file.toLowerCase());

  const moduleOf = (from: string, name: string): string => {
    if (!name.startsWith(".")) return name.replace(/^node:/, "");
    const base = path.resolve(path.dirname(from), name);
    return rel([base, ...codeExtensions.map((ext) => base + ext)].find(host.fileExists) ?? base);
  };
  function member(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
    return ts.isPropertyAccessExpression(node) ? node.name.text : staticString(node.argumentExpression);
  }
  function declaration(node: ts.Identifier): ts.Declaration | undefined {
    return checker.getSymbolAtLocation(node)?.declarations?.[0];
  }
  function staticString(input: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
    const value = unwrap(input);
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (ts.isStringLiteralLike(value)) return value.text;
      if (ts.isTemplateExpression(value)) {
        let result = value.head.text;
        for (const span of value.templateSpans) {
          const substitution = staticString(span.expression, seen);
          if (substitution === undefined) return undefined;
          result += substitution + span.literal.text;
        }
        return result;
      }
      if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = staticString(value.left, seen), right = staticString(value.right, seen);
        return left === undefined || right === undefined ? undefined : left + right;
      }
      if (ts.isIdentifier(value)) {
        const entry = declaration(value);
        if (entry && ts.isVariableDeclaration(entry) && entry.initializer) return staticString(entry.initializer, seen);
      }
      return undefined;
    } finally { seen.delete(value); }
  }
  function imported(node: ts.ImportSpecifier | ts.NamespaceImport | ts.ImportClause | ts.ExportSpecifier): Origin | undefined {
    const statement = ts.isImportSpecifier(node) ? node.parent.parent.parent
      : ts.isNamespaceImport(node) || ts.isExportSpecifier(node) ? node.parent.parent : node.parent;
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return undefined;
    if (!statement.moduleSpecifier || !ts.isStringLiteralLike(statement.moduleSpecifier)) return undefined;
    const memberName = ts.isImportSpecifier(node) || ts.isExportSpecifier(node) ? (node.propertyName ?? node.name).text : undefined;
    const members = memberName && memberName !== "default" ? [memberName] : [];
    return { module: moduleOf(node.getSourceFile().fileName, statement.moduleSpecifier.text), members };
  }
  function binding(entry: ts.BindingElement, seen?: Set<ts.Node>): Origin | undefined {
    if (!ts.isObjectBindingPattern(entry.parent) || !ts.isVariableDeclaration(entry.parent.parent)) return undefined;
    const name = entry.propertyName ?? entry.name;
    const start = entry.parent.parent.initializer;
    if (!start || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) return undefined;
    const owner = origin(start, seen);
    return owner && { module: owner.module, members: [...owner.members, name.text] };
  }
  function origin(input: ts.Expression, seen = new Set<ts.Node>()): Origin | undefined {
    const value = unwrap(input);
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
        const name = member(value), owner = origin(value.expression, seen);
        return name && owner ? { module: owner.module, members: [...owner.members, name] } : undefined;
      }
      if (ts.isCallExpression(value) && value.arguments.length > 0) {
        const expression = value.expression;
        if (expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression) && expression.text === "require" && !declaration(expression))) {
          const specifier = staticString(value.arguments[0]);
          if (specifier !== undefined) return { module: moduleOf(value.getSourceFile().fileName, specifier), members: [] };
        }
      }
      if (!ts.isIdentifier(value)) return undefined;
      const entry = declaration(value);
      if (!entry) return undefined;
      if (ts.isImportSpecifier(entry) || ts.isNamespaceImport(entry) || ts.isImportClause(entry)) return imported(entry);
      if (ts.isImportEqualsDeclaration(entry) && ts.isExternalModuleReference(entry.moduleReference)) {
        const specifier = staticString(entry.moduleReference.expression);
        if (specifier !== undefined) return { module: moduleOf(value.getSourceFile().fileName, specifier), members: [] };
      }
      if (ts.isVariableDeclaration(entry) && entry.initializer) return origin(entry.initializer, seen);
      if (ts.isBindingElement(entry)) return binding(entry, seen);
      return undefined;
    } finally { seen.delete(value); }
  }

  /** Value provenance for the two declared StorageContext path fields, including normal aliases. */
  function storageMember(input: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
    const value = unwrap(input);
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      const project = (from: ts.Expression, name: string | undefined) => {
        const owner = storageMember(from, seen);
        return owner === "context" && name === "files" ? "files"
          : owner === "files" && name === "credentialVault" ? "vault" : undefined;
      };
      if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) return project(value.expression, member(value));
      if (ts.isCallExpression(value)) {
        const source = origin(value.expression);
        return source?.module === "main/base/storage/storage-context.ts"
          && ["getStorageContext", "installedStorageContext", "createStorageContext"].includes(source.members[0]) ? "context" : undefined;
      }
      if (!ts.isIdentifier(value)) return undefined;
      const entry = declaration(value);
      if (entry && ts.isVariableDeclaration(entry) && entry.initializer) return storageMember(entry.initializer, seen);
      if (entry && ts.isBindingElement(entry) && ts.isObjectBindingPattern(entry.parent) && ts.isVariableDeclaration(entry.parent.parent)) {
        const name = entry.propertyName ?? entry.name, from = entry.parent.parent.initializer;
        if (from && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) return project(from, name.text);
      }
      return undefined;
    } finally { seen.delete(value); }
  }
  function readPath(input: ts.Expression, seen = new Set<ts.Node>()): string | undefined {
    const value = unwrap(input);
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (storageMember(value) === "vault") return credentialVaultDocument;
      const literal = staticString(value);
      if (literal !== undefined) return literal;
      if (ts.isIdentifier(value)) {
        const entry = declaration(value);
        if (entry && ts.isVariableDeclaration(entry) && entry.initializer) return readPath(entry.initializer, seen);
      }
      if (ts.isCallExpression(value)) {
        const source = origin(value.expression);
        if (source?.module === "path" && ["join", "resolve", "normalize"].includes(source.members.at(-1) ?? "")) {
          // An unknown root does not hide a known suffix such as weixin/credentials.json.
          const suffix: string[] = [];
          for (let i = value.arguments.length - 1; i >= 0; i--) {
            const part = readPath(value.arguments[i], seen);
            if (part === undefined) break;
            suffix.unshift(part);
            if (source.members.at(-1) === "resolve" && path.win32.isAbsolute(part)) break;
          }
          if (suffix.length) return path.win32.join(...suffix);
        }
      }
      if (ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "URL" && !declaration(value.expression)) {
        const first = value.arguments?.[0];
        return first && readPath(first, seen);
      }
      return undefined;
    } finally { seen.delete(value); }
  }
  function isRegisteredToolMember(receiver: ts.Expression, name: string | undefined): boolean {
    if (name !== "execute") return false;
    const symbol = checker.getPropertyOfType(checker.getTypeAtLocation(receiver), name);
    return symbol?.declarations?.some((entry) => ts.isInterfaceDeclaration(entry.parent)
      && entry.parent.name.text === "ToolDefinition" && rel(entry.getSourceFile().fileName) === toolDefinition) ?? false;
  }
  function callsRegisteredTool(input: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const value = unwrap(input);
    if (seen.has(value)) return false;
    seen.add(value);
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      const name = member(value);
      return isRegisteredToolMember(value.expression, name)
        || ((name === "call" || name === "apply") && callsRegisteredTool(value.expression, seen));
    }
    const entry = ts.isIdentifier(value) ? declaration(value) : undefined;
    if (entry && ts.isVariableDeclaration(entry) && entry.initializer) return callsRegisteredTool(entry.initializer, seen);
    if (entry && ts.isBindingElement(entry) && ts.isObjectBindingPattern(entry.parent) && ts.isVariableDeclaration(entry.parent.parent)) {
      const name = entry.propertyName ?? entry.name, from = entry.parent.parent.initializer;
      if (from && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) return isRegisteredToolMember(from, name.text);
    }
    return false;
  }

  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error("Missing production source: " + rel(file));
    const location = rel(file);
    const report = (node: ts.Node, message: string) => {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      findings.add(location + ":" + line + " (" + message + ")");
    };
    const authorizedPermissionCallers = new Set([
      permissionHost,
      governanceEngine,
      "main/platform/computer-use/grant-flow.ts",
      "main/platform/permission/bootstrap.ts",
    ]);
    let dispatcherImportsGovernance = false;
    let dispatcherCallsGovernance = false;
    function checkCapability(node: ts.Node, access: Origin | undefined): void {
      if (location !== vault && access?.module === "electron" && access.members.length === 1 && access.members[0] === "safeStorage") {
        report(node, "Electron safeStorage 仅允许 Vault");
      }
      if (location !== toolExecutor && location !== toolDispatcher && access?.module === toolExecutor
        && access.members.length === 1 && access.members[0] === governedToolSymbol) {
        report(node, "工具执行必须经过治理分派器");
      }
      if (!authorizedPermissionCallers.has(location) && access?.module === permissionHost
        && access.members.length === 1 && (access.members[0] === "checkPermission" || access.members[0] === "requestApproval")) {
        report(node, "原始权限调用禁止绕过 L7 治理引擎");
      }
    }
    function visit(node: ts.Node): void {
      if (location === toolDispatcher) {
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)
          && moduleOf(file, node.moduleSpecifier.text) === governanceEngine) {
          dispatcherImportsGovernance = true;
        }
        if (ts.isCallExpression(node)) {
          const called = origin(node.expression);
          if (called?.module === governanceEngine && called.members.length > 0) {
            dispatcherCallsGovernance = true;
          }
        }
      }
      if (location === specialistAgents && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.name.text === "SPECIALIST_AGENTS" && node.initializer) {
        const arrayNode = unwrap(node.initializer);
        if (ts.isArrayLiteralExpression(arrayNode)) {
          for (const element of arrayNode.elements) {
            if (ts.isObjectLiteralExpression(element)) {
              for (const prop of element.properties) {
                if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "id"
                  && ts.isStringLiteralLike(prop.initializer) && prop.initializer.text === "security-governance") {
                  report(prop, '禁止将 "security-governance" 注册到 SPECIALIST_AGENTS');
                }
              }
            }
          }
        }
      }
      if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) checkCapability(node, imported(node));
      if (ts.isExportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) checkCapability(node, imported(node));
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && (!node.exportClause || ts.isNamespaceExport(node.exportClause))
        && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const exported = moduleOf(file, node.moduleSpecifier.text);
        if (exported === "electron") checkCapability(node, { module: exported, members: ["safeStorage"] });
        if (exported === toolExecutor) checkCapability(node, { module: exported, members: [governedToolSymbol] });
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        checkCapability(node, origin(node));
      }
      if (location !== toolExecutor && location !== toolDefinition && location !== syntheticToolFixture
        && ts.isCallExpression(node) && callsRegisteredTool(node.expression)) report(node, "工具执行必须经过治理分派器");
      if (location !== syntheticToolFixture) {
        const reference = moduleSpecifier(node);
        if (reference !== undefined && moduleOf(file, reference) === syntheticToolFixture) report(node, "禁止生产引用设备模拟测试夹具");
      }
      if (ts.isBindingElement(node)) checkCapability(node, binding(node));
      if (location !== vault && ts.isCallExpression(node) && node.arguments.length > 0) {
        const access = origin(node.expression);
        if ((access?.module === "fs" || access?.module === "fs/promises") && ["readFile", "readFileSync"].includes(access.members.at(-1) ?? "")) {
          const candidate = readPath(node.arguments[0]);
          if (candidate) {
            const normalized = path.win32.normalize(candidate).split("\\").join("/").toLowerCase();
            if (documentNames.some((name) => normalized === name || normalized.endsWith("/" + name))) report(node, "禁止直读凭据 JSON");
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (location === toolDispatcher && (!fixtures || virtual.has(path.join(srcRoot, governanceEngine)))
      && (!dispatcherImportsGovernance || !dispatcherCallsGovernance)) {
      findings.add(location + ":1 (工具分派器必须接入 L7 治理引擎)");
    }
  }
  return [...findings].sort();
}

describe("source architecture policy", () => {
  it("rejects real Electron safeStorage and direct credential reads outside the Vault", () => {
    expect(sourcePolicyFindings({
      "main/features/forbidden.ts": [
        'import { safeStorage as electronStore } from "electron";',
        'import * as files from "node:fs";',
        'import { join } from "node:path";',
        'const location = join("fixture", "weixin", "credentials.json");',
        'electronStore.isEncryptionAvailable();',
        'files.promises.readFile(location);',
      ].join("\n"),
      "preload/forbidden.ts": [
        'import * as electron from "electron";',
        'void electron["safeStorage"];',
      ].join("\n"),
    })).toEqual([
      "main/features/forbidden.ts:1 (Electron safeStorage 仅允许 Vault)",
      "main/features/forbidden.ts:6 (禁止直读凭据 JSON)",
      "preload/forbidden.ts:2 (Electron safeStorage 仅允许 Vault)",
    ]);
  });

  it("keeps Vault aliases, injected protection, and unrelated JSON outside the gate", () => {
    expect(sourcePolicyFindings({
      "main/platform/security/host-credential-vault.ts": [
        'import * as electron from "electron";',
        'import { readFileSync } from "fs";',
        'void electron.safeStorage;',
        'void readFileSync("host-credential-vault.json");',
        'export const hostCredentialProtection = { isEncryptionAvailable: () => true };',
      ].join("\n"),
      "main/features/allowed.ts": [
        'import { hostCredentialProtection as safeStorage } from "../platform/security/host-credential-vault";',
        'import { readFileSync } from "fs";',
        'safeStorage.isEncryptionAvailable();',
        'function injected(safeStorage: { isEncryptionAvailable(): boolean }) { return safeStorage.isEncryptionAvailable(); }',
        'void injected(safeStorage);',
        'void readFileSync("content-manifest.json");',
        'void readFileSync("synthetic-workspace/credentials.json");',
      ].join("\n"),
    })).toEqual([]);
  });

  it("requires the tool dispatcher for the low-level tool execution entry", () => {
    expect(sourcePolicyFindings({
      "main/tooling/registry/tool-executor.ts": "export function executeToolDefinition() {}",
      "main/agent/loop/tool-dispatcher.ts": 'import { executeToolDefinition } from "../../tooling/registry/tool-executor"; executeToolDefinition();',
      "main/agent/tools/forbidden.ts": 'import { executeToolDefinition as dispatchNow } from "../../tooling/registry/tool-executor"; dispatchNow();',
    })).toEqual(["main/agent/tools/forbidden.ts:1 (工具执行必须经过治理分派器)"]);
  });

  it("uses actual CommonJS sources and handles an aliased Node read of the Vault path", () => {
    expect(sourcePolicyFindings({
      "main/base/storage/storage-context.ts": "export const installedStorageContext = () => ({ files: { credentialVault: 'fixture' } });",
      "main/features/other.cts": [
        'import { installedStorageContext as storage } from "../base/storage/storage-context";',
        'const { safeStorage: raw } = require("electron");',
        'const { readFile: read } = require("node:fs/promises");',
        'const { files } = storage();',
        'const { credentialVault: location } = files;',
        'void read(location);',
        'function unrelated(require: (name: string) => { safeStorage: object }) { return require("electron").safeStorage; }',
      ].join("\n"),
    })).toEqual([
      "main/features/other.cts:2 (Electron safeStorage 仅允许 Vault)",
      "main/features/other.cts:6 (禁止直读凭据 JSON)",
    ]);
  });

  it("rejects direct execution of a registered ToolDefinition but leaves other execute methods alone", () => {
    expect(sourcePolicyFindings({
      "main/tooling/registry/tool-registry.ts": "export interface ToolDefinition { execute(): void }",
      "main/agent/tools/forbidden.ts": [
        'import type { ToolDefinition } from "../../tooling/registry/tool-registry";',
        'export function outside(tool: ToolDefinition) { tool.execute(); }',
        'export function unrelated(tool: { execute(): void }) { tool.execute(); }',
      ].join("\n"),
    })).toEqual(["main/agent/tools/forbidden.ts:2 (工具执行必须经过治理分派器)"]);
  });

  it("enforces L7 governance engine on tool dispatch and blocks unauthorized raw permission calls", () => {
    expect(sourcePolicyFindings({
      "main/platform/permission/permission.ts": "export async function checkPermission() { return { allowed: true }; } export async function requestApproval() { return true; }",
      "main/agent/governance/governance-engine.ts": 'import { checkPermission, requestApproval } from "../../platform/permission/permission"; export function evaluateToolDispatchGovernance() {} void checkPermission; void requestApproval;',
      "main/agent/loop/tool-dispatcher.ts": "export function dispatchToolCall() {}",
      "main/agent/tools/bypass.ts": 'import { requestApproval } from "../../platform/permission/permission"; void requestApproval;',
    })).toEqual([
      "main/agent/loop/tool-dispatcher.ts:1 (工具分派器必须接入 L7 治理引擎)",
      "main/agent/tools/bypass.ts:1 (原始权限调用禁止绕过 L7 治理引擎)",
    ]);
  });

  it('forbids registering "security-governance" in SPECIALIST_AGENTS', () => {
    expect(sourcePolicyFindings({
      "shared/specialist-agents.ts": 'export const SPECIALIST_AGENTS = [{ id: "security-governance", nickname: "星期日" }] as const;',
    })).toEqual([
      'shared/specialist-agents.ts:1 (禁止将 "security-governance" 注册到 SPECIALIST_AGENTS)',
    ]);
  });

  it("checks all production source for raw credentials and governance violations", () => {
    expect(sourcePolicyFindings()).toEqual([]);
  }, 15_000);
});

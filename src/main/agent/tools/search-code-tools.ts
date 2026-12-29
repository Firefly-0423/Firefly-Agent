import {toolRegistry,type ToolDefinition} from "../../tooling/registry/tool-registry";
import {logger,LogTag} from "../../base/logging/logger";
import {authorizedSearch,searchTargets} from "./authorized-text-search";
import type {SearchHostOptions} from "./text-search-backend";

export function registerSearchCodeTool(host:SearchHostOptions={}): void {
  toolRegistry.register({
    id: "search_code",     name: "搜索代码",
    deprecated: true,     description: "【已废弃】请改用 search_text。旧 search_code 存在精度问题：纯文本匹配会命中注释和字符串，，请在宿主绑定的工作区或已选文件内搜索。",
    enabled: true,     risk: "safe",
    modes: ["code", "work"],     effectKind: "read" as const,
    isConcurrencySafe: () => true,     verificationPolicy: "none" as const,
    needsContext: true,     inputSchema: { type: "object", properties: { response_format: { type: "string", enum: ["concise","detailed"], description: "concise: file, line and short preview only; detailed: include surrounding lines (legacy default)." }, query: { type: "string", description: "搜索文本" }, paths: { type: "array", description: "搜索路径（相对于工作区根目录，默认 '.'）", items: { type: "string" } }, fileGlobs: { type: "array", description: "文件过滤 glob（如 '*.ts', 'src/**/*.js'）", items: { type: "string" } }, mode: { type: "string", enum: ["literal", "regex"], description: "搜索模式：literal（默认）或 regex" }, maxMatches: { type: "number", description: "最多返回匹配数（默认 20，上限 100）" }, contextLines: { type: "number", description: "上下文行数（默认 2，上限 5）" }, caseSensitive: { type: "boolean", description: "是否区分大小写（默认 false）" }, }, required: ["query"], },
    fileTargets: (args, ctx) => searchTargets("search_code",args,ctx),
    execute: (args,ctx) => authorizedSearch("search_code",args,ctx,host),
  });
  logger.info(LogTag.BuiltinTools, "已注册：search_code (deprecated)");
}
const nativeSearchSources=new WeakMap<ToolDefinition,{execute:ToolDefinition["execute"];fileTargets:ToolDefinition["fileTargets"]}>();
export function isNativeSearchTextSource(tool:ToolDefinition):boolean{
  const source=nativeSearchSources.get(tool);
  return !!source&&toolRegistry.getById("search_text")===tool&&tool.id==="search_text"&&tool.enabled&&!tool.deprecated&&!tool.isAvailable&&!tool.pluginMeta&&!tool.mcpServerId
    &&tool.risk==="safe"&&!tool.risks?.length&&tool.effectKind==="read"&&!tool.effectResolver&&source.execute===tool.execute&&source.fileTargets===tool.fileTargets;
}
export function registerSearchTextTool(host:SearchHostOptions={}): void {
  const definition:ToolDefinition={
    id: "search_text",     name: "文本搜索",
    catalogHint: "【文本级】在工作区文件内容中搜索字面文本或正则表达式，返回路径、行号和上下文。",     description: "在当前工作区的真实文件内容中实时搜索字面文本或正则表达式，返回匹配的文件路径、行号和少量上下文。\n\n" + "何时用：\n" + "- 已知某个字面文本（URL、错误消息、硬编码字符串）在哪些文件里\n" + "- 用正则表达式查找符合模式的文本片段\n" + "- 快速定位包含特定字符串的文件\n\n" + "不要用于：\n" + "- 判断某个函数/类是否存在（纯文本会命中注释/字符串）→ 用 ast_grep_search 或 lsp\n" + "- 读取完整文件内容 → read_file\n" + "- 列出目录结构 → list_dir\n" + "- 查找文件名 → list_dir 或 Glob\n" + "- 修改代码 → str_replace/apply_patch\n\n" + "参数：query（搜索文本），mode（可选，literal 默认 / regex 正则），paths（可选，搜索路径），" + "fileGlobs（可选，文件过滤如 '*.ts' 自动扩展为 '**/*.ts'），" + "maxMatches（可选，最多返回数），contextLines（可选，上下文行数），caseSensitive（可选，区分大小写）。",
    enabled: true,     risk: "safe",
    modes: ["code", "work"],     effectKind: "read" as const,
    isConcurrencySafe: () => true,     verificationPolicy: "none" as const,
    needsContext: true,     inputSchema: { type: "object", properties: { response_format: { type: "string", enum: ["concise","detailed"], description: "concise: file, line and short preview only; detailed: include surrounding lines (legacy default)." }, query: { type: "string", description: "要搜索的文本" }, mode: { type: "string", enum: ["literal", "regex"], description: "搜索模式：literal（默认，字面匹配）或 regex（正则表达式）" }, paths: { type: "array", description: "搜索路径（相对于工作区根目录，默认 '.'）", items: { type: "string" } }, fileGlobs: { type: "array", description: "文件过滤 glob（如 '*.ts' 会自动扩展为 '**/*.ts' 覆盖子目录）", items: { type: "string" } }, maxMatches: { type: "number", description: "最多返回匹配数（默认 20，上限 100）" }, contextLines: { type: "number", description: "上下文行数（默认 2，上限 5）" }, caseSensitive: { type: "boolean", description: "是否区分大小写（默认 false）" }, }, required: ["query"], },
    fileTargets: (args, ctx) => searchTargets("search_text",args,ctx),
    execute: (args,ctx) => authorizedSearch("search_text",args,ctx,host),
  };
  nativeSearchSources.set(definition,{execute:definition.execute,fileTargets:definition.fileTargets});
  toolRegistry.register(definition);
  logger.info(LogTag.BuiltinTools, "已注册：search_text");
}

// Static source audit; no app imports, credentials, servers, native actions or plugins.
import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
const toPosix = location => path.relative(root, location).split(path.sep).join("/");
const comp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const propName = n => n?.name?.getText().replace(/^["']|["']$/g, "");
const member = (n,key) => n && ts.isObjectLiteralExpression(n) ? n.properties.find(p=>propName(p)===key) : undefined;
const value = (n,key) => { const p=member(n,key); return p && (p.initializer ?? (ts.isShorthandPropertyAssignment(p) ? p.name : undefined)); };
const rows=[];
const scalarConstants = new Map();
const unwrap = node => {
  while (node && (ts.isAsExpression(node)||ts.isSatisfiesExpression(node)||ts.isParenthesizedExpression(node))) node=node.expression;
  return node;
};
function literal(n, locals) {
  n = unwrap(n);
  if (n && ts.isStringLiteralLike(n)) return n.text;
  if (n && ts.isIdentifier(n)) {
    const found=unwrap(locals.get(n.text));
    if (found && ts.isStringLiteralLike(found)) return found.text;
  }
}
function scan(file) {
  const source=toPosix(file), src=ts.createSourceFile(file,readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);
  const locals=new Map();
  function visit(node,fn) { fn(node); ts.forEachChild(node,child=>visit(child,fn)); }
  visit(src,node=>{
    if(!ts.isVariableDeclaration(node)||!ts.isIdentifier(node.name)||!node.initializer) return;
    locals.set(node.name.text,node.initializer);
    // Only canonical imported IDs, never arbitrary expressions/remote display names.
    if(/_TOOL_ID$/.test(node.name.text)||node.name.text==="desktopToolId"){
      const val=literal(node.initializer,new Map()); if (val) {
        const entries=scalarConstants.get(node.name.text)??new Set(); entries.add(val); scalarConstants.set(node.name.text,entries);
      }
    }
  });
  const resolve=n=>{n=unwrap(n);return ts.isIdentifier(n)&&locals.has(n.text)?unwrap(locals.get(n.text)):n;};
  function append(node,id,schema,slot=false) {
    const resolved=resolve(schema), ps=value(resolved,"properties"), props=ps&&resolve(ps);
    const fields=props&&ts.isObjectLiteralExpression(props)?props.properties.map(propName).filter(Boolean):[];
    const symbol=id.getText(src), name=literal(id,locals)??symbol;
    let kind="host";
    if(slot) kind="slot";
    else if(source.includes("/diagnostics/")) kind="fixture";
    else if(source.endsWith("/mcp-adapter.ts")||(source.endsWith("/v2/tools/tool-service.ts")&&symbol==="toolId")) kind="external";
    else if(source.includes("/model/")||source.endsWith("/loop/agent-loop.ts")||source.endsWith("/v2/runtime/context.ts")||source.endsWith("/v2/channels/channel-service.ts")||source.endsWith("/v2/tools/tool-service.ts")||source.endsWith("/disclosure-catalog.ts")) kind="wire";
    rows.push({source,line:src.getLineAndCharacterOfPosition(node.getStart()).line+1,name,kind,
      fields,derived:!props||!ts.isObjectLiteralExpression(props),deprecated:value(node,"deprecated")?.getText()==="true"});
  }
  visit(src,node=>{
    if(ts.isObjectLiteralExpression(node)) {
      const schema=value(node,"inputSchema")??(member(node,"description")&&value(node,"parameters"));
      const id=value(node,"id")??value(node,"name");
      if(schema&&id) append(node,id,schema);
    }else if(source.endsWith("/disclosure-catalog.ts")&&ts.isCallExpression(node)&&node.expression.getText(src)==="stub"&&node.arguments.length===3) {
      append(node,node.arguments[0],node.arguments[2],true);
    }
  });
}
function files(dir){
  for(const ent of readdirSync(dir,{withFileTypes:true})){
    const f=path.join(dir,ent.name);
    if(ent.isDirectory()) files(f);
    else if(/\.ts$/.test(ent.name)&&!/\.(test|spec|d)\.ts$/.test(ent.name)) scan(f);
  }
}
for(const dir of ["src/main","src/plugins"]) files(path.join(root,dir));
for(const row of rows){const symbols=scalarConstants.get(row.name); if(symbols?.size===1) row.name=[...symbols][0];}
const profileSource = readFileSync(path.join(root,"src/main/tooling/registry/owned-read-format.ts"),"utf8");
const readProfiles = new Set([...profileSource.matchAll(/^  (\w+): \{ example:/gm)].map(m=>m[1]));
const exemptions = {
  fetch_url:"原文可用 read_tool_result 恢复；不在落盘前剪正文",
  read_tool_result:"offset/length/query 对应原记录",
  load_artifact:"byte_offset/length 对应原工件",
  invoke_skill:"P2-4 Skill 正文分页、许可范围和 provenance",
  read_skill_reference:"P2-4 引用分页与单轮读取记录",
  computer_use_desktop:"四态回执和快照，不可裁为成功",
  browser_workspace:"浏览器快照/引用/动作回执不可丢",
  shell_job:"任务状态/日志/取消，不对部分效果做摘要",
  run_shell:"执行回执、输出和证据，不重放",
  run_verification:"验证证据和状态，不摘要",
  install_mcp_server:"安装回执与发现的工具 ID，不因摘要重复安装",
  ast_grep_replace:"写入、dryRun 和变更证据",
  apply_patch:"写入与变更证据",
  str_replace:"写入与变更证据",
  read_image:"视觉输出另有授权/额度，不重复请求",
  read_image_url:"远程视觉输出另有授权/额度，不重复请求",
};
function dimensions(row) {
  const {name,fields,kind,source}=row;
  const paths=fields.filter(f=>/path|cwd|dir|filename|attachment|^ref$/i.test(f)||/path|filename|relativeDir|fileGlobs/.test(f));
  const explicit=readProfiles.has(name)||fields.includes("response_format");
  if(readProfiles.has(name)&&!fields.includes("response_format")) row.fields=[...fields,"response_format"];
  const parameters=["read_file","read_image","list_dir"].includes(name)?"本机绝对 path；拒盘符相对和 ..":
    name==="write_file"?"绝对 path 或由既有 workspace/desktop 锚定的文件名；拒 ..":
    name==="install_mcp_server"?"serverId；id 兼容；cwd 须本机绝对":
    name==="read_memory"?"memoryId；id 兼容；冲突拒绝":
    name==="invoke_skill"||name==="read_skill_reference"?"skill_id / 受限 ref，不是本机路径（P2-4）":
    paths.length?paths.join(", ")+"（沿用原作用域）":row.derived?"见源描述符/运行时契约":"无本机路径参数；见字段";
  return {
    namespace:kind==="slot"?"宿主保留槽":source.includes("/obsidian/")?"obsidian_ 服务组":name.startsWith("minimax-")?"既有 MiniMax 服务前缀":"宿主稳定 ID",
    verbs:name==="search_code"?"deprecated → search_text（共用执行器）":name==="search_text"?"规范入口，旧名保留":name==="delegate_agent"?"同名两种互斥 profile":name.includes("control")||name==="lsp"||name==="browser_workspace"?"操作参数复用一个入口":"独立语义，保留旧 wire 名",
    parameters,
    output:explicit?"concise/detailed；省略保留旧输出":exemptions[name]??"沿用原返回/领域控制；无通用裁剪",
    errors:["read_file","list_dir","read_image","install_mcp_server","read_memory"].includes(name)?"本地反例 + 不回显输入的合法示例":readProfiles.has(name)?"枚举错误：原因 + 按工具合法示例；保留原失败":kind==="slot"?"索引修复指引；非真实执行回执":"既有错误/调度校验，未逐错误码实测",
  };
}
for(const row of rows) if(["host","slot"].includes(row.kind)) row.audit=dimensions(row);
rows.sort((a,b)=>comp(a.source,b.source)||a.line-b.line);
const fixed=rows.filter(r=>r.audit);
const dup=[...new Set(fixed.map(r=>r.name))].filter(n=>fixed.filter(r=>r.name===n).length>1);
const unexpectedFixedNameCollisions=dup.filter(n=>!(n==="delegate_agent"&&fixed.filter(r=>r.name===n).every(r=>r.source.endsWith("/loop/builtin-tools.ts"))));
const report={scope:"source definitions including conditional/derived views; not a count of installed or active tools",count:rows.length,
  counts:Object.fromEntries(["host","slot","external","wire","fixture"].map(kind=>[kind,rows.filter(r=>r.kind===kind).length])),
  uniqueFixedIds:new Set(fixed.map(r=>r.name)).size,unexpectedFixedNameCollisions,rows};
const modes=new Set(process.argv.slice(2));
const mdpath="docs/superpowers/plans/p2-3-aci-inventory.md";
function markdown(){
  const R=["# P2-3 · 主仓内置工具五维 ACI 清单","",
    "基线：Firefly-Agent/dev 879dae8b；对象为该次本地 3C 变更后的源定义。无应用启动、真实服务发现或用户数据。","",
    "重现：`node scripts/verify/p2-3-tool-inventory.mjs` 输出 JSON（含源码行号）；`--markdown` 输出本表，`--check` 校验本表。不是所有模式、设置和用户都挂载这些工具。","",
    "静态分类："+JSON.stringify(report.counts)+"；宿主固定 ID 去重 "+report.uniqueFixedIds+"；非预期同名："+(unexpectedFixedNameCollisions.join(", ")||"0")+"。delegate_agent 的普通/能力配置互斥；动态 MCP/插件另查注册时的规范化、保留名和冲突拒绝，不能从固定 ID 断言线上无冲突。","",
    "命名空间不批量破坏已存在的宿主 wire ID；远端原名、插件 ID 和业务动词不得被显示名替代。语义化参数不把 vault 相对路径、Git pathspec、已声明的 Skill ref 或工件指针误当作绝对路径。","",
    "显式只读投影不改默认或权限：先在原作用域执行，不更换读取对象。原生 Git 短页沿用服务证据；JSON 预览保留服务统计/错误和完整保留项；文本预览明确不完整。权限判断、证据/工件读回、写入回执和不确定状态不走盲截断。","",
    "## 固定定义及有条件公布的槽","",
    "| 工具 / 来源 | 命名空间 | 动词 | 参数、路径 | 输出 | 错误 / 证据 |","|---|---|---|---|---|---|"];
  const safe=s=>s.replaceAll("|","\\\\|").replaceAll("\n"," ");
  for(const r of [...fixed].sort((a,b)=>comp(a.name,b.name)||comp(a.source,b.source))){
    R.push("| [`"+r.name+"`](../../../"+r.source+") | "+Object.values(r.audit).map(safe).join(" | ")+" |");
  }
  R.push("","## 不计为额外固定工具","",
    "注册工厂、provider 转译层及离线夹具如下。它们不代表新的启动工具，也不是运行时实测。外仓空市场、历史 study-cards / drawai 离线夹具按各自仓库核对，不在本清单虚列已启用能力。","");
  for(const r of rows.filter(r=>!r.audit)) R.push("- "+r.kind+" · [`"+r.name+"`](../../../"+r.source+")");
  return R.join("\n")+"\n";
}
if(modes.has("--check")){
  if(readFileSync(path.join(root,mdpath),"utf8").replace(/\r\n/g,"\n")!==markdown()||unexpectedFixedNameCollisions.length) throw Error("3C inventory drift/collision; review --markdown and JSON.");
  console.log("3C inventory verified:",JSON.stringify(report.counts));
}else if(modes.has("--markdown")) process.stdout.write(markdown());
else process.stdout.write(JSON.stringify(report,null,2)+"\n");

# P2-3 · 主仓内置工具五维 ACI 清单

基线：Firefly-Agent/dev 879dae8b；对象为该次本地 3C 变更后的源定义。无应用启动、真实服务发现或用户数据。

重现：`node scripts/verify/p2-3-tool-inventory.mjs` 输出 JSON（含源码行号）；`--markdown` 输出本表，`--check` 校验本表。不是所有模式、设置和用户都挂载这些工具。

静态分类：{"host":67,"slot":3,"external":2,"wire":8,"fixture":6}；宿主固定 ID 去重 69；非预期同名：0。delegate_agent 的普通/能力配置互斥；动态 MCP/插件另查注册时的规范化、保留名和冲突拒绝，不能从固定 ID 断言线上无冲突。

命名空间不批量破坏已存在的宿主 wire ID；远端原名、插件 ID 和业务动词不得被显示名替代。语义化参数不把 vault 相对路径、Git pathspec、已声明的 Skill ref 或工件指针误当作绝对路径。

显式只读投影不改默认或权限：先在原作用域执行，不更换读取对象。原生 Git 短页沿用服务证据；JSON 预览保留服务统计/错误和完整保留项；文本预览明确不完整。权限判断、证据/工件读回、写入回执和不确定状态不走盲截断。

## 固定定义及有条件公布的槽

| 工具 / 来源 | 命名空间 | 动词 | 参数、路径 | 输出 | 错误 / 证据 |
|---|---|---|---|---|---|
| [`apply_patch`](../../../src/main/agent/tools/apply-patch-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 写入与变更证据 | 既有错误/调度校验，未逐错误码实测 |
| [`ask_user`](../../../src/main/agent/loop/builtin-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`ast_grep_replace`](../../../src/main/agent/tools/ast-grep-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | paths（沿用原作用域） | 写入、dryRun 和变更证据 | 既有错误/调度校验，未逐错误码实测 |
| [`ast_grep_search`](../../../src/main/agent/tools/ast-grep-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | paths（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`browser_workspace`](../../../src/main/agent/tools/browser-workspace-tool.ts) | 宿主稳定 ID | 操作参数复用一个入口 | ref（沿用原作用域） | 浏览器快照/引用/动作回执不可丢 | 既有错误/调度校验，未逐错误码实测 |
| [`channel_attachment_summary`](../../../src/main/features/channels/agent-policy.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`computer_use_desktop`](../../../src/main/agent/runtime/desktop-control-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | direction（沿用原作用域） | 四态回执和快照，不可裁为成功 | 既有错误/调度校验，未逐错误码实测 |
| [`confirm_uncertain_effect`](../../../src/main/agent/loop/builtin-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`delegate_agent`](../../../src/main/agent/loop/builtin-tools.ts) | 宿主稳定 ID | 同名两种互斥 profile | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`delegate_agent`](../../../src/main/agent/loop/builtin-tools.ts) | 宿主稳定 ID | 同名两种互斥 profile | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`download_file`](../../../src/main/agent/tools/builtin-tools/download-file-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | filename（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`enter_plan_mode`](../../../src/main/agent/loop/plan-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`exchange_rate`](../../../src/main/agent/tools/life-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`fetch_url`](../../../src/main/agent/tools/builtin-tools/fetch-url-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 原文可用 read_tool_result 恢复；不在落盘前剪正文 | 既有错误/调度校验，未逐错误码实测 |
| [`git_commit`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | paths（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`git_diff`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | ref, paths（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`git_init`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`git_log`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | ref, path（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`git_push`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`git_revert`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`git_status`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`git_switch_branch`](../../../src/main/agent/tools/git-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`imported_docs`](../../../src/main/agent/tools/legacy-memory-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`install_mcp_server`](../../../src/main/agent/tools/builtin-tools/install-mcp-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | serverId；id 兼容；cwd 须本机绝对 | 安装回执与发现的工具 ID，不因摘要重复安装 | 本地反例 + 不回显输入的合法示例 |
| [`invoke_skill`](../../../src/main/knowledge/skills/skill-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | skill_id / 受限 ref，不是本机路径（P2-4） | P2-4 Skill 正文分页、许可范围和 provenance | 既有错误/调度校验，未逐错误码实测 |
| [`list_dir`](../../../src/main/agent/tools/fs-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 本机绝对 path；拒盘符相对和 .. | concise/detailed；省略保留旧输出 | 本地反例 + 不回显输入的合法示例 |
| [`load_artifact`](../../../src/main/agent/loop/tool-output/load-artifact.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | byte_offset/length 对应原工件 | 既有错误/调度校验，未逐错误码实测 |
| [`lsp`](../../../src/main/agent/tools/lsp-tool.ts) | 宿主稳定 ID | 操作参数复用一个入口 | filePath（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`mcp_call_tool`](../../../src/main/tooling/registry/disclosure-catalog.ts) | 宿主保留槽 | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 索引修复指引；非真实执行回执 |
| [`mcp_load_schema`](../../../src/main/tooling/registry/disclosure-catalog.ts) | 宿主保留槽 | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 索引修复指引；非真实执行回执 |
| [`mcp_search_tools`](../../../src/main/tooling/registry/disclosure-catalog.ts) | 宿主保留槽 | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 索引修复指引；非真实执行回执 |
| [`minimax-web-search-understand_image`](../../../src/main/agent/tools/builtin-tools/minimax-coding-plan-tools.ts) | 既有 MiniMax 服务前缀 | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`minimax-web-search-web_search`](../../../src/main/agent/tools/builtin-tools/minimax-coding-plan-tools.ts) | 既有 MiniMax 服务前缀 | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`music_control`](../../../src/main/agent/tools/music-tools.ts) | 宿主稳定 ID | 操作参数复用一个入口 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`music_get_playback_status`](../../../src/main/agent/tools/music-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`obsidian_edit`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | path, headingPath（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`obsidian_list_files`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | relativeDir（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`obsidian_open_note`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | path, headingPath（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`obsidian_read_file`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | path（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`obsidian_read_section`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | path, headingPath（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`obsidian_search`](../../../src/main/knowledge/workspace/obsidian/obsidian-tools.ts) | obsidian_ 服务组 | 独立语义，保留旧 wire 名 | relativeDir（沿用原作用域） | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`plan_trip`](https://github.com/Firefly-0423/Firefly-Agent/blob/ef479e06afac8166eda18709250fe4316fc73420/src/main/agent/tools/travel-tools.ts) | 历史宿主 ID | 专用实现已退役；现走统一公开网页查询 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`pop_quiz`](../../../src/main/agent/runtime/pop-quiz.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`query_expense`](../../../src/main/agent/tools/life-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`read_file`](../../../src/main/agent/tools/fs-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 本机绝对 path；拒盘符相对和 .. | concise/detailed；省略保留旧输出 | 本地反例 + 不回显输入的合法示例 |
| [`read_image`](../../../src/main/agent/tools/fs-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 本机绝对 path；拒盘符相对和 .. | 视觉输出另有授权/额度，不重复请求 | 本地反例 + 不回显输入的合法示例 |
| [`read_image_url`](../../../src/main/agent/tools/builtin-tools/read-image-url-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 远程视觉输出另有授权/额度，不重复请求 | 既有错误/调度校验，未逐错误码实测 |
| [`read_memory`](../../../src/main/agent/tools/legacy-memory-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | memoryId；id 兼容；冲突拒绝 | concise/detailed；省略保留旧输出 | 本地反例 + 不回显输入的合法示例 |
| [`read_skill_reference`](../../../src/main/knowledge/skills/skill-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | skill_id / 受限 ref，不是本机路径（P2-4） | P2-4 引用分页与单轮读取记录 | 既有错误/调度校验，未逐错误码实测 |
| [`read_tool_result`](../../../src/main/agent/loop/tool-output/read-tool-result.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | offset/length/query 对应原记录 | 既有错误/调度校验，未逐错误码实测 |
| [`recall_history`](../../../src/main/agent/tools/history-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`record_expense`](../../../src/main/agent/tools/life-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`run_shell`](../../../src/main/agent/tools/builtin-tools/run-shell-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | cwd（沿用原作用域） | 执行回执、输出和证据，不重放 | 既有错误/调度校验，未逐错误码实测 |
| [`run_verification`](../../../src/main/agent/tools/builtin-tools/run-verification-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | cwd（沿用原作用域） | 验证证据和状态，不摘要 | 既有错误/调度校验，未逐错误码实测 |
| [`search_code`](../../../src/main/agent/tools/search-code-tools.ts) | 宿主稳定 ID | deprecated → search_text（共用执行器） | paths, fileGlobs（沿用原作用域） | concise/detailed；省略保留旧输出 | 既有错误/调度校验，未逐错误码实测 |
| [`search_text`](../../../src/main/agent/tools/search-code-tools.ts) | 宿主稳定 ID | 规范入口，旧名保留 | paths, fileGlobs（沿用原作用域） | concise/detailed；省略保留旧输出 | 既有错误/调度校验，未逐错误码实测 |
| [`send_email`](../../../src/main/agent/tools/email-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | attachments（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`shell_job`](../../../src/main/agent/tools/builtin-tools/shell-job-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 任务状态/日志/取消，不对部分效果做摘要 | 既有错误/调度校验，未逐错误码实测 |
| [`str_replace`](../../../src/main/agent/tools/life-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | file_path（沿用原作用域） | 写入与变更证据 | 既有错误/调度校验，未逐错误码实测 |
| [`translate`](../../../src/main/agent/tools/life-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`update_todo`](../../../src/main/agent/loop/builtin-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`user_memory`](../../../src/main/agent/tools/legacy-memory-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`weather`](https://github.com/Firefly-0423/Firefly-Agent/blob/ef479e06afac8166eda18709250fe4316fc73420/src/main/agent/tools/builtin-tools/weather-tool.ts) | 历史宿主 ID | 专用实现已退役；现走统一公开网页查询 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`web_search`](../../../src/main/agent/tools/builtin-tools/web-search-tool.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | concise/detailed；省略保留旧输出 | 枚举错误：原因 + 按工具合法示例；保留原失败 |
| [`write_excel`](../../../src/main/agent/tools/document-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | filename（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`write_file`](../../../src/main/agent/tools/fs-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 绝对 path 或由既有 workspace/desktop 锚定的文件名；拒 .. | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`write_memory`](../../../src/main/agent/tools/legacy-memory-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`write_pdf`](../../../src/main/agent/tools/document-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | filename（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`write_plan`](../../../src/main/agent/loop/plan-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | 无本机路径参数；见字段 | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |
| [`write_word`](../../../src/main/agent/tools/document-tools.ts) | 宿主稳定 ID | 独立语义，保留旧 wire 名 | filename（沿用原作用域） | 沿用原返回/领域控制；无通用裁剪 | 既有错误/调度校验，未逐错误码实测 |

## 不计为额外固定工具

注册工厂、provider 转译层及离线夹具如下。它们不代表新的启动工具，也不是运行时实测。外仓空市场、历史 study-cards / drawai 离线夹具按各自仓库核对，不在本清单虚列已启用能力。

- wire · [`d.id`](../../../src/main/agent/loop/agent-loop.ts)
- external · [`toolId`](../../../src/main/agent/mcp/mcp-adapter.ts)
- fixture · [`read`](../../../src/main/features/diagnostics/device-simulation/mcp-fixture.ts)
- fixture · [`preview`](../../../src/main/features/diagnostics/device-simulation/mcp-fixture.ts)
- fixture · [`execute`](../../../src/main/features/diagnostics/device-simulation/mcp-fixture.ts)
- fixture · [`receipt`](../../../src/main/features/diagnostics/device-simulation/mcp-fixture.ts)
- fixture · [`lookup_inventory`](../../../src/main/features/diagnostics/memory-online-once/boundary.ts)
- fixture · [`lookup_inventory`](../../../src/main/features/diagnostics/memory-openrouter-once/boundary.ts)
- wire · [`definition.name`](../../../src/main/model/prompt/prompt-layers.ts)
- wire · [`spec.name`](../../../src/main/model/providers/openai-adapter.ts)
- wire · [`spec.name`](../../../src/main/model/providers/responses-adapter.ts)
- wire · [`id`](../../../src/main/tooling/registry/disclosure-catalog.ts)
- wire · [`id`](../../../src/plugins/v2/channels/channel-service.ts)
- wire · [`tool.name`](../../../src/plugins/v2/runtime/context.ts)
- wire · [`name`](../../../src/plugins/v2/tools/tool-service.ts)
- external · [`toolId`](../../../src/plugins/v2/tools/tool-service.ts)

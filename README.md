<p align="center"><b>简体中文</b> · <a href="./README.en.md">English</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./readme-assets/firefly-banner-dark.gif">
    <img src="./readme-assets/firefly-banner-light.gif" alt="Firefly-Agent：陪你聊天，也帮你做事" width="896">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Firefly-0423/Firefly-Agent"><img src="https://img.shields.io/badge/GitHub-Firefly--Agent-24292f?style=flat&logo=github&logoColor=white" alt="GitHub 仓库" height="20"></a>
  <a href="https://gitcode.com/hotaru_wu/Firefly-Agent"><img src="https://img.shields.io/badge/GitCode-Firefly--Agent-d94336?style=flat" alt="GitCode 仓库" height="20"></a>
</p>

<h3 align="center">有个人住在你的桌面上，陪你说话，也帮你把事做完。</h3>

<p align="center">
  <b><a href="https://github.com/Firefly-0423/Firefly-Agent/releases/latest">下载</a></b>
  &nbsp;·&nbsp;
  <b><a href="./docs/user-guide/index.md">上手指南</a></b>
  &nbsp;·&nbsp;
  <b><a href="https://hotarufirefly.online">在线体验</a></b>
</p>

---

> [!TIP]
> 想象一下：你打开电脑，桌面一角，流萤已经坐在那里了。
>
> 你可以什么正事都不谈，聊聊今天过得怎么样；你说过的偏好，她会记在你自己的电脑里，下次不用再讲一遍。等你真有事要办，整理文档、改一段代码、查点资料，她就切到工作的样子，认真帮你做。

她动手之前会先问你。要改哪个文件、要运行什么命令，都先摆出来等你点头，你随时可以叫停。

这是一个非官方的同人项目。我们想做的，是一个你愿意留在桌面上的、可以信任的伙伴。

## <img src="./readme-assets/icons/layout-grid.svg" width="20" height="20" alt=""> 速览

- <img src="./readme-assets/icons/messages-square.svg" width="16" height="16" alt=""> **三种模式**：Chat 陪你聊天，Work 处理文档和日常任务，Code 看代码、改代码、跑命令。
- <img src="./readme-assets/icons/building.svg" width="16" height="16" alt=""> **像一个小团队**：遇到复杂任务，流萤把合适的部分分给 12 位伙伴并行处理，等大家回来再统一核对。
- <img src="./readme-assets/icons/star.svg" width="16" height="16" alt=""> **住在桌面上**：Live2D 形象常驻桌面，会随着工作进度换表情，也能按你设的节奏主动搭话。
- <img src="./readme-assets/icons/brain.svg" width="16" height="16" alt=""> **记在你自己的电脑里**：聊天记录和长期记忆都留在本地，可以查看、编辑，也可以让她忘掉；模型密钥与凭据由系统的安全机制加密保管。
- <img src="./readme-assets/icons/scale.svg" width="16" height="16" alt=""> **先问，再动手**：文件访问分“只读 / 请求审批 / 完全访问”三档，高风险操作先弹出审批，运行中也能随时取消。
- <img src="./readme-assets/icons/compass.svg" width="16" height="16" alt=""> **能上网**：内置浏览器既能你自己用，也能授权流萤代为操作。
- <img src="./readme-assets/icons/plug.svg" width="16" height="16" alt=""> **可以被扩展**：可接入多个兼容的模型服务并随时切换，支持本地插件、Skills、MCP 工具和定时任务。

## <img src="./readme-assets/icons/rocket.svg" width="20" height="20" alt=""> 快速开始

1. 到 [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases/latest) 下载最新安装程序。系统需要 Windows 10 / 11（64 位）。
2. 安装并打开，进入设置页，添加至少一个模型档案，填入你自己的模型服务地址和密钥。
3. 回到聊天页，和她打个招呼。

安装包不附带模型服务，需要你自己准备。

安装包也不附带本地向量模型（bge-m3，约 570 MB）和重排模型（bge-reranker-base），应用暂时也不能在线下载它们。要用本地知识库与记忆检索，请从 Hugging Face 下载 [Xenova/bge-m3](https://huggingface.co/Xenova/bge-m3)（`config.json`、`tokenizer.json`、`onnx/model_quantized.onnx` 等文件），放进安装目录下的 `modelsXenovage-m3`；重排模型 [Xenova/bge-reranker-base](https://huggingface.co/Xenova/bge-reranker-base) 可选，放进 `modelsge-reranker-base`。放好后在设置里重新选择模型；卸载应用前请先备份这个目录。

对话、设置和日志放在独立的 `%APPDATA%\Firefly-1.2.0` 目录，不会读取、修改或迁移 1.1.x 的旧数据，旧目录原样保留；1.2.x 的补丁版本沿用这个目录。

使用前请先读[免责声明](./legal/disclaimer.zh-CN.md)；外部聊天渠道（飞书、NapCat / OneBot、官方 QQ 机器人）的说明在[用户指南](./docs/user-guide/index.md)。

## <img src="./readme-assets/icons/messages-square.svg" width="20" height="20" alt=""> 三种模式

**Chat**：想放松的时候，就聊聊天。她只回你想要的那几句，不抢话；真正要办的事，交给 Work。

**Work**：整理文档、处理日常任务。事情一多，她会分给伙伴一起做，回来再统一核对，最后只把结论告诉你。

**Code**：看代码、改代码、跑命令，改了哪几行、哪条命令失败了，都摊开给你看。

<table>
  <tr>
    <td width="50%"><img src="./readme-assets/screenshots/chat.webp" alt="Chat 模式：流萤在聊天窗口里回答，桌面一角坐着她的 Live2D 小人"></td>
    <td width="50%"><img src="./readme-assets/screenshots/work.webp" alt="Work 模式：流萤把两件事分给两位伙伴，对照结果后汇总回答"></td>
  </tr>
  <tr>
    <td align="center"><b>Chat</b>：聊天窗口加桌面小人</td>
    <td align="center"><b>Work</b>：分给伙伴，核对后汇总</td>
  </tr>
  <tr>
    <td width="50%"><img src="./readme-assets/screenshots/code.webp" alt="Code 模式：流萤修改代码、补上测试，右侧列出改动与运行结果"></td>
    <td width="50%"><img src="./readme-assets/screenshots/memory-graph.png" alt="设置里的记忆关系图：以“你”为中心，连着她记住的偏好"></td>
  </tr>
  <tr>
    <td align="center"><b>Code</b>：改动与运行结果一目了然</td>
    <td align="center"><b>记忆</b>：她记住了什么，你看得见</td>
  </tr>
</table>

## <img src="./readme-assets/icons/layers.svg" width="20" height="20" alt=""> 更多能力

<details>
<summary>展开查看</summary>

- **任务不怕切换**：Work 与 Code 任务在切换会话或刷新页面后仍会在后台完成，刷新后能找回任务和最终回复；可以直接在提醒小窗里处理审批，运行途中还能“立即补充”新要求。
- **浏览器接管**：内置浏览器的页面在切换会话后可以保留，你随时可以自己接手操作。
- **定时任务**：支持带时区的 cron 计划和“立即运行”；插件提议的定时任务要经你在定时任务面板确认才会启用。
- **平滑的回答**：Chat、Work、Code 的流式回答均匀吐字；遇到限流或网关波动会自动退避重试。
- **外部聊天渠道**：可以接入飞书、NapCat / OneBot 和官方 QQ 机器人，配置与权限范围见[用户指南](./docs/user-guide/index.md)。
- **深色主题**：中性灰黑分层，翡翠绿只用在发送、确认、开关等操作上。

</details>

## <img src="./readme-assets/icons/puzzle.svg" width="20" height="20" alt=""> 插件生态

插件在独立进程里运行，支持本地导入、启用前确认能力与信任、逐项撤权、模型限频和隔离的插件窗口。0.x 旧插件不再兼容。

- [插件 SDK 说明](./plugin-sdk/README.md)：安装方式、最小插件结构、权限模型和本地测试宿主。
- [插件开发指南](./docs/plugins/plugin-dev-guide.md)：清单字段、接口说明和完整示例。
- [插件作者须知](./docs/plugins/plugin-authoring.md)：隔离边界、权限分级和上架要求。

[plugin-sdk/examples](./plugin-sdk/examples/) 里有天气查询和每日提醒两个示例插件。

## <img src="./readme-assets/icons/newspaper.svg" width="20" height="20" alt=""> 最近更新

每个版本的变更见 [CHANGELOG.md](./CHANGELOG.md) 和 [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases)，这里不重复。

**已知限制**
- 暂不支持无人值守审批：插件定时任务如果会用到命令行、写文件或控制键鼠，在确认时会被直接拒绝；之前已确认的这类任务，到点会跳过并暂停周期计划。
- 外部聊天渠道的桌面配置界面还没有提供。
- 新的严格命令沙箱尚未在正式版中启用：Chat、Work、Code 里的命令仍按原有方式经审批后运行，插件定时任务暂时不能运行命令。

## <img src="./readme-assets/icons/terminal.svg" width="20" height="20" alt=""> 参与开发

从源码运行需要 **Windows**、**Node.js 24+** 和 **pnpm 12.10.1**。

```powershell
pnpm install
pnpm exec install-electron
pnpm run dev
```

打包安装程序用 `pnpm run package:win`，运行测试用 `pnpm test`。更多环境准备和提交规范见[开发说明](./docs/contributing/development.md)与[协作流程](./docs/contributing/development-workflow.md)；全部文档的索引在[文档目录](./docs/README.md)。

## <img src="./readme-assets/icons/mail.svg" width="20" height="20" alt=""> 反馈与联系

- 使用问题与功能建议：[GitHub Issues](https://github.com/Firefly-0423/Firefly-Agent/issues)。
- Skills 投稿与维护：[firefly-skills](https://github.com/Firefly-0423/firefly-skills)。
- 插件目录与投稿：[firefly-plugins](https://github.com/Firefly-0423/firefly-plugins)。

提交反馈前，请先去掉个人密钥、对话原文和本机路径。

## <img src="./readme-assets/icons/scale.svg" width="20" height="20" alt=""> 关于项目与许可证

- 本项目是**非官方、非商业的同人作品**，与 HoYoverse / 米哈游没有任何官方关联。流萤及《崩坏：星穹铁道》的角色形象与知识产权归 HoYoverse / 米哈游及相应权利人所有；含角色形象或模型的衍生内容禁止商业使用。
- 源码采用 [MIT 许可证](./LICENSE) 开源。
- 第三方依赖、内置 Skills 和历史组件声明见 [THIRD_PARTY_NOTICES.md](./legal/THIRD_PARTY_NOTICES.md)；Live2D 模型的授权与来源见 [MODEL_LICENSE.md](./legal/MODEL_LICENSE.md)。
- 使用前请阅读[免责声明](./legal/disclaimer.zh-CN.md)。

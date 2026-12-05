<div align="center">
  <img src="./assets/firefly.png" alt="Firefly-Agent" width="160">

  <p><strong>Firefly-Agent</strong></p>

  <p>有个人住在你的桌面上，陪你说话，也帮你把事做完。</p>

  <p>
    <a href="https://github.com/Firefly-0423/Firefly-Agent"><img src="https://img.shields.io/badge/GitHub-Firefly--Agent-24292f?style=flat&logo=github&logoColor=white" alt="GitHub 仓库" height="20"></a>
    <a href="https://gitcode.com/hotaru_wu/Firefly-Agent"><img src="https://img.shields.io/badge/GitCode-Firefly--Agent-d94336?style=flat&logo=gitcode&logoColor=white" alt="GitCode 仓库" height="20"></a>
  </p>

  <p>
    <b>简体中文</b> | <a href="./README.en.md">English</a>
  </p>
</div>

---

> [!TIP]
> 想象一下：你打开电脑，桌面一角，流萤已经坐在那里了。
>
> 你可以什么正事都不谈，聊聊今天过得怎么样；你说过的偏好，她会记在你自己的电脑里。等你真有事要办，整理文档、改一段代码、查点资料，她就切到工作的样子，认真帮你做。动手之前她会先问你，你随时可以叫停。

这是一个非官方的同人项目。我们想做的，是一个你愿意留在桌面上的、可以信任的伙伴。

## <img src="./readme-assets/icons/layout-grid.svg" width="20" height="20" alt=""> 速览

- <img src="./readme-assets/icons/messages-square.svg" width="16" height="16" alt=""> **三种模式**：Chat 陪你聊天，Work 处理文档和日常任务，Code 看代码、改代码、跑命令。
- <img src="./readme-assets/icons/building.svg" width="16" height="16" alt=""> **像一个小团队**：遇到复杂任务，流萤把合适的部分分给 12 位伙伴并行处理，等大家回来再统一核对。
- <img src="./readme-assets/icons/star.svg" width="16" height="16" alt=""> **住在桌面上**：Live2D 形象常驻桌面，会随着工作进度换表情，也能按你设的节奏主动搭话。
- <img src="./readme-assets/icons/brain.svg" width="16" height="16" alt=""> **记在你自己的电脑里**：聊天记录和长期记忆都留在本地，可以查看、编辑，也可以让她忘掉。
- <img src="./readme-assets/icons/scale.svg" width="16" height="16" alt=""> **先问，再动手**：文件访问分“只读 / 请求审批 / 完全访问”三档，高风险操作先弹出审批。
- <img src="./readme-assets/icons/compass.svg" width="16" height="16" alt=""> **能上网**：内置浏览器既能你自己用，也能授权流萤代为操作。
- <img src="./readme-assets/icons/plug.svg" width="16" height="16" alt=""> **可以被扩展**：可接入多个兼容的模型服务，支持本地插件、Skills、MCP 工具和定时任务。

## <img src="./readme-assets/icons/rocket.svg" width="20" height="20" alt=""> 快速开始

1. 到 [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases/latest) 下载最新安装程序（Windows 10 / 11，64 位）。
2. 安装并打开，进入设置页，添加至少一个模型档案，填入你自己的模型服务地址和密钥。
3. 回到聊天页，和她打个招呼。

源码在 GitHub 与 GitCode 同步，在中国大陆建议从 GitCode 克隆。从源码运行需要 Windows、Node.js 24+ 和 pnpm 12.10.1：

```powershell
git clone https://gitcode.com/hotaru_wu/Firefly-Agent.git
cd Firefly-Agent
pnpm install
pnpm exec install-electron
pnpm run dev
```

更多用法见[用户指南](./docs/user-guide/index.md)；使用前请先读[免责声明](./legal/disclaimer.zh-CN.md)。

## <img src="./readme-assets/icons/messages-square.svg" width="20" height="20" alt=""> 三种模式

**Chat**：想放松的时候，就聊聊天。她只回你想要的那几句，不抢话。

**Work**：整理文档、处理日常任务。事情一多，她会分给伙伴一起做，回来再统一核对。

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

## <img src="./readme-assets/icons/puzzle.svg" width="20" height="20" alt=""> 插件生态

插件在独立进程里运行，启用前确认能力与信任，可逐项撤权。

- [插件 SDK 说明](./plugin-sdk/README.md)：安装方式、最小插件结构、权限模型和本地测试宿主。
- [插件开发指南](./docs/plugins/plugin-dev-guide.md)：清单字段、接口说明和完整示例。
- [插件作者须知](./docs/plugins/plugin-authoring.md)：隔离边界、权限分级和上架要求。

[plugin-sdk/examples](./plugin-sdk/examples/) 里有天气查询和每日提醒两个示例插件。

## <img src="./readme-assets/icons/mail.svg" width="20" height="20" alt=""> 反馈与联系

- 使用问题与功能建议：[GitHub Issues](https://github.com/Firefly-0423/Firefly-Agent/issues)。提交前请先去掉个人密钥、对话原文和本机路径。
- Skills 投稿与维护：[firefly-skills](https://github.com/Firefly-0423/firefly-skills)。
- 插件目录与投稿：[firefly-plugins](https://github.com/Firefly-0423/firefly-plugins)。
- 邮件联系：<hotarufirefly0217@gmail.com>。

## <img src="./readme-assets/icons/compass.svg" width="20" height="20" alt=""> 关于项目

本项目是**非官方、非商业的同人作品**，与 HoYoverse / 米哈游没有任何官方关联。流萤及《崩坏：星穹铁道》的角色形象与知识产权归 HoYoverse / 米哈游及相应权利人所有；含角色形象或模型的衍生内容禁止商业使用。

- 从源码运行与参与开发：见[开发说明](./docs/contributing/development.md)与[协作流程](./docs/contributing/development-workflow.md)；全部文档见[文档目录](./docs/README.md)。
- 每个版本的变更见 [CHANGELOG.md](./CHANGELOG.md)。

## <img src="./readme-assets/icons/scale.svg" width="20" height="20" alt=""> 许可证

- 源码采用 [MIT 许可证](./LICENSE) 开源。
- 第三方依赖、内置 Skills 和历史组件声明见 [THIRD_PARTY_NOTICES.md](./legal/THIRD_PARTY_NOTICES.md)；Live2D 模型的授权与来源见 [MODEL_LICENSE.md](./legal/MODEL_LICENSE.md)。
- 使用前请阅读[免责声明](./legal/disclaimer.zh-CN.md)。

## <img src="./readme-assets/icons/star.svg" width="20" height="20" alt=""> 支持项目

如果这个项目合你心意，不妨点个 Star 支持一下。

<a href="https://star-history.com/#Firefly-0423/Firefly-Agent&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Firefly-0423/Firefly-Agent&type=Date&theme=dark" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Firefly-0423/Firefly-Agent&type=Date" width="720" />
  </picture>
</a>

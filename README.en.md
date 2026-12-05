<div align="center">
  <img src="./assets/firefly.png" alt="Firefly-Agent" width="160">

  <p><strong>Firefly-Agent</strong></p>

  <p>Someone lives on your desktop. She keeps you company, and she helps you finish the work.</p>

  <p>
    <a href="https://github.com/Firefly-0423/Firefly-Agent"><img src="https://img.shields.io/badge/GitHub-Firefly--Agent-24292f?style=flat&logo=github&logoColor=white" alt="GitHub repository" height="20"></a>
    <a href="https://gitcode.com/hotaru_wu/Firefly-Agent"><img src="https://img.shields.io/badge/GitCode-Firefly--Agent-d94336?style=flat&logo=gitcode&logoColor=white" alt="GitCode repository" height="20"></a>
  </p>

  <p>
    <a href="./README.md">简体中文</a> | <b>English</b>
  </p>
</div>

---

> [!TIP]
> Picture this: you open your PC, and in the corner of the screen Firefly is already sitting there.
>
> You can skip the work entirely and just talk about your day. What you tell her about your habits stays on your own machine. When there is real work, a document to tidy, a bug to fix, something to look up, she switches into work mode and gets on with it. Before she acts, she asks, and you can stop her at any point.

This is an unofficial fan project. What we want to build is a companion you would actually keep on your desktop, and one you can trust.

## <img src="./readme-assets/icons/layout-grid.svg" width="20" height="20" alt=""> Overview

- <img src="./readme-assets/icons/messages-square.svg" width="16" height="16" alt=""> **Three modes**: Chat keeps you company, Work handles documents and everyday tasks, Code reads code, edits it and runs commands.
- <img src="./readme-assets/icons/building.svg" width="16" height="16" alt=""> **Like a small team**: on a complex task, Firefly hands parts of it to 12 partners working in parallel, then reviews everything when they return.
- <img src="./readme-assets/icons/star.svg" width="16" height="16" alt=""> **Lives on your desktop**: a Live2D figure stays on your desktop, changes expression as work progresses, and can check in on a rhythm you set.
- <img src="./readme-assets/icons/brain.svg" width="16" height="16" alt=""> **Kept on your own machine**: conversations and long-term memory stay local, and you can review it, edit it, or ask her to forget.
- <img src="./readme-assets/icons/scale.svg" width="16" height="16" alt=""> **Ask first, then act**: file access has three levels (read-only, ask for approval, full access), and risky actions go through an approval prompt first.
- <img src="./readme-assets/icons/compass.svg" width="16" height="16" alt=""> **Online**: a built-in browser that you can use yourself or authorize Firefly to operate.
- <img src="./readme-assets/icons/plug.svg" width="16" height="16" alt=""> **Extensible**: connect several compatible model services, plus local plugins, Skills, MCP tools and scheduled tasks.

## <img src="./readme-assets/icons/rocket.svg" width="20" height="20" alt=""> Quick start

1. Download the latest installer from [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases/latest) (Windows 10 or 11, 64-bit).
2. Install and open it, go to Settings, and add at least one model profile with your own model endpoint and key.
3. Go back to the chat page and say hello.

Running from source needs Windows, Node.js 24+ and pnpm 12.10.1:

```powershell
pnpm install
pnpm exec install-electron
pnpm run dev
```

The development build keeps its data in the repository's `output/development-profile` and never touches the production data folder. Building, testing and packaging: see the [development guide](./docs/contributing/development.md) (in Chinese).

For more, see the [user guide](./docs/user-guide/index.md) (in Chinese). Please read the [disclaimer](./legal/disclaimer.en.md) before use.

## <img src="./readme-assets/icons/messages-square.svg" width="20" height="20" alt=""> Three modes

**Chat**: when you want to unwind, just talk. She gives you the few lines you wanted and does not talk over you.

**Work**: documents and everyday tasks. When there is a lot to do, she splits it among her partners and checks what comes back.

**Code**: reads code, edits it and runs commands, with which lines changed and which command failed laid out in the open.

<table>
  <tr>
    <td width="50%"><img src="./readme-assets/screenshots/chat.webp" alt="Chat mode: Firefly replies in the chat window, her Live2D figure sitting in the corner"></td>
    <td width="50%"><img src="./readme-assets/screenshots/work.webp" alt="Work mode: Firefly hands two jobs to two partners, checks their results and reports back"></td>
  </tr>
  <tr>
    <td align="center"><b>Chat</b>: chat window plus a desktop figure</td>
    <td align="center"><b>Work</b>: split among partners, checked, then summarized</td>
  </tr>
  <tr>
    <td width="50%"><img src="./readme-assets/screenshots/code.webp" alt="Code mode: Firefly edits code and adds a test, with changes and run results listed on the right"></td>
    <td width="50%"><img src="./readme-assets/screenshots/memory-graph.png" alt="The memory graph in Settings: you at the center, linked to the preferences she remembers"></td>
  </tr>
  <tr>
    <td align="center"><b>Code</b>: changes and results at a glance</td>
    <td align="center"><b>Memory</b>: you can see what she remembers</td>
  </tr>
</table>

## <img src="./readme-assets/icons/puzzle.svg" width="20" height="20" alt=""> Plugin ecosystem

Plugins run in separate processes, with a capability and trust prompt before enabling and per-permission revocation.

- [Plugin SDK README](./plugin-sdk/README.md): installation, the minimal plugin layout, the permission model and the local test host.
- [Plugin Development Guide](./docs/plugins/plugin-dev-guide.md): manifest fields, the API reference and complete examples.
- [Plugin Authoring Notes](./docs/plugins/plugin-authoring.md): isolation boundaries, permission tiers and catalog requirements.

Two sample plugins, weather lookup and a daily reminder, live in [plugin-sdk/examples](./plugin-sdk/examples/).

## <img src="./readme-assets/icons/mail.svg" width="20" height="20" alt=""> Feedback and contact

- Bug reports and feature requests: [GitHub Issues](https://github.com/Firefly-0423/Firefly-Agent/issues). Please remove API keys, private chats and local paths first.
- Skills: [firefly-skills](https://github.com/Firefly-0423/firefly-skills).
- Plugin catalog: [firefly-plugins](https://github.com/Firefly-0423/firefly-plugins).
- Email: <hotarufirefly0217@gmail.com>.

## <img src="./readme-assets/icons/compass.svg" width="20" height="20" alt=""> About

This is an **unofficial, non-commercial fan project** with no affiliation to HoYoverse / miHoYo. Firefly and Honkai: Star Rail character art and intellectual property belong to HoYoverse / miHoYo and their respective rights holders. Commercial use of derivatives containing the character, the model or character artwork is prohibited.

- Running from source and contributing: see the [development guide](./docs/contributing/development.md) (in Chinese) and the [development workflow](./docs/contributing/development-workflow.md). The full documentation index is the [docs directory](./docs/README.md).
- Per-release changes are in [CHANGELOG.md](./CHANGELOG.md).

## <img src="./readme-assets/icons/scale.svg" width="20" height="20" alt=""> License

- Source code is licensed under the [MIT License](./LICENSE).
- Third-party dependencies, bundled Skills and historical provenance notices are in [THIRD_PARTY_NOTICES.md](./legal/THIRD_PARTY_NOTICES.md); the Live2D model permission and source are in [MODEL_LICENSE.md](./legal/MODEL_LICENSE.md).
- Please read the [disclaimer](./legal/disclaimer.en.md) before use.

## <img src="./readme-assets/icons/star.svg" width="20" height="20" alt=""> Support

If you like this project, please consider giving it a Star.

<a href="https://star-history.com/#Firefly-0423/Firefly-Agent&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Firefly-0423/Firefly-Agent&type=Date&theme=dark" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Firefly-0423/Firefly-Agent&type=Date" width="720" />
  </picture>
</a>

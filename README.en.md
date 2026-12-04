<p align="center"><a href="./README.md">简体中文</a> · <b>English</b></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./readme-assets/firefly-banner-dark.en.gif">
    <img src="./readme-assets/firefly-banner-light.en.gif" alt="Firefly-Agent: chat with you, and get things done" width="896">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/Firefly-0423/Firefly-Agent"><img src="https://img.shields.io/badge/GitHub-Firefly--Agent-24292f?style=flat&logo=github&logoColor=white" alt="GitHub repository" height="20"></a>
  <a href="https://gitcode.com/hotaru_wu/Firefly-Agent"><img src="https://img.shields.io/badge/GitCode-Firefly--Agent-d94336?style=flat" alt="GitCode repository" height="20"></a>
</p>

<h3 align="center">Someone lives on your desktop. She keeps you company, and she helps you finish the work.</h3>

<p align="center">
  <b><a href="https://github.com/Firefly-0423/Firefly-Agent/releases/latest">Download</a></b>
  &nbsp;·&nbsp;
  <b><a href="./docs/user-guide/index.md">User guide</a></b> (in Chinese)
  &nbsp;·&nbsp;
  <b><a href="https://hotarufirefly.online">Online demo</a></b>
</p>

---

> [!TIP]
> Picture this: you open your PC, and in the corner of the screen Firefly is already sitting there.
>
> You can skip the work entirely and just talk about your day. What you tell her about your habits stays on your own machine, so you never have to repeat it. When there is real work, a document to tidy, a bug to fix, something to look up, she switches into work mode and gets on with it.

Before she acts, she asks. Which file she wants to change, which command she wants to run: it all goes in front of you first, and you can stop her at any point.

This is an unofficial fan project. What we want to build is a companion you would actually keep on your desktop, and one you can trust.

## <img src="./readme-assets/icons/layout-grid.svg" width="20" height="20" alt=""> Overview

- <img src="./readme-assets/icons/messages-square.svg" width="16" height="16" alt=""> **Three modes**: Chat keeps you company, Work handles documents and everyday tasks, Code reads code, edits it and runs commands.
- <img src="./readme-assets/icons/building.svg" width="16" height="16" alt=""> **Like a small team**: on a complex task, Firefly hands parts of it to 12 partners working in parallel, then reviews everything when they return.
- <img src="./readme-assets/icons/star.svg" width="16" height="16" alt=""> **Lives on your desktop**: a Live2D figure stays on your desktop, changes expression as work progresses, and can check in on a rhythm you set.
- <img src="./readme-assets/icons/brain.svg" width="16" height="16" alt=""> **Kept on your own machine**: conversations and long-term memory stay local, and you can review it, edit it, or ask her to forget. Model keys and credentials are encrypted with the system's own protection.
- <img src="./readme-assets/icons/scale.svg" width="16" height="16" alt=""> **Ask first, then act**: file access has three levels (read-only, ask for approval, full access). Risky actions go through an approval prompt first, and you can cancel a run at any time.
- <img src="./readme-assets/icons/compass.svg" width="16" height="16" alt=""> **Online**: a built-in browser that you can use yourself or authorize Firefly to operate.
- <img src="./readme-assets/icons/plug.svg" width="16" height="16" alt=""> **Extensible**: connect several compatible model services and switch between them, plus local plugins, Skills, MCP tools and scheduled tasks.

## <img src="./readme-assets/icons/rocket.svg" width="20" height="20" alt=""> Quick start

1. Download the latest installer from [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases/latest). You need Windows 10 or 11 (64-bit).
2. Install and open it, go to Settings, and add at least one model profile with your own model endpoint and key.
3. Go back to the chat page and say hello.

No model service is bundled; you bring your own.

The installer also does not include the local embedding model (bge-m3, about 570 MB) or the reranker (bge-reranker-base), and the app cannot download them yet. For local knowledge and memory retrieval, download [Xenova/bge-m3](https://huggingface.co/Xenova/bge-m3) from Hugging Face (`config.json`, `tokenizer.json`, `onnx/model_quantized.onnx` and the other files) into `modelsXenovage-m3` under the install folder; the optional reranker [Xenova/bge-reranker-base](https://huggingface.co/Xenova/bge-reranker-base) goes into `modelsge-reranker-base`. Then select the model again in Settings. Back up that folder before uninstalling.

Conversations, settings and logs live in a separate `%APPDATA%\Firefly-1.2.0` folder. Firefly never reads, changes or migrates data from 1.1.x, and the old folder is left untouched. Patch releases in the 1.2.x line keep using the same folder.

Please read the [disclaimer](./legal/disclaimer.en.md) before use. Notes on external chat channels (Feishu, NapCat / OneBot, the official QQ bot) are in the [user guide](./docs/user-guide/index.md) (in Chinese).

## <img src="./readme-assets/icons/messages-square.svg" width="20" height="20" alt=""> Three modes

**Chat**: when you want to unwind, just talk. She gives you the few lines you wanted and does not talk over you. Real work goes to Work.

**Work**: documents and everyday tasks. When there is a lot to do, she splits it among her partners, checks what comes back, and gives you just the conclusion.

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

## <img src="./readme-assets/icons/layers.svg" width="20" height="20" alt=""> More capabilities

<details>
<summary>Show more</summary>

- **Tasks survive switching away**: Work and Code runs keep finishing in the background after you switch chats or refresh the page, and the task and final reply are recovered afterwards. You can answer approvals from the reminder toast and add new instructions mid-run with "Send now".
- **Browser takeover**: pages in the built-in browser can be kept after you switch chats, and you can take over and operate them yourself at any time.
- **Scheduled tasks**: time-zone-aware cron schedules and a "Run now" option. Tasks proposed by plugins are enabled only after you confirm them in the scheduled-tasks panel.
- **Smooth answers**: streamed answers appear at an even pace in Chat, Work and Code, and rate-limit or gateway hiccups are retried automatically with backoff.
- **External chat channels**: connect Feishu, NapCat / OneBot and the official QQ bot. Setup and permission scope are in the [user guide](./docs/user-guide/index.md) (in Chinese).
- **Dark theme**: neutral grey-black layers; emerald is used only for actions such as send, confirm and switches.

</details>

## <img src="./readme-assets/icons/puzzle.svg" width="20" height="20" alt=""> Plugin ecosystem

Plugins run in separate processes, with local import, a capability and trust prompt before enabling, per-permission revocation, model rate limits and isolated plugin windows. Legacy 0.x plugins are no longer supported.

- [Plugin SDK README](./plugin-sdk/README.md): installation, the minimal plugin layout, the permission model and the local test host.
- [Plugin Development Guide](./docs/plugins/plugin-dev-guide.md): manifest fields, the API reference and complete examples.
- [Plugin Authoring Notes](./docs/plugins/plugin-authoring.md): isolation boundaries, permission tiers and catalog requirements.

Two sample plugins, weather lookup and a daily reminder, live in [plugin-sdk/examples](./plugin-sdk/examples/).

## <img src="./readme-assets/icons/newspaper.svg" width="20" height="20" alt=""> Recent updates

Per-release changes are in [CHANGELOG.md](./CHANGELOG.md) (bilingual) and on [GitHub Releases](https://github.com/Firefly-0423/Firefly-Agent/releases); they are not repeated here.

**Known limitations**
- There is no unattended approval yet. A plugin schedule that would use the command line, write files, or control the keyboard and mouse is refused at confirmation. Tasks of that kind confirmed earlier are skipped when due and their recurring schedule is paused.
- The desktop setup screen for external chat channels is not available yet.
- The new strict command sandbox is not enabled in releases yet: commands in Chat, Work and Code still run the existing way after approval, and plugin scheduled tasks cannot run commands for now.

## <img src="./readme-assets/icons/terminal.svg" width="20" height="20" alt=""> Contributing

Running from source needs **Windows**, **Node.js 24+** and **pnpm 12.10.1**.

```powershell
pnpm install
pnpm exec install-electron
pnpm run dev
```

Build the installer with `pnpm run package:win` and run the tests with `pnpm test`. For environment setup and commit conventions, see the [development guide](./docs/contributing/development.md) (in Chinese) and the [development workflow](./docs/contributing/development-workflow.md). The full documentation index is the [docs directory](./docs/README.md).

## <img src="./readme-assets/icons/mail.svg" width="20" height="20" alt=""> Feedback and links

- Bug reports and feature requests: [GitHub Issues](https://github.com/Firefly-0423/Firefly-Agent/issues).
- Skills: [firefly-skills](https://github.com/Firefly-0423/firefly-skills).
- Plugin catalog: [firefly-plugins](https://github.com/Firefly-0423/firefly-plugins).

Please remove API keys, private chats and local paths before sharing logs or opening an issue.

## <img src="./readme-assets/icons/scale.svg" width="20" height="20" alt=""> About and license

- This is an **unofficial, non-commercial fan project** with no affiliation to HoYoverse / miHoYo. Firefly and Honkai: Star Rail character art and intellectual property belong to HoYoverse / miHoYo and their respective rights holders. Commercial use of derivatives containing the character, the model or character artwork is prohibited.
- Source code is licensed under the [MIT License](./LICENSE).
- Third-party dependencies, bundled Skills and historical provenance notices are in [THIRD_PARTY_NOTICES.md](./legal/THIRD_PARTY_NOTICES.md); the Live2D model permission and source are in [MODEL_LICENSE.md](./legal/MODEL_LICENSE.md).
- Please read the [disclaimer](./legal/disclaimer.en.md) before use.

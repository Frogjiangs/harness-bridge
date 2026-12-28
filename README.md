<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" alt="" width="56">
</picture>

# Harness Bridge

**English** · [简体中文](README.zh-CN.md) · [Website](https://frogjiangs.github.io/harness-bridge/) · [Changelog](CHANGELOG.md)

Ask for something in Cursor, Codex, Claude Code or another coding tool, and have [DeepSeek Harness Desktop](https://www.deepseek.com/en/harness/) (DSH) do it. DSH works in its own conversation, where you can watch, and the answer goes back to the tool that asked.

For example, tell Cursor: “Use dsh-bridge to have DSH find out why the login test fails. Don’t change any files.” The task shows up in DSH:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dsh040-0604-tasks-en-dark.png">
  <img src="docs/assets/dsh040-0604-tasks-en.png" alt="The Bridge panel in DSH. One task from cursor is running, with a Cancel button. One from codex is done." width="720">
</picture>

It helps most when your main tool is low on quota, when you want a second model to check something, or when a job can run on its own for a while. The heavy work is paid for by the subscription you added to DSH.

## What you need

| | |
| --- | --- |
| DSH Desktop | `0.3.0-rc.2` or `0.4.0-rc.1`, on Windows or Linux |
| [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) | Another free DSH plugin, 0.6.13 or later. DSH uses your subscription through it |
| A paid subscription | OpenCode Go, Ollama Cloud, Qwen Token Plan or another one [Smart Flash supports](https://github.com/Frogjiangs/dsh-smart-flash#readme). Claude, ChatGPT and Cursor plans can’t run DSH tasks |
| A coding tool | On the same computer as DSH. [Look yours up](https://frogjiangs.github.io/harness-bridge/#tools) |

You don’t need to install Node.

## Install

1. **Install the plugin.** Download `personal-harness-bridge-0.6.6.tgz` from the [release page](https://github.com/Frogjiangs/harness-bridge/releases/latest). In DSH, choose “Plugins”, “Add plugin”, “Install third-party plugin”, pick the file and turn the plugin on. Smart Flash installs the same way. Then [add your subscription to it](https://github.com/Frogjiangs/dsh-smart-flash/blob/main/docs/INSTALL.md).
2. **Let your tool in.** In DSH, start a new conversation for your project and keep it for these tasks. Choose the model “Flash 1214 · 智能订阅” (smart subscription). Set the permission to “Read Only”, or to “Workspace Write” if DSH may edit files. Bridge refuses to work with full access. Click “Bridge” in the input bar, pick your tool, choose “Can send”, then click “Save for this chat”.
3. **Write the settings.** Click “Write config”, check which file changes and what is added, then click “Confirm write”. The old file is backed up first. You can undo it in the panel until DSH restarts, unless you have changed the file since. No button for your tool? Run the command DSH shows and add what it prints. On Windows, use PowerShell.
4. **Restart your tool and try it:** “Use dsh-bridge to have DSH summarise the README. Don’t change any files.”

T3 Code connects with a six-digit code the first time. Have it call `bridge_pair`, type the code into the Bridge panel in DSH, then have it call `bridge_connection` to check. [Steps](docs/LIVE-BRIDGE.md#manual-pairing). For Claude Code, the command from the panel prints a `claude mcp add` line. Run that in your project folder. It covers that project only. For all projects, change `--scope local` to `--scope user`.

## After you send a task

| You want to | Do this |
| --- | --- |
| See how it’s going | Open the DSH conversation. The Bridge panel lists unfinished and recent tasks too |
| Stop it | Click “Cancel” next to the task, or ask the tool that sent it to cancel |
| Take over | Type in that DSH conversation. From then on, its answers stay in DSH |
| Get an answer that never came | Don’t send it again. Ask your tool to find the task with `bridge_list` and wait for it with `bridge_wait` |
| Clear a task marked for review | Bridge can’t tell how the task ended, for example because DSH closed halfway. Open the conversation from the panel, make sure it has stopped, then resume. The task does not run again |
| Shut a tool out | Click “Revoke” next to its name. For T3 Code, use “Revoke remembered device”. Deleting its settings is not enough |
| Stop everything | Click “Disable bridge”. It closes Bridge for this conversation and revokes the other tools saved on this computer. It lists them before you confirm |

If your tool can’t find `bridge_health`, or the panel never shows it connected, quit the tool completely and open it again. If that doesn’t help, [check its settings file](docs/LIVE-BRIDGE.md#the-client-cannot-find-bridge).

## What it costs

Before each task, Harness Bridge checks that it will run on your subscription and leave your pay-as-you-go DeepSeek balance alone. If it can’t confirm that, it doesn’t send.

It can’t see your provider’s own overage settings. With OpenCode Go, turn off [Use balance](https://opencode.ai/docs/go/) if you never want to pay more than the plan. On Go Teams it starts switched on.

## Where your data goes

Your tool and DSH talk on this computer only, and no network port is opened. The task goes to the model provider you use in DSH, and the answer goes back to the tool that asked. Until you let a tool in, it can’t send anything.

## What doesn’t work yet

- We haven’t tested it on a Mac, or with any DSH newer than `0.4.0-rc.1`.
- The list has 55 tools. We tested the official Linux versions of 29, with a test program standing in for DSH. 22 sent a task themselves, a test program sent it for 5, and for 2 we only checked that they connect or see the tools. 16 of the 29 were tested again for 0.6.6. For all the others, we only checked the settings.
- Only [T3 Code](docs/LIVE-BRIDGE.md#remember-this-device-and-run-workers) can send several tasks at a time. DSH has to remember this computer first, and the default limit is 4. Other tools send one at a time.
- The model names in DSH’s menu are in Chinese only.

[Every test and its result](docs/VERIFICATION.md)

## When something goes wrong

Open a terminal in your project folder and run:

```sh
node "$HOME/.dsh/connector/current/doctor.mjs" --report
```

If you have no Node, or your DSH data folder is not `~/.dsh`, [adjust the command](docs/DEPLOY.md#find-node-and-the-connector). It prints a report without keys or chat text. Read it yourself before you post it in [Issues](https://github.com/Frogjiangs/harness-bridge/issues).

To see the settings for one tool without changing any file, run this in the same connector folder: `node dsh-bridge.mjs init --client hermes --remembered`. Put your tool in place of `hermes`.

## More

[Upgrade or uninstall](docs/DEPLOY.md) · [Notes for each tool](docs/MULTI-HARNESS-GUIDE.md) · [Tasks and troubleshooting](docs/LIVE-BRIDGE.md) · [Save or revoke access](docs/PROFILE-REMEMBER-GUIDE.md) · [How it works inside](docs/ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Licence

Free for noncommercial use. You may use, change and share it, but not sell it or build it into something paid. AI crawlers, Claude’s included, may not collect the code, documentation or website. This is the MIT licence with those two limits added: [full text](LICENSE). Versions up to 0.6.4 were released under MIT.

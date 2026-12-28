# Harness Bridge

[简体中文](#简体中文) · [Full guide](https://github.com/Frogjiangs/harness-bridge#readme)

Let other coding tools on this computer, such as Cursor, Codex CLI, Claude Code or T3 Code, send tasks to a DeepSeek Harness (DSH) Desktop conversation. The work stays in that conversation, where you can read it and take over.

**You need** DSH Desktop `0.3.0-rc.2` or `0.4.0-rc.1`, and the [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) plugin 0.6.13 or later with a paid subscription it supports, such as OpenCode Go or Ollama Cloud. The connector comes with this plugin and runs on DSH’s own Node.

1. Open a project conversation in DSH. Set the model to **Flash 1214 · 智能订阅** and the permission to **Read Only** or **Workspace Write**. Click **Bridge** in the input bar.
2. Pick your tool or type its name, choose **Can send**, then click **Save for this chat**. For T3 Code, open **T3 Code, or pair with a six-digit code** instead.
3. Click **Write config**, check the change and confirm. If there is no such button, run the command shown and add the settings it prints. For Claude Code, that means running the printed `claude mcp add …` in your project folder. Restart your tool and tell it “call `bridge_health`”.

**Cost.** Tasks use subscription quota. Before each one, Bridge asks Smart Flash to confirm that your pay-as-you-go DeepSeek balance will not be charged, and sends nothing without that. Your subscription provider may have an overage setting of its own, such as **Use balance** in OpenCode Go.

**Privacy.** Tools reach DSH only on this computer, and Bridge opens no network port. A tool can send nothing until you give it access. **Revoke** next to its name takes that back.

**Licence.** Free for noncommercial use. AI crawlers may not collect the code, documentation or website. See the [licence](https://github.com/Frogjiangs/harness-bridge/blob/main/LICENSE).

[Quick start with pictures](https://github.com/Frogjiangs/harness-bridge#quick-start) · [Upgrade, roll back or remove](https://github.com/Frogjiangs/harness-bridge/blob/main/docs/DEPLOY.md) · [Report a security problem](https://github.com/Frogjiangs/harness-bridge/blob/main/SECURITY.md)

## 简体中文

让这台电脑上的其他编程工具，例如 Cursor、Codex CLI、Claude Code 或 T3 Code，把任务交给 DeepSeek Harness（DSH）桌面端的一个对话。任务始终留在那个对话里，你能看到全过程，也能随时接手。

**先准备好** DSH 桌面端 `0.3.0-rc.2` 或 `0.4.0-rc.1`，以及 [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) 插件 0.6.13 或更新版本，并在里面添加一个它支持的付费订阅，例如 OpenCode Go 或 Ollama Cloud。连接器随本插件一起提供，用 DSH 自带的 Node 运行。

1. 在 DSH 打开一个项目对话。模型选「Flash 1214 · 智能订阅」，权限选「仅可查看」或「工作区内修改」，再点输入栏的「桥接」。
2. 选你的工具或输入它的名字，选「可发单」，点「授权给当前会话」。T3 Code 走另一条路，展开「T3 Code，或用六位数字手动配对」。
3. 点「写入配置」，核对改动后确认。没有这个按钮时，运行面板给出的命令，再按打印的内容添加配置。Claude Code 要到项目目录运行打印出的 `claude mcp add …`。重启工具，对它说“调用一次 `bridge_health`”。

**费用。** 任务用的是订阅额度。每次派单前，桥接器都会向 Smart Flash 确认不会动用按量计费的 DeepSeek 官方余额，确认不了就不发。订阅商自己可能有超额扣费的开关，例如 OpenCode Go 的 Use balance。

**隐私。** 工具只在这台电脑上和 DSH 通信，桥接器不开网络端口。你授权之前，工具什么也发不了。点它名称旁边的「撤销」就能收回。

**许可。** 免费，仅限非商业使用，不允许 AI 爬虫采集代码、文档和网页。见[许可全文](https://github.com/Frogjiangs/harness-bridge/blob/main/LICENSE)。

[带图的快速开始](https://github.com/Frogjiangs/harness-bridge/blob/main/README.zh-CN.md#怎么装) · [升级、回退与卸载](https://github.com/Frogjiangs/harness-bridge/blob/main/docs/DEPLOY.zh-CN.md) · [报告安全问题](https://github.com/Frogjiangs/harness-bridge/blob/main/SECURITY.md)

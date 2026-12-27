<div align="center">

<a href="docs/assets/logo-dark.svg#gh-dark-mode-only"><img src="docs/assets/logo-dark.svg#gh-dark-mode-only" alt="" width="68"></a>
<a href="docs/assets/logo-light.svg#gh-light-mode-only"><img src="docs/assets/logo-light.svg#gh-light-mode-only" alt="" width="68"></a>

<h1>Harness Bridge</h1>

**Run coding tasks in parallel from T3 — let DeepSeek Harness Desktop review a patch in one session while writing tests in another.**<br>
Bridge connects locally without opening a TCP port, and Smart Flash 0.6.13+ routes T3 tasks exclusively through your subscriptions.

[![Release v0.4.102](https://img.shields.io/badge/Release-v0.4.102-2563EB?style=flat-square)](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102)
[![DSH 0.3 & 0.4](https://img.shields.io/badge/DSH-0.3%20%26%200.4-435571?style=flat-square)](#quick-start)
[![MIT License](https://img.shields.io/badge/MIT-License-0F766E?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Quick Start](#quick-start) · [Live Site](https://frogjiangs.github.io/harness-bridge/) · [Changelog](CHANGELOG.md)

</div>

<a href="docs/assets/hero-overview-dark.png#gh-dark-mode-only"><img src="docs/assets/hero-overview-dark.png#gh-dark-mode-only" alt="The Bridge panel shows remaining quota by account, completed tasks and a limit of four parallel work sessions." width="100%"></a>
<a href="docs/assets/hero-overview-light.png#gh-light-mode-only"><img src="docs/assets/hero-overview-light.png#gh-light-mode-only" alt="The Bridge panel shows remaining quota by account, completed tasks and a limit of four parallel work sessions." width="100%"></a>

<p align="center"><em>The Bridge panel in DeepSeek Harness Desktop (DSH) shows tasks and subscription quota. Figures are illustrative.</em></p>

## Why Harness Bridge

- ⚡ **Work in parallel.** Remember this device and grant send permission to run up to four work sessions by default. Available subscription slots can lower that limit.

- 🎛️ **Set a limit.** Choose how many sessions can run at once or let Bridge follow your subscription capacity.

- 🔎 **Find interrupted tasks.** Use the original request ID to check the outcome before sending anything again.

- ✋ **Take over mid-task.** Send a message in a work session to take it back from T3. Later replies stay in DSH.

## Quick Start

**Windows · macOS · Linux**<br>
Use DSH `0.3.0-rc.2` or later in the 0.3 series, or `0.4.0-rc.1` or later in the 0.4 series.

### 1. Install the plugin

Install and enable [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) `v0.6.13+` and add a subscription account. T3 tasks and their subagents use only subscription quota, even if Official Balance is enabled.

Download both files from the [v0.4.102 release](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102) and verify them against `SHA256SUMS.txt`.

| File | What to do |
| --- | --- |
| `personal-harness-bridge-0.4.102.tgz` | In DSH, choose **Plugins → Add plugin → Install third-party plugin**. Select the file and enable the plugin. |
| `connector-v0.4.102.zip` | Extract the `connector/` folder to a permanent location outside `DSH_HOME`. |

Fully quit DSH, including the tray app, then reopen it. Look for Bridge in the DSH composer.

### 2. Configure T3 MCP

Add this entry to your project’s MCP settings. Replace both placeholders with absolute paths, save and reopen your T3 conversation.

- `<DSH_NODE_24>` points to [DSH’s bundled Node 24 executable](docs/LIVE-BRIDGE.md#local-commands-and-troubleshooting).
- `<CONNECTOR_DIR>` is the folder containing `dsh-bridge.mjs`.

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs"]
    }
  }
}
```

If you use a custom `DSH_HOME`, [set it in the connector’s environment](docs/LIVE-BRIDGE.md#t3-mcp-configuration-examples) too.

### 3. Enter the 6-digit pairing code

1. In a fresh DSH conversation, choose **Flash 1214 · Smart Subscription** and **Read-only** or **Workspace write**.
2. Open **Bridge**, enter an alias, click **Enable bridge** and copy the full connection name.
3. Ask T3 to call `bridge_pair({ alias: "<full connection name>" })`. Enter T3’s code in DSH within 10 minutes.
4. Pairing is read-only by default. To send work, select **Allow T3 to send and cancel tasks**. Click **Confirm pairing**.

**Check the connection.** Send this to T3. The check uses no DSH subscription quota.

> Use `dsh-bridge` to call `bridge_connection` and `bridge_health`. Tell me whether I can send tasks. Don’t submit one yet.

With sending enabled, look for **Connected to T3 · Can send jobs** in the Bridge panel.

**Try your first task.** This uses subscription quota.

> Use `dsh-bridge` to read this project’s README and list the steps to run it locally. Leave the files unchanged.

### Optional · Reconnect automatically and run tasks in parallel

After your first task finishes in the paired session, open **Manage connection → Remember this device**.
For parallel work, select **Can send**, confirm, and turn on **Allow T3 to run parallel tasks**.

Replace the manual configuration with **one** of these options and reopen the T3 conversation.

**Reconnect from any workspace**

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered"]
    }
  }
}
```

**Reconnect only from one project and its subfolders** · Use an absolute path for `<PROJECT_DIR>`.

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered", "--workspace", "<PROJECT_DIR>"]
    }
  }
}
```

New sessions use the current project folder unless you allow T3 to choose other folders. Try asking T3 to run two independent tasks.

> Use `dsh-bridge` to run two tasks in separate work sessions. Review the current diff in one and suggest tests for the changed code in the other. Leave the files unchanged.

## Check interrupted tasks and revoke access

<a href="docs/assets/safety-gates-dark.png#gh-dark-mode-only"><img src="docs/assets/safety-gates-dark.png#gh-dark-mode-only" alt="Review an interrupted task in its conversation, revoke a remembered device or disable Bridge." width="100%"></a>
<a href="docs/assets/safety-gates-light.png#gh-light-mode-only"><img src="docs/assets/safety-gates-light.png#gh-light-mode-only" alt="Review an interrupted task in its conversation, revoke a remembered device or disable Bridge." width="100%"></a>

- **After a disconnect**, ask T3 to find the original task with `bridge_list` and its `requestId`. Bridge never resends it automatically.
- **Pending review** pauses only the affected session. Open the conversation and confirm the task has stopped before clearing the hold.
- **Manage connection → Disable bridge** stops new connections and asks running tasks and their subagents to stop.

## Explore Further

Other coding assistants that support MCP over stdio can use the same connector. The setup steps above are for T3.

| Resource | What you’ll find |
| --- | --- |
| [User guide](docs/LIVE-BRIDGE.md) | [All 11 MCP tools](docs/LIVE-BRIDGE.md#the-11-mcp-tools), pairing and parallel tasks |
| [Recovery](docs/LIVE-BRIDGE.md#recovering-after-an-interruption) | Interrupted tasks and the [diagnostics view](docs/assets/trace-diagnostics-dark.png) |
| [Architecture](docs/ARCHITECTURE.md) | Permissions, task history and request flow |
| [Deployment](docs/DEPLOY.md) | Installation, upgrades and rollback |
| [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) | Subscription routing and quota management |

## Uninstall

Wait for tasks to finish and resolve any **Pending review** items. Under **Manage connection**, choose **Revoke remembered device** if enabled, then **Disable bridge**.

[Remove the T3 entry, connector and plugin](docs/LIVE-BRIDGE.md#full-revocation-and-uninstall). DSH keeps existing conversations and task history by default.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE) © 2026 Harness Bridge contributors.

<div align="center">

<a href="docs/assets/logo-dark.svg#gh-dark-mode-only"><img src="docs/assets/logo-dark.svg#gh-dark-mode-only" alt="" width="68"></a>
<a href="docs/assets/logo-light.svg#gh-light-mode-only"><img src="docs/assets/logo-light.svg#gh-light-mode-only" alt="" width="68"></a>

<h1>Harness Bridge</h1>

**Send coding tasks from T3 Code to parallel sessions in DeepSeek Harness Desktop (DSH).**<br>
Recover interrupted jobs without replaying them, take over by typing and keep T3 on subscription quota with Smart Flash 0.6.13+.

[![Release v0.4.102](https://img.shields.io/badge/Release-v0.4.102-2563EB?style=flat-square)](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102)
[![DSH 0.3 & 0.4](https://img.shields.io/badge/DSH-0.3%20%26%200.4-435571?style=flat-square)](#quick-start)
[![MIT License](https://img.shields.io/badge/MIT-License-0F766E?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Quick Start](#quick-start) · [Live Site](https://frogjiangs.github.io/harness-bridge/) · [Changelog](CHANGELOG.md)

</div>

<a href="docs/assets/hero-overview-dark.png#gh-dark-mode-only"><img src="docs/assets/hero-overview-dark.png#gh-dark-mode-only" alt="The Bridge panel shows remaining quota by account, completed tasks and a limit of four parallel work sessions." width="100%"></a>
<a href="docs/assets/hero-overview-light.png#gh-light-mode-only"><img src="docs/assets/hero-overview-light.png#gh-light-mode-only" alt="The Bridge panel shows remaining quota by account, completed tasks and a limit of four parallel work sessions." width="100%"></a>

<p align="center"><em>The Bridge panel in DeepSeek Harness Desktop (DSH) shows tasks and subscription quota. Figures are illustrative.</em></p>

## What Makes Harness Bridge Different

Ask T3 to review a patch in one DSH session and write tests in another.
If Desktop closes halfway through, which task ran? Is it safe to try again?

Harness Bridge is the local control plane between T3’s MCP client and DSH.
It records each handoff before work begins, tracks who controls each session
and lets you inspect the original task after a restart.

### 🧾 Recover a task without running it twice

Before dispatch, Bridge commits the task’s `running` state to a [SQLite ledger](src/store.ts).
It stores a request fingerprint under `(scope, requestId)`. Repeat the same request
and you get the original receipt. Reuse the ID with different instructions and Bridge rejects it.

SQLite uses write-ahead logging (WAL) and `BEGIN IMMEDIATE` to serialize changes.
Registration, dispatch and final status use `synchronous=FULL`.
Progress updates can use `NORMAL` so streaming output doesn’t force a disk sync for every token.

After a crash, the last committed state determines what happens next.

| What Bridge can establish | Receipt | What you can do |
| --- | --- | --- |
| The job was still queued. | `cancelled` · `NOT_SENT` | Nothing reached the model. If you still need the work, submit it with a new ID. |
| Execution may have started, but the outcome was lost. | `uncertain` · **Pending review** | Check the original conversation before doing anything again. Only that session pauses. |

### 🔐 Pair locally without opening a TCP port

T3 launches the connector over MCP stdio. The [encrypted local link](src/local-link.ts)
uses a Windows named pipe or a Unix domain socket in a private directory on macOS and Linux.
There’s no HTTP server listening on `localhost`.

Each connection uses ephemeral **X25519** keys and **HKDF-SHA256** to derive separate
**AES-256-GCM** keys for each direction. You confirm the first pairing with a six-digit code.

On POSIX, Bridge uses a `0700` directory and requests `0600` permissions on the socket.
If the full path exceeds the 103-byte `sun_path` budget, both ends use the same
deterministic rule to choose a shorter path, including for multibyte home directory names.

### 📁 Give a worker one project at a time

New workers inherit the paired session’s folder and permissions.
**Allow T3 to pick folders** is a separate switch. With it on, Bridge resolves symbolic links
and checks the [real directory](src/folders.ts) before creating the session.

Bridge accepts an individual project under `~/.agents/worktrees/`. The parent `worktrees` folder,
your home directory, drive roots, protected system directories and DSH’s own files stay out of bounds.
Custom folders allow at most **Workspace write**.

### ⚡ Run work in parallel and take over by typing

[Background workers](src/workers.ts) open without switching your active DSH conversation.
After you enable parallel work, the default limit is **4**. Pick a preset up to **64**
or let Bridge follow the number of available subscription slots.

- The scheduler reserves one slot for you when capacity permits, with a minimum limit of one worker.
- Each paired session can queue **256** worker jobs, up to **128** per T3 connection.
- Long waits use a separate queue so you can still check status or cancel a job.

Send a message in a worker session to take it over. Bridge reports `OWNER_JOINED`,
stops forwarding later replies to T3 and keeps that session yours.
A stop request follows the [task tree](src/task-tree.ts) to background subagents.

### 🎛️ Keep T3 on subscriptions, even with Official Balance enabled

[Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) **v0.6.13+** reports
`officialBalanceServesT3: false`. That policy covers T3 jobs and their subagents.
If subscriptions run out, Bridge won’t fall back to a paid route.
Your own DSH conversations can still use Official Balance.

| Where | How the policy applies |
| --- | --- |
| MCP | `bridge_route` accepts automatic routing or an enabled subscription route. |
| DSH host | The host checks each request’s lease and blocks dispatch if the subscription service disappears or reloads. |
| Bridge panel | The panel shows subscription capacity and why a route is unavailable. A paid balance adds no T3 slots. |

Capacity and billing checks share a per-session snapshot for up to five seconds.
A change in capacity invalidates it early. With multiple accounts, `endpointIds`
connect the route on a task receipt to the account name in the panel.

## Safety Gates & Instant Revocation

<a href="docs/assets/safety-gates-dark.png#gh-dark-mode-only"><img src="docs/assets/safety-gates-dark.png#gh-dark-mode-only" alt="A job interrupted by a Desktop exit awaits review. Manage connection offers separate controls to revoke a device or disable Bridge." width="100%"></a>
<a href="docs/assets/safety-gates-light.png#gh-light-mode-only"><img src="docs/assets/safety-gates-light.png#gh-light-mode-only" alt="A job interrupted by a Desktop exit awaits review. Manage connection offers separate controls to revoke a device or disable Bridge." width="100%"></a>

1. **Pairing starts read-only.** T3 can check status. Sending, canceling, changing routes and reading answers require permission.
2. **Only you can clear a hold.** Open **Pending review**, inspect the conversation and confirm that the work stopped. This resumes the session without resending the job or marking it successful.
3. **Revoke remembered device** blocks automatic reconnection and requests a stop for work under that grant. Separate manual pairings stay active.
4. **Disable bridge** closes both access paths for the session and requests a stop for running jobs and their subagents. Check the final status before restarting work.

## Stage-by-Stage Observability & Error Diagnostics

**Queued → Execution started → First output → Completed**

<a href="docs/assets/trace-diagnostics-dark.png#gh-dark-mode-only"><img src="docs/assets/trace-diagnostics-dark.png#gh-dark-mode-only" alt="One task completes after 5 ms in the queue. A second hits an upstream rate limit before first output. Diagnostics show the active route and host capabilities." width="100%"></a>
<a href="docs/assets/trace-diagnostics-light.png#gh-light-mode-only"><img src="docs/assets/trace-diagnostics-light.png#gh-light-mode-only" alt="One task completes after 5 ms in the queue. A second hits an upstream rate limit before first output. Diagnostics show the active route and host capabilities." width="100%"></a>

The first task above waited **5 ms** in the queue and produced its first output **163 ms**
after execution started. The second waited only **12 ms** before starting, then hit an upstream
rate limit. The next step is to wait for the route to cool down. Adding workers won’t help.

Open **Details** or ask T3 for `bridge_status({ id, trace: true })`.
The timeline separates queue time, time to first output and remaining generation time.
Missing timestamps appear as unknown. The [error catalog](src/client/trace-model.ts)
pairs **190+ public error codes** with a plain-language cause and a next step.
The panel masks credentials and hides unrecognized error text.

Switch **EN / 中文** in the panel to change the interface immediately.
The diagnostic and device tools accept `--lang en` or `--lang zh`.

For a remembered connection, run this from the connector folder with
[DSH’s bundled Node 24](docs/LIVE-BRIDGE.md#local-commands-and-troubleshooting).
Replace the job ID and choose a new output file.

```sh
"<DSH_NODE_24>" doctor.mjs --export report.json --remembered --status "<JOB_ID>" --lang en
```

The [diagnostic export](src/diagnostics.ts) builds JSON from an allowlist of fields,
including version numbers, relative timings and recognized errors.
It leaves out prompts, answers, pairing codes, local paths and raw provider messages.

## Engineering Footprint & Verification

| Harness Bridge v0.4.102 | Coverage |
| --- | --- |
| [Source](src/) | **48 TypeScript modules** (30,518 lines) and two `.hb-` scoped stylesheets. The core and four pure UI models have no `@deepseek-ai/*` runtime dependencies. |
| Vitest | **337 test files per host** on DSH `0.3.0-rc.2` and `0.4.0-rc.1`. Each run recorded **3,282 passed, 0 failed, 20 skipped**. |
| Desktop integration | **260/260 checks** across 22 suites in real DSH windows with Smart Flash `v0.6.13`, including upgrades, shutdown and restart. |
| [Offline deployment](docs/DEPLOY.md) | `deploy-desktop.mjs` supports Windows, macOS and Linux. It backs up the installation and atomically replaces connector files on upgrade and rollback. |

## Quick Start

### 1. Install the plugin and connector

Enable [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) **v0.6.13+** in DSH and add a subscription account.
Get both files from the [v0.4.102 release](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102) and check them against `SHA256SUMS.txt`.

- **`personal-harness-bridge-0.4.102.tgz`** — In DSH, open **Plugins → Add plugin → Install third-party plugin**, select the file and enable it.
- **`connector-v0.4.102.zip`** — Extract `connector/` to a permanent location outside `DSH_HOME`. Quit DSH completely, including the tray app, then reopen it.

### 2. Add the connector to T3

In your project’s MCP settings, use absolute paths to [DSH’s Node 24 executable](docs/LIVE-BRIDGE.md#local-commands-and-troubleshooting) and the extracted connector folder.
If you use a custom `DSH_HOME`, [set it for the connector too](docs/LIVE-BRIDGE.md#t3-mcp-configuration-examples). Save and reopen the T3 conversation.

```json
{
  "mcpServers": { "dsh-bridge": {
    "command": "<DSH_NODE_24>",
    "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs"]
  } }
}
```

### 3. Pair and send your first task

1. In a fresh DSH conversation, choose **Flash 1214 · Smart Subscription** and **Read-only** or **Workspace write**.
2. Open **Bridge**, enter an alias, click **Enable bridge** and copy the full connection name.
3. Ask T3 to call `bridge_pair({ alias: "<full connection name>" })`. Enter the six-digit code in DSH within 10 minutes.
4. Select **Allow T3 to send and cancel tasks** and click **Confirm pairing**.

Check the connection without using subscription quota.

> Use `dsh-bridge` to call `bridge_connection` and `bridge_health`. Can I send tasks? Don’t submit one yet.

Once connected, try a task that uses subscription quota.

> Use `dsh-bridge` to read this project’s README and explain how to run it locally. Leave the files unchanged.

### 4. Optional · Reconnect and run parallel tasks

After the first task completes, open **Manage connection → Remember this device**.
Select **Can send**, confirm and enable **Allow T3 to run parallel tasks**.
Replace the manual configuration with **one** of the following and reopen the T3 conversation.

**Reconnect from any workspace**

```json
{
  "mcpServers": { "dsh-bridge": {
    "command": "<DSH_NODE_24>",
    "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered"]
  } }
}
```

**Reconnect only from one project and its subfolders** · Use an absolute path for `<PROJECT_DIR>`.

```json
{
  "mcpServers": { "dsh-bridge": {
    "command": "<DSH_NODE_24>",
    "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered", "--workspace", "<PROJECT_DIR>"]
  } }
}
```

> Use `dsh-bridge` to open two work sessions. Review the current diff in one and suggest tests for the changes in the other. Leave the files unchanged.

## Docs, Companion & Uninstall

| Resource | What you’ll find |
| --- | --- |
| [User guide](docs/LIVE-BRIDGE.md) | [All 11 MCP tools](docs/LIVE-BRIDGE.md#the-11-mcp-tools), permissions and parallel work |
| [Recovery](docs/LIVE-BRIDGE.md#recovering-after-an-interruption) | Find a missing receipt with `bridge_list` and the original `requestId` |
| [Architecture](docs/ARCHITECTURE.md) | Request flow, state transitions, session ownership and design decisions |
| [Verification](docs/VERIFICATION.md) | Code footprint, dual-DSH automated suites, real-window checks and scope limits |
| [Deployment](docs/DEPLOY.md) | Offline installation, upgrades and rollback |
| [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) | Companion plugin for subscription accounts, routing and quotas |

**Uninstall** · Finish active tasks and resolve any **Pending review** items.
Under **Manage connection**, revoke the remembered device if enabled, then choose **Disable bridge**.
[Remove the T3 entry, connector and plugin](docs/LIVE-BRIDGE.md#full-revocation-and-uninstall).
Existing conversations and task history remain on disk by default.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE) © 2026 Harness Bridge contributors.

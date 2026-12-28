# Pair a DSH session and run a task

**English** · [简体中文](LIVE-BRIDGE.zh-CN.md) · [Installation](DEPLOY.md) · [Other clients](MULTI-HARNESS-GUIDE.md) · [Overview](../README.md)

**First time here?** The [quick start](../README.md#install) is shorter. It connects a tool from the panel without a code. Use this page to connect with a six-digit code, set up T3 Code, or find out what each call does and how to recover a task.

Start with an idle project conversation in DSH. Work you send joins the context of that conversation, called the **main session**, so keep private matters in another one. The `bridge_*` examples below are MCP tool calls. Your coding tool makes them, usually because you asked it to in its chat. Only the `node` examples belong in a terminal.

<img src="assets/dsh040-0604-input-bar-en.png" alt="DSH conversation input bar with the permission menu on the left, then the Bridge button and the model menu on the right" width="640">

*The input bar in DSH. From left to right: permission (here **Workspace Write**), the **Bridge** button and the model menu. The “订阅” badge means “subscription”.*

## Manual pairing

1. **Add Bridge to your tool.** [Install the plugin](DEPLOY.md#install-the-desktop-plugin), then open **Bridge** and unfold **T3 Code, or pair with a six-digit code → Connect another coding tool (55)**. Tools found on this computer come first. Pick yours, or search by name or alias. If you see **Write config**, click it, check the file and the change, then click **Confirm write**. Otherwise copy the command shown and run it in a terminal. It prints the settings for you to add. For T3 Code, that command is `node dsh-bridge.mjs init --client t3`. Restart your tool afterwards.
2. **Prepare the conversation.** On DSH `0.3.0-rc.2` or `0.4.0-rc.1`, open a regular local project conversation. Select **Flash 1214 · 智能订阅** (“smart subscription”) from Smart Flash as the model. Set the permission to **Read Only** or **Workspace Write**. Bridge rejects full access.
3. **Enable Bridge.** Click **Bridge** in the input bar and unfold **T3 Code, or pair with a six-digit code**. Enter a session alias such as `review`, click **Enable bridge**, then **Copy name**. Paste the full connection name into your tool’s chat and say “connect to this DSH session”. Your tool should make this call.

```text
bridge_pair({"alias":"<FULL_CONNECTION_NAME>"})
```

4. **Enter the code yourself.** Your tool shows six digits. In DSH, type them under **Tool pairing request** within ten minutes. If your tool returns only `pending: true`, have it call `bridge_connection({})` to see the code. Reject requests you did not start.
5. **Choose access, then confirm.** Access is read-only unless you tick **Allow this tool to send and cancel tasks**. Do that before you click **Confirm pairing**. Changing it later means disconnecting and pairing again.

| Panel shows | What the tool can do |
| --- | --- |
| **Read-only** | Check the connection and task status. It gets no answers and no task titles. |
| **Can send** | Can send jobs, read their results, cancel them and change the subscription route. |

This is separate from the DSH permission in step 2, which decides what DSH itself may do to your files. To check the connection, have your tool make these two calls.

```text
bridge_connection({})
bridge_health({})
```

Look for `paired: true`. A read-only connection shows `allowSend: false` or `write: false`. If the session is unavailable, follow `diagnostics.next`. **You can stop here without sending work.**

Temporary access expires after five idle minutes or 30 minutes total. **Keep connected for 12 hours** extends it until the time limit, disconnect, disable or DSH restart. Closing the panel keeps access active.

## Send one task

Each task uses subscription quota. Bridge sends only when Smart Flash reports `officialBalanceServesT3: false`, which means your pay-as-you-go DeepSeek balance is not used. This needs Smart Flash 0.6.13 or later. If the panel says **Smart Flash needs an update**, nothing is sent until you update it. The **official balance** switch in Smart Flash affects only your own DSH conversations. Bridge does not change it.

If the Bridge plugin in DSH is older than your connector, the connector asks it the same question before each task and sends only on a clear answer. Otherwise it tells you to update Bridge in DSH. If the plugin did not answer at all, it says so, and you can try again with the same `requestId`. With a plugin from before 0.6.4 on DSH 0.4, give the conversation a name before you send its first task. DSH may otherwise use your official balance once to think of one.

A conversation that has no name yet is named after the start of the first line of the task, for example **Summarize the README of this**. Without a name, DSH would send your task to another model just to think of one. The name shows in the DSH sidebar, so keep private details out of that line. Bridge never changes a name that is already there.

Once a tool has sent a task to a conversation, the titles and timeline reports that DSH writes there by itself also use only subscriptions. If that is not possible, DSH skips them. Your own chat is not affected.

With send access, try a small task in the paired session.

```text
bridge_submit({"requestId":"readme-01","text":"Summarize the README in three bullets. Do not edit files."})
```

Save the returned `id`. Replace `<JOB_ID>` with that value to see the timeline or wait for the result.

```text
bridge_status({"id":"<JOB_ID>","trace":true})
bridge_wait({"id":"<JOB_ID>"})
```

The timeline separates queue time, first output and completion. A completion wait defaults to 55 seconds and accepts `timeoutMs` up to 600000. If the job is still running or you get `WAIT_UNCONFIRMED`, wait again with the same ID. Find the full reply in the DSH conversation.

You can also follow it in DSH. Open **Bridge** to see the task list. Tasks from a tool you added by name are labelled, for example **From cursor**, and have their own **Cancel** button.

| Identifier | When to use it |
| --- | --- |
| `requestId` | Choose a fresh value for each new task. Identical retries under the same grant return the original receipt. Changing the text, target session or folder under that ID causes a conflict. |
| `id` | Use this job ID for status, progress, waits and cancellation. |
| `sessionId` | Omit it for the main session. Use `"new"` for an independent worker or the returned session ID for a follow-up after the previous job finishes. |

## Remember this device and run workers

**These steps are for T3 Code.** Other tools get access from the [form at the top of the panel](PROFILE-REMEMBER-GUIDE.md) and run one task at a time in the main session. Only T3 can start parallel workers.

1. Complete at least one manually paired job in the main session. In DSH choose **Manage connection → Remember this device**, select send access and confirm.
2. Regenerate the entry with `node dsh-bridge.mjs init --client t3 --remembered`. Replace the old entry and reload T3. If you added it with `--write`, first run the original command with `--remove`, then add the new entry. For automatic reconnection restricted to one project, [add a workspace](MULTI-HARNESS-GUIDE.md#keep-pairings-separate).
3. In **Connection & access**, check that **Allow T3 to run parallel tasks** is on. `bridge_health` shows it as `parallel.enabled` and `parallel.max`. The default limit is four workers. Choose a preset up to 64 or follow subscription capacity. Extra jobs queue when slots are full.
4. Give each worker its own instructions and a fresh request ID. It starts without the main conversation’s context. By default workers use the paired project folder. To use another folder, turn on **Allow T3 to pick folders**, then pass an absolute `cwd` with `sessionId: "new"`. `bridge_health` shows the switch as `parallel.folders`. If the folder is refused, check the project and permission before continuing.

```text
bridge_submit({"requestId":"review-01","sessionId":"new","text":"Review the current diff for regressions. Do not edit files."})
bridge_submit({"requestId":"tests-01","sessionId":"new","text":"List tests that exercise the current diff. Do not edit files."})
```

Use the two returned job IDs. Choose `"any"` for the first available result or `"all"` for both.

```text
bridge_wait({"ids":["<JOB_1>","<JOB_2>"],"until":"all"})
```

To take over, send a message in the worker conversation. On `OWNER_JOINED`, Bridge stops forwarding later replies to the client and leaves that conversation under your control.

## Recover a task after interruption

Start with `bridge_list({"open":true,"limit":100})`. If submission lost its reply, try `bridge_list({"requestId":"readme-01"})` with the original request ID. An empty lookup after switching sessions or pairing again cannot rule out earlier work. Check the original conversation before retrying.

| What you see | What to do |
| --- | --- |
| `waitingForUser` or `waitingNoClient` | Open DSH, respond to the approval or question in the original conversation and keep waiting by ID. |
| `availableLines: 0` | Leave an accepted task in its queue. Smart Flash 0.6.14+ reports free slots and `workRoutesRestricted`. If routes are restricted, check which subscriptions are allowed for work. |
| `cancelled` with `NOT_SENT` | The job never went out. If still needed, submit it as a new task with a new request ID. |
| `uncertain` or **Pending review** | Bridge could not confirm how the job ended. Click **Inspect chat**, then check the original output, project files and any running subtasks. Once the work has stopped, choose **Stopped, resume session…** and then **Verified, it stopped**. Only the affected session pauses. Clearing the hold neither resends the task nor marks it complete. |
| Two or more jobs pending review | Choose **Review all…** to see them in one list. Check each conversation, then click **Resume N sessions**, or **Confirm listed tasks** if none of them can resume yet. Sessions that are still busy, or that changed since the list opened, stay paused. Nothing is resent. |
| `resultOmitted: true` | Query the individual ID. Open the DSH conversation if the stored reply was truncated. |

## Stop work or withdraw access

| Goal | Action |
| --- | --- |
| Cancel a job | Use **Cancel → Confirm cancel** on its row or `bridge_cancel({"id":"<JOB_ID>"})`. A running job may show `cancelling` first. Wait for a final state and inspect any changes already made. |
| End one connection | `bridge_disconnect({})` ends this connection. A remembered grant survives, and dispatched work may continue. |
| Stop T3 from reconnecting | In **Manage connection**, select **Revoke remembered device**. Bridge discards unsent jobs and requests a stop for running jobs under that grant. Manual pairing stays active. |
| Revoke one named tool | Choose **Revoke** next to its name in the panel, or run `node owner-device.mjs forget --profile cursor` for Cursor. Other tools and T3 remain active. |
| Close this session to Bridge | Choose **Manage connection → Disable bridge**. The button reads **Disable and revoke all access**, or **Disable and revoke other tools**, when other tools have saved access. The confirmation lists them. They lose access on this computer even if they belong to another conversation. T3’s saved access goes too if T3 is using it in this conversation. Otherwise it stays and the confirmation says so. **Revoke remembered device** removes it. Check in DSH that running jobs stopped. |
| Remove everything | Revoke every remembered permission in the Bridge panel or with `owner-device.mjs forget`, revoke any [peer directions](MULTI-HARNESS-GUIDE.md#optional-local-peering) with `peer revoke`, then [uninstall](DEPLOY.md#remove-bridge). Removing a client entry alone preserves access records. |

## The 10 Desktop tools

| Purpose | Calls |
| --- | --- |
| Connect | `bridge_pair` starts manual pairing. `bridge_connection` shows access and capacity. `bridge_health` suggests the next action. `bridge_disconnect` ends this connection. |
| Manage work | `bridge_submit` creates a job. `bridge_cancel` requests cancellation. `bridge_route` inspects subscriptions. Pass `pick` only to change a route intentionally. |
| Find results | `bridge_status` reads one or more jobs. `bridge_wait` waits for progress or completion. `bridge_list` pages through history with `beforeId`, or open jobs with `open: true` and `afterId`. |

Use `bridge_wait({id})` for the answer. To read progress immediately without the answer, use `bridge_wait({id,after:0,timeoutMs:0})`. When the reply has `more:true`, pass its `cursor` as the next `after`. You can also read events after the job ends. Versions before 0.6.4 had a separate `bridge_events` tool for this.

## T3 MCP examples

Choose one entry. Run `node dsh-bridge.mjs init --client t3` to get the real paths for your computer. The paths below are samples. Replace the Node, connector, DSH home and workspace paths with absolute paths. If you already have other MCP servers, merge only the `dsh-bridge` entry.

### Pair manually each time

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

### Remember this device

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs",
        "--remembered"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

### Reconnect only in one project

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs",
        "--remembered",
        "--workspace",
        "/home/you/project"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

## Local commands and troubleshooting

### Read the panel before retrying

The panel shows **Can send** once a tool has permission to send tasks. A task waiting for approval or input can still have `dshBusy: true`. Answer it in DSH, then query the same job ID with `bridge_status`.

| Panel message | What to do |
| --- | --- |
| Smart Flash needs an update | Update Smart Flash to 0.6.13 or later. If it is already current, restart DSH. Until then no tasks are sent. |
| Stale | Refresh usage before deciding whether the account has quota left. |
| Usage unavailable · Will retry automatically | Wait for the next reading. A missing value does not mean zero. |
| Quota exhausted | Check the reset time or select another subscription. |
| Invalid key | Update the credential in the account settings. |
| Model not found | Choose a model the selected account offers. |

### The client cannot find Bridge

Run this from the project root with the absolute path to your connector folder, usually `~/.dsh/connector/current`. Replace `cursor` with your tool, or leave out `--client cursor` to check all 55 entries. Add `--detected` to see only tools found here.

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients --client cursor
```

The report only reads settings files. It looks for 49 entries and directs you to check the other six manually. It never starts a client. With `--json`, each entry has a status. For `config_visible`, check `advice` and confirm the client loaded the server. For `not_configured`, check which project and user profile the terminal is using. For `unknown` or `manual_only`, inspect the client settings directly. See [diagnostic details](MULTI-HARNESS-GUIDE.md#check-client-settings).

- **Hermes** checks `HERMES_HOME/config.yaml` when `HERMES_HOME` is set. Otherwise use `%LOCALAPPDATA%\hermes\config.yaml` on native Windows or `~/.hermes/config.yaml` on macOS and Linux. Keep `timeout: 620` on the Bridge entry for long waits.
- **Pi** with `pi-mcp-adapter` needs `"lifecycle": "keep-alive"` to avoid lazy idle shutdown. Omit `lifecycle` with built-in MCP. **Oh-My-Pi** uses its own `mcpServers` entry with `"type": "stdio"`.
- **Codex CLI** needs both the server and environment tables in the active `config.toml`. If a server already exists under that name, compare it with the preview before editing.

The [file editor](MULTI-HARNESS-GUIDE.md#edit-one-file) accepts 43 templates. Repeat the `--write` command with `--remove` in its place to remove a matching entry. Keep the `.bak` private. Removing the entry leaves grants intact.

### The tools load but the connection fails

In the connector folder, use [DSH’s bundled Node 24](DEPLOY.md#find-node-and-the-connector) with the same `DSH_HOME` as Desktop. The first command checks the connection for a remembered T3. The second also shows the timeline of one job. For a temporary connection, put the quoted full connection name in place of `--remembered`.

```sh
node doctor.mjs --remembered
node doctor.mjs --remembered --status "<JOB_ID>"
```

If the tools look out of date after an upgrade, quit DSH fully and reopen both DSH and the client conversation. Check the plugin version against `node dsh-bridge.mjs --version`. In the panel, a tool marked **Outdated** still points to an old connector, or its entry [lacks a time limit](MULTI-HARNESS-GUIDE.md#long-waits). Click **Write config** and then **Update config**. Temporary pairings must be renewed. Look up existing tasks before submitting anything else.

For an independent local ACP receiver, use [`peer check` and `peer acp-template`](MULTI-HARNESS-GUIDE.md#optional-local-peering). These inspect peer settings or print examples. Desktop pairing uses the panel above.

### Create a report for an issue

One command makes a report you can post. Run it from your project root. DSH can be open or closed.

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --report --out doctor-report.md
```

By default it only reads files on this computer. It does not start the connector or go online. The report lists the Bridge and Node versions, the system, how many permissions are saved, which client settings contain Bridge and the state of local peering. **It contains no local username, keys, pairing codes, session IDs or chat text. Read it once before you post it.**

If a connection or a task is the problem, let the command connect to DSH too. This can use one connection slot while it runs.

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --report --remembered --status "<JOB_ID>" --out doctor-report.md
```

| Option | Effect |
| --- | --- |
| `--remembered` | Connects as the remembered T3 and adds “Connection and job diagnostics”. |
| `"<FULL_CONNECTION_NAME>"` | Does the same for a manual connection. Keep the name itself out of your issue. |
| `--status "<JOB_ID>"` | Adds the timeline of one job. Needs one of the two options above. |
| No `--out` | Prints the report in the terminal. |
| `--json` | Uses JSON instead of Markdown. Connection results are in the `live` field. |
| `--client hermes,pi` | Checks only these clients. |
| `--dsh-home "<DIR>"` | Reads a DSH data folder other than the default. |
| `--include-profile-names` | Lists the state of each saved tool under a number such as `profile-1`. By default the report only counts them. |

`--out` creates a new `.md`, `.txt` or `.json` file. It refuses to replace a file, or to write into DSH or peer data folders. If the connection section is larger than 64 KiB, no file is written. Exit code `0` means the report was made. It can still say that DSH is not connected, so read the result. `1` means the connection check could not finish or the report was not saved, and `2` that an option was wrong. If the check could not finish, the report is still saved and gives the reason.

If the report shows `other_home`, the DSH that answered uses a different data folder. Set `DSH_HOME` to the folder that DSH uses, both here and in your tool’s settings.

### DSH was updated and Bridge stopped

If `node doctor.mjs` shows `host_incompatible`, this DSH version lacks an interface that Bridge needs. Bridge stays off and takes no tasks. Update Harness Bridge, then restart DSH. Your saved permissions and task history are not changed.

### Offline maintenance

Quit DSH and any other host that shares its ledger before the two `ledger` commands. The following commands show the default device status, ledger statistics and a **preview** of old events eligible for removal.

```sh
node owner-device.mjs status
node owner-device.mjs ledger-stats --json
node owner-device.mjs ledger-compact --older-than-days 30 --dry-run --json
```

Removing `--dry-run` deletes eligible older events immediately. Active jobs and unresolved reviews are skipped. To revoke the default remembered device offline, run `node owner-device.mjs forget`. It leaves independent profile grants alone. Use `node owner-device.mjs status --all-profiles` to list them and `node owner-device.mjs forget --profile <name>` to remove one.

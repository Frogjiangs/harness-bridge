# Harness Bridge · Send Tasks to DSH from T3

**English** · [简体中文](LIVE-BRIDGE.zh-CN.md)

With Harness Bridge (the bridge plugin), you can use T3 (an external assistant app) to dispatch tasks to DSH (DeepSeek Harness, the desktop AI coding app) on your computer. Send a single task, run several in parallel, check results, and cancel work. The full reply stays in the DSH conversation that ran the task.

For a project overview, see the [README](../README.md); for design details, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Requirements and platform boundaries

- **DSH version**: DeepSeek Harness Desktop `0.3.0-rc.2` and later in the 0.3 line, or `0.4.0-rc.1` and later in the 0.4 line. On any other major version, DSH will not load the bridge, so wait for that version to be supported before upgrading. Also note that upgrading DSH from 0.3 to 0.4 rewrites workspace records; you cannot downgrade to 0.3 afterward.
- **Required prerequisites**: You must first **install and enable the Smart Flash plugin** in DSH and **configure at least one usable subscription account** in Smart Flash. Otherwise the bridge panel cannot be enabled and only says "Go to Settings to add an account."
- **Operating-system boundaries**:
  - **Windows**: Fully supported. The complete release bundle includes the one-click offline deployment, upgrade, and rollback script `deploy-desktop.mjs` (it works on Windows, macOS, and Linux; see [DEPLOY.md](DEPLOY.md)).
  - **macOS / Linux**: The plugin core, T3 connector (`dsh-bridge.mjs`), troubleshooting scripts, and offline deployment script `deploy-desktop.mjs` all support macOS (`.app`) and Linux (see [DEPLOY.md](DEPLOY.md)). We recommend using `~/.local/share/dsh-bridge/connector/current` as the fixed connector directory. The default `DSH_HOME` is `~/.dsh`. Configure T3 MCP with DSH's bundled Node 24.
- **Check billing first**: The bridge does not turn Smart Flash's billing switch on or off for you (Smart Flash is the DSH plugin that manages subscription routes). With **Smart Flash 0.6.13 or later**, tasks dispatched by T3 **use subscription routes only** and never touch **Official Balance** (DeepSeek's pay-as-you-go official API balance)—even if that switch is on, nothing is charged to it. With older Smart Flash and Official Balance manually enabled, T3 tasks may incur charges; the panel warns you under "Subscription Remaining." If you want subscription-only billing, upgrade Smart Flash, confirm Official Balance is off under **Manage routes and accounts**, and confirm your provider subscription will not overcharge beyond its plan.
- **DSH 0.4 has one more path that can bill Official Balance**: When you are signed in to a DeepSeek account, small auxiliary requests such as conversation titles, translations, and timeline reports use the official account by default. Smart Flash 0.6.8 or later routes them through your subscription (we recommend **0.6.13 or later**). On older versions, go to DSH **Settings → Models → Auxiliary model** and change **Default auxiliary model** from **Auto** to **Flash 1214 · Smart Subscription**.

## Getting started

1. **Already remembered**: Click **Bridge** on the right side of the DSH input bar. The header shows "Ready anytime · T3 connects automatically when sending" or "Connected to T3 · ready to send." Then simply ask the agent in T3 to send tasks through `dsh-bridge`.
2. **First time**: Confirm that the plugin is installed and T3 MCP is configured as described below, then click **Bridge** on the input bar, enter a conversation alias, and click **Enable bridge**. Copy the full connection name and give it to T3 for `bridge_pair`; then type the 6-digit code T3 shows you into DSH. Access is read-only by default; to send tasks, select **Allow T3 to send and cancel tasks**.
3. **Just upgraded**: Reopen both DSH and the T3 conversation; see [Reopen after upgrading](#reopen-after-upgrading).
4. **Track the job ID; do not resend**: After submitting, record the job `id` and use it for every later lookup or cancellation. If you are unsure, check the original job first instead of submitting it again.

> Closing the panel does not revoke authorization, and neither disconnecting nor closing the panel means a task has finished.

**Terms used in this guide.** Your **main session** is the DSH conversation you authorized T3 to use; you and T3 see the same context there, so keep private matters in another conversation. A **work session** is a new DSH conversation the bridge opens automatically for a parallel task. The **connector** is the small `dsh-bridge.mjs` program launched by T3. The **tool list** is the set of `bridge_*` tools T3 reads when a conversation opens; it does not update itself later.

## Panel guide

- **Top status**: A single line tells you whether the bridge is usable (for example, "Connected to T3 · ready to send," "Connected to T3 · read-only," "Ready anytime · T3 connects automatically when sending," "Remembered on this computer · busy," or "Remembered on this computer · read-only"). Whenever jobs are in flight—whether or not parallel is enabled—it also shows counts for **Running / Waiting for route / Stopping / Queued**. The top banner shows **Review in chat** when 1 job is pending review, **Review all…** for 2 or more, and **Locate task** when the first task scrolls out of view. At the top right, `↻` refreshes status (read-only; it never sends tasks) and `×` closes the panel. The top bar also has a one-click **EN / 中文** language toggle.
- **Subscription Remaining**: Shows each account's remaining subscription quota. When more than two accounts belong to the same provider, the most abnormal or lowest-quota accounts appear first; click **N other accounts** to expand the rest. The right side names the route currently in use or last used. A green bar means healthy (if quota cannot be fetched, the green badge reads "Available · quota unavailable"); gray means waiting to refresh, not connected, or no usage returned; orange means exhausted, "1 of 2 exhausted," at the reserve line, rate-limited, route failure, or read failed (click ↻ to retry); red means invalid key, insufficient balance, missing permission, wrong model name, or provider configuration error.
- **Task list**: Loads at most the 20 most recent tasks (4 are shown by default; click **Show N older** to expand). In-progress and pending-review tasks stay visible; browse older records in T3. Work-session tasks have an **Open** button that jumps to the conversation. **Details** expands the timeline in place. **Cancel** opens a confirmation bar with **Keep task** (the default focus) and **Confirm cancel**.
- **Footer and settings**: Below the panel are **Connections & Authorization**, **Diagnostics**, and **Rules**. Once enabled, the footer has **Manage connection** and **Close**. You can also use DSH **Settings → Harness Bridge · Local Bridge** to view status, toggle the parallel switch, or open the panel.

## First connection (manual pairing)

1. In a normal DSH root conversation (not a subagent conversation), choose the model **Flash 1214 · Smart Subscription** and make sure the permission selector to the left of the input bar is **Read-only** or **Workspace write** (**Full access** is rejected by the bridge).
2. While the conversation is idle, click **Bridge**, enter a 1–32 character conversation alias (the shortcuts **Current session** and **Daily debugging** fill it in for you), click **Enable bridge**, and copy the **full connection name**. If no subscription account is connected yet, the panel does not show the enable form; it shows a **Go to Settings to add an account** button instead. If the button is grayed out, read the message above it—common causes are a missing alias, a busy conversation, the wrong model, or subscriptions that are exhausted, rate-limited, or failing. Click the lightning button to diagnose.
3. In T3, use the `dsh-bridge` connector **without** `--remembered` (see [T3 MCP configuration examples](#t3-mcp-configuration-examples) below). Have the agent call `bridge_pair({alias:"<full connection name>"})` and keep T3 open. If the response is only `pending:true`, wait a second or two and call `bridge_connection({})` to read the 6-digit code; do not call `bridge_pair` repeatedly.
4. The DSH panel then shows a **T3 pairing request** code field (valid for 10 minutes). Enter the 6-digit code yourself, optionally select **Allow T3 to send and cancel tasks**, and click **Confirm pairing**. If you did not initiate the request, click **Decline**.

A temporary connection disconnects after **5 minutes idle or 30 minutes total**. When confirming pairing, you can select **Keep connected for 12 hours**: this removes the 5-minute idle limit for up to 12 hours, but disconnecting, disabling the bridge, or restarting DSH ends it (unlike remembering this computer).

## Remembering this computer (password-free reconnect and a prerequisite for parallel work)

Once this computer is remembered, reopening DSH or T3 needs no 6-digit code until you revoke it. **Only a remembered computer with send permission can dispatch multiple tasks at once or let T3 choose folders itself.** Each `DSH_HOME` (the directory where DSH stores configuration and task records) remembers one main session.

### Option 1: Remember from the panel (recommended; no need to quit DSH)

1. First complete at least one bridge task in the current main session through manual pairing.
2. Expand **Manage connection** at the bottom of the bridge panel, click **Remember this computer**, choose **Can send tasks** or **Read-only**, and click **Confirm remember this computer**. This takes effect immediately without disconnecting the current connection.
3. If T3 is still configured without `--remembered`, the panel shows setup guidance or a copyable configuration below. Update T3's MCP settings (MCP is how T3 connects to external tools) and reopen the T3 conversation; it reconnects automatically.
4. Later, use **Change permissions**, **Switch to current session**, or **Forget this computer** under Manage connection. Revoking, switching to read-only, or changing the session immediately asks the bridge to stop tasks and subagents running under the original grant, and unsent tasks are no longer sent. If **Pending review** appears, open the affected conversation and confirm whether it stopped. Existing manual pairings with valid permission are unaffected.

### Option 2: Register from the command line after quitting DSH (offline maintenance)

First quit DSH completely (top-left **Application → Quit**; clicking × only minimizes it to the tray, so right-click the tray icon and choose **Quit DeepSeek Harness**). Then run the following with **DSH's bundled Node 24** (the script runtime shipped with DSH). The scripts live in your fixed connector directory or in the release's `connector` folder; for how to find `$DshNode` and `$Connector`, see [Local commands and troubleshooting](#local-commands-and-troubleshooting):

```powershell
$JobId = '<completed bridge job ID from the main session>'   # Do not use a job ID from a new T3 work session
& $DshNode "$Connector\owner-device.mjs" remember $JobId --allow-send
& $DshNode "$Connector\owner-device.mjs" status
```

For read-only access, replace `--allow-send` with `--read-only`. To switch sessions or change permissions, run `owner-device.mjs forget` first. Common errors: `DESKTOP_RUNNING` (DSH has not fully quit), `CONFIRMED_LIVE_JOB_REQUIRED` (the ID is not a completed main-session task), `FORGET_EXISTING_FIRST` (run `forget` first), and `DEVICE_MAINTENANCE_FAILED` (check `DSH_HOME`, or in PowerShell `$env:DSH_HOME`; if an old file is corrupted, run `forget` first). On macOS or Linux, invoke the same script with DSH's bundled Node 24 and your connector path, for example:

```bash
"$DSH_NODE" "$CONNECTOR/owner-device.mjs" remember "$JOB_ID" --allow-send
```

### T3 configuration, disconnecting, and disabling

#### T3 MCP configuration examples

In T3's project MCP settings, set the `dsh-bridge` command to the full path of **DSH's bundled Node 24**, and make the first argument the absolute path to `dsh-bridge.mjs` in your fixed connector directory. On Windows we recommend the expanded form of `%LOCALAPPDATA%\DSH-Bridge\connector\current\dsh-bridge.mjs`; on macOS or Linux, use the expanded form of `~/.local/share/dsh-bridge/connector/current/dsh-bridge.mjs`.

If you use the default `DSH_HOME` (`%USERPROFILE%\.dsh` on Windows, `~/.dsh` on macOS/Linux), you may omit `env`. If you use a custom `DSH_HOME`, pass the same path DSH uses. The examples below use Windows separators; on macOS or Linux, use the bundled Node 24 inside the app bundle and an absolute connector path with `/` separators.

1. **Manual pairing (without `--remembered`)**:

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_INSTALL_DIR>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe",
      "args": [
        "<CONNECTOR_DIR>\\dsh-bridge.mjs"
      ],
      "env": {
        "DSH_HOME": "<DSH_HOME_PATH>"
      }
    }
  }
}
```

2. **Remembered computer (with `--remembered`; reconnects automatically when T3 reopens)**:

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_INSTALL_DIR>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe",
      "args": [
        "<CONNECTOR_DIR>\\dsh-bridge.mjs",
        "--remembered"
      ],
      "env": {
        "DSH_HOME": "<DSH_HOME_PATH>"
      }
    }
  }
}
```

3. **Remembered computer scoped to one workspace (with `--workspace`)**:

When several folders share one T3 configuration, only the specified folder and its subfolders reconnect automatically to this remembered computer; other folders still use manual pairing. `--remembered` and `--workspace <absolute path to working directory>` may appear in either order. `--workspace` must be an absolute path; invalid arguments exit immediately with an error.

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_INSTALL_DIR>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe",
      "args": [
        "<CONNECTOR_DIR>\\dsh-bridge.mjs",
        "--remembered",
        "--workspace",
        "<WORKSPACE_ABSOLUTE_PATH>"
      ],
      "env": {
        "DSH_HOME": "<DSH_HOME_PATH>"
      }
    }
  }
}
```

- **Concurrent connections**: A remembered computer supports up to **32 T3 conversation connections** at once. Once a conversation has called any bridge tool, it holds a slot even while idle, until that conversation is closed or disconnected. If all slots are full, T3 reports that no connection slots are free; close a few unused T3 conversations. You do not need to pair again.
- **Disconnecting**: Calling `bridge_disconnect({})` in T3 closes only the current connection. With a remembered computer, the authorization is kept and queued or running tasks are not cancelled; reopening the T3 conversation reconnects automatically. After disconnecting a manual pairing, you must pair again; queued tasks that were never sent are recorded as `cancelled / NOT_SENT`, while tasks already sent may continue running. To cancel a task, use `bridge_cancel` or click **Cancel** on its row in the panel.
- **Manual pairing and a remembered computer together**: **Manage connection** shows each authorization separately. Clicking **Disconnect manual pairing** disconnects only the manual connection and asks the bridge to stop tasks it dispatched; the automatic connection is unaffected.
- **You can still stop work while a refresh is stuck**: Once the panel has a task list, you can still cancel tasks, disconnect, revoke authorization, or disable the bridge even if a manual refresh has not returned. You confirm only once, and the stale refresh will not overwrite the result.
- **Stopping everything**: Go to **Manage connection → Disable bridge**. This revokes the local authorization, rejects new connections, and asks in-flight tasks to stop (unsent tasks are no longer sent). If **Pending review** appears, inspect the affected conversation. If after a restart only the automatic connection was revoked and the panel shows no connection name, you can remember this computer again from **Manage connection**. To change manual pairing, disable the bridge, then enable it again.
- **Uninstalling the plugin does not clear the local authorization**: First click **Forget this computer**, or run `owner-device.mjs forget`. For the complete revocation and cleanup procedure, see [Full revocation and uninstall](#full-revocation-and-uninstall). Do not copy the local authorization file to another person.

## The 11 MCP tools

The connector exposes 11 tools to T3:

| Tool | What it does |
|---|---|
| `bridge_pair` | Starts 6-digit human pairing with a full connection name. |
| `bridge_connection` | Checks pairing state, send permission, the 6-digit code while pairing is pending, and parallel capacity. |
| `bridge_health` | Checks readiness, busy signals (`sessionBusy`, `dshBusy`), queue depth, and `parallel` limits and folder permissions. |
| `bridge_disconnect` | Closes only the current connection. A remembered authorization and running jobs remain. |
| `bridge_submit` | Submits a task to the main session, a new work session (`sessionId:"new"`), or an existing work session. Idempotent on `requestId`. |
| `bridge_wait` | Waits for progress, one result, or `any`/`all` across up to 32 job IDs. |
| `bridge_status` | Inspects one job or 1–32 jobs, including results. `trace:true` on a single ID adds the phase timeline. |
| `bridge_list` | Pages task history (up to 100 per page), lists open tasks, or looks up a task by `requestId`. |
| `bridge_events` | Streams redacted progress events using the monotonic `seq` cursor (`after`). |
| `bridge_cancel` | Cancels one or more jobs (1–32), stopping their spawned subagents and background commands. Read-only connections cannot cancel. |
| `bridge_route` | Inspects subscription quotas and routes. With send permission, selects `auto` or a connected subscription route (never pay-as-you-go). |

## Sending tasks from T3 (single, long-running, and parallel)

### Single tasks and long-running jobs

- **Submitting and limits**: Use a new random UUID as `requestId` for every submission (`requestId` is T3's deduplication key; never use a password or verification code). A single task's text can be up to **32,000 characters**. If submission fails, check `bridge_connection({})` and `bridge_health({})` first.
- **`canSendNow` describes the main session only**: `true` means the main session can accept a task right now. When the main session is busy or has a task pending review, it is `false`. As long as `parallel.enabled:true` and `parallel.max > 0`, an unrelated new task can still use `sessionId:"new"` to open a work session (`sessionId` is the conversation ID).
- **How long tasks may run**: A task keeps running as long as it keeps making progress, with a **15-minute no-progress timeout** and a **3-hour cap per task**. Time spent queued in the bridge does not count. Waiting for a busy session can take up to 15 minutes (after that it fails with `SESSION_BUSY`); execution time starts only after the task is actually sent. Waiting for a route during execution extends only the 15-minute no-progress timer, not the 3-hour total cap.
- **Subagents and limits**: When a task spawns subagents in the main session or a work session, the bridge automatically waits for them to finish and returns the **final-round conclusion** the session summarizes afterward to T3. **Persistent background commands are not waited on**; run them in the foreground if you need the result. T3 tasks cannot set scheduled tasks or autonomous goals, modify plugins, message across conversations, or move workflows to the background.
- **Choosing a route**: When the main session is idle and has send permission, use `bridge_route({pick:"go"})`, `bridge_route({pick:"ollama"})`, or another connected **subscription** route name from the `subscriptionRoutes` field of the response. Restore automatic selection with `bridge_route({pick:"auto"})`. Pay-as-you-go routes cannot be locked. Changes propagate to work sessions opened afterward and to active parallel work sessions, except any you changed by hand.
- **Preventing duplicates**: If you get "record busy; this submission was not recorded," retry with the original `requestId` and the same text. After a communication timeout, recover the task with `bridge_list({requestId:"<original request ID>"})`; never change the ID and resend. Reusing an existing `requestId` with a different concrete `sessionId` returns a conflict; use a new ID and submit again.

### Sending several tasks at once

- **Prerequisites and limits**: The computer must be remembered, send permission must be granted, and **T3 can send multiple tasks at once** must be enabled under **Connections & Authorization** in the panel (on by default; you can turn it off at any time). The dropdown next to it controls work sessions: the default is **4**, with choices of 1, 2, 4, 6, 8, 10, 12, 16, 24, 32, 64, or **Unlimited (auto-follow subscriptions)**. The setting is stored per main session; switching to a main session that has never been configured starts at 4.
- **How many tasks actually run at once**: This depends on available subscription routes, reserved slots, and the limit you set. With Smart Flash 0.6.13 or later, T3 tasks use subscriptions only; enabling Official Balance does not add slots for T3. When subscription slots are below your limit, the panel shows "Up to N at once now," and T3 reads `parallel.max` from `bridge_health`. The more tasks run at once, the faster your subscription quota is consumed.
- **Reading the counts**: In the panel, **Running** means processing, **Waiting for route** means the work session is waiting for a slot or quota, **Stopping** means the slot has not been returned yet, and **Queued** means it has not had a turn yet. Each task is counted once (including T3 tasks in the main session). In `bridge_health` from T3, `parallel` counts work sessions only; `running` already includes `waiting` and `stopping` (do not add them together; `waiting` and `stopping` are returned only when greater than 0); `queued` counts queued tasks separately; and `review` counts work sessions pending review separately (returned only when greater than 0).
- **How to dispatch and collect results**:
  - **Independent jobs**: Call `bridge_submit` for each job with `sessionId:"new"`. The bridge automatically opens a work session named "T3 · <first 16 characters of the task>" (it uses the main session's folder by default, grants permissions no higher than the main session, and does not switch you away from your current page). A new session cannot see earlier conversations, so include any needed context in `text`.
  - **Follow-up questions**: Wait for the previous job to finish, then submit a follow-up with a new `requestId` and the `sessionId` from its response.
  - **Waiting for results**: For one job, use `bridge_wait({id})` (by default it waits until the job finishes; for progress, pass `after` or `until:"event"`). For several jobs, use `bridge_wait({ids, until:"all"})` to collect them all, or `until:"any"` to handle results as they arrive (up to 32 job IDs at a time). Waits for completion default to 55 seconds, with a maximum of `timeoutMs:600000` (10 minutes). A timeout is not a failure: for a single unfinished job, the reply contains only the job ID, status, and reason for waiting; for a batch, `done` contains finished jobs, while jobs still in `running` and entries in `errors` with `WAIT_UNCONFIRMED` (state temporarily unknown) should be waited on again with the same IDs.
- **Queueing and turning parallel off**: Jobs above the limit are queued inside the bridge, and their conversations are created only when their turn comes. **At most 256 jobs can be queued in total, and at most 128 per T3 connection** (excluding running jobs). `QUEUE_FULL` means the job was not accepted and no ID was reserved; submit it again later with the same ID and text. When you turn parallel off, running jobs finish, no new sessions are opened, and jobs not yet sent are recorded as `NOT_SENT`.
- **Cleanup and takeover**: Idle work sessions are archived automatically after **30 minutes** (never deleted), and T3 follow-ups restore them automatically. You can also click **Clean up completed sessions** in the task area to archive them early (it automatically skips running, queued, pending-review, and taken-over sessions; find archived sessions under **Workspace → View options → Archived only**). Once you send a message in a work session, that session is yours: the bridge stops dispatching into it, and it cannot be returned to T3 (ask T3 to open a new session for new work). After the panel refreshes, it shows **Taken over by you** and is skipped by cleanup.

### Letting T3 choose folders

This is off by default: new work sessions use the main session's folder. To let T3 work in other project folders:

1. First enable **T3 can send multiple tasks at once**, then enable **T3 can choose folders itself** under **Connections & Authorization** in the panel. You only need to turn it on once; it carries over when you use **Switch to current session** or **Change permissions**. Turn it on again after forgetting this computer.
2. Once T3 sees `parallel.folders:true` in `bridge_health({})`, new tasks can include `cwd` (the folder's full path):

```js
bridge_submit({requestId:"<new random UUID>", text:"<task text>", sessionId:"new", cwd:"<absolute path to project folder>"})
```

- **Permissions**: They match the main session. If the main session is read-only, the work session is read-only too. If it can make changes, it can modify only files in the specified folder and cannot touch your other conversations.
- **New sessions only**: `cwd` must be used with `sessionId:"new"`. Existing sessions stay in their original folder; open a new session to change folders.
- **Rejected locations**: An entire drive, the entire user home folder, the temporary folder itself, configuration folders (such as `.claude`), DSH or system folders, and network locations are not accepted.
- **Turning the switch off**: Tasks currently running in those folders are stopped immediately, and tasks not yet sent are no longer sent.

| Message | Meaning | What to do |
|---|---|---|
| `FOLDERS_OFF` | The folder switch is off. | Turn it on in the panel, then have T3 resubmit with the same `requestId`. T3 should not remove `cwd` on its own—that would run the task in the main session's folder. |
| `FOLDER_NOT_FOUND` | The path is not absolute, or the folder does not exist or cannot be opened. | Check the path and pass the full absolute path. |
| `FOLDER_NOT_ALLOWED` | The folder is in a rejected location. | Use a specific project folder. |

## Checking results, browsing history, and canceling

- **Checking status**: Use `bridge_status({id, trace:true})` for one job, or `bridge_status({ids})` for 1–32 jobs at once. `resultOmitted:true` means the batch reply was too large and omitted the result body; a single-job query returns the portion stored by the bridge. For answers that were already truncated, view them in DSH.
- **Truncated answers**: When `truncated:true` appears, check `truncatedReason`. `max_tokens` (the model's single-turn limit) can be continued with the same `sessionId`. `max_chars` (over the 32,000-character return limit; the message states roughly how long the original was and how much was returned) requires the user to view the DSH conversation, or a follow-up with the same `sessionId` asking for the answer in chunks or in a file. `max_tokens_and_chars` means both limits were hit.
- **Canceling**: Use `bridge_cancel({id})` for one job or `bridge_cancel({ids})` for a batch (read-only connections cannot cancel). All T3 conversations on this computer share one task table, and a connection acts only on jobs it dispatched. A queued job is cancelled immediately, with `NOT_SENT` in the response. A running job first becomes `cancelling`; wait until it has actually ended before sending another task to the same session. Canceling also stops the subagents and background commands started by that job, just as pressing Stop directly in DSH does. Commands left behind by a job that already finished (such as a service it started) are not shut down, and neither are commands you started yourself.

### Finding tasks with `bridge_list`

The list returns only job IDs, states, and short work-session titles (`title` is omitted for the main session), not answers. Take the `id` and call `bridge_status` to retrieve the result. Each page defaults to 20 entries; `limit` can be at most 100.

| What you want | Call | Order |
|---|---|---|
| Recent tasks | `bridge_list({limit:100})` | Newest to oldest |
| Older history | `bridge_list({beforeId:"<last id on previous page>", limit:100})` | Continues toward older tasks |
| Unresolved tasks | `bridge_list({open:true, limit:100})` | Oldest first |
| Next page of unresolved tasks | `bridge_list({open:true, afterId:"<last id on previous page>", limit:100})` | Continues toward newer tasks |
| Only the request ID is known | `bridge_list({requestId:"<original request ID>"})` | Exact lookup of that one submission |

- **Paging and combinations**: Pass the `id` from the **last row** of the previous page to continue, stopping when the call returns `[]`. `beforeId` pages only through the normal list and cannot be combined with `open:true` or `afterId`; `afterId` must be paired with `open:true`; a `requestId` lookup takes no paging or `open` parameters.
- **If it is missing, do not resend**: An empty `[]` for a `requestId` lookup only means the current session has no record of that ID. If you changed sessions or paired again, check the original session; do not submit again under a new ID.
- **"Open" and read-only connections**: Open means queued, running, canceling, or not yet verified. Read-only connections omit `title`. In ordinary lists and lookups, `requestId` is returned as `null` (it is echoed only for an exact lookup by that non-sensitive request ID). In daily use, identify tasks by their job `id`.

## Recovering after an interruption

If DSH or T3 closes, disconnects, or has its authorization revoked midway, **find out what happened first; do not rush to resubmit**:

1. Call `bridge_health({})` to check whether you are connected:
   - If the main session has an old task pending review, connections with send permission also see `sessionBusy`: `true` means the main session is busy or has queued messages, while `false` means the current turn is idle. Background subtasks or background commands that are still running or stopping do not count as idle. If the field is missing, you cannot tell.
   - `dshBusy` indicates whether any conversation in DSH is running, or whether the bridge still has queued or in-flight tasks (including tasks you started yourself, or ones stopped waiting for your approval or answer). Check it before closing DSH or upgrading; it does not affect whether you can dispatch work. If it cannot be read, the field is omitted. A conversation sitting on a pending approval or answer dialog keeps `dshBusy: true`. Automatic upgrade waits should set an upper bound and remind the user to check DSH dialogs.
2. Call `bridge_list({open:true, limit:100})` to list unresolved jobs; if the page is full, continue with `afterId`.
3. For jobs still running or queued, keep waiting with `bridge_wait` using the original ID.
4. For jobs not listed, look them up by the original job ID or scan the normal list to see which state they stopped in:

| Response or message | Meaning | What to do |
|---|---|---|
| `completed` | Finished. | Retrieve the result directly. |
| `cancelled` with `error` set to `NOT_SENT` | **Definitely not sent**; the model never received it. | Resubmitting with the same ID only returns the old response. If the work is still needed, submit it as a new task with a new `requestId`. |
| `cancelled` without `NOT_SENT` | It stopped after starting, or waited too long for its turn. | Use `bridge_status({id, trace:true})` to see how far it got before stopping. Work already done is not undone; check before redoing it. |
| `uncertain` (shown as "Pending review" in the panel) | **Unknown**: it may have partly or fully completed. | Until you verify it, **never resend—not even under a new ID**. Check the DSH conversation under the original job ID for the actual outcome. |
| `uncertain` with `reviewed:true` | You confirmed that it **has stopped**. | The conversation is usable again, but the job **does not count as a success**; its result is still unknown, and it is not retried by default. |
| `SESSION_MUST_RECONCILE` at submission | A new task was rejected while the session was paused; it was not recorded. | After the pause is lifted, submit that same new task with its original `requestId` and identical text. |

**Handling "Pending review"** (only you can do this in DSH; T3 has no tool for it):

1. The affected conversation pauses new submissions; other conversations proceed normally.
2. Using the original job ID, open the corresponding conversation and check whether it really stopped and how far it got. If background subtasks are still working or returning results, the bridge refuses to clear the review. Persistent background commands may stay in the background; you decide whether they should continue.
3. Once you confirm that an individual job has stopped, click **Stopped, continue session… → I've checked, it has stopped**.
4. With two or more pending, click **Review all…** at the top, check the list and counts row by row, then click **Resume N sessions**. The list is submitted only once and can only shrink after it opens (new items added meanwhile are left for next time). The bridge checks the current state of each session and skips sessions that are busy, stopping, or still running background subtasks; a session with another pending-review item stays paused. Reopen the list if the connection changes. If you do not receive a complete result, refresh and check again; the bridge does not retry automatically.
5. Resuming a session does not resend the original task or mark it "completed." Only when you explicitly ask for the remaining work does T3 submit it as a new task with a new `requestId`, stating in the text how far the original job got.

## Reopen after upgrading

After installing a new version, old DSH processes and old T3 conversations do not switch to it automatically:

1. **DSH**: Fully quit and reopen it (clicking × only minimizes to the tray) so the new plugin loads.
2. **T3**: Reopen the T3 conversation so it starts the new connector and reads the tool list again. If you keep using the old conversation, it still sees the old tools.
3. **Connection**: A remembered computer reconnects automatically without a code. Temporary pairings (including the 12-hour option) expire when DSH restarts and must be paired again.
4. **Check before dispatching**: Call `bridge_health({})`, then `bridge_list({open:true, limit:100})`. Look up old tasks by their original IDs; do not resend them just because you upgraded.

| What you see | Cause | What to do |
|---|---|---|
| `bridge_list` lacks parameters such as `open`, `afterId`, or `beforeId` | The T3 conversation still has the pre-upgrade tool list. | Reopen the T3 conversation. |
| The parameters exist, but the call returns `BAD_COMMAND` saying it is unsupported | The plugin inside DSH is still the old version. | Fully quit and reopen DSH, or check the plugin version. For a quick check, use `bridge_list({limit:100})` or the DSH panel. |
| Message: "The bridge in DSH has been updated; reopen this T3 conversation to use the new version." | DSH has been upgraded, but this T3 conversation is still using the old connector. | Dispatching still works; reopen this T3 conversation to use the new version. |
| Message: "The bridge in DSH is older than the current connector…" | The bridge in DSH is older than the connector. | Upgrade DSH and reopen it. If you intentionally rolled back to an older version, reopen the T3 conversation. |

## Local commands and troubleshooting

The local scripts `doctor.mjs` (health check) and `owner-device.mjs` (local authorization maintenance) must be run with **DSH's bundled Node 24**—not the `node` on your system PATH. On Windows PowerShell, locate everything once with the following. On macOS or Linux, point `$DshNode` directly at `resources/runtime/primary-runtime/dependencies/node/bin/node` inside the DSH app bundle, and set `$Connector` to the fixed connector directory you chose:

```powershell
$AppDir = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$AppDir = "$AppDir".Trim('"')
$DshNode = "$AppDir\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
$Connector = "$env:LOCALAPPDATA\DSH-Bridge\connector\current"   # Replace with your fixed connector directory, or the connector folder in the release
Test-Path -LiteralPath $DshNode, "$Connector\doctor.mjs"
```

Both checks must print `True` before you continue. If the first is `False`, right-click the DSH desktop shortcut → **Properties** and set `$AppDir` to the folder containing `DeepSeek Harness.exe`. For a custom `DSH_HOME`, set `$env:DSH_HOME = '<path>'` first.

When something goes wrong, check the original job ID first and then the connection. **Do not troubleshoot by revoking authorization or resending tasks.** Run `& $DshNode "$Connector\doctor.mjs" --remembered`. For a temporary connection, replace `--remembered` with the full connection name in quotes.

| What `doctor.mjs` reports | Meaning | What to do |
|---|---|---|
| Local authorization is still recorded, but DSH cannot be reached to verify it / DSH Desktop's loader process has exited | DSH is not open or not responding; the authorization is still there. | Open DSH, confirm the bridge is enabled, and check again. No need to pair again. |
| The connector did not respond in time | The connector is slow to start or read the tool list and has not yet checked DSH and the authorization. | Try again shortly. No need to pair again. |
| DSH did not answer the health check in time / DSH is recovering task records | DSH is temporarily busy or has just started. | Wait a while, then look up the task by its original job ID. |
| Pairing is disconnected or expired / No usable session authorization on this computer | The authorization has expired or was revoked. | Pair again, then look up the task by its original job ID. |

- Inspect the original job's timeline: `& $DshNode "$Connector\doctor.mjs" --remembered --status '<original job ID>'`. Append `--export '<new file>'` to export a redacted diagnostic summary.
- `desktop-session.mjs --send-once` in the same directory **actually sends a test task to a conversation and consumes quota**. For normal checks, use only `doctor.mjs`.

## Full revocation and uninstall

Uninstalling the plugin directly **does not** clear the local authorization, task history, or route configuration, and does not delete the `T3 · …` work sessions created for parallel work. Before changing versions, wait for in-flight tasks to finish, resolve anything in "Pending review," and save any answers you need. To revoke everything and uninstall, proceed in this order:

1. **Revoke the local authorization**: Once conversations are idle, open **Manage connection** at the bottom of the DSH bridge panel and click **Forget this computer**. Alternatively, fully quit DSH first and run `& $DshNode "$Connector\owner-device.mjs" forget` with DSH's bundled Node 24; `{"remembered":false}` means it is cleared.
2. **Clean up the T3 configuration and connector**: Delete the `dsh-bridge` entry in T3's project MCP settings. If you used a fixed connector directory (Windows default: `%LOCALAPPDATA%\DSH-Bridge\connector\current`), delete that directory as well.
3. **Disable and uninstall the plugin**: Open DSH and switch conversations still using **Flash 1214 · Smart Subscription** (including `T3 · …` work sessions) back to a native model; archive or delete work sessions you no longer need. Then go to **Plugins** on the left side of DSH and disable and uninstall Harness Bridge (and Smart Flash, if you no longer need it).
4. **Optionally clean up local state directories**: If you no longer want old task records or connection configuration, fully quit DSH again, then move to a backup or delete `DSH_HOME\state\harness-bridge` (and `DSH_HOME\state\smart-flash-subscriptions` if it is no longer needed). After deletion, you can no longer look up historical tasks by their original IDs.

For complete Windows offline installation, upgrade, and full-package rollback commands, see [DEPLOY.md](DEPLOY.md).

## Keyboard shortcuts

- `Ctrl+F`: When the current list has more than 4 tasks, search the tasks already loaded (browse older records by paging in T3).
- `Shift+R`: Refresh status in place from any non-input control in the panel (expanded details stay open and the view does not jump).
- `Esc`: Step out one layer at a time, from the innermost layer outward (timeline details, confirmation bars, and small forms such as Change permissions → Manage connection → search → panel).
- `Home` / `End`: When focus is on a non-input, non-list control in the panel, scroll to the top or bottom. Inside a text field, they only move the cursor.

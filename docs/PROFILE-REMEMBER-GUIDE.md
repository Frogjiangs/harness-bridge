# Let each client reconnect on its own

**English** · [简体中文](PROFILE-REMEMBER-GUIDE.zh-CN.md) · [Client guide](MULTI-HARNESS-GUIDE.md) · [Pairing and tasks](LIVE-BRIDGE.md) · [Installation](DEPLOY.md)

Normally you enter a six-digit code each time a client connects to DSH. You can save permission for a client so that it reconnects without a code, even after DSH restarts. Each client is saved under its own name, called a **profile**. Cursor, Hermes and T3 can all use the same DSH conversation without sharing permissions or task lists.

This guide applies to Harness Bridge **0.6.6**. Run `node dsh-bridge.mjs --version` in the [connector folder](DEPLOY.md#find-node-and-the-connector) to check yours. Versions before 0.6.4 save access the same way but cannot write the tool’s settings from the panel.

**Using T3 Code?** Use **Remember this device** in the DSH panel. [Follow the T3 steps](LIVE-BRIDGE.md#remember-this-device-and-run-workers).

## Add a tool from the DSH panel

You can do this while DSH is open. You do not need a completed task, a session alias or a six-digit code.

1. Open the main conversation you want the tool to use, then click **Bridge** in the input bar. The model must be **Flash 1214 · 智能订阅** (“smart subscription”) and the permission **Read Only** or **Workspace Write**. A conversation with full access cannot be shared.
2. The form **Connect a coding tool** is the first thing in the panel. Once a tool has access, the form is one line, **Add another tool**, under the list. Tools installed on this computer come first.
3. Choose a name such as `cursor`, or type one. If you type a product name such as `Kilo Code`, click the match shown below the field.
4. Choose **Read-only** (the default) or **Can send**. Read-only can check the connection but not send tasks.
5. Click **Save for this chat**. The tool appears under **Tools with access**, with its own **Configure cursor** and **Revoke**.
6. **Configure cursor** opens by itself. Click **Write config** and [write the settings](#write-the-settings-from-the-panel). If there is no such button, copy the command shown and run it in a terminal (PowerShell on Windows). It prints the settings for you to add and does not edit any files.
7. Restart the tool and ask it to call `bridge_health` once. The top of the panel changes from **Waiting for cursor** to **Connected · cursor**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-first-look-en-dark.png">
  <img src="assets/dsh040-0604-first-look-en.png" alt="The Connect a coding tool form: a name field, the tools found on this computer with a mark after each name, Read-only and Can send, and the Save for this chat button" width="640">
</picture>

*The form after finding five tools. Two of them already have Bridge settings that need attention. [See what the marks mean](MULTI-HARNESS-GUIDE.md#preview-a-configuration).*

If the tool already has a Bridge entry for manual pairing, replace it with the new one. Open **Configure cursor** again whenever you need the button or the command.

The panel never replaces a saved permission. To change what a tool may do, revoke it and add it again. If you do not see the form, open the main conversation instead of a worker conversation, and check that the installed Bridge plugin is up to date.

## Write the settings from the panel

**Write config** works for 39 tools whose settings live in your user folder, so Bridge is available in every project. It never writes on the first click.

1. **Preview.** The panel shows the file and the exact entry. If the tool has an old Bridge path, it also shows the old and new path. If an old entry only lacks a time limit, it says what will be added.
2. **Confirm.** Click **Confirm write**, or **Update config** for an old entry. Bridge first copies an existing file to `<file>.dsh-bridge-<id>.bak` in the same folder. Your other settings stay as they are.
3. **Restart the tool** so that it reads the new settings.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-write-preview-en-dark.png">
  <img src="assets/dsh040-0604-write-preview-en.png" alt="Preview for Cursor: the file to create, the entry to add, and the Confirm write and Cancel buttons" width="640">
</picture>

*The preview for Cursor. Nothing has been written yet.*

**Undo** removes only the entry just added, or puts the old entry back. If Bridge created the file, undo deletes it. Undo works until DSH restarts. It leaves the file alone if that entry was changed in the meantime or, after an update of an old entry, if anything in the file was. After that, use `--remove` in a terminal or restore the backup. Keep backups private, because they can contain settings for other servers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-write-config-en-dark.png">
  <img src="assets/dsh040-0604-write-config-en.png" alt="The panel after writing Cursor’s settings: the file it wrote, a reminder to restart Cursor, and the Undo button" width="640">
</picture>

If Bridge cannot make the change safely, it leaves the file alone and says why.

| What the panel says | What to do |
| --- | --- |
| It could not find the configuration folder | Install the tool, open it once, then try again. |
| The file contains comments or trailing commas | Automatic editing would lose them. Use the terminal command and merge the printed entry by hand. |
| The settings were moved by an environment variable or by the tool’s own configuration, and the panel cannot tell where | Add `--config <file> --write` to the terminal command to name the file yourself. Bridge follows common variables such as `CODEX_HOME`, `HERMES_HOME` and `XDG_CONFIG_HOME` on its own when DSH can see them. |
| There are several configuration files | Keep one of them, or merge by hand. CodeBuddy needs both of its files, so [the panel writes them one at a time](MULTI-HARNESS-GUIDE.md#clients-with-a-new-name-or-location). |
| A `dsh-bridge` entry with other settings exists | Compare it with the printed entry, then change or delete it yourself. |
| The file is read-only, in use or behind a link | Fix the permission, close the program using it, or merge by hand. |
| The file changed after the preview | Click **Preview again**. |

If you set such a variable only in your terminal, DSH does not know about it. Check the path in the preview before you confirm.

**These 16 have no Write config button.** For `claude-code`, `t3`, `trae` and `roo-code`, the terminal command can still [edit a file you name](MULTI-HARNESS-GUIDE.md#edit-one-file). For `goose`, `droid`, `openhands`, `mistral-vibe`, `pi`, `letta-code`, `command-code`, `zed`, `cherry-studio`, `nanoclaw`, `picoclaw` and `generic`, add the printed settings by hand.

## Save a client from the command line

This way works while DSH is closed and needs a completed task. The examples use Cursor. Run the commands in the connector folder with [DSH’s Node 24](DEPLOY.md#find-node-and-the-connector). If DSH uses a custom data folder, set `DSH_HOME` to it first.

1. **Finish one task.** [Pair Cursor by hand](LIVE-BRIDGE.md#manual-pairing), allow it to send tasks and run something small in the main conversation. Wait until it is `completed` and note its task ID. A completed task that T3 sent in that conversation also works. Tasks from parallel workers, or from clients you have already saved by name, do not.
2. **Quit DSH completely.** Closing the window may leave it running in the tray.
3. **Save the permission.** Replace `<JOB_ID>` with your task ID.

   ```sh
   node owner-device.mjs remember "<JOB_ID>" --profile cursor --allow-send
   ```

   A successful result looks like this.

   ```json
   {"profile":"cursor","remembered":true,"allowSend":true,"changed":true}
   ```

4. **Update Cursor’s settings.** If you added the old entry with `--write`, remove it first using the same options. Then preview the new one.

   ```sh
   node dsh-bridge.mjs init --client cursor --config "<PROJECT>/.cursor/mcp.json" --remove
   node dsh-bridge.mjs init --client cursor --remembered --config "<PROJECT>/.cursor/mcp.json" --dry-run
   ```

   If the preview looks right, replace `--dry-run` with `--write`. If you edit settings by hand, run `init --client cursor --remembered` and replace the old entry with the printed one.

5. **Reopen DSH and reload Cursor.** Ask Cursor to call `bridge_connection({})`. `paired: true` means it reconnected without a code.

**Adding another client?** You can reuse the same task ID for other clients in this conversation, so you only pair by hand once. Repeat steps 2 to 5 with a different name.

With `--remembered`, `init` uses the client’s ID as the profile name, so save Hermes as `hermes` and Codex CLI as `codex`. To choose another name, pass the same `--profile <name>` to both `remember` and `init`.

If no permission is saved under that name, the client asks for a code as usual. It never uses T3’s permission.

## Choose what the client may do

| In the panel | On the command line | What the client can do |
| --- | --- | --- |
| **Can send** | `--allow-send` | Send tasks, read its own results and cancel its own tasks. |
| **Read-only** | `--read-only` | Check whether it is connected. It cannot send tasks or see any tasks. |

The panel starts with **Read-only**. The command needs one of the two options. Either way, DSH’s own file permissions still apply.

## See what is saved

In DSH, open **Bridge**. **Tools with access** shows each tool’s name, permission and conversation, and whether it is connected. When one tool is connected, the top of the panel names it, for example **Connected · cursor**. With more, it shows how many. Each task in the list says which tool sent it, for example **From cursor**, and you can cancel it there.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-tools-en-dark.png">
  <img src="assets/dsh040-0604-tools-en.png" alt="Three saved tools in the panel, each with its permission, whether it is connected, and a Revoke button" width="640">
</picture>

*Claude Code may only check the connection. Codex and Cursor can send tasks and are connected. Names are test data.*

You can also run these commands while DSH is open.

```sh
node owner-device.mjs status --all-profiles
node owner-device.mjs status --profile cursor
node owner-device.mjs status
```

The first command lists every named client. The second checks one. The third checks T3, which is not part of the list.

```json
{"profiles":[{"profile":"cursor","remembered":true,"allowSend":true}]}
```

`"unreadable": true` means the record is damaged and cannot be used. In the panel it reads **Record damaged**. Choose **Clean up** there or run `forget --profile <name>`, then save the client again.

## Stop one client or all of them

| What you want | What to do | What keeps working |
| --- | --- | --- |
| Stop one client | Choose **Revoke** next to its name in the panel, or run `node owner-device.mjs forget --profile cursor`. DSH can stay open. | T3 and all other named clients. |
| Stop T3 from reconnecting | Choose **Manage connection → Revoke remembered device** in DSH, or run `node owner-device.mjs forget`. | All named clients. |
| Stop Bridge here and remove every named client | Choose **Manage connection → Disable bridge** in DSH. The button may read **Disable and revoke all access** or **Disable and revoke other tools**. | T3’s saved permission, unless T3 is using it in this conversation. The confirmation says which. To remove it, use **Revoke remembered device**. |

**This reaches further than the current conversation.** It also removes named clients that belong to other conversations on this computer. The confirmation lists them before anything happens. The permissions do not come back after a restart.

**Revoke** and **Clean up** take effect at once, without a second confirmation. If the tool had a task whose result is unclear, the panel names the conversation to check.

In each case, tasks that have not started are cancelled and running tasks are asked to stop. Check the conversation to see what was already done.

Deleting an entry from a client’s settings does not remove its permission.

## When a conversation is paused

Sometimes Bridge cannot tell whether a task finished, for example after DSH closes unexpectedly. The task is marked **Pending review**. Until you check it, no client can start new work in that conversation. This prevents two clients from changing the same files while the first task’s result is unclear.

Other clients see `SESSION_MUST_RECONCILE`. They are not told which client or task caused it.

1. Open the main conversation in DSH and open **Bridge**. The panel shows the first unresolved task for each grant. After you check one, the next can appear.
2. Check the conversation and your files. Make sure the work has stopped.
3. Choose **Stopped, resume session…** and then **Verified, it stopped** for that task. Repeat for any others. If two or more tasks are waiting, **Review all…** shows them in one list.

This does not send the task again or mark it as completed. Removing and saving a client again does not clear the pause. Only you can clear it, in the DSH panel.

## Change the permission or conversation

In the panel, revoke the tool. Then open the conversation you want and add the tool again with the permission you need.

On the command line, quit DSH, remove the client and save it again. To switch conversations this way, pair by hand in the new one and use a task completed there.

```sh
node owner-device.mjs forget --profile cursor
node owner-device.mjs remember "<JOB_ID>" --profile cursor --read-only
```

If you save the same name to the same conversation again, use a new `requestId` for each new task. Request IDs that were already sent will not run twice.

## Name rules

- Use 1 to 32 lowercase letters, digits, dots, underscores or hyphens. Start with a letter or digit.
- Do not use two dots in a row or end with a dot.
- `t3`, `default` and Windows device names such as `con` are reserved.
- Give each client its own name. Two clients with the same name share one permission and one task list.

## What only T3 can do

Parallel workers still require T3. A named client works in the main conversation, one task at a time. If it asks for a new worker with `sessionId: "new"`, it receives `PARALLEL_OFF`.

The main conversation’s context is shared. Tasks are listed separately, but text in the conversation can influence later answers, whichever client sent it. Use a separate conversation for private work.

## Before you uninstall

1. Choose **Disable bridge** in the main conversation and check any running tasks.
2. Run `node owner-device.mjs status --all-profiles`. For each name still listed, run `node owner-device.mjs forget --profile <name>`.
3. Run `node owner-device.mjs forget` to remove T3’s permission.
4. Remove `dsh-bridge` from every client, then [uninstall Bridge](DEPLOY.md#remove-bridge).

## Common messages

| Message | What to do |
| --- | --- |
| This name already has access or a record | The panel changed nothing. Revoke or clean up that name first. If it is not in the list, choose another name. |
| A tool is marked **Outdated** | Its settings point to an old connector, or they [lack a time limit](MULTI-HARNESS-GUIDE.md#long-waits) and a long wait may be cut off. Click **Write config**, then **Update config**. |
| A tool is marked **Needs a check** | Its Bridge entry may be turned off, incomplete or point elsewhere. The file may also be unreadable, on a network path, or not the one the tool uses now. Open its settings and check. `node doctor.mjs --clients --detected` names the reason. |
| Access was not saved | The tool has no access. Check disk space and folder permissions, then try again. |
| `DESKTOP_RUNNING` | Quit DSH completely and try again. `status` and `forget` work while DSH is open. |
| `CONFIRMED_LIVE_JOB_REQUIRED` | Use the ID of a completed task from the main conversation, sent by T3 or by a client you paired by hand. |
| `FORGET_EXISTING_FIRST` | This name is saved for another conversation or permission. Run `forget --profile <name>` first. |
| `INVALID_PROFILE` | Choose a name that follows the rules above. |
| `USAGE` | Check the options. `remember` needs either `--allow-send` or `--read-only`. |
| `DEVICE_MAINTENANCE_FAILED` | Check that `DSH_HOME` is the folder DSH uses and that your account owns it. |
| The client still asks for a code | Compare the name in its settings with `status --all-profiles`. They must match. |

## Test status

- **Automated tests** cover saving, revoking and reconnecting named tools, and writing, refusing and undoing settings. They use DSH’s connection and task code with a stand-in for the model.
- **Real DSH 0.4 windows on Linux.** They were used to save access, preview and write settings, connect a tool, list and cancel its tasks. A test program played the tool.
- **After DSH closes or crashes**, a saved tool reconnected by itself in real DSH 0.3 and 0.4 windows and could send its next task without anyone opening the conversation. A task cut off by the crash waited for review and did not run again.
- No real Mac has been used.

See [verification by version](VERIFICATION.md) for recorded results.

# Changelog

**English** · [简体中文](CHANGELOG.zh-CN.md) · [Overview](README.md) · [Upgrade and rollback](docs/DEPLOY.md)

## 0.6.6 · 2026-12-28

### Upgrading from 0.6.4

- **The licence has changed.** Harness Bridge is still free, but for noncommercial use only, and AI crawlers may not collect it. See the [licence](LICENSE). Versions up to 0.6.4 were released under MIT, and copies received under it stay under it.
- **Existing setups keep working.** After the upgrade, some tools may be marked **Outdated**, because their older entry has no time limit and a long wait can be cut off. Click **Write config**, then **Update config** to add it. Your other settings stay as they are. For tools the panel cannot write, see the [client guide](docs/MULTI-HARNESS-GUIDE.md#long-waits).
- **Coming from an older version?** Read the [notes for 0.6.4](#before-you-upgrade) too.

### Added

- **Write config now works for Windsurf and VS Code Copilot.** The panel can write the settings of 39 tools, up from 37.
- **Find renamed tools by either name.** Cursor is now the Grok Build desktop app, Windsurf is Devin Desktop and CodeBuddy is WorkBuddy Code.

### Changed

- **Settings that moved.** Windsurf and VS Code Copilot now read new files, and Bridge writes there. If only the old Windsurf file has the entry, the panel says **Needs a check**. [See each tool](docs/MULTI-HARNESS-GUIDE.md#clients-with-a-new-name-or-location).
- **Set up Copilot once.** VS Code Copilot and Copilot CLI share one settings file. Write it for one and both work. Their tasks show the name of the one you set up. If its access was revoked or belongs to another conversation, click **Write config** for the other one to switch to that one’s own access.
- **CodeBuddy’s two files are written one at a time.** Its editor and its CLI read different files. The panel used to refuse when both were there. Now, after the first, click **Continue with the other file**. Each file has its own undo.
- **Tools that are no longer maintained show the date.** This applies to Continue and Amazon Q CLI. Existing installations still work, and you can still remove old entries.
- **Setup steps follow each tool’s current screens.** The instructions for T3 Code, OpenHands, Warp, Kimi Code, Trae, Augment, the new Void and JetBrains AI Assistant are updated.

### Fixed

- **Tools no longer cut off long waits.** Many tools limit each tool call, some to 60 seconds, which ended a longer `bridge_wait` early. New entries for Cline, Kimi Code, OpenClaw, ZeroClaw, Factory Droid, Goose, Qwen Code, Zed and others now set a limit that is long enough.
- **Fixed limits are explained.** Mistral Vibe, for example, ends each program after 60 seconds. With such tools, keep `bridge_wait` at its default of 55 seconds and wait again if the task is not done.
- **More moved settings are found.** `doctor --clients` now follows the variables that move the settings of Claude Code, Goose, Mistral Vibe, Pi and PicoClaw. If a variable holds a relative path, or on Windows one without a full drive such as `\foo` or `C:foo`, it says that the location is uncertain. It no longer sends you to check the file format and permissions.
- **Settings with comments.** `doctor --clients` can now read comments in CodeBuddy and Antigravity settings too.
- **Errors leave out your entry name.** If you give the Bridge entry a name of its own with `--name`, command-line errors show `<original-name>` in its place, so you can share them without giving it away.

### Test status

See [verification](docs/VERIFICATION.md#v066-results) for each check. The [known limits of 0.6.4](#known-limits) still apply, and nothing has been run on a real Mac.

## 0.6.4 · 2026-12-28

### Before you upgrade

- **Update Smart Flash to 0.6.13 or later first.** With an older version, Bridge sends no tasks and the panel asks you to update.
- **Tell your scripts about 10 tools.** `bridge_events` is gone. Use `bridge_wait({id,after:0,timeoutMs:0})` to read progress without waiting. It returns no answer text. When the reply has `more:true`, pass its `cursor` as the next `after`.
- **The connector has four files.** `desktop-session.mjs` is no longer included. If an old copy is left in the connector folder, you can delete it.
- **`doctor --export` is gone.** Use `node doctor.mjs --report --remembered --json --out report.json` instead. Add `--status "<JOB_ID>"` to include one task.
- **Existing setups keep working.** Tools that point to an older connector stay connected to it. The panel marks them **Outdated**, and **Update config** moves them to the new one.

### Added

- **Install one plugin and start.** The connector now comes with the plugin, and panel commands use DSH’s own Node. You no longer install Node or download a connector. [Install](docs/DEPLOY.md#install-the-desktop-plugin).
- **Start with your tool.** The panel opens on a short form: pick a tool, choose what it may do, and save. Its setup opens next. Pairing with a six-digit code, which T3 Code needs the first time, is one line below.
- **Write a tool’s settings from the panel.** **Write config** shows the file and the exact change, and writes only after you confirm. It backs up an existing file first, and you can undo it. This works for 37 of the 55 tools. The others keep the terminal command. [See the steps](docs/PROFILE-REMEMBER-GUIDE.md#write-the-settings-from-the-panel).
- **Installed tools come first.** The panel lists tools found on this computer at the top and marks those with Bridge settings as **Set up**, **Outdated** or **Needs a check**. In a terminal, `node dsh-bridge.mjs init --detect` prints a similar list, with a command for each tool that is not set up yet.
- **See what each tool is doing.** After you give a tool access, the panel shows whether it is connected. Its tasks appear in the task list as, for example, **From cursor**, and you can cancel them there.
- **Clear several paused conversations together.** When two or more tasks need review, **Review all…** lists them. After you check them, one click resumes the conversations that are ready. Nothing is sent again.

### Changed

- **Tasks use subscription quota only.** Bridge sends a task only if Smart Flash confirms that your pay-as-you-go DeepSeek balance will not be charged. The **official balance** switch in Smart Flash affects only your own DSH conversations. If the Bridge plugin in DSH is older than the connector, it must give the same answer before anything is sent.
- **Unnamed conversations get a name from the task.** Bridge uses the start of its first line. Without a name, DSH would send the task to another model to think of a title. Existing names stay as they are.
- **Titles and timeline reports follow the same rule.** Once a tool has sent a task to a conversation, those that DSH writes there by itself use only subscriptions, even after a restart. If that is not possible, DSH skips them. You can still type a title yourself, and your own chat is not affected.
- **Panel labels no longer assume T3.** The pairing box now reads **Tool pairing request**, and the checkbox reads **Allow this tool to send and cancel tasks**. **Read-only** and **Can send** are shown separately for a remembered device and for manual pairing.
- **Disable bridge says what it will revoke.** If other tools have saved access, the button changes to **Disable and revoke all access** or **Disable and revoke other tools**, and the confirmation lists them.
- **One command makes the whole problem report.** `doctor --report` works offline by default. Add `--remembered` or a connection name to test the connection too. [See the options](docs/LIVE-BRIDGE.md#create-a-report-for-an-issue).
- **Text follows your system language.** This now covers the terminal and what your tool’s AI reads: tool descriptions, errors and next steps. Use `--lang en` or `--lang zh` in a terminal. For the AI, set `HB_LANG` in the tool’s Bridge entry.
- **Local peering between command-line programs is marked experimental.** It stays off by default. DSH Desktop neither sends nor receives this kind of work.

### Fixed

- **Settings in unusual places.** Bridge follows variables such as `CODEX_HOME`, `HERMES_HOME` and `XDG_CONFIG_HOME`. If it cannot tell which file a tool reads, it writes nothing and tells you how to name the file. `doctor --clients` now also finds user settings for Cursor and OpenCode.
- **Settings with comments.** `doctor --clients` can now read comments and trailing commas in settings for OpenCode, Zed, Kilo Code, MiMo Code and VS Code Copilot, and in any `.jsonc` file. Automatic editing still leaves such files alone, so that your comments are not lost, and says so.
- **Claude Code and Command Code on Windows.** When these were installed with npm, PowerShell dropped the `--` from the command Bridge printed, and the tool then read Bridge’s options as its own. The printed command now survives this.
- **OpenCode 1 and 2.** New entries work with both. Earlier ones were written for OpenCode 2, and OpenCode 1 ignored their time limit, so a long wait could be cut off. Entries you already have still work and stay where they are.
- **Needs a check, when Bridge is not sure.** If Bridge cannot tell which settings file a tool uses, all its lists now say so and name the reason. It never opens a network path to find out. Claude Desktop on Linux is now looked up in its own folder.
- **Next steps in the terminal.** After `--write`, `init` says how to check that it worked. For a tool that already has access in DSH, it suggests `--remembered`. When `--remove` does not match, it gives only the reason and the way out. A mistyped option gets a suggestion.
- **Clearer errors.** If the folder for a settings file is missing, the message says so and suggests `mkdir`. A misspelled tool name gets a suggestion. Claude Code tells you to add `--project`.
- **The panel’s refresh button** now also recovers tasks that need review.

### Removed

- The `bridge_events` tool, `desktop-session.mjs` and `doctor --export`. See [Before you upgrade](#before-you-upgrade) for replacements.

### Known limits

- Parallel workers still require T3 Code. Other tools run one task at a time in the main conversation.
- The model name in DSH’s model menu is Chinese in every language.
- A Bridge plugin from before 0.6.4 cannot stop one request: on DSH 0.4, the first task sent to an unnamed conversation can make DSH use your official balance once to think of a title. Update the plugin, or name the conversation first.
- Most of the 55 tools have been checked only for the settings Bridge generates. They have not been tried with DSH Desktop. Nothing has been run on a real Mac.

### Test status

The full suite passed on DSH 0.3 and 0.4 (4,407 passed, 0 failed, 18 skipped on each). So did the checks in real DSH windows, including reconnecting after DSH restarts. Nothing has been run on a real Mac. See [verification](docs/VERIFICATION.md#v064-results) for each check.

## 0.5.18 · not released on its own

### Added

- **Give another tool access from the DSH panel.** Open **Connection & access → Add another tool**, choose a name and pick **Read-only** (the default) or **Can send**. You no longer need to quit DSH or finish a task first. The panel saves the permission. You still set up the client yourself with the command it shows. [See the steps](docs/PROFILE-REMEMBER-GUIDE.md#add-a-tool-from-the-dsh-panel).
- **Create a redacted report for an issue.** `node doctor.mjs --report` summarizes versions, connection state, saved permissions and client settings. It leaves out local usernames, keys, session IDs and chat text. Add `--json` for JSON or `--out <file>` to save it. It never replaces a file or writes into DSH or peer data folders. [See what it contains](docs/LIVE-BRIDGE.md#create-a-report-for-an-issue).
- **Settings for Continue CLI (`cn`).** Earlier versions printed settings only for the IDE extension, and `cn` does not read that file. `init --client continue` now also prints the YAML list for `cn`, and `doctor --clients` checks it. [Set it up](docs/MULTI-HARNESS-GUIDE.md#continue).

### Changed

- **Bridge stays off if DSH lacks an interface it needs.** This can happen after a DSH update. Bridge then opens no task ledger and accepts no connections. `node doctor.mjs` reports `host_incompatible` and asks you to update Bridge. Bridge waits for DSH to finish loading before it decides, and checks again if a missing service appears later.

### Known limits

- Tools added in the panel work in the main conversation, one task at a time. Parallel workers still require T3.
- `--write` edits only the JSON file for the Continue IDE extension. Add the YAML for `cn` by hand.
- `cn` 1.5.47 allows 60 seconds per tool call. The default `bridge_wait` of 55 seconds fits. If a longer wait times out, wait again with the same task ID.
- The interface check was tested by removing interfaces in a simulated DSH. No DSH version newer than `0.4.0-rc.1` was run. If a future DSH refuses to load the plugin at all, Bridge cannot report the reason.

### Test status

On DSH 0.4, the full Linux tests passed with 4,207 passed, 0 failed and 18 skipped. **DSH 0.3 did not run the full suite; both type checks and public repository CI passed.** The panel passed 35 of 35 checks in a real DSH 0.4 window, in the light theme. That run revoked and cleaned up saved tools. It showed the collapsed **Add another tool** entry without expanding the form or saving a new permission. Automated tests cover that step. Continue CLI passed 5 of 5 checks on Linux with a scripted model and a stand-in for DSH. Public repository tests passed on both DSH 0.3 and DSH 0.4 (314/314 files, 3,420 passed, 0 failed, 16 skipped; plugin build `0.1.0-sim.2`, 5 connectors with 0 static `node:sqlite`, `check-mcp` 9/9, 55-client parity, dual `tsc` 0/0 on each). See [what was tested](#what-was-tested).

## 0.5.16 · not released on its own

### Added

- **See and revoke each saved tool in the panel.** **Connection & access** lists each tool with its permission and conversation. **Revoke** stops that one tool. **Clean up** removes a damaged record. If a revoked tool had unfinished work, the panel names the conversation to check.
- **Help with spaces in Windows paths.** Cline CLI cuts the launch command at spaces, so Bridge does not start. Roo Code does so when both the Node path and another part contain a space. `init` and `doctor --clients` now explain this. `init` also prints PowerShell commands that use short paths, such as `C:\PROGRA~1\nodejs\node.exe`. [See the details](docs/MULTI-HARNESS-GUIDE.md#windows-paths-with-spaces).

### Fixed

- Revoking a tool while the task ledger is locked now keeps its conversation paused until you have checked any unfinished task.
- After a restart, a conversation takes no new tasks until Bridge has recovered every saved tool's earlier tasks there.
- In a worker conversation, unresolved tasks must be checked in order, as in the main conversation.
- `peer check` checks file permissions again just before it opens the pairing data.

## 0.5.14 · not released on its own

### Added

- **More clients can reconnect without a new code.** Until now only T3 could. Each client now gets its own saved permission under its own name, for example `node owner-device.mjs remember <JOB_ID> --profile cursor --allow-send`. Clients do not share T3’s permission or see each other’s tasks. You can remove one without disconnecting the rest. [Set it up](docs/PROFILE-REMEMBER-GUIDE.md).
- **See every saved client.** `node owner-device.mjs status --all-profiles` lists them and marks damaged records as `unreadable`.
- **Six more clients, 55 in total.** Junie CLI, Grok Build, MiMo Code, Codewhale, Nanocoder and Command Code. Bridge can edit a settings file for 43 clients. Command Code gets commands to copy instead. Aider, Plandex and Emacs gptel still receive guidance only. [See the details](docs/MULTI-HARNESS-GUIDE.md#clients-added-in-0514).
- **Shutdown dates in the client list.** iFlow CLI and Roo Code are marked in `init --list` and the DSH panel. You can still remove their old entries.

### Changed

- **Disable bridge now covers every named client.** It closes the current conversation to Bridge and removes all named Desktop permissions on this computer, including those for other conversations. To stop one client, use `node owner-device.mjs forget --profile <name>`.
- **One unclear result pauses the conversation for everyone.** If a task’s outcome is unknown, no client can start new work in that conversation until you check the task in the DSH panel. Each task is cleared separately. Clearing never sends it again.
- **`junie` now means Junie CLI.** It used to select JetBrains AI. Both use the same file. Remove an older entry with `--client jetbrains-ai --remove` and its original options. [Migration steps](docs/MULTI-HARNESS-GUIDE.md#if-you-used-the-name-junie-before).
- **Local peering returns results sooner after a brief failure.** The receiver retries up to three times over about 1.5 seconds. If that fails, the existing 60-second check still recovers the result. Withdrawing permission stops the retries at once.

### Fixed

- A refused first `peer pair` no longer leaves empty files behind. Bridge also refuses to export a key over its own data files.
- After pairing, `peer check` fills in this computer’s real instance ID in the commands it suggests.
- After you withdraw incoming permission, the pending confirmation clears when the sender comes back. It stays pending if any task could not be confirmed as stopped.

### Known limits

- Parallel workers still require T3. Named clients work in the paired main conversation, one task at a time.
- Named clients are saved from the command line. The panel button **Remember this device** still applies to T3 only.
- A named client saved with `--read-only` can only check its connection.
- If a peer task was never confirmed as stopped, `peer status` keeps showing a pending confirmation. New transfers in that direction stay blocked.

### Test status

Standalone public offline CI (both DSH versions), full Linux integration, Windows focused suites, 28 official Linux CLI packages plus 5 compiled `DesktopHost` concurrency/peering checks, and 21 real Electron Desktop suites (`255/255`, including light/dark 55-client visual QA) passed. One separate fixed-account follow-up window check failed (`14/15`, not part of the 255; also failed on 0.5.8 in a follow-up run, cause not confirmed). Automatic reconnection of a separately named client after a real DSH Desktop window restart still awaits separate real-window confirmation. See [what was tested](#what-was-tested) and [full verification details](docs/VERIFICATION.md).

## 0.5.12 · not released on its own

### Added

- iFlow CLI shut down on 2026-04-17 and Roo Code on 2026-05-15. Previews and `doctor --clients` now say so and explain how to remove an unchanged entry. The check no longer suggests turning a disabled entry back on.

### Changed

- `doctor --clients` understands TOML 1.0 settings that it could not read before, including lists and text that span several lines. The order of entries no longer affects the result.
- Files that are not valid UTF-8 are reported as `unknown` instead of being treated as readable.
- New entries cannot be named `__proto__`, `constructor` or `prototype`, in any letter case. Hermes also rejects `true`, `false` and `null`. You can still remove older entries that used these names, except `__proto__`.

### Fixed

- Includes two local peering fixes that 0.5.10 lacks. Checking status while the task ledger is being created no longer causes a “database busy” failure. An empty ledger file is no longer treated as damaged.

## 0.5.10 · not released on its own

### Changed

- An idle Bridge panel no longer redraws when other DSH conversations update.
- Task timelines are built when you can see them. In a test with 20 finished tasks, opening the panel built 4 timelines instead of 20.
- Each health check reads the DSH state once. Permissions and quota are still read fresh every time.

The tests count the work avoided. They do not measure how much faster the panel feels in daily use.

### Known limits

- This build was made before the last two peering fixes in 0.5.8. Use 0.5.12 or later if you use local peering.

## 0.5.8 · not released on its own

- **Find a client in DSH.** Search by name, ID or alias in **Connect another coding tool (49)**. Select a result to see its configuration format, suggested location and setup command. The command prints a preview. The panel checks the recorded connector directory, the DSH home and the folder beside a local plugin archive. If the card is missing, run `node dsh-bridge.mjs init --list --lang en` in the connector folder.
- **Edit one file on request.** For 38 templates, add `--config` with an absolute local path to preview a change. Use `--write` to add the entry and `--remove` with the original options to remove an exact match. Changes to existing files get a sibling `.bak`. [See the examples and limits](docs/MULTI-HARNESS-GUIDE.md#edit-one-file).
- **Diagnose missing tools.** `node doctor.mjs --clients` reports on all 49 entries without editing them. It checks candidate files for 43 and gives manual directions for six. Filter with `--client hermes,pi,oh-my-pi,codex`. The report flags short Hermes timeouts and Pi adapter settings that can drop idle connections.
- **Automatic reconnection works only from T3 for now.** The panel’s **Remember this device** saves the record T3 uses. Other clients still pair manually, even with `--remembered`. Before switching T3 from manual pairing, remove the old entry with its original options. [See the steps](docs/LIVE-BRIDGE.md#remember-this-device-and-run-workers).
- **Remove a Codex entry safely.** If Codex has saved tool approvals for Bridge, `--remove` leaves the file unchanged and prints the manual steps.
- **Prepare a local ACP receiver.** `peer acp-template` prints platform-specific examples. `peer check` inspects local prerequisites and grants offline. Neither starts a receiver or sends work. [Local peering](docs/MULTI-HARNESS-GUIDE.md#optional-local-peering) remains off by default.
- **Test coverage.** Twelve simulated hosts launch the packaged connector over MCP stdio with a local test agent. Real application installation and pairing require separate checks. Native Mac hardware remains unverified. The 49 templates include Generic MCP. Aider, Plandex and Emacs gptel have [separate guidance](docs/MULTI-HARNESS-GUIDE.md#three-additional-tools-with-guidance-only).
- The Desktop plugin targets DSH `0.3.0-rc.2` and `0.4.0-rc.1`. Earlier screenshots show the [English panel](docs/assets/dsh040-connect49-en.png) and [360 px layout](docs/assets/dsh040-connect49-narrow-en.png) on DSH 0.4.

## 0.5.2

- Added connector `--version`, bilingual `--help` and `--lang`, plus offline ledger statistics and cleanup previews. See [local commands](docs/LIVE-BRIDGE.md#local-commands-and-troubleshooting).
- Added optional local peering. It stays **off by default**. `peer send --dry-run` previews a transfer. `peer revoke` withdraws one direction or both. Received jobs cannot be forwarded again.
- Improved quota labels in narrow windows and rejected `dsh-plugin:` references before dispatch.

## 0.5.0

- Added MCP configuration previews and separate named pairing records. T3 keeps its existing record when no profile is specified. A separately enrolled standalone ACP host offers nine tools.
- Improved quoting for paths with spaces and Unicode. Repeating an identical request under the same grant returns the original receipt. Revoking an independent grant leaves other grants intact.

## 0.4.108

### Added

- DSH 0.4 opens model settings through native navigation. The panel follows the host language and font size. DSH 0.3 keeps its previous navigation.
- Job status, waits, the panel and diagnostics show when a worker needs your input. If `waitingNoClient` is true, open a DSH window to respond.
- `owner-device.mjs status` distinguishes damaged records, unsafe permissions and linked paths. Linux deployment errors show the expected folder layout. Upgrades can preserve a newer, independently installed Smart Flash.

### Changed

- Bridge checks host capabilities at runtime. Missing optional features fall back safely. If the check throws, new worker creation stops. Local connector builds without a version now warn and report `0.0.0-dev`.
- Diagnostic exports trim long text before redaction and have a **64 KiB** limit. Local logs mask sensitive details.

### Fixed

- Workers recheck changed session history before resuming. Filtering a task out of the panel closes its expanded timeline.
- `--workspace` now checks resolved directories before automatic reconnection.

### Security

- Bridge blocks desktop control, persistent terminal controls and timeline writes. Sessions bound to a remote SSH host cannot start local workers. Stopping a task attempts to release held keys and mouse buttons.
- [Deployment](docs/DEPLOY.md) checks managed package SHA-256 digests against receipts. Missing digests return `RECEIPT_UNVERIFIED`. Different content under the same version returns `PACKAGE_MISMATCH`.

## 0.4.106

### Changed

- **On POSIX, quit every host sharing the ledger before upgrading or rolling back.** Leave lock files in place.
- Indexed history queries reduce scanning during waits. More remembered clients can reconnect together. Batch cancellation can request stops while a ledger writer is busy.
- Read-only `--hold` connections now allow the default 55-second completion wait. macOS package checks inspect the Electron Framework.

### Fixed

- Concurrent processes no longer remove each other’s active ledger locks. A worker reused during cleanup stays open.
- Invalid reset times no longer restore exhausted quota. Smart Flash 0.6.14 reports `usable` for single accounts too. Diagnostics recognize `UNSUPPORTED_QUOTA_KIND` and preserve `CONTEXT_TOO_LONG` through the panel and timeline.

## 0.4.104

### Added

- Smart Flash 0.6.14 can report free slots (`availableLines`), per-account reasons (`meterReasonCode`) and filtered work routes (`workRoutesRestricted`). Wide layouts show separate progress bars. Unavailable accounts remain distinct from stale readings.
- `waitingForUser` distinguishes approval, a question and other prompts without revealing the command or question.

### Changed

- The panel hides the billing warning when Smart Flash confirms `officialBalanceServesT3: false`. With v0.6.13+, bridge tasks and their subagents use subscriptions only.

### Fixed

- Linux checks `~/.hb` before the XDG runtime directory. macOS process detection checks both locations.
- A task with a DSH session reference is rejected before submission. Remove the reference and keep the original session selection.

### Security

- Read-only connections omit `endpointIds`, account labels and groups. Redaction covers escaped JSON keys and truncated credentials.

## [0.4.102] - 2026-12-27

Harness Bridge adopted the MIT License.

### Added

- Switch between English and Simplified Chinese with `EN / 中文` in the DeepSeek Harness Desktop (DSH) panel, timeline and settings. Changes take effect immediately. For `doctor.mjs` and `owner-device.mjs`, use `--lang en`, `--lang zh` or `HB_LANG`.
- Deploy matching-version offline bundles on Windows, macOS and Linux with `deploy-desktop.mjs`. It supports `preflight`, `install` and `rollback` and creates a separate backup directory when applying changes. [Deployment guide](docs/DEPLOY.md)

### Changed

- With Smart Flash **0.6.13 or later**, T3 tasks and their subagents use subscription quota only (`officialBalanceServesT3: false`).
- Smart Flash now receives and reports all seven reasoning effort levels. The subscription panel shares a five-second cache of account status, prioritizes `meterResetAt` for quota resets and uses `accounts[].endpointIds` to display friendly account names.
- Accounts stay in a consistent order when usage refreshes. The panel now explains what happens when you revoke access or clear a review hold.

### Fixed

- On macOS and Linux, rolling back the bridge after a separate Smart Flash upgrade no longer triggers a false warning about changes to Smart Flash.
- On POSIX systems, socket paths longer than 103 bytes now resolve to a predictable shorter path in a private directory.

### Security

- The bridge rejects symbolic links and junctions in local authorization paths. The installer also rejects symlinked connector and backup locations.

## [0.4.100] - 2026-12-27

**Before upgrading DSH** — DSH 0.4 rewrites workspace records. Rolling back the bridge cannot restore those records to the DSH 0.3 format.

### Added

- Added support for DSH `0.4.0-rc.1` while retaining support for `0.3.0-rc.2`. The panel collapses in narrow windows and picks up host configuration changes automatically.
- `doctor.mjs` now suggests next steps in its health report. Use `--export` for a redacted JSON report that omits task content, pairing codes, session identifiers and local paths.

### Changed

- The task timeline (`TraceView`) now uses a separate display model and explains more than 190 error codes in plain language.

### Fixed

- Keyboard shortcuts no longer reach the underlying conversation while a dialog is open. Busy indicators now account for concurrent sessions.
- Cancelling a worker task also requests cancellation of its subagents and background tool jobs.

### Security

- Working folder checks now reject system directories and parent directories that hold multiple worktrees.

## [0.4.84] - 2026-12-26

### Added

- Run independent tasks in parallel work sessions after remembering your device. The default limit is four. Choose a preset up to 64 or follow subscription capacity automatically, reserving one slot for the main session.
- The queue accepts up to 128 waiting tasks per T3 connection and 256 per bound session.
- Track current usage and availability across subscription accounts in one panel.

### Security

- You can allow T3 to choose a project folder (`cwd`) for new work sessions. The bridge checks the resolved path and limits permissions to `workspace-write` at most.

## [0.3.0] - 2026-12-17

This entry covers the 0.3 series through 0.3.17 on 2026-12-20.

### Added

- Choose **Remember this device** in DSH and start the connector with `--remembered` to reconnect after a restart without pairing again. Manage the saved authorization locally with `owner-device.mjs`.

### Security

- When an interruption leaves a task's outcome unknown, **Pending Review** (`uncertain`) pauses only the affected session. Check the result in DSH before clearing the hold. Clearing it never resends the task or marks it complete.
- Sending a message in a work session returns control to you immediately (`OWNER_JOINED`). The bridge stops forwarding replies to T3 and blocks automated follow-ups, including attempts to cancel your turn.

## [0.2.16] - 2026-12-16

### Added

- The 11 MCP tools support pairing, connection checks, task submission, progress tracking, cancellation and subscription routing. A compact timeline (`TraceView`) shows each task's stages.
- A local SQLite ledger stores tasks and events for paginated history and recovery. It uses WAL and `BEGIN IMMEDIATE` transactions. The bridge checks `(scope, requestId)` to prevent duplicate dispatch.

## [0.2.0] - 2026-12-16

### Added

- Connect T3 to DSH on the same computer over a Windows named pipe or a Unix domain socket. The bridge opens no TCP ports.

### Security

- Enable the bridge and confirm a six-digit pairing code in DSH. Connections start read-only. You can grant permission to send and cancel tasks, then revoke access in one click.

## What was tested

Each number applies only to the version in its column. DSH 0.3 means `0.3.0-rc.2` and DSH 0.4 means `0.4.0-rc.1`.

| Check | 0.5.8 | 0.5.10 | 0.5.12 | 0.5.14 | 0.5.16 | 0.5.18 |
| --- | --- | --- | --- | --- | --- | --- |
| Full tests on Linux, DSH 0.3 | 3,973 passed, 0 failed, 18 skipped (390 files) | 3,973 passed, 0 failed, 18 skipped (392 files) | 4,013 passed, 0 failed, 18 skipped (395 files) | 4,084 passed, 0 failed, 18 skipped (399/399 files) | 4,127 passed, 0 failed, 18 skipped (402/402 files) | **Not run** |
| Full tests on Linux, DSH 0.4 | Same counts | Same counts | Same counts | 4,084 passed, 0 failed, 18 skipped (399/399 files) | 4,127 passed, 0 failed, 18 skipped (402/402 files) | 4,207 passed, 0 failed, 18 skipped (406/406 files), see the note below |
| Type checks, both DSH versions | No errors | No errors | No errors | 0/0 errors per version | 0/0 errors per version | 0/0 errors per version |
| Public repository tests, each DSH version | 3,190 passed, 0 failed, 16 skipped (299 files) | Not run | Not run | 3,297 passed, 0 failed, 16 skipped (307 files); build (`0.1.0-sim.2` sim runtime), 5 connectors (0 static `node:sqlite`), `check-mcp` 9/9, 55-client page parity, dual `tsc` 0/0 | Not run | 3,420 passed, 0 failed, 16 skipped (314 files); build (`0.1.0-sim.2` sim runtime), 5 connectors (0 static `node:sqlite`), `check-mcp` 9/9, 55-client page parity, dual `tsc` 0/0 |
| Selected tests on Windows | 233 passed, 0 failed, 2 skipped, after one test was rerun | Not run | 117 passed, 0 failed | 181/181 passed in 12 suites | 164/164 passed in 11 suites, on a build before the last fixes | No full pass recorded. 5/5 quick checks passed |
| Real DSH windows | 271 of 271 on both DSH versions | 66 of 67, including the upgrade from DSH 0.3 to 0.4 | 89 of 90 on DSH 0.4, plus 24 of 24 light and dark checks | **255/255** across 21 suites on both DSH lines (DSH 0.3: 9 suites, 102/102; DSH 0.4: 12 suites, 153/153 incl. light 19/19 + dark 19/19 = 38/38 · 52 captures & `0.3 → 0.4` upgrade 13/13); one separate fixed-account follow-up check failed (`14/15`, not part of the 255) | No run recorded | 35/35 panel checks on DSH 0.4, light theme only, 42 captures. No other window suites |
| Official Linux packages | 7 packages and a structure check | Not run | 10 packages, see scope below | **28/28** official Linux packages (18 CLI-driven round-trips + 10 config/connect/11-tool checks, see scope below) + **5/5** compiled `DesktopHost` concurrency, revocation & mutual peering checks | Not run | Continue CLI, 5/5 checks. The other 28 were not rerun |
| Named client reconnecting in a real DSH window | Not available | Not available | Not available | Awaiting separate confirmation | Awaiting separate confirmation | Awaiting separate confirmation |

- **Fixed-account follow-up check.** One window check failed (`14/15`). It is not part of the 255. A follow-up pinned to one account should wait for a free slot, but it moved to another subscription line. The check failed on 0.5.10 (`66/67`), 0.5.12 (`89/90`) and 0.5.14. With the same Smart Flash package, 0.5.8 passed it twice, then failed it in a run about a minute after the 0.5.14 run. No Bridge task was running at that moment. The failure is not unique to newer versions, but its cause is not confirmed.
- **0.5.18 full tests.** The full run used the source just before a final edit to one test file. Its type check failed there. The edit swapped two arguments of one assertion in `tests/host-compat-guard-128.spec.ts`. No product code changed. On the final source, that file passed 30 of 30 and both type checks were clean on DSH 0.3 and 0.4. The whole suite was not repeated.
- **Continue CLI on 0.5.18.** The official `@continuedev/cli` 1.5.47 ran `bridge_health → bridge_submit → bridge_wait` itself. It did so with the printed YAML list in `~/.continue/config.yaml`, and again with `cn --mcp ./dsh-bridge.yaml`. `doctor --clients` also gave the expected answer for four layouts. Model replies came from a script on `127.0.0.1`, and a test program stood in for DSH. The IDE extension was not run.
- **Ten more packages on 0.5.14.** OpenClaw `2026.12.22`, ZeroClaw `0.9.1`, Junie CLI `4327.12`, CodeBuddy `2.192.0`, Nanocoder `1.32.0`, Cline `3.0.77`, Mistral Vibe `3.2.9`, Command Code `1.100.3`, HKUDS Nanobot `0.5.1` and ForgeCode `2.14.0` each ran the same three calls themselves, with the same scripted model and stand-in. [See how each was set up](docs/VERIFICATION.md#official-linux-packages).
- **0.5.14 Linux package & compiled `DesktopHost` coverage.** The first 18 official Linux packages passed offline in isolated namespaces over POSIX `0700`/`0600` encrypted UDS with `doctor --clients` reporting `config_visible` (`adviceCount: 0`) plus standalone ACP 9-tool verification:
  - **8 official CLIs completed `bridge_health → bridge_submit → bridge_wait` directly in the CLI itself:** Codewhale `0.10.5` via native `codewhale mcp call` (using its official `mcp_backend = "rust"` setting after the default sandbox backend failed in the isolated namespace), plus OpenAI Codex CLI `0.180.0`, Anthropic Claude Code `2.1.358`, GitHub Copilot CLI `1.0.129`, Block Goose `1.64.0`, Charmbracelet Crush `1.2.1`, Moonshot Kimi Code `2.11.1`, and Sipeed PicoClaw `0.3.1` via a `127.0.0.1` scripted loopback model endpoint.
  - **6 packages verified config loading / live connection with a test runner completing the encrypted UDS round-trip:** OpenCode V2 `2.6.7`, NousResearch Hermes `0.19.0` (PyPI wheel + Python `3.12.16`, `securityIssues: []`; the full Hermes app was not run), Kilo Code `7.11.3` (`connected`), MiMo Code `0.1.18` (baseline, `connected`), Factory Droid `1.42.0` (manual paste, `connected` + 11 tools), and Grok Build `1.0.116` (`connected` + 11 tools).
  - **4 official CLIs verified live connection or all 11 bridge tools (no task dispatched):** Google Gemini CLI `0.74.1`, Qwen Code `0.32.0`, Pi `1.12.0`, and Oh-My-Pi `19.8.15`.
  - **Real compiled `DesktopHost` (`5/5` passed):** Bundled the production `DesktopHost` core (DSH sessions, Smart Flash and replies were stand-ins; no Electron window ran) to verify 5-profile `owner-device.mjs` `0600`/`0700` enrollment, copy/cross-profile spoofing rejection (`PAIR_REQUIRED`), 4 saved permissions used at once with `12/12` `UNKNOWN_JOB` cross-profile isolation (Codex and Claude Code sent their own tasks; a test program sent the Pi and Hermes tasks), hot revocation (`codex`) + in-flight `pi` revocation triggering real `SESSION_MUST_RECONCILE` hold without disrupting survivors (a test program sent the Hermes task and held all three sessions in the in-flight check), and real `peer-bridge.mjs` two-way encrypted `peer-alpha ↔ peer-beta` dispatch and `in` revocation.
  - Counting T3, these 18, the ten above and Continue CLI at their stated depths leaves **25** of the 55 catalog entries verified only for config template generation, `--write`/`--remove`, and `doctor --clients`, without running each upstream app.
- **Earlier Linux coverage (0.5.8 and 0.5.12).** They ran offline in an isolated Linux environment. The receiver was a test program with permissions prepared in advance.
  - Codex CLI 0.180.0 and Claude Code 2.1.358 sent a task and waited for its result. Their model replies came from a local script.
  - Gemini CLI 0.74.1 and Qwen Code 0.32.0 reported a working connection. No task was sent.
  - Pi 1.12.0 and Oh-My-Pi 19.8.15 found all 11 Bridge tools. No task was sent.
  - The Hermes 0.19.0 package loaded the settings. A test program ran the command and completed a task without the full Hermes app. OpenCode 2.6.7 was checked for configuration structure only in 0.5.8. The 0.5.12 package read the generated settings, and a test program ran the command it read to complete a task.
  - On 0.5.12, Kilo Code 7.11.3 and Factory Droid 1.42.0 connected and listed tools. A test program submitted and received tasks. Droid settings were entered manually.
- **What this does not show.** The 29 single-client Linux runs used an offline encrypted UDS test receiver (and `127.0.0.1` scripted loopback model endpoints where a model turn ran), and the 5 concurrency/peering runs used compiled `DesktopHost` with an in-memory session driver—none paired with a full Electron DSH Desktop window, called a live online model, or used a real subscription. Named-client automatic reconnection after a real Desktop window restart still awaits separate confirmation.
- **Simulated coverage in 0.5.12.** Tests added, checked and removed settings for all 38 editable clients of that version. Six test programs also exchanged tasks in 18 directions, and tasks that looped back to their starting point were rejected. The client apps themselves were not involved.
- Native Mac hardware has not been tested.

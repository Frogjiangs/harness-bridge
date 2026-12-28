# Security policy

## Report a vulnerability privately

[Open a private GitHub security advisory](https://github.com/Frogjiangs/harness-bridge/security/advisories/new). Use this channel for unexpected charges, access outside the selected session or folder, failed stops or revocations, and disclosure of protected data. Keep sensitive details out of public issues, discussions and pull requests.

Include the affected versions of Bridge, DSH Desktop, Smart Flash and Node.js, the operating system, client, permissions, reproduction steps with test data and observed impact. Review any diagnostic export before attaching it. Omit pairing material, connection names, account details, tokens, configuration files and conversations.

Security updates cover the **0.6.x**, **0.5.x** and **0.4.x** lines. Upgrade older installations to a supported release. The setup commands below describe the 0.6.4 source. Check the version of your installed connector before applying them.

## Adding and removing a client

- **Preview.** The DSH panel shows the target file and the exact entry, or a command to copy. `node dsh-bridge.mjs init --client <ID>` prints settings in a terminal. Check the executable, connector path, profile and workspace before using them. The 55 catalog entries describe setup formats. Review the client and any adapter you install.
- **Write from the panel.** For 37 clients, [**Write config**](docs/PROFILE-REMEMBER-GUIDE.md#write-the-settings-from-the-panel) edits one file in your user folder after you confirm. The panel sends only the client name, and the plugin decides the path. It refuses links, junctions, files with comments, conflicting entries and files that changed since the preview.
- **Write from a terminal.** For 43 templates, [preview one file](docs/MULTI-HARNESS-GUIDE.md#edit-one-file) with `--config "<ABSOLUTE_FILE>" --dry-run`. Use a regular local file in an existing directory without symlinks or junctions. `--write` adds the entry or creates the file.
- **Backups.** Both ways leave a sibling `.bak` when they change an existing file. It may include credentials for other servers. Keep it private and out of version control.
- **Undo.** Use **Undo** in the panel, or repeat the command with `--remove` in place of `--write` and all other options unchanged. Removal needs an exact match. For manual or edited settings, compare the plain preview with the actual entry and remove only that server and its associated settings. Check Codex tool approvals or ZeroClaw bundle references when applicable. Reload the client. **Removing settings leaves its grant active.**
- **Inspect.** [`doctor.mjs --clients`](docs/MULTI-HARNESS-GUIDE.md#check-client-settings) reads candidate files in the listed user and project locations for 48 entries and suggests manual checks for seven. The panel runs a similar read-only scan to list installed tools first. Neither connects to a service. A disabled entry can still be visible. Check the loaded tools in the client, then use `bridge_connection` and `bridge_health` before sending work.

## Who can connect

**Local transport.** The connector and peers use Windows named pipes or Unix domain sockets. The Bridge transport opens no TCP listener. Ephemeral X25519 and transcript-bound HKDF-SHA256 derive separate AES-256-GCM keys for each direction. DSH, Smart Flash and enrolled agents may contact model providers when work runs.

**Manual pairing.** Use a dedicated project conversation because work sent to the main session shares its context. Enter the client's six-digit code yourself in DSH and reject unexpected requests. Read-only access reveals status and quota. It withholds answers, worker titles, custom account labels and endpoint IDs. Send access adds result access, cancellation and route changes. Parallel work and custom folders have separate controls.

**Remembered access.** The DSH panel saves T3 and any [tool you add](docs/PROFILE-REMEMBER-GUIDE.md) under its own name. A tool added in the panel starts as **Read-only**, needs no pairing code and applies to the conversation shown. The panel shows whether it is connected and lists the tasks it sends, so you can cancel them. The command line can save a client too. Only T3 can start parallel workers. Use separate [named profiles](docs/MULTI-HARNESS-GUIDE.md#keep-pairings-separate) for independent grants. Clients using the same record can share history. `--workspace` limits automatic reconnection to the resolved directory and its descendants. A missing profile never inherits another profile's record. The host verifies the grant and session on job access.

| If you need to… | Action and remaining access |
| --- | --- |
| Stop a job | Use `bridge_cancel` and check the final state and any changes already made. |
| End this connection | `bridge_disconnect` closes the connection. Dispatched work can continue and remembered access survives. |
| Revoke T3’s default grant | Choose **Manage connection → Revoke remembered device** in DSH. Unsent jobs under that grant are discarded and active jobs receive stop requests. Manual pairing stays active. |
| Stop one named client | Choose **Revoke** next to its name under **Connection & access**, or run `node owner-device.mjs forget --profile cursor` for Cursor. T3 and other profiles stay active. |
| Close the session | **Disable bridge** also removes every named Desktop grant on this computer, even those linked to other conversations, and T3’s default grant if T3 is using it in this conversation. The confirmation lists them. Verify that work and descendants stopped. Revoke peer directions separately. |

See [stop work or withdraw access](docs/LIVE-BRIDGE.md#stop-work-or-withdraw-access) and [remove Bridge](docs/DEPLOY.md#remove-bridge). Stopping work cannot undo changes already made.

## Execution and costs

- **Session and folder.** Bridge rejects `danger-full-access` and references to `dsh-session:` or `dsh-plugin:` in submitted text. Only a new worker with folder permission can use a custom directory. The host checks the resolved path and rejects network, device, root and protected locations. Custom folders allow at most `workspace-write`. A worker taken over by the owner stops forwarding later replies.
- **Host and tools.** Bridge refuses remote SSH execution hosts and stops worker creation if it cannot verify the execution host or directory. Bridge turns block desktop control, interactive terminal control and timeline writes. The DSH sandbox still determines which files an authorized task can change.
- **Desktop billing.** Bridge sends work only when Smart Flash **0.6.13+** reports `officialBalanceServesT3: false`. Bridge work, including subagents, then uses subscription quota and not the pay-as-you-go balance. With an older version, or no clear answer, it sends nothing. An older Bridge plugin in DSH must give the same answer before the connector sends it a task. In a conversation that has taken bridge work, the titles and timeline reports DSH writes by itself also use only subscriptions. Plugins from before 0.6.4 do not control those requests, see [known limits](CHANGELOG.md#known-limits). Pay-as-you-go settings in Smart Flash apply only to your own DSH conversations.
- **Conversation names.** Bridge names an untitled conversation from the first line of the task, up to 32 letters or 16 Chinese characters. If that part looks like it holds a password or key, the name is “Harness Bridge”. Otherwise DSH would send the task text to a model to get a title. Existing names stay.
- **Interrupted work.** An `uncertain` outcome pauses new work in that session even with another `requestId`. [Inspect the original conversation](docs/LIVE-BRIDGE.md#recover-a-task-after-interruption), files and running subtasks before confirming a stop. Confirmation reopens the session without replaying the task or changing the receipt.

## Optional local peering

Peering is experimental and starts off. Grants are directional and separate from Desktop pairing. Discovery can locate a peer, but authorization requires a verified pair. Compare the check code on both sides. Keep each pair's private directory outside the project and accessible only to your OS account.

Run `node dsh-bridge.mjs peer help` for syntax. `peer check` inspects local readiness offline. It never contacts the receiver or starts the ACP program. `peer acp-template` prints instructions only. Without `--billing` it omits `pair`, `serve` and `send`. The full template includes a real send, so review commands individually.

**The standalone CLI records your billing declaration. It cannot verify the receiver's upstream charges.** Check the program's actual billing and any automatic fallback before declaring `--billing local` or `--billing subscription`. The standalone CLI blocks live sends for unknown or pay-as-you-go billing. Configure the trusted ACP program itself for read-only access to the intended workspace.

[Preview with `peer send --dry-run`](docs/MULTI-HARNESS-GUIDE.md#optional-local-peering) before sending. To withdraw access use `peer revoke` with the exact direction. Stopping a listener preserves its grant. `REVOKE_PENDING` means the local revocation still awaits confirmation from the peer.

Only a receiver started with `peer serve` accepts peer work. It checks the sender, visited peers, deadline and hop limit. DSH Desktop neither sends nor receives peer work, and a failed Desktop connection never switches to ACP.

## Local data and diagnostics

Protect the OS account, authorized clients, enrolled processes, keys, backups and local state. The SQLite ledger can contain answers, working directories and task metadata. Keep `DSH_HOME/state/harness-bridge` and `DSH_HOME/state/smart-flash-subscriptions` private.

Use [`doctor.mjs --report`](docs/LIVE-BRIDGE.md#create-a-report-for-an-issue) to create a redacted report. It runs offline by default. A full connection name or `--remembered` adds [allowlisted connection diagnostics](src/diagnostics.ts). Add `--status` to check a job. If the extra section exceeds 64 KiB as UTF-8 JSON, no file is written. Reports omit keys, pairing codes, session IDs and chat text. Review reports before sharing. Never post raw logs, unfiltered JSON or state files.

[Architecture](docs/ARCHITECTURE.md) · [中文架构](docs/ARCHITECTURE.zh-CN.md) · [Verification by version](docs/VERIFICATION.md)

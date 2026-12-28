# Harness Bridge architecture

**English** · [简体中文](ARCHITECTURE.zh-CN.md) · [Install](DEPLOY.md) · [Connect a client](MULTI-HARNESS-GUIDE.md) · [Run and recover jobs](LIVE-BRIDGE.md) · [Source module map](#source-module-map)

This guide follows the **0.6.4 source**. A client configuration tells an MCP client how to start the connector. The owner of a local DeepSeek Harness (DSH) Desktop conversation decides what that connection may do. A job receipt survives a lost connection, so the client can recover the result without sending the work again.

## From a client name to a connection

The Desktop card, the CLI and the [project page](index.html) share [one catalog](../src/client-catalog.ts). Its **55 entries** include Generic MCP. Aliases resolve to an existing ID. The catalog describes settings formats. See [verification by version](VERIFICATION.md) for the clients and environments exercised.

| User action | What Bridge does |
| --- | --- |
| Install only the plugin | The plugin carries the connector. On first start it [places four scripts](../src/live-connector.ts) in `DSH_HOME/connector/current`. If the same or a newer version is already installed elsewhere, it [uses that one](../src/connector-selection.ts). It never overwrites files it did not create. |
| Open **Bridge** or run `node dsh-bridge.mjs init --detect` | A [read-only scan](../src/client-detect.ts) looks for each tool’s settings and folders. Tools found here are listed first, with **Set up**, **Outdated** or **Needs a check** where Bridge is already in their settings. |
| Click **Write config** in the panel | For **37 clients**, the [panel writer](../src/client-config-panel.ts) shows the target file and entry, then writes only after confirmation. The preview is tied to the file’s contents, so a file that changed in between is refused. The browser side sends only the client name. The host chooses the file. |
| Preview with `init --client <ID>` | [`planClientInit`](../src/client-config-gen.ts) returns a snippet or setup command. This path needs no client file, grant or model request. |
| [Check a specific file](MULTI-HARNESS-GUIDE.md#edit-one-file) | **43 templates** accept `--config "<ABSOLUTE_FILE>" --dry-run`. Dry run is the default. Bridge reads that target if present and checks whether the entry can be added. The other 12 require manual setup. |
| Add or undo an entry | `--write` creates the file or adds the entry. Repeat the original options with `--remove` to remove an exact match. [File handling](../src/client-config-file.ts) backs up an existing file beside it before replacing it. An unchanged file needs no backup. |
| [Inspect local settings](MULTI-HARNESS-GUIDE.md#check-client-settings) | From the project root, run `node "<CONNECTOR_DIR>/doctor.mjs" --clients`. The [read-only report](../src/doctor-clients.ts) checks listed user and project paths for 48 entries and directs you to the client for seven. It follows [variables that move those paths](../src/client-locations.ts), such as `CODEX_HOME`. Even a disabled entry can be `config_visible`. Reload the client and confirm its tools there. |

**File discovery and editing use different rules.** Pi has known locations and needs a manual merge. T3 requires a manual location check and accepts an explicitly supplied compatible file. The [editor](../src/client-config-edit.ts) handles strict JSON, a subset of Hermes YAML and supported Codex, Grok Build and ZeroClaw TOML. A same-name conflict or unsupported syntax leaves the settings intact. The read-only checker understands TOML 1.0, including multiline arrays and strings, and the server list in Continue’s [`config.yaml`](../src/continue-yaml.ts).

**To undo a manual or edited entry**, omit `--config` and the action. Compare the preview with the actual server before removing it.

- Codex can add tool approvals. Bridge leaves those settings and the server intact. Use `codex mcp remove <name>` only for the active user's Codex configuration. In a different file, manually remove the verified server table and its subtables, including `.env` and `.tools`.
- In ZeroClaw, also clear references to the removed server in `mcp_bundles`.
- When changing T3 from manual pairing to remembered access, remove the matching entry with the original options first. Then add it with `--write --remembered`.

Reload the client. Removing settings leaves grants active. [Withdraw access in DSH](LIVE-BRIDGE.md#stop-work-or-withdraw-access) separately.

## What happens when a client submits work

```mermaid
flowchart TD
    Client["MCP client"] <-->|"JSON-RPC over stdio"| Connector["dsh-bridge.mjs"]
    Connector <-->|"Encrypted local pipe or socket"| Host["Desktop plugin"]
    Owner["Owner panel"] -->|"Session and permissions"| Host
    Host -->|"Validate grant and request"| Runner["Job scheduler"]
    Runner <-->|"Receipt and events"| Store["SQLite ledger"]
    Runner -->|"Check session, folder and tools"| Agent["Main session or worker"]
    Agent -->|"Check service and lease"| Flash["Smart Flash"]
    Flash -->|"Selected subscription"| Provider["Model provider"]
```

### Pairing and visibility

The connector uses a Windows named pipe or a Unix domain socket. For [manual pairing](LIVE-BRIDGE.md#manual-pairing), the owner enters the client's six-digit code in DSH. The host binds the connection to that conversation. Read-only access exposes status and quota while withholding answers, worker titles and private account labels. Send access also permits cancellation, result retrieval and route changes. The DSH sandbox still controls file access.

**Saved access.** The panel saves T3 with **Remember this device** and other tools with the form at the top, **Connect a coding tool**. [Named tools](PROFILE-REMEMBER-GUIDE.md) work in the main conversation. Only T3 can start parallel workers.

- When the owner adds a tool, the host opens a private listener for it first and saves the record second. It never overwrites a record. If saving fails, the listener closes and the tool has no access.
- A missing record or failed `--workspace` check returns the client to manual pairing. The workspace check limits automatic reconnection to the resolved directory and its descendants.
- The host derives the job scope from the verified binding and checks the session on access. [Separate profiles](MULTI-HARNESS-GUIDE.md#keep-pairings-separate) keep grants and history apart. The owner’s panel [lists and cancels](../src/profile-jobs.ts) the tasks of every named tool in the conversation.
- A task with an unknown outcome blocks the whole conversation until its owner checks it in DSH.

### Before Bridge starts

When DSH loads the plugin, Bridge [checks the host interfaces](../src/host-compat.ts) it depends on. It looks for each service and method without calling a model, opening a session or reading a permission. It waits for DSH to finish loading before it decides that something is missing.

If an interface is missing, Bridge opens no task ledger and starts no listener. It [records](../src/activation.ts) which interfaces are missing, so `doctor` can report `host_incompatible`. If the service appears later, Bridge checks again. A DSH version that refuses to load the plugin never reaches this check.

### Receipts and recovery

1. `bridge_submit` validates the request and records it in SQLite. Within the same scope, a matching `requestId` and compatible request return the original receipt. Reusing the ID with conflicting input fails.
2. The scheduler commits `running` **before** calling the backend. A queued job is unsent. A lost reply after dispatch can mean the work already ran. Recover the ID with `bridge_list` using the original `requestId` in the original scope.
3. Follow the ID with `bridge_status` or `bridge_wait`. A pending approval or question keeps `dshBusy` true. Respond in DSH and keep following the same job. Use `bridge_wait({id,after:0,timeoutMs:0})` to read progress immediately without the answer.
4. `bridge_cancel` requests a stop. A running job can remain `cancelling` while descendants stop. When the outcome is `uncertain`, new work in that session waits for [owner review](LIVE-BRIDGE.md#recover-a-task-after-interruption). Confirmation reopens the session. The original receipt stays `uncertain` and Bridge never replays it.

### Workers and billing

Omitting `sessionId` uses the paired conversation and its context. `sessionId: "new"` requests a separate worker and requires T3 with remembered send access and parallelism. A custom `cwd` also needs folder permission. The host resolves the actual directory, caps custom-folder access at `workspace-write` and checks the worker's settings. If the owner takes over, `OWNER_JOINED` stops subsequent replies from reaching the client.

Smart Flash manages provider credentials, capacity and routing. The panel and local diagnostics can load without it. Before each dispatch Bridge requires `officialBalanceServesT3: false`, which Smart Flash reports from **0.6.13**. Any other answer, or none, means no request is made and the panel asks for an update. The answer is checked again as each request leaves. A connector that finds an older Bridge plugin asks for the same answer before each submission. DSH’s own extra requests follow the task: Bridge names an untitled conversation from the first line of the task, so DSH does not ask a model for a title. In a conversation whose job records show bridge work, the titles and timeline reports DSH writes by itself may use only subscription routes, also after a restart. A request that a task’s tool leaves for later counts as part of that task. Bridge jobs and their subagents therefore use subscription quota, not the pay-as-you-go balance. The owner’s own DSH conversations follow the switch in Smart Flash, which Bridge does not change.

The host binds each job to the active service and checks the dispatch lease. A missing or replaced service stops the request. The panel reads the service's projection, keeping missing capacity distinct from an explicit zero. An owner refresh requests fresh quota data. Routine reads use cached state.

## Optional local peering

[Local peering](MULTI-HARNESS-GUIDE.md#optional-local-peering) is experimental and starts off. The connector loads `peer-bridge.mjs` only for a `peer` command. Desktop pairing and peer grants are independent.

- `node dsh-bridge.mjs peer help` lists the commands. `peer acp-template` prints instructions without running them. Without `--billing` it omits `pair`, `serve` and `send`. Verify the receiving program's actual billing and any fallback first. Then choose `--billing local` or `--billing subscription` to see the full sequence, including a real send.
- **The standalone CLI records the owner's declaration. It cannot verify an upstream bill.** It blocks live sends with unknown or pay-as-you-go billing.
- `peer check` inspects local state offline without creating a database, starting the program or contacting a receiver. Exit code `0` means the local checks passed, `1` calls for action (expected before pairing) and `2` indicates invalid arguments. Use `--json` for `checkStatus` and `nextSteps`.
- `peer pair` writes a directional grant. `peer send --dry-run` previews the target, workspace, billing source and text length. A real send can consume quota. Use `peer revoke` with the intended direction. If confirmation is pending, check the receiving side for unfinished work.
- A status read waits for the ledger lock before enabling write-ahead logging. An empty ledger is treated as new, while damaged nonempty files are rejected. If result delivery fails briefly, the receiver retries after 150, 400 and 900 ms. Revocation stops the retries. The regular 60-second check remains available.
- Only a receiver started with `peer serve` accepts peer work. It runs the ACP program you name in the folder given by `--cwd`. Set read-only limits in that program. DSH Desktop neither sends nor receives peer work, and a failed Desktop connection never switches to ACP.

## Source module map

| Follow this behavior | Start here |
| --- | --- |
| Find the client and build a preview | [Panel card](../src/client/panel/ClientConnectCard.tsx), [search](../src/client-search.ts), [locations](../src/client-locations.ts), [detection](../src/client-detect.ts), [connector paths](../src/connector-path.ts), [settings generator](../src/client-config-gen.ts) |
| Place or choose the connector | [First start](../src/live-connector.ts), [choice between installed copies](../src/connector-selection.ts) |
| Write settings from the panel | [Panel controls](../src/client/panel/ClientConfigWriter.tsx), [preview, write and undo](../src/client-config-panel.ts), [supported clients](../src/client-write-support.ts), [moved locations](../src/client-config-moves.ts) |
| Change one file or diagnose settings | [CLI dispatch](../src/subscription-cli.ts), [format rules](../src/client-config-edit.ts), [file and backup handling](../src/client-config-file.ts), [doctor entry](../scripts/doctor.mjs), [client report](../src/doctor-clients.ts), [Continue YAML reader](../src/continue-yaml.ts) |
| Connect and authorize | [MCP registration](../src/mcp.ts), [protocol](../src/protocol.ts), [local transport](../src/local-link.ts), [remembered client](../src/remembered-client.ts), [grant scope](../src/grant-scope.ts) |
| Load Desktop and check owner actions | [Plugin entry](../src/live-index.ts), [interface check](../src/host-compat.ts), [load record](../src/activation.ts), [Desktop controller](../src/desktop.ts), [owner RPC](../src/desktop-remote.ts), [host capabilities](../src/dsh-caps.ts), [panel](../src/client/BridgePanel.tsx), [saved tools](../src/client/panel/RememberedProfiles.tsx), [adding a tool](../src/client/panel/EnrollProfile.tsx) |
| Recover a receipt or stop a job | [Request handling](../src/job-api.ts), [scheduler](../src/runner.ts), [ledger](../src/store.ts), [tasks of named tools](../src/profile-jobs.ts), [descendants](../src/task-tree.ts), [review controls](../src/client/panel/PendingReviewGate.tsx) |
| Check worker and subscription permissions | [Workers](../src/workers.ts), [folders](../src/folders.ts), [tool restrictions](../src/desktop-agent.ts), [dispatch](../src/live-agent.ts), [route view](../src/live-service.ts), [capacity](../src/live-desktop.ts) |
| Inspect peer grants and execution | [Peer CLI](../src/peer-cli.ts), [help and readiness](../src/peer-ux.ts), [peer coordinator](../src/peer-coordinator.ts), [standalone ACP adapter](../src/standalone-acp-adapter.ts) |
| Explain a failure | [Health report](../src/health-report.ts), [connection diagnostics](../src/diagnostics.ts), [issue report](../src/doctor-report.ts), [timeline](../src/client/TraceView.tsx), [security policy](../SECURITY.md) |

See [Contributing](../CONTRIBUTING.md#repository-layout) for the public build and test scripts.

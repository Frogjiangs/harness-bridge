**English** · [简体中文](ARCHITECTURE.zh-CN.md)

# Harness Bridge architecture

Harness Bridge lets an MCP client such as T3 Code submit asynchronous jobs to a running DeepSeek Harness (DSH) Desktop session on the same machine. The client can follow a job from the queue to its first output, inspect subscription capacity, and request cancellation. The local owner decides which session to share and whether the client can send work.

Two questions drive the design. **Who may run this job?** Harness Bridge checks the grant, session, and sandbox before dispatch and throughout the turn. **Did the previous job run?** A SQLite ledger preserves the receipt across reconnects. If execution may have started and the outcome is unknown, the bridge pauses new work for that session until the owner reviews it.

## Six Hard Engineering Problems Solved

1. **Retry after a crash without dispatching twice.** The [SQLite ledger](../src/store.ts) uses WAL, `BEGIN IMMEDIATE`, and `synchronous=FULL` for creation, pre-dispatch, and terminal writes.
   A matching retry of `(scope, requestId)` returns the stored receipt.
   If a crash leaves the outcome `uncertain`, the [runner](../src/runner.ts) blocks that session until the owner reviews it.

2. **Authenticate local IPC without opening a TCP port.** Windows uses a named pipe. On macOS and Linux the listener requests mode `0600` on its Unix socket.
   [`resolveUnixTarget()`](../src/local-link.ts) tries fallback paths in a fixed order until one fits the 103-byte UTF-8 budget for `sun_path`.
   Ephemeral X25519 and transcript-bound HKDF-SHA256 derive a pairing code and separate AES-256-GCM keys for each direction.

3. **Run workers without stealing focus.** The panel offers fixed limits up to 64 or automatic sizing.
   [`effectiveLimit()`](../src/workers.ts) reserves one slot for the owner, with a floor of one worker while enabled.
   `OWNER_JOINED` hands the worker back and cuts off replies to T3. [`stopTree()`](../src/task-tree.ts) propagates cancellation to child agents.

4. **Enforce path restrictions through symlinks and junctions.** [`workFolder()`](../src/folders.ts) uses `realpathSync.native()` to reject filesystem roots, the home directory, and protected system paths.
   It rejects the `~/.t3/worktrees` container but allows individual projects inside it.
   The [grant store](../src/remembered-device.ts) rejects a symlink or junction at the authorization directory itself.

5. **Keep T3 off the owner's personal balance.** The [protocol](../src/protocol.ts) rejects explicit paid routes.
   When Smart Flash reports `officialBalanceServesT3: false`, the [host](../src/live-service.ts) blocks paid fallback and the [panel](../src/client/panel-meters.ts) explains why subscriptions are unavailable.
   Capacity and billing eligibility share a [per-session cache](../src/live-desktop.ts) for up to five seconds or until `linesVersion()` changes.

6. **Pinpoint failures without loading the host SDK.** The core and four pure UI models have zero `@deepseek-ai/*` runtime imports.
   [`TraceView`](../src/client/TraceView.tsx) identifies the failing phase and explains [190+ public error codes](../src/client/trace-model.ts).
   [`doctor.mjs --export`](../scripts/doctor.mjs) writes redacted diagnostics without prompts or answers.

## Control plane and data plane

| Responsibility | Harness Bridge · control plane | Smart Flash · data plane |
| --- | --- | --- |
| Access | Encrypts local IPC, pairs clients, manages remembered grants, and serves the owner panel. | Manages subscription credentials, accounts, and provider endpoints. |
| Execution | Deduplicates submissions, schedules jobs, isolates sessions, and tracks delegated work. | Measures quota across time windows, checks freshness, adjusts concurrency, selects routes, and applies cooldowns. |
| Dispatch | Verifies the active lease and exposes permitted output, phase timestamps, and public error codes. | Issues leases for physical requests and forwards model streams upstream. |

Smart Flash is a **separate, optional companion plugin**. Harness Bridge statically injects only native DSH services. A child Cordis fiber, `bindSmartFlash`, discovers `smartFlashSubscriptions` through the host context. The panel and local diagnostics still load when Smart Flash is absent or disabled. Live subscription work requires the service.

Each job binds to the underlying service instance through `Symbol.for('cordis.original')`. If Smart Flash unloads or reloads, the bridge checks that binding before the next agent step and model request. A missing or replaced instance stops the request before it reaches the provider with `SUBSCRIPTION_UNAVAILABLE` or `SUBSCRIPTION_RELOADED`. The bridge needs neither provider API keys nor upstream URLs. Private reasoning stays out of MCP replies.

### The `smartFlashSubscriptions` v1 contract

#### Route state · `SubscriptionProjection`

For `apiVersion: 1`, the adapter calls `service.project(sessionId)` synchronously. In [live-service.ts](../src/live-service.ts), `liveRoute()` constructs a fresh `LiveRouteView` from allowlisted own properties. It discards inherited properties and undeclared fields, keeping raw provider configuration inside Smart Flash.

| Field | Meaning |
| --- | --- |
| `pick`, `meters` | The selected routing policy and validated quota readings. |
| `active` | The main dispatch currently in flight. |
| `lastDispatch`, `lastReceipt` | The most recent main dispatch and its reported outcome. |
| `auxiliary` | Host requests such as title generation. These leave the main job's status intact. |
| `waiting` | A wait for `capacity`, `quota_check`, `rate_limited`, or `quota_reset`, with timing and a route when known. |
| `picked` | When the route changed and, if known, who changed it (`t3` or `user`). |
| `lines`, `subscriptionRoutes` | Total concurrent subscription capacity and the enabled subscription route IDs. |
| `lastFailureCode`, `speedHoldReason` | A public failure code for the last failed main call and the reason routing held back a faster option. |

The legacy `view()` contract (v0) used `active` for the last endpoint used. The adapter maps it to `lastUsed`. Only a v1 dispatch can establish that a request is in flight.

#### Account capacity · `LiveAccountMeter`

Smart Flash groups endpoints that share a credential into one account. The bridge validates each `LiveAccountMeter` and returns a `LiveAccountView` with `route`, `group`, `label`, `meter`, `limit`, `limitSource`, `inFlight`, `usable`, `autoNext`, and short `endpointIds`. The meter reports remaining quota and reset times across windows. A limit can come from `official`, `learned`, `user`, or `default`.

For a read-only connection, `liveRoute()` removes custom account labels and replaces group names with sequential identifiers such as `account-1` and `account-2`. Read-only clients can inspect status but cannot submit, cancel, change routes, or read answers and worker titles. Multiple T3 conversations can share the same job list.

#### Billing eligibility · `officialBalanceServesT3`

The bridge registers turns, including worker and background subagent turns, with `observeDispatch(sessionId, cb, { subscriptionOnly: true })`. Before an upstream call, [live-agent.ts](../src/live-agent.ts) checks `owns()` and the applicable `isSubscriptionDispatch()` or `isOfficialDispatch()` predicate. The adapter uses `leaseBilling()` to identify the billing class of the active lease.

When Smart Flash reports **`officialBalanceServesT3 === false`**, the owner's personal pay-as-you-go setting (`officialBalanceEnabled`) cannot authorize a T3 fallback. Smart Flash 0.6.13 and later use this owner-only policy.

- **Admission.** `officialBalanceCanServe()` rules out the paid fallback. A known lack of configured subscriptions returns `SUBSCRIPTION_NOT_CONFIGURED`. Exhausted subscriptions return `SUBSCRIPTION_EXHAUSTED`.
- **Capacity and route selection.** `flashTotal` counts subscription slots only. `bridge_route` accepts `auto` or an enabled subscription route. `NON_SUBSCRIPTION_ROUTES` excludes direct selection of paid routes.
- **Display.** `linesDown` in [panel-meters.ts](../src/client/panel-meters.ts) shows why subscriptions are unavailable and the expected recovery time when known.

Older Smart Flash versions may omit the flag. The compatibility path checks explicit enablement, the selected route, insufficient-balance signals, and the lease. Jobs consume quota, and billing eligibility depends on the installed service.

#### Cached reads and on-demand `refresh()`

Ordinary `project()`, `snapshot()`, and panel `{ kind: 'read' }` requests read in-memory state without network I/O. If a synchronous route read returns a thenable, [live-desktop.ts](../src/live-desktop.ts) handles any eventual rejection and reports `ROUTE_UNAVAILABLE` immediately.

The scheduler checks capacity before each dispatch. Its per-session `lineCache` reuses `lines` and `officialBalanceServesT3` for up to **five seconds** (`LINES_TTL_MS = 5_000`). A change in `linesVersion()` invalidates the reading early. `onLinesChanged` clears the cache and `onCapacity` coalesces notifications into one microtask. If work is queued, `runner.kick()` rechecks it. A route change via `pick()` also invalidates the session's cached reading.

Only an explicit owner refresh (`{ kind: 'read', refresh: true }`) calls `port.refresh()`. It clears the cache and asks Smart Flash to fetch fresh quota data asynchronously. Routine panel polling never initiates that fetch.

## Request flow

### From the MCP client to the model

The client speaks JSON-RPC over standard input and output to the standalone connector. Only the connector crosses the encrypted IPC link. The local owner panel uses a separate Typert RPC endpoint restricted to the active session and a local owner.

```mermaid
flowchart TB
    Client["MCP client (T3 Code)"]
    subgraph Connector["Standalone connector (dsh-bridge.mjs, Node 24)"]
        MCP["MCP server (mcp.ts, subscription-cli.ts)"]
        Mode["DesktopClient (manual) or RememberedClient"]
        Lanes["Control queue and deduplicated waits"]
        Health["Local diagnostics (health-report.ts, activation.json)"]
    end
    subgraph Link["Encrypted local IPC (local-link.ts)"]
        Crypto["X25519, HKDF-SHA256, AES-256-GCM"]
        Pipe["Windows named pipe or Unix domain socket"]
    end
    subgraph Host["DSH Desktop plugin (live-index.ts)"]
        UI["Owner panel (BridgePanel and TraceView)"]
        RPC["Local owner check (desktop-remote.ts)"]
        Controller["Sessions and grants (desktop.ts, live-desktop.ts)"]
        API["Validation and redaction (commands.ts, job-api.ts, safe-event.ts)"]
        Runner["Job scheduler (runner.ts)"]
        Db["SQLite ledger (store.ts, WAL)"]
        Workers["Isolation (workers.ts, task-tree.ts, folders.ts)"]
        Guard["Execution guards (desktop-agent.ts, live-agent.ts)"]
        Adapter["Service binding and projection (live-service.ts)"]
    end
    subgraph Flash["Smart Flash (optional data plane)"]
        Service["smartFlashSubscriptions v1 (project, owns, leaseBilling, refresh)"]
        Router["Quota, routing, leases, and upstream streams"]
    end
    Client <-->|"JSON-RPC over stdio"| MCP
    MCP --> Mode --> Lanes
    MCP --> Health
    Lanes <-->|"Uint32BE length-prefixed frames"| Crypto
    Crypto <--> Pipe
    Pipe <-->|"Control and wait lanes"| Controller
    UI <-->|"Typert loopback RPC"| RPC
    RPC --> Controller
    Controller --> API --> Runner
    Runner <-->|"BEGIN IMMEDIATE and compare-and-set"| Db
    Runner --> Workers
    Runner --> Guard
    Controller --> Adapter
    Guard -->|"Check each step and model stream"| Adapter
    Adapter -.->|"Dynamic lookup via ctx.get"| Service
    Service --> Router
```

### Job lifecycle and pending review

The runner commits `running` **before** calling the backend. That ordering matters after a crash. A queued job was never sent. A running job may have reached the model even if the client never received a reply.

```mermaid
stateDiagram-v2
    state "Check requestId, ownership, and session" as Check
    state "queued (recorded, unsent)" as Queued
    state "running (session_id and running_at committed)" as Running
    state "cancelling (awaiting confirmation)" as Cancelling
    state "completed (public result saved)" as Completed
    state "failed (definitive failure)" as Failed
    state "cancelled (unsent or confirmed stopped)" as Cancelled
    state "uncertain (terminal outcome unknown)" as Uncertain
    state "Session blocked (SESSION_MUST_RECONCILE)" as Blocked
    state "Review recorded in reviewed_jobs" as Reviewed

    [*] --> Check: bridge_submit
    Check --> [*]: Return matching receipt
    Check --> [*]: Reject conflict, cross-scope reuse, or blocked session
    Check --> Queued: Commit new job
    Queued --> Cancelled: Cancel, expire, revoke, or recover before dispatch
    Queued --> Running: Acquire slot, preflight, and commit start
    Running --> Running: First output, route, or wait event
    Running --> Completed: Valid public text with end_turn or max_tokens
    Running --> Failed: Explicit refusal or definitive error
    Running --> Cancelled: Backend confirms cancellation
    Running --> Cancelling: Cancel or execution timeout requests abort
    Running --> Uncertain: Outcome lost after start
    Cancelling --> Cancelled: Stop confirmed within cancelMs
    Cancelling --> Completed: Completion wins the race
    Cancelling --> Failed: Definitive failure
    Cancelling --> Uncertain: Confirmation deadline passes or host crashes
    Uncertain --> Blocked: Gate this session only
    Blocked --> Reviewed: Owner confirms after work stops
    Reviewed --> [*]: Allow new jobs without replay
    Completed --> [*]
    Failed --> [*]
    Cancelled --> [*]
```

The last two boxes describe the **session gate**. The job itself stays `uncertain` after review. For a single job, `bridge_status` with `trace: true` returns `id`, `state`, and `steps`. Each step identifies a phase and its Unix timestamp in milliseconds when known. A `gap` marks missing timing evidence. Steps can also carry an `error` or `endpoint`. Waiting can occur before or after execution starts.

### Session isolation and directory permissions

Omitting `sessionId` targets the bound main conversation. Setting it to `new` requests a worker. An existing worker ID continues that session only if the bridge still owns it and it has no queued or running job. A busy target returns `SESSION_BUSY`.

```mermaid
flowchart TD
    Submit["bridge_submit (optional sessionId and cwd)"] --> Target{"Which session?"}
    Target -->|"Omitted or bound ID"| Main["Active, ordinary root session"]
    Main --> Model["smart-flash-live/flash-1214 with read-only or workspace-write"]
    Target -->|"New or known worker"| Auth{"Remembered grant, write access, and parallelism enabled?"}
    Auth -->|"No"| Reject["PARALLEL_OFF or BOUND_SESSION_ONLY"]
    Auth -->|"Yes"| Slots["Check capacity and queue fairly across clients"]
    Slots --> Folder{"Custom cwd for a new worker?"}
    Folder -->|"Yes"| Path["Require folder permission and validate the real path"]
    Path --> Cap["Cap access at workspace-write"]
    Folder -->|"No"| Inherit["Inherit settings on creation or verify the existing worker"]
    Cap --> Verify["Read back worker settings and refuse mismatches"]
    Inherit --> Verify
    Verify --> Identity["Record bridge message IDs, hashes, and splice markers"]
    Identity --> Owner{"Owner message, edit, or permission change?"}
    Owner -->|"Yes"| Yield["Yield the worker to the owner (OWNER_JOINED)"]
    Owner -->|"No"| Guards["Guard agent steps, model streams, and tool calls"]
    Model --> Guards
    Guards --> Tools["Block tools with lasting effects"]
    Tools --> Tree["Track subagents, follow-up turns, and background commands"]
    Tree --> Change{"Grant revoked, bridge disabled, or permissions narrowed?"}
    Change -->|"Yes"| Stop["Stop affected descendants, commands, and late notifications"]
    Change -->|"No"| Done["Finish the turn and archive eligible idle workers"]
```

**Scheduling.** The main session runs one job at a time and has a separate queue limit of one, subject to its busy check. Workers require a ready binding, a remembered grant with send permission, and parallelism enabled. Parallelism defaults to **four workers**. The panel offers fixed limits of 1, 2, 4, 6, 8, 10, 12, 16, 24, 32, or 64, plus automatic sizing. The host accepts integers from 0 (off) through 9,999 (automatic). Lowering the limit lets running jobs finish.

`effectiveLimit()` rounds subscription capacity down, reserves one slot for the owner, and subtracts another when T3 occupies the main session. While enabled, the calculation floors the result at one and uses one if capacity is unknown. It then applies the configured limit and the 9,999 ceiling. The panel can show zero when the host is unavailable.

Each bound runner admits **256 waiting worker jobs**, including at most **128 from any one client connection** (`peerId`). Either limit returns `QUEUE_FULL`. Running jobs do not count toward these limits. The separate limit of 32 applies to remembered connections.

**Directories.** A new worker inherits the main session's directory, model, and sandbox. Only `sessionId: "new"` accepts `cwd`, and the owner must enable folder access. `workFolder()` rejects network, device, and relative paths before opening them. It resolves the real directory and excludes filesystem roots, the home and temporary roots, DSH installation and data directories, system directories, and protected dot-directories. Custom folders allow at most `workspace-write`. The bridge rechecks the directory at creation, reads back the resulting settings, and marks a mismatched worker `refused` before archiving it.

**Ownership.** Before sending a message, the bridge records its ID and SHA-256 content hash in `bridge_message_ids`. It also records its own removals as `bridge-splice` sequence markers. An unrecognized user message, an edit, or a manual permission change can transfer a worker permanently to the owner. If the owner joins mid-turn, the bridge reports `OWNER_JOINED` and stops forwarding later replies to T3. Earlier actions may already have taken effect.

**Delegation.** `TaskTree` follows nested subagents, follow-up turns, and `dsh-tool-jobs` background commands. Revocation, shutdown, disabling folder access, or narrowing the sandbox can trigger `stopTree`, `stopDelegated`, or `stopWider`. These stop affected descendants, terminate background commands, and suppress late completion notices. Workers become eligible for archival and unloading after 30 idle minutes with no outstanding descendants or pending review.

## Engineering trade-offs

### 1. Why use a SQLite ledger and `requestId` for idempotency?

A client can disconnect after the host accepts a job but before the receipt arrives. When the client reconnects, it needs to recover that receipt even if Desktop has restarted.

**Request identity.** The live scope is `live:` followed by the bound main session ID. The database enforces uniqueness on `(scope, request_id)`. The runner hashes the JSON array of scope, request ID, bound session, text, and optional `cwd` with SHA-256. The store hashes that digest again with a fixed domain prefix. The ledger uses a fingerprint for the prompt. It can still store public results, working directories, and short worker titles.

The store looks up an existing receipt and rechecks under the write lock. For a retained record, ownership checks still apply.

| Submission | Result |
| --- | --- |
| Same ID and fingerprint, compatible target | Return the original receipt without queueing again or replacing its grant. Omitting the target or specifying `new` can recover the receipt. |
| Same ID with different text, directory, or mismatched explicit session | Reject with `conflict`. |
| ID already used in another `live:` scope in the same ledger | Reject with `REQUEST_USED_ELSEWHERE`. |

**Write ordering.** [store.ts](../src/store.ts) uses Node 24's built-in `node:sqlite` (`DatabaseSync`), with WAL, foreign keys, and a busy timeout. `BEGIN IMMEDIATE` serializes writers so a transaction can compare the expected state, apply a transition, and allocate the next per-job event sequence number (`seq`). Failed transactions roll back. No native add-on build is required.

**Durability and cost.** `create`, pre-dispatch `start`, and terminal `transition` use `synchronous = FULL`. Standalone progress writes (`append`) and worker activity updates (`touchWorker`) can use `NORMAL`. The runner aggregates streamed character counts at one-second intervals (`TEXT_EVERY_MS`), avoiding a disk sync for every token.

**Scope ownership.** `claimScope` holds a separate `BEGIN IMMEDIATE` transaction in a reservation file named for the database and a SHA-256 digest of the scope. Other scopes can still write to the main database. The OS releases the lock on process exit. Small `setImmediate` callbacks sweep stale reservation files.

**Schema compatibility.** Schema version 1 has six tables. `job_store_meta` records the version, `jobs` holds receipts, `job_events` orders events, `reviewed_jobs` records reviews, and `bridge_workers` and `bridge_settings` hold worker and scope state. Additive migrations retain compatibility with older readers. New columns include `running_at`, `first_output_at`, `cancelling_at`, `dispatch_endpoint`, `bridge_message_ids`, `bound_session`, `given_mode`, and `cwd`.

### 2. Why require pending review instead of retrying automatically?

A DSH agent can edit a file, run a command, or consume quota before its connection fails. Replaying the prompt could repeat those effects. A lost reply tells the bridge nothing about which effects already occurred.

`store.start()` records `running`, the session ID, the start time, and the corresponding event in one transaction before `backend.run()`. After acquiring the scope lock, `recoverPage()` uses the last committed state to decide what to do.

| State at restart | Recovery | Effect on the session |
| --- | --- | --- |
| `queued` | `cancelled` with `NOT_SENT` | No review required. |
| `running` or `cancelling` | `uncertain` with `PREVIOUS_OWNER_LOST` | Block new work pending review. |

The same distinction applies during execution. An explicit refusal or a definitive error such as HTTP 401, 402, or 404 can end in `failed`. A stream closure (`STREAM_CLOSED`), HTTP 408 or 504, a reload, revoked access, or a narrower sandbox (`MODE_NARROWED`) can leave the outcome unknown. If the backend does not confirm a stop within `cancelMs` (4,000 ms), the runner records `CANCEL_NOT_CONFIRMED` or `TIMEOUT_UNCONFIRMED`. Disconnecting a client alone does not cancel dispatched work.

**The pending-review safety gate is per session.** At submission and again before dispatch, `pendingReview(scope, sessionId)` looks for the oldest unreviewed `uncertain` job. `SESSION_MUST_RECONCILE` identifies the blocking `jobId`. Other sessions can continue. `prune()` skips unreviewed uncertain jobs.

The owner reviews the outcome in DSH and chooses `reconcile` or `reconcile-batch`. A `reviewBatch` token protects batch actions against a stale panel (`STALE_REVIEW`). The host checks that the session is idle and `reviewActivity()` is no longer `working`. It records confirmation in `reviewed_jobs` and preserves the original state and error.

Live mode sets `releaseSlotOnUnconfirmed: true`. After three continuous seconds of downstream inactivity (`HOLD_IDLE_MS`), `watchHolding()` releases the concurrency slot and in-memory session lock. The durable review gate stays closed until the owner confirms.

### 3. Why use local-only IPC and a six-digit pairing code?

The connector and Desktop run on the same machine. An OS-local endpoint avoids opening a TCP listener, managing port conflicts, or passing a reusable bearer token through the environment.

**Endpoint selection.** Windows uses a named pipe keyed by a hash of the current user and the connection alias. On POSIX, the bridge checks directory ownership, permissions, and symbolic links with `lstat`. It uses private `0700` directories and attempts to set the socket to `0600` after binding.

`resolveUnixTarget()` budgets **103 UTF-8 bytes** for `sun_path`. It chooses a candidate by byte length without probing the disk, which matters for multibyte home directory names. The four locations, in order, are the default `.harness-bridge/link-v1` directory under the user's home, an `hb` subdirectory of `XDG_RUNTIME_DIR`, the shorter `.hb` home directory, and a user-tagged temporary directory. The middle two try the original alias and then a shortened hash. The last uses the short alias and can fall back to the system temporary root. Different runtime directory settings can make the listener and client choose different paths on Linux.

**Pairing.** The listener and connector exchange `commit → hello → reveal`. The listener commits to its public key and nonce with SHA-256 before seeing the connector's values. Both sides use ephemeral X25519 and HKDF-SHA256 bound to the handshake transcript to derive a six-digit code and separate AES-256-GCM keys for each direction. Monotonic nonce counters detect replay and out-of-order frames.

The owner enters the connector's code in DSH. The panel never displays the expected code. Access starts read-only and sending requires an explicit opt-in. An Ed25519 challenge verifies that the host controls the key whose fingerprint appears in the connection name, even if another process later acquires the same pipe name.

**Flow control.** `defaultLocalLinkLane` assigns long polls (`wait` with a nonzero timeout) to a separate lane. Defaults allow 16 in-flight control requests and eight parked waits. The connector's `Lanes` shares identical waits, leaving room for `bridge_status`, `bridge_cancel`, and `bridge_health`.

**Remembering a device.** Enrollment requires a local loopback host and a completed live job in the bound session (`CONFIRMED_LIVE_JOB_REQUIRED`). The revocable grant binds the device, session, and access mode. `paired-device.v1.json` is written through a synced temporary file and committed with `linkSync` or `renameSync`, with private permissions and checks for hard links and symbolic links. The 32-byte `deviceKey` participates in the distinct `hb-local-link/1+device` handshake domain. The host watches the grant with `fs.watch` and rechecks it every 500 ms as a fallback, targeting revocation within a second for active jobs and delegated work.

### 4. Why keep the core and four UI models free of `@deepseek-ai/*` runtime dependencies?

The Desktop plugin runs inside Electron, the React panel runs in a renderer, and the client launches `dsh-bridge.mjs` as a standalone Node process. Keeping host imports at the integration boundary lets the connector ship as one file and lets Node exercise the state models directly.

- [desktop.ts](../src/desktop.ts) and [workers.ts](../src/workers.ts) use type-only imports for host types. Static checks guard this boundary.
- [dsh-home.ts](../src/dsh-home.ts) mirrors DSH's `DSH_HOME` and default home-directory resolution, including tilde expansion and preservation of whitespace. The connector, grant store, and health reporter locate the same state without loading `@deepseek-ai/dsh-home-paths`.
- [build-connector.mjs](../scripts/build-connector.mjs) checks the esbuild metafile and excludes simulation entry points, standalone ACP code, and vendored test doubles.

Four pure modules supply the panel, trace view, and settings page. None imports DSH, React, the DOM, or CSS.

| Model | Decisions |
| --- | --- |
| `panel-errors.ts` | Normalize codes, map them to Chinese messages, and redact sensitive strings with `HIDDEN`. |
| `panel-meters.ts` | Apply `METER_FRESH`, round remaining percentages down, distinguish reserve thresholds, throttling, and failures, and map endpoint IDs to display names. |
| `panel-jobs.ts` | Compute connection badges and `taskLoad`, order and filter jobs in `projectJobs`, and validate batch review receipts in `batchOutcome`. |
| `trace-model.ts` | Build a timeline from known phases, flag missing timestamps with `gap`, preserve timeout semantics, and explain errors through `ERROR_CATALOG`. |

### 5. How does one build support DSH 0.3 and 0.4 without touching live sessions in tests?

The same source and build support the host lines beginning at `0.3.0-rc.2` and `0.4.0-rc.1`. Compatibility code sits at the points where the host APIs differ.

**Event order and RPC.** DSH 0.4 ignores the old Boolean listener priority. `FIRST = { prepend: true }` puts the guards first on both versions for `agent/pre-step`, `llm/stream`, and `tools/pre-execute`. `mountedRemote(ctx)` tries `remote.harnessBridge` first and falls back to `remote:harnessBridge`. It uses `Symbol.for('cordis.original')` to deduplicate concurrent mounts.

**Ownership and busy state.** `SYSTEM_PASSIVE_SOURCES` recognizes `session-reference`, `plugin-reference`, `timeline-priority`, and specific `cua-*` notices. It excludes `schedule`, `action-cards`, and `skill-invocation`. `IDLE_SETTING_NOTICES` allows a `plan-mode` change on an idle main session. During a turn or in a worker, that change can signal `OWNER_JOINED`. `working()` checks both `agents.list()` and, when available, `typertGateway.getPendingRemoteEvents()` so a pending approval or question counts as activity.

**Tool policy.** For bridge turns, `LASTING` and related checks block worktree changes, `terminal_open`, schedule and goal mutations, `ralph`, `session_send_message`, and background workflows. Read operations such as `terminal_read`, `terminal_list`, and `plugin_manager` list actions remain available. These checks apply to bridge work only.

**Layout and shortcuts.** The `.hb-` style namespace isolates the panel. DSH 0.3 uses `--dsh-composer-model-*` variables and `@container style(...)` queries. DSH 0.4 uses a `[data-model-compact]` ancestor. The panel sets `role="dialog"` and `aria-modal="true"` only while open so the 0.4 shortcut handler can resume on close. Escape calls `stopPropagation()` even on key repeat.

**Isolated tests.** Tests can replace `DesktopPort`, `WorkerHost`, `TreeHost`, `HostProbes`, and `listenDevice`. The simulation entry uses the `desktop:` scope and `desktop-jobs.sqlite`. Live sessions use `live:` and `live-desktop-jobs.sqlite`. The two entries own the same panel RPC and load separately. This lets compatibility tests exercise the host boundaries without live credentials, upstream requests, or the owner's everyday sessions.

## Source module map

The 48 files under [`src/`](../src/) comprise 43 TypeScript files, three TSX components, and two stylesheets. Paths below are relative to that directory.

### Desktop host and Smart Flash integration

| File | Responsibility |
| --- | --- |
| [`live-index.ts`](../src/live-index.ts) | Load native services, open the live ledger, bind Smart Flash dynamically, and update `activation.json` atomically. |
| [`desktop.ts`](../src/desktop.ts) | Bind sessions, manage manual and remembered grants, monitor permission changes, and handle panel actions and worker cleanup. Manual grants have idle and absolute deadlines and a 12-hour extension option. |
| [`live-desktop.ts`](../src/live-desktop.ts) | Build `LiveDesktopPort`, manage the five-second `lineCache`, coalesce capacity events, validate route changes, and handle refreshes. |
| [`desktop-remote.ts`](../src/desktop-remote.ts) | Restrict `BridgeRemote` Typert RPC to a connected local owner and the active session. Reject anonymous and remote grants. |
| [`desktop-agent.ts`](../src/desktop-agent.ts) | Admit ordinary root sessions, install first-priority guards, track internal forwarding with `AsyncLocalStorage`, enforce tool policy, and detect activity. |
| [`live-agent.ts`](../src/live-agent.ts) | Check the live model, reasoning effort, sandbox, quota, service identity, and billing class of each lease. Reject `danger-full-access`. |
| [`live-service.ts`](../src/live-service.ts) | Bind `subscriptionsOf` to the service instance, project and redact routes, interpret balance signals, and expose `CapabilityRegistry` and `inspectHost`. |
| [`native-inspection.ts`](../src/native-inspection.ts) | Inspect native DSH capabilities independently of Smart Flash and report allowlisted IDs and valid semantic versions. |

### Jobs and session isolation

| File | Responsibility |
| --- | --- |
| [`runner.ts`](../src/runner.ts) | Schedule queued work round-robin across clients, enforce slots and session locks, throttle progress, serve `wait` and `waitAny`, and recover jobs after restart. |
| [`store.ts`](../src/store.ts) | Persist receipts and events, serialize transitions, claim scopes, bound event history, and track review records. |
| [`job-api.ts`](../src/job-api.ts) | Check ownership, mask results, request IDs, and titles for read-only clients, handle batch queries and cancellation within a 512 KiB response budget, and reconstruct traces. |
| [`workers.ts`](../src/workers.ts) | Create and verify workers, propagate narrower permissions, detect owner takeover, and archive idle sessions. |
| [`task-tree.ts`](../src/task-tree.ts) | Attribute nested agents and follow-up turns, stop delegated work and background commands, and check review activity. |
| [`folders.ts`](../src/folders.ts) | Validate and canonicalize custom worker directories in `workFolder()`. |

### Local transport and grants

| File | Responsibility |
| --- | --- |
| [`local-link.ts`](../src/local-link.ts) | Select the pipe or socket, perform the commitment handshake, encrypt frames, and enforce control and wait limits. |
| [`identity.ts`](../src/identity.ts) | Bind the connection name to an ephemeral Ed25519 identity and verify signed challenges. |
| [`remembered-device.ts`](../src/remembered-device.ts) | Persist grants atomically, check permissions and links, and compare device keys in constant time. |
| [`remembered-host.ts`](../src/remembered-host.ts) | Check loopback eligibility, validate `DeviceBinding` grants, and activate a cold session on demand. |
| [`device-maintenance.ts`](../src/device-maintenance.ts) | Share eligibility checks and two-phase enrollment between the panel and offline maintenance tools. Generate the T3 `--remembered` configuration. |
| [`desktop-client.ts`](../src/desktop-client.ts) | Reuse manual connections, verify host identity, manage `Lanes`, mask read-only data, and classify disconnects with `LinkEnd`. |
| [`remembered-client.ts`](../src/remembered-client.ts) | Open an encrypted `hb-device-*` link on demand and verify the device key and access mode. Transport errors never trigger automatic resubmission. |

### Connector, protocol, and diagnostics

| File | Responsibility |
| --- | --- |
| [`subscription-cli.ts`](../src/subscription-cli.ts) | Assemble the standalone `dsh-bridge.mjs` connector, parse `--remembered` and `--workspace`, and connect MCP to the selected client and diagnostics. |
| [`mcp.ts`](../src/mcp.ts) | Register **11 `bridge_*` MCP tools** with the MCP SDK and Zod. Slice long waits, coordinate `until: "all"`, publish progress, and return Chinese recovery guidance. |
| [`protocol.ts`](../src/protocol.ts) | Define job states, command types, endpoint checks, `NON_SUBSCRIPTION_ROUTES`, `PARALLEL_MAX`, and `MAX_BATCH`. |
| [`commands.ts`](../src/commands.ts) | Reject unknown fields, NUL characters, and oversized inputs. Return specific `CommandRule` errors for batch addressing, traces, and directories. |
| [`safe-event.ts`](../src/safe-event.ts) | Remove reasoning blocks, mask keys, JWTs, and credential parameters in linear time, and truncate at 32,000 characters while preserving code fences and truncation notices. |
| [`health-report.ts`](../src/health-report.ts) | Combine live RPC replies with `activation.json`, boot time, and process checks to report version differences, diagnostics, and one recommended next step. |
| [`diagnostics.ts`](../src/diagnostics.ts) | Build a redacted JSON report from health, job, trace, and route data and identify where progress stopped. |
| [`liveness.ts`](../src/liveness.ts) | Classify activity in priority order from terminal, overdue, disconnected, waiting, stalled, and running to quiet. Never recommend automatic replay. |
| [`dsh-home.ts`](../src/dsh-home.ts) | Resolve the shared DSH state directory without a host package dependency. |

The 11 tools cover jobs (`bridge_submit`, `bridge_status`, `bridge_list`, `bridge_events`, `bridge_wait`, `bridge_cancel`), routing (`bridge_route`), and connection management (`bridge_pair`, `bridge_connection`, `bridge_disconnect`, `bridge_health`).

### Owner panel

| File | Responsibility |
| --- | --- |
| [`client/index.tsx`](../src/client/index.tsx) | Mount the `SessionDock` button and settings card, coordinate polling, and handle dialog focus, input methods, Escape, and modal attributes. |
| [`client/remote.ts`](../src/client/remote.ts) | Validate `PanelAction` and `BridgeView` payloads and deduplicate RPC mounts across both host naming conventions. |
| [`client/BridgePanel.tsx`](../src/client/BridgePanel.tsx) | Render pairing, device enrollment, permissions, concurrency, directory access, job review, worker cleanup, and quota controls. |
| [`client/TraceView.tsx`](../src/client/TraceView.tsx) | Render inline summaries and expandable phase timelines. |
| [`client/panel-errors.ts`](../src/client/panel-errors.ts) | Translate error codes and session availability reasons and redact sensitive text. |
| [`client/panel-meters.ts`](../src/client/panel-meters.ts) | Check freshness, group account readings, classify route health, and format recovery times. |
| [`client/panel-jobs.ts`](../src/client/panel-jobs.ts) | Derive status badges, load, sorting, search, collapsed queues, and batch review outcomes. |
| [`client/trace-model.ts`](../src/client/trace-model.ts) | Compute phase durations and gaps, map public errors, and suggest next steps. |
| [`client/bridge.css`](../src/client/bridge.css) | Style the panel and compact composer across DSH versions using scoped selectors and build-time CSS injection. |
| [`client/trace.css`](../src/client/trace.css) | Style the scoped trace summary and expanded timeline. |

### Isolated simulation and ACP

The simulation plugin loads separately. The standalone subscription connector excludes the simulation and Agent Client Protocol (ACP) paths. The isolated runtime blocks external fetches and starts its child process with a restricted environment.

| File | Responsibility |
| --- | --- |
| [`index.ts`](../src/index.ts) | Start the simulation plugin with a separate ledger, scope, and simulated routes. |
| [`cli.ts`](../src/cli.ts) | Run the local demo, self-check, and development MCP entry point. |
| [`broker.ts`](../src/broker.ts) | Validate broker commands and select the Desktop or independent ACP backend. |
| [`independent.ts`](../src/independent.ts) | Manage isolated state, workspace checks, ACP execution, and route queries. |
| [`acp-client.ts`](../src/acp-client.ts) | Launch an ACP v1 agent and exchange newline-delimited JSON-RPC over stdio. |
| [`acp-host.ts`](../src/acp-host.ts) | Serve the local ACP agent with simulated inference and keep diagnostics on stderr. |
| [`acp-runtime.ts`](../src/acp-runtime.ts) | Mount the DSH ACP server on an isolated agent loop and constrain the workspace, model route, and MCP surface. |
| [`route-sidecar.ts`](../src/route-sidecar.ts) | Exchange simulated route selections and filtered snapshots over a separate Node IPC channel, keeping ACP stdout clean. |

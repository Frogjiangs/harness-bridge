<div align="center">

# Harness Bridge

**Safe, parallel, crash-recoverable task control plane between T3 (MCP) and DeepSeek Harness Desktop.**

[![Release](https://img.shields.io/badge/Release-v0.4.102-0F172A?style=flat-square)](CHANGELOG.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![MCP Tools](https://img.shields.io/badge/MCP-11%20Tools-1E293B?style=flat-square)](#mcp-tools-reference)
[![DSH Desktop](https://img.shields.io/badge/DSH%20Desktop-0.3%20%7C%200.4-0F766E?style=flat-square)](#verification--quality-evidence)
[![Bilingual UI](https://img.shields.io/badge/Bilingual%20UI-EN%20%2F%20%E4%B8%AD%E6%96%87-2563EB?style=flat-square)](#interface-preview)
[![License: MIT](https://img.shields.io/badge/License-MIT-059669?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [**Live Product Page (`EN / 中文`)**](docs/index.html) · [Architecture](docs/ARCHITECTURE.md) · [Quick Start](#quick-start) · [MCP Tools](#mcp-tools-reference)

</div>

---

**Harness Bridge** lets external MCP coding agents (such as T3) dispatch and manage real coding tasks inside your local **DeepSeek Harness (DSH) Desktop** — using your existing subscription quota, with zero open TCP ports, SQLite idempotency, isolated parallel work sessions, and a bilingual **`EN / 中文` live-toggle UI**.

Built as the **control-plane** companion to **Smart Flash** (the data-plane subscription router): Smart Flash balances subscription accounts and streams failovers; Harness Bridge owns local authorization, the SQLite task ledger, parallel work sessions, staged traces, and instant revocation. Full conversations and file edits stay in your local DSH sessions.

> **Interactive Showcase:** Open [docs/index.html](docs/index.html) (GitHub Pages ready) for the live product walkthrough with instant **`EN / 中文`** language switching, light/dark themes, and copyable MCP configs.

---

## Interface Preview

Captured from live **DSH `0.4.0-rc.1` × Harness Bridge `v0.4.102` × Smart Flash `v0.6.13`** desktop sessions. The Bridge panel supports a **live `EN / 中文` toggle** right in the interface—no restart required.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-overview-light.png">
  <img src="docs/assets/hero-overview-dark.png" alt="Bridge connection, per-account quota bars and task durations alongside parallel limits, folder permissions and the Bridge button in the DSH composer" width="100%">
</picture>

**Control Panel, Parallel Limits & DSH Integration** · Open Bridge in the composer to check quotas and set limits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/safety-gates-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/safety-gates-light.png">
  <img src="docs/assets/safety-gates-dark.png" alt="An uncertain task awaiting confirmation and the controls to revoke a remembered device or disable Bridge" width="100%">
</picture>

**Pending Review Gate & Instant Revocation** · Only the affected session pauses. Review never resends the task.

<details>
<summary>View execution timeline &amp; read-only host diagnostics</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/trace-diagnostics-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/trace-diagnostics-light.png">
  <img src="docs/assets/trace-diagnostics-dark.png" alt="Expanded task timeline with stage durations and failure details next to read-only routing and host diagnostics" width="100%">
</picture>

</details>

---

## Built for Real Failure Modes

Connecting an external agent to a desktop IDE is easy; trusting it with real repos and real quotas is hard. Every core safeguard in Harness Bridge maps directly to a real failure mode and an auditable module in `src/`:

### 1. Disconnects or Retries Never Double-Run Your Task
- **Scenario:** Your MCP client drops mid-request, or the agent retries a submission after a timeout.
- **How it works:** Every submission is keyed by `(scope, requestId)` inside a local `node:sqlite` WAL ledger (`live-desktop-jobs.sqlite`) using atomic `BEGIN IMMEDIATE` transactions and a SHA-256 payload fingerprint. Retrying the same `requestId` and payload returns the existing receipt instead of spawning a second run; mutating the prompt or folder returns a `conflict`. Recover lost IDs anytime via `bridge_list({ requestId })`.
- **Code anchors:** [`src/store.ts`](src/store.ts) · [`src/runner.ts`](src/runner.ts)

### 2. Crashes & Unconfirmed Stops Trigger the Pending-Review Safety Gate
- **Scenario:** DSH quits unexpectedly, authorization is revoked mid-flight, or a cancel times out after a prompt already left your machine.
- **How it works:** Jobs are durably written as `running` (`synchronous=FULL`) *before* dispatch. Pre-send aborts resolve cleanly to `cancelled (NOT_SENT)`. Anything interrupted *after* dispatch resolves to `uncertain` and locks **only that session** (`SESSION_MUST_RECONCILE`)—leaving other sessions unaffected—until you verify the conversation in DSH. Clearing the hold records your review and **never silently resends** the original job.
- **Code anchors:** [`src/runner.ts`](src/runner.ts) · [`src/store.ts`](src/store.ts) · [`src/desktop.ts`](src/desktop.ts)

### 3. Parallel Work Sessions With Instant Human Takeover (`OWNER_JOINED`)
- **Scenario:** You want T3 to fan out 4 independent coding subtasks while keeping your main conversation clean—and you want to step in mid-task without fighting the agent.
- **How it works:** Once remembered, T3 can dispatch parallel tasks into isolated `T3 · …` work sessions (default cap **4**, panel presets up to **64** or auto-scaled to subscription capacity while reserving **1 slot** for your foreground session; queue cap **256** waiting jobs per bound session, **128** per T3 connection). The moment you type a message in a worker session, Harness Bridge immediately hands control back (`OWNER_JOINED`), stops forwarding replies to T3, and blocks further automated follow-ups there.
- **Code anchors:** [`src/workers.ts`](src/workers.ts) · [`src/desktop.ts`](src/desktop.ts) · [`src/desktop-agent.ts`](src/desktop-agent.ts)

### 4. Local-Only Encrypted IPC & Read-Only by Default
- **Scenario:** You never want an open localhost port, silent background pairing, or an agent modifying files before you say so.
- **How it works:** Zero TCP listeners. The standalone connector talks to DSH strictly over a Windows Named Pipe or POSIX `0600` Unix Domain Socket (with deterministic fallback when `sun_path` exceeds 103 bytes), authenticated with Ed25519 host identity and encrypted end-to-end with **X25519 + HKDF-SHA256 + AES-256-GCM**. Initial 6-digit pairing is human-confirmed inside DSH, defaults to **read-only**, and rejects `danger-full-access` sessions.
- **Code anchors:** [`src/local-link.ts`](src/local-link.ts) · [`src/identity.ts`](src/identity.ts) · [`src/remembered-device.ts`](src/remembered-device.ts)

### 5. Strict Subscription-Only Cost Boundary
- **Scenario:** You keep DeepSeek Official Balance turned on for personal chats, but you never want automated T3 runs or subagents burning pay-as-you-go funds.
- **How it works:** Paired with **Smart Flash `v0.6.13+`** (`officialBalanceServesT3 === false`), T3 tasks and their spawned subagents strictly draw from subscription quota—never falling back to Official Balance—and `bridge_route` rejects pay-as-you-go routes at protocol validation. *(On Smart Flash versions older than `0.6.13`, keep Official Balance off if you want zero metered usage.)*
- **Code anchors:** [`src/live-agent.ts`](src/live-agent.ts) · [`src/live-service.ts`](src/live-service.ts) · [`src/protocol.ts`](src/protocol.ts)

### 6. Opt-In Per-Folder Isolation & Symlink Fence
- **Scenario:** You let T3 spin up a worker in a specific project subdirectory, without risking escapes into home, system, or dot-config directories.
- **How it works:** Custom `cwd` is opt-in, restricted to newly spawned work sessions (`sessionId: "new"`), validated against canonical `realpath` (rejecting disk roots, home, temp, system directories, `DSH_HOME`, dot-config folders such as `.claude`, and UNC/network paths), and capped at `workspace-write`.
- **Code anchors:** [`src/folders.ts`](src/folders.ts) · [`src/workers.ts`](src/workers.ts)

---

## Architecture at a Glance

External MCP clients only ever talk to the standalone single-file connector `dsh-bridge.mjs` over stdio. Harness Bridge keeps control-plane orchestration decoupled from Smart Flash's data-plane routing through an optional Cordis service contract (`smartFlashSubscriptions` v1).

```mermaid
flowchart LR
  T3["T3 / MCP Client"] <-->|"MCP stdio (11 Tools)"| Conn["dsh-bridge.mjs (Local Connector)"]
  Conn <-->|"Named Pipe / 0600 Unix Socket (X25519 + AES-256-GCM)"| Host["DSH Desktop Plugin (Control Plane)"]
  Owner["Local DSH Owner"] -->|"6-Digit Pairing & Review Gate"| Host
  Host <--> DB[("SQLite WAL Ledger (requestId + Trace)")]
  Host --> Pool["Isolated Work Sessions (OWNER_JOINED Guard)"]
  Pool -->|"smart-flash-live/flash-1214 (Subscription-Only)"| Flash["Smart Flash (Data Plane)"] --> Subs["Subscription Accounts"]
```

| Layer | Plugin | Owns | Never Touches |
| :--- | :--- | :--- | :--- |
| **Control Plane** | **Harness Bridge** *(this repo)* | Encrypted local IPC, 6-digit pairing & remembered grants, SQLite task ledger, parallel session pool, `OWNER_JOINED` handoff, Pending-Review gate, bilingual owner panel | Upstream API keys, raw provider URLs, model stream routing, personal reasoning blocks |
| **Data Plane** | **Smart Flash** *(companion repo)* | Multi-account subscription pool, quota tracking, dynamic concurrency control, streaming failover, physical lease enforcement | MCP sockets, SQLite task idempotency, session permissions, human pairing flows |

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for the full end-to-end topology, Pending-Review state machine, DSH `0.3` / `0.4` compatibility layer, and complete `src/` module map.

---

## Quick Start

### 1. Prerequisites & Install

- **DeepSeek Harness Desktop**: `0.3.0-rc.2+` (0.3 line) or `0.4.0-rc.1+` (0.4 line), using its bundled **Node.js 24** (`^24.22.3` or `>=26.13.1`).
- **Companion Plugin — Smart Flash**: Install and enable **Smart Flash** first with at least one configured subscription account. **`v0.6.13+` is strongly recommended** so T3 tasks stay strictly subscription-only and DSH `0.4` auxiliary requests (titles/translations) stay off Official Balance.

#### Standard Standalone Install (Recommended for `Harness Bridge v0.4.102` + `Smart Flash v0.6.13+`)

Download the **`v0.4.102`** release assets from GitHub Releases and verify `SHA256SUMS.txt`:

1. **Install the DSH plugin**: Open **Plugins → Add plugin → Install third-party plugin**, select `personal-harness-bridge-0.4.102.tgz`, click **Enable**, then **fully quit** (including system tray) and reopen DSH until **Bridge** appears on the composer bar.
2. **Extract the standalone connector**: Unzip `connector/` (`dsh-bridge.mjs`, `doctor.mjs`, `owner-device.mjs`, `desktop-session.mjs`) into a fixed directory **outside `DSH_HOME`**, for example:
   - **Windows:** `%LOCALAPPDATA%\DSH-Bridge\connector\current`
   - **macOS / Linux:** `~/.local/share/dsh-bridge/connector/current`

> **Offline Dual-Plugin Script (`deploy-desktop.mjs`):** [`docs/DEPLOY.md`](docs/DEPLOY.md) documents `scripts/deploy-desktop.mjs` (`preflight` / `install` / `rollback`) for **matching-version** offline dual-plugin release bundles across Windows, macOS, and Linux. Do **not** rename mismatched plugin tarballs (`Smart Flash 0.6.13` vs. `Harness Bridge 0.4.102`) to force a paired install—install each plugin package independently as shown above.

### 2. Configure T3 MCP

Point T3 at DSH's bundled Node 24 binary and your fixed `dsh-bridge.mjs` path (use absolute paths; omit `env` when using the default `DSH_HOME`), then reopen your T3 conversation.

**Option A — Manual pairing (start here, read-only by default)**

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

**Option B — Remembered device (auto-reconnect & parallel work sessions)**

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

**Option C — Workspace-scoped reconnect**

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

### 3. Pair & Verify Without Spending Quota

1. In an idle DSH root conversation, select **Flash 1214 · Smart Subscription** and set permissions to **Read-only** or **Workspace write** (`danger-full-access` is rejected).
2. Open **Bridge** on the composer bar, enter a session alias, enable the bridge, and copy the **full connection name**.
3. In T3, call `bridge_pair({ alias: "<full connection name>" })`, enter the 6-digit code in DSH within 10 minutes, and optionally check **Allow T3 to send and cancel tasks**.
4. Verify connectivity without spending quota by calling `bridge_connection({})` and `bridge_health({})`.

After completing at least one live task in your bound main session, open **Manage connection → Remember this computer** in DSH to switch to Option B or C and unlock parallel work sessions. Once remembered, you can also run read-only local diagnostics anytime with DSH's Node 24:

```bash
"$DSH_NODE" "$CONNECTOR_DIR/doctor.mjs" --remembered
```

---

## MCP Tools Reference

All 11 tools are registered in [`src/mcp.ts`](src/mcp.ts) over standard MCP stdio. Read-only connections hide answer bodies, work-session titles, and sensitive request IDs.

### Connection & Diagnostics

| Tool | Access | Purpose |
| :--- | :---: | :--- |
| `bridge_pair` | Read-only | Request 6-digit owner-confirmed pairing using the full connection name. |
| `bridge_connection` | Read-only | Inspect pairing state, active send permission, and parallel worker capacity. |
| `bridge_health` | Read-only | Check readiness, queue depth, host busy state, and actionable `diagnostics.next`. |
| `bridge_disconnect` | Read-only | Close this MCP connection (remembered grant and in-flight jobs remain intact). |

### Task Execution & Recovery

| Tool | Access | Purpose |
| :--- | :---: | :--- |
| `bridge_submit` | Write | Submit a task to the bound main session, `sessionId: "new"`, or a prior worker (`requestId`-idempotent). |
| `bridge_wait` | Read-only* | Wait for progress, a single terminal result, or `any` / `all` across a batch (1–32 IDs). |
| `bridge_status` | Read-only* | Inspect state, visible results, and optional phase timeline (`trace: true` on a single ID). |
| `bridge_list` | Read-only | Page history (default 20, max 100, no answer bodies), list open jobs, or recover an ID by `requestId`. |
| `bridge_events` | Read-only | Stream redacted progress events via monotonic `seq` cursor (`after`). |
| `bridge_cancel` | Write | Cancel 1–32 jobs, cascading to spawned subagents and background tool jobs. |

<sub>*Read-only connections can poll status and wait for completion, but full answer bodies are withheld until send permission is granted.</sub>

### Subscription Routing

| Tool | Access | Purpose |
| :--- | :---: | :--- |
| `bridge_route` | Read / Write | Inspect subscription routes and quotas; with write access, select `auto` or a registered subscription route (pay-as-you-go routes are rejected). |

---

## Safety Model & Transparent Boundaries

- **Owner-only local control:** No TCP ports; local IPC restricted to the current OS user (`0600` sockets / named pipes; symlinks and junctions rejected for auth files). Pairing, remembering a device, and lifting Pending-Review holds require explicit local DSH actions.
- **Scoped delegation, not blind autonomy:** Omitting `sessionId` targets your bound main session; parallel runs use isolated `T3 · …` sessions that yield on `OWNER_JOINED`. Revoking access or disabling the bridge immediately requests cancellation of in-flight jobs and subagents.
- **Explicit non-goals & honesty:**
  - *Not "globally exactly-once":* Idempotency relies on the local SQLite ledger and `(scope, requestId)`. Disconnecting does not cancel already-dispatched tasks, and restarts never auto-retry—ambiguous runs pause in `uncertain` for human verification.
  - *Local persistence:* `live-desktop-jobs.sqlite` stores redacted results, working directories, and short titles locally under `DSH_HOME/state/harness-bridge` (never share backups of `DSH_HOME`). Registration, pre-send `running`, and terminal transitions use `synchronous=FULL`; independent progress events and worker metadata may use `NORMAL`.
  - *Billing scope:* Strict subscription-only isolation for T3 relies on Smart Flash `v0.6.13+`. Always read [SECURITY.md](SECURITY.md) for the complete threat model and reporting instructions.

---

## Verification & Quality Evidence

All figures below reflect verified **`v0.4.102`** release-tree measurements:

| Dimension | Verified Result (`v0.4.102`) |
| :--- | :--- |
| **Source Footprint** | **48 TypeScript modules (`30,562` LOC)** in `src/` (`45 .ts` + `3 .tsx`, including bilingual `src/client/i18n.ts` and `src/cli-i18n.ts`); **50 files (`33,210` LOC)** including 2 `.hb-`-scoped CSS files (`2,648` LOC). Core modules and 4 pure UI models (`panel-errors.ts`, `panel-meters.ts`, `panel-jobs.ts`, `trace-model.ts`) have zero `@deepseek-ai/*` runtime dependencies. |
| **Automated Vitest Suite** | **337 cluster-verified Vitest files** (of 338 in source; 1 Windows-handle-only spec excluded on Linux) executed across both **DSH `0.3.0-rc.2`** and **DSH `0.4.0-rc.1`**, each scoring **`3,282 passed, 0 failed, 20 skipped`** (same test suite run on both host lines), with host & client `tsc` checks exiting `0`. |
| **Real Desktop Window Matrix** | **`10/10` real-window groups (`22/22` suites, `260/260` checks) PASS** paired with **Smart Flash `v0.6.13`** across DSH `0.3.0-rc.2` and `0.4.0-rc.1` — zero failures and zero official-balance billing on T3 tasks. |
| **Platform Coverage** | Windows, macOS, and Linux code paths and deploy scripts are implemented and unit-tested. Desktop window integration runs cover Linux and Windows environments; native macOS hardware execution is not claimed. |

---

## Release Timeline

| Version | Date | Milestone |
| :--- | :--- | :--- |
| `v0.4.102` | `2026-12-27` | First public open-source release: full EN/ZH bilingual UI & diagnostic CLI, 3-OS offline deployment, POSIX 103B socket fallback, and Smart Flash `v0.6.13` subscription-only contract alignment |
| `v0.4.100` | `2026-12-27` | Deep DSH `0.4.0-rc.1` compatibility alongside `0.3.0-rc.2`, modular pure `TraceView` model with 190+ human-readable error codes, hardened folder & cancellation tree checks |
| `v0.4.84` | `2026-12-26` | Parallel worker sessions (default 4, presets up to 64 or auto with 1 reserved for user), per-project folder guardrails, and multi-account subscription meters |
| `v0.3.x` | `2026-12-17–20` | Persistent remembered local device (`--remembered`), `owner-device.mjs`, pending-review (`uncertain`) resend safety gate, and instant `OWNER_JOINED` handback |
| `v0.2.16` | `2026-12-16` | Complete 11-tool MCP surface, local SQLite WAL task ledger with `(scope, requestId)` idempotency, and compact execution timeline |
| `v0.2.0` | `2026-12-16` | Initial local-only IPC bridge (named pipes / Unix sockets, zero TCP ports, 6-digit manual pairing, read-only by default) |

See [CHANGELOG.md](CHANGELOG.md) for full release notes.

---

## Local Development

> **Why `package.json` reads `0.1.0-sim.2` (`"private": true`):** The repository root intentionally holds an isolated simulator version so accidental `pnpm pack` cannot collide with live releases (`v0.4.102`). Use GitHub Releases for DSH Desktop installs, or build the standalone connector explicitly with `build-connector.mjs`.

```bash
pnpm install                                       # Requires Node 24+ and pnpm 11.21.0
pnpm run check                                     # Host + client TypeScript checks
pnpm test                                          # Vitest unit & UI test suite
pnpm run build                                     # Isolated simulator build (never install into live DSH)
pnpm run check:mcp                                 # Isolated MCP protocol self-check
node scripts/build-connector.mjs 0.4.102 --release # Bundle standalone connector scripts
```

---

## Documentation & Companion Project

- **Companion Repository — Smart Flash (`dsh-smart-flash`)**: Multi-account subscription routing, cache-aware scheduling, adaptive concurrency control, and streaming failover for DSH Desktop.
- **[Interactive Product Page (`docs/index.html`)](docs/index.html)** — Bilingual (`EN / 中文`) overview, architecture visuals, and copyable MCP presets.
- **[Architecture Guide (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)** — Control/data-plane contract, state machines, isolation fences, and module map.
- **[Operator & Troubleshooting Guide (`docs/LIVE-BRIDGE.md`)](docs/LIVE-BRIDGE.md)** — Day-to-day usage, pairing flows, diagnostics, and recovery playbooks.
- **[Deployment, Rollback & Uninstall (`docs/DEPLOY.md`)](docs/DEPLOY.md)** — Offline matching-version deployment across Windows, macOS, and Linux.
- **[简体中文 README](README.zh-CN.md)** · **[Changelog](CHANGELOG.md)** · **[Security Policy](SECURITY.md)** · **[Contributing](CONTRIBUTING.md)** · **[MIT License](LICENSE)**

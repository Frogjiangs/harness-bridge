# Changelog

**English** · [简体中文](CHANGELOG.zh-CN.md)

## Release Timeline

| Date | Version | Milestone |
| --- | --- | --- |
| 2026-12-27 | [0.4.102](#04102---2026-12-27) | First open-source release, bilingual UI and CLI, offline deployment on three platforms |
| 2026-12-27 | [0.4.100](#04100---2026-12-27) | DSH 0.4 support and plain-language task errors |
| 2026-12-26 | [0.4.84](#0484---2026-12-26) | Parallel work sessions, folder controls and multi-account usage |
| 2026-12-17 | [0.3.0](#030---2026-12-17) | Remembered devices, human takeover and review after interruptions |
| 2026-12-16 | [0.2.16](#0216---2026-12-16) | 11 MCP tools, a local task ledger and task timelines |
| 2026-12-16 | [0.2.0](#020---2026-12-16) | Opt-in local connections and read-only pairing |

Entries before 0.4.102 summarize development milestones by build date. The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.4.102] - 2026-12-27

First open-source release of Harness Bridge under the [MIT License](LICENSE).

### Added

- Switch between English and Simplified Chinese with `EN / 中文` in the DeepSeek Harness Desktop (DSH) panel, timeline and settings. Changes take effect immediately. For `doctor.mjs` and `owner-device.mjs`, use `--lang en`, `--lang zh` or `HB_LANG`.
- Deploy matching-version offline bundles on Windows, macOS and Linux with `deploy-desktop.mjs`. It supports `preflight`, `install` and `rollback` and creates a separate backup directory when applying changes. [Deployment guide](docs/DEPLOY.md)

### Changed

- With Smart Flash **0.6.13 or later**, T3 tasks and their subagents use subscription quota only (`officialBalanceServesT3: false`). On older versions, keep Official Balance off to avoid metered charges.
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

- Choose **Remember this computer** in DSH and start the connector with `--remembered` to reconnect after a restart without pairing again. Manage the saved authorization locally with `owner-device.mjs`.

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

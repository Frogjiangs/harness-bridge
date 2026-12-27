# Security Policy

## Supported Versions

| Version | Security updates |
|---|---|
| `0.4.x` (current: `0.4.102`) | Yes |
| Earlier versions | No — please upgrade to the latest release first |

## Reporting a Vulnerability

Please **do not** disclose vulnerability details, exploit code, real credentials, or personal session content through public issues, discussions, or pull requests.

Once the repository is published, report privately via GitHub Security Advisories:

> **Placeholder:** Before publishing, replace `<OWNER>/<REPO>` below with the actual repository path, or use the repository page **Security → Advisories → Report a vulnerability**.
> `https://github.com/Frogjiangs/harness-bridge/security/advisories/new`

Please include as much of the following as possible:

- Affected Harness Bridge version, DSH Desktop version, operating system, and Node version;
- Conditions required to trigger the issue and minimal reproduction steps;
- Potential impact (read-only bypass, unauthorized dispatch, path escape, symlink bypass, sensitive data disclosure, etc.);
- If available, a redacted diagnostic report (generate one with `doctor.mjs --export`). **Do not include real pairing codes, connection names, subscription accounts, keys, tokens, or private conversation content.**

Maintainers will confirm the report, assess impact, and coordinate a fix and disclosure timeline through the private channel. Please keep details private until a fix is released.

## Security Model and Boundaries

### 1. Local-Only IPC Channel

- The T3 connector and the DSH plugin communicate solely over local IPC: Windows named pipes, and user-private Unix domain sockets on macOS / Linux. **No TCP port is opened, and there is no public-network or LAN entry point.**
- Every connection re-handshakes and verifies peer identity; no task frames reach business handlers before pairing is established.
- Communication is limited to processes of the current operating-system user. If an attacker already controls the same OS account, DSH Desktop, T3, or your Node runtime, local isolation is no longer a security boundary.

### 2. Read-Only by Default and Explicit Authorization

- First pairing is **read-only** by default: only connection status, health, task status, and history queries are allowed.
- Sending tasks, cancelling tasks, parallel dispatch, switching subscription routes, and letting T3 choose a working folder each require explicit authorization by the owner in the DSH panel. Calls are rejected unless the corresponding permission is enabled.
- "Remember this computer" only stores local authorization. Before revoking access, disabling the bridge, or uninstalling, revoke it as described in `docs/LIVE-BRIDGE.md` and `docs/DEPLOY.md`. On revoke or disable, the bridge requests cancellation of in-flight tasks and their subagents under the original authorization; tasks not yet dispatched are never sent.
- Local authorization state, the task ledger, and subscription connection settings live under `DSH_HOME/state/harness-bridge` and `DSH_HOME/state/smart-flash-subscriptions`. Never commit or share backups of these directories.

### 3. Manual 6-Digit Confirmation Code

- In manual pairing, the 6-digit code is shown on the T3 side and must be **typed into the DSH panel by the owner** and confirmed. The code is **valid for 10 minutes**.
- T3 can only initiate pairing and read status. It **cannot confirm on the owner's behalf**, nor enable "Allow T3 to send and cancel tasks" by itself.
- Pairing takes effect only after the owner explicitly confirms it in the DSH panel. Rejected or timed-out pairings grant no authorization.

### 4. Pending-Review Resend Gate

- When the bridge cannot determine whether a task was dispatched or executed, the task is marked `uncertain` (shown as Pending Review in the panel), and the affected session stops accepting new tasks. Unrelated sessions are unaffected.
- Nothing is resent automatically while Pending Review. Changing `requestId` or any other retry from T3 will not release the gate; the owner must check the actual state of the original session in DSH and confirm lifting the pause.
- Lifting the pause only resumes accepting tasks for that session. It **does not mean the task succeeded, and it neither resends the original task nor marks it complete.** If the work needs to be redone, submit it with a new `requestId` after the owner explicitly asks for it.

### 5. Path and Symlink Hardening

- Working folders are validated against the resolved canonical real path (after following symlinks) and can only be used with a newly created work session. Disk roots, the entire user home directory, temp directories, config directories such as `.claude`, DSH / system directories, and network locations are rejected.
- Local authorization directories and files located at symlinks or junctions are refused for reading and writing; on POSIX, authorization files with overly permissive modes are also rejected.
- The offline deploy script requires the fixed connector directory and the backup directory to be independent real directories, separate from `DSH_HOME`, the app directory, and the release directory, and rejects symlinked locations.
- When the default Unix domain socket path exceeds the `sun_path` 103-byte limit, it falls back to a shorter private directory; socket directories and socket files use restricted permissions.

### 6. Sensitive-Field Redaction

- `doctor.mjs --export` outputs whitelisted fields only — no task text, model answers, reasoning content, pairing codes, connection names, session IDs, absolute paths, or control characters. Error messages use fixed strings or screened enum values.
- Read-only connections do not return work session titles; task lists omit answer bodies, and ordinary read-only queries do not expose request IDs.
- Never paste unredacted `doctor` JSON, contents of `DSH_HOME`, connector configs, raw logs, or account credentials into public issues.

## Out of Scope

- Issues that require first compromising the same OS account, DSH Desktop, T3, or the local Node runtime;
- Issues on explicitly unsupported DSH / Smart Flash / Node versions;
- Tasks executing as intended, or incurring subscription quota / Official Balance charges, after the owner has deliberately granted send, parallel, or folder-selection permission in DSH;
- Issues affecting only third-party modified builds, simulation builds, or non-release packages containing test fixtures.

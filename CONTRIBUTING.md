# Contributing to Harness Bridge

Thanks for helping improve Harness Bridge. This guide covers the local dev setup, code boundaries, verification commands, and pull-request conventions.

By contributing, you agree that your changes are released under the repository's [MIT License](LICENSE), preserving the original copyright and license notices.

## Development Setup

| Item | Requirement |
|---|---|
| Node.js | `^24.22.3 \|\| >=26.13.1` — using Node 24 bundled with DSH Desktop is recommended |
| Package manager | `pnpm@11.21.0` (pinned via `packageManager`) |
| Version control | Git |
| OS | Windows, macOS, and Linux are all supported; when touching deploy scripts or path handling, state which platform you tested |
| DSH Desktop | For plugin integration testing, use a supported DSH `0.3.0-rc.2+` or `0.4.0-rc.1+` |

`@deepseek-ai/*` dev dependencies provide the DSH Desktop plugin runtime interfaces; installing them requires access to the corresponding package source or a warm offline pnpm store. Do not commit private tarballs, `.npmrc` credentials, `node_modules/`, or personal configs.

### Bootstrap

```bash
corepack enable
corepack prepare pnpm@11.21.0 --activate
pnpm install
```

## Repository Layout

| Path | Purpose |
|---|---|
| `src/live-index.ts`, `src/live-desktop.ts`, `src/live-agent.ts`, `src/live-service.ts` | Real subscription-mode host entry points, security gates, and lifecycle |
| `src/protocol.ts`, `src/desktop.ts`, `src/workers.ts`, `src/runner.ts`, `src/store.ts`, `src/folders.ts`, `src/task-tree.ts` | Protocol types, session binding, parallel work sessions, queued execution, SQLite task ledger, folder restrictions, and subagent ownership |
| `src/remembered-device.ts`, `src/remembered-host.ts`, `src/remembered-client.ts`, `src/device-maintenance.ts` | "Remember this computer" authorization persistence, auto-reconnect, and maintenance |
| `src/local-link.ts`, `src/identity.ts` | Local IPC channel, handshake, peer verification, and POSIX socket path selection |
| `src/mcp.ts`, `src/job-api.ts`, `src/subscription-cli.ts`, `src/health-report.ts`, `src/diagnostics.ts` | 11-tool MCP connector, batch/wait projections, health checks, and redacted diagnostics |
| `src/client/` | DSH settings page and bridge panel UI (`BridgePanel.tsx`, `TraceView.tsx`, `remote.ts`, styles, etc.) |
| `src/index.ts`, `src/cli.ts`, `src/acp-*.ts` | Isolated simulation entry points for local development and protocol / MCP self-checks — **never install these into a real subscription DSH** |
| `scripts/` | Build, package validation, connector bundling, cross-platform offline deploy (`deploy-desktop.mjs`), and troubleshooting scripts |
| `docs/` | Public user guide (`LIVE-BRIDGE.md`) and deployment manual (`DEPLOY.md`) |
| `tests/` | Vitest unit and UI tests |

## Architecture and Code Boundaries

- **Keep core logic and pure UI host-agnostic**: Core modules (`protocol.ts`, `store.ts`, `folders.ts`, `runner.ts`, `diagnostics.ts`, `health-report.ts`, `remembered-device.ts`, `local-link.ts`) and pure presentational components (`BridgePanel.tsx`, `TraceView.tsx`, etc.) must not add runtime value imports of `@deepseek-ai/*` (type-only imports are fine). Inject host capabilities through parameters, interfaces, or adapters so core unit tests and jsdom pure-UI tests run standalone.
- **Confine host glue to entry and adapter files**: Runtime coupling to DSH, Cordis, and remote RPC belongs in the existing adapter files (`live-*.ts`, `desktop.ts`, `desktop-agent.ts`, `desktop-remote.ts`, `client/index.tsx`, `client/remote.ts`, `acp-*.ts`) following the current injection contracts. Do not leak host dependencies into the business core.
- **Separate real releases from simulation builds**: The production plugin is built from `src/live-*.ts`; the connector is bundled by `scripts/build-connector.mjs`. Release packages must never contain the `0.1.0-sim.2` simulation modules, tests, or fixtures. Never run simulation builds against a real subscription account.
- **Electron / BoringSSL compatibility**: The host runs in Electron, so only crypto algorithms it supports may be used. Changes involving `node:crypto` must pass both static checks and Node / Electron compatibility verification.
- **Style injection**: Client styles are injected via the bundled constant `__BRIDGE_CSS__`. Do not `import` `.css` files directly in `src/client/` sources.
- **Security defaults are non-negotiable**: Do not remove read-only-by-default behavior, the manual 6-digit confirmation code, explicit authorization for send / cancel / parallel / folder selection, the Pending-Review resend gate, path and symlink validation, or diagnostic redaction. PRs touching these boundaries must describe the threat model and test coverage.
- **Compatibility**: Changes must consider both DSH 0.3 and 0.4, Windows and POSIX, and Node `^24.22.3 || >=26.13.1`. New tool parameters or response fields must stay backward compatible, and documentation must preserve existing semantics for follow-up questions in the main session, history pagination, and reconnecting after an upgrade.

## Local Checks and Tests

Run from the `harness-bridge/` directory:

```bash
# Type-check host, scripts, and client
pnpm run check

# Unit tests
pnpm test

# Build isolated simulation artifacts (lib/) for local dev and self-checks only
pnpm run build

# Isolated MCP self-check (uses temp dirs and simulation mode; never touches real accounts or DSH)
pnpm run check:mcp

# Isolated simulation CLI demo (run pnpm run build first)
pnpm run demo
```

Real release builds, Electron verification, and three-platform deployment validation follow `docs/DEPLOY.md` and `README.md`.

### Testing Guidelines

- Unit and UI tests must use temporary directories, fixtures, and simulation mode. Never read or write the real `DSH_HOME`, local authorization, subscription accounts, or user workspaces.
- Do not use real subscription dispatch for routine tests. `desktop-session.mjs --send-once` sends a real task and consumes quota (and may incur charges if Official Balance is on) — never use it in unit tests or CI.
- Panel interaction changes need jsdom tests plus a real rendered screenshot or a description of the interaction path in the PR. Changes to cross-platform path, symlink, or deploy logic need tests for the affected platforms or an explicit note about untested platforms.
- Before submitting, confirm `pnpm run check` and `pnpm test` pass. If an environment limitation prevents running a check, say so plainly in the PR.

## Submitting a Pull Request

1. **Keep it focused**: One PR should solve one problem or deliver one independent improvement. Avoid mixing refactors, UI redesigns, and dependency upgrades. Include related docs and tests in the same PR.
2. **Explain the change**: In the PR description, cover background / problem, what changed, how it was verified (with commands), known limitations, and affected platforms. Attach screenshots or a recording for UI changes.
3. **Add tests and docs**: Bug fixes need a regression test. Changes to user-visible behavior should update `README.md`, `docs/LIVE-BRIDGE.md`, `docs/DEPLOY.md`, and `CHANGELOG.md`.
4. **Keep release material clean**: Public docs and code must not contain personal paths, accounts, tokens, real task content, or internal tracking codes. Do not commit logs, build artifacts, `*.tgz`, `.env*`, or local state directories.
5. **Clear commit history**: Use short, clear commit messages (e.g. `feat:`, `fix:`, `docs:`, `test:`, `chore:`) so each commit stands on its own.
6. **Code review**: Maintainers may ask about compatibility, security boundaries, or extra tests. Rebase onto the latest upstream and re-run the relevant checks before merging.

If you find a security vulnerability, do not open a public issue or PR — report it privately as described in [SECURITY.md](SECURITY.md).

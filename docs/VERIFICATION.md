# Harness Bridge v0.4.102 verification

[README](../README.md) · [中文 README](../README.zh-CN.md) · [Architecture](ARCHITECTURE.md)

Harness Bridge passed **3,282 tests on each of two DeepSeek Harness (DSH) releases**.
Each run had zero failures and 20 skips. In real desktop windows, all **260 checks**
passed with Smart Flash v0.6.13, including the check for charges to T3 tasks.

## Automated tests across two DSH releases

The Linux cluster ran the same full monorepo suite against both DSH versions.
Each row reports one run. The test counts overlap across versions.

| DSH version | Vitest suites run | Tests passed | Failed | Skipped | Host `tsc` exit | Client `tsc` exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `0.3.0-rc.2` | 337 | 3,282 | 0 | 20 | 0 | 0 |
| `0.4.0-rc.1` | 337 | 3,282 | 0 | 20 | 0 | 0 |

Of the 338 suites in source, one exercises Windows handles exclusively.
Linux excluded that suite (`readonly-handles.spec.ts`) before execution.
The 20 skips in each row occurred within the 337 suites that ran.

### Bilingual UI and CLI

All **13/13 suites** covering localization, UI, styles and CLI behavior passed.
They contained **137 tests**, with 137 passes and zero failures.

A separate check ran the bundled commands in English and counted Chinese,
Japanese and Korean (CJK) characters in the help output.

| Bundled command | Exit code | CJK characters |
| --- | ---: | ---: |
| `doctor.mjs --help --lang en` | 0 | 0 |
| `owner-device.mjs --help --lang en` | 0 | 0 |

### Public repository CI

GitHub Actions runs on Ubuntu with Node.js 24. On `main`, the standalone
workflow has passed repository hygiene checks, the static import guard,
host and client type checks, and **256+ Vitest suites**.
The 337-suite figures above come from the full monorepo runs.

## Real desktop windows

The Smart Flash v0.6.13 run covered DSH `0.3.0-rc.2` and `0.4.0-rc.1` together.
The counts below are totals for each Smart Flash version.

| Smart Flash | Groups passed | Checks passed | Additional evidence |
| --- | ---: | ---: | --- |
| `v0.6.13` | 10/10 | 260/260 | 22/22 suites passed, zero failures |
| `v0.6.12` | 24/24 | 550/550 | 404 screenshots captured |

**Billing isolation.** With v0.6.13, T3 tasks incurred **zero official-balance
charges** even when other chats could use the official balance. This observation
covers the tested routing configuration. T3 tasks can still consume subscription quota.

## Source and import boundaries

The bilingual v0.4.102 source inventory includes the UI translations in
`src/client/i18n.ts` and the CLI translations in `src/cli-i18n.ts`.

| Source | Files | Lines |
| --- | ---: | ---: |
| TypeScript (45 `.ts` and 3 `.tsx` modules) | 48 | 30,562 |
| CSS scoped to `.hb-` selectors | 2 | 2,648 |
| **Total** | **50** | **33,210** |

The static guard in GitHub Actions enforces **zero runtime imports from
`@deepseek-ai/*`** in the protocol, ledger, IPC and folder modules.
It also covers all four pure UI models, `panel-errors.ts`, `panel-meters.ts`,
`panel-jobs.ts` and `trace-model.ts`.

## Runtime and release artifacts

Capability probes passed on **Node.js 24.22.3** and **Electron 44.11.5**.
The host entry point and the MCP server's 11 tools also passed their checks.

All **4/4 bidirectional encrypted IPC handshakes** passed. Rows and columns
identify the runtimes at the two ends of the connection.

| First endpoint | Node.js peer | Electron peer |
| --- | --- | --- |
| Node.js | Pass | Pass |
| Electron | Pass | Pass |

Static checks of the release artifacts found zero simulation modules, unsupported
Electron cryptography calls, personal identifiers or local filesystem paths.
All **12/12** checksums matched `SHA256SUMS.txt`.

## Platform and delivery limits

Windows, Linux and macOS have platform-specific code and deployment CLI support
covered by unit tests. Desktop integration runs used Windows and Linux.
**Native macOS hardware remains unverified.**

The bridge stores its SQLite job ledger locally under `DSH_HOME`. A matching
retry with the same `requestId` returns the recorded job. If the bridge loses
confirmation after dispatch, it blocks new work in that session until the user
reviews the outcome. Local deduplication cannot guarantee globally exactly-once
execution of external model side effects.

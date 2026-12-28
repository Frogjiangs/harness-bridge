# Harness Bridge verification

[Getting started](../README.md) · [简体中文](../README.zh-CN.md) · [Architecture](ARCHITECTURE.md) · [Client guide](MULTI-HARNESS-GUIDE.md)

## v0.6.6 results

The public checkout contains a subset of the tests, so its results are counted separately.

| Check | Environment | Result |
| --- | --- | --- |
| Full Linux test run | DSH `0.4.0-rc.1` | 417/417 files. 4,407 passed, 0 failed, 18 skipped |
| Full Linux test run | DSH `0.3.0-rc.2` | 417/417 files. 4,407 passed, 0 failed, 18 skipped |
| TypeScript checks | DSH `0.3.0-rc.2` and `0.4.0-rc.1` | 0 errors |
| Standalone public checkout | Offline Linux CI, DSH `0.3.0-rc.2` and `0.4.0-rc.1` | Same result on each DSH version: build, 4 connector bundles, `check-mcp` 9/9, 55-client page check and both type checks passed. 340/340 test files. 3,939 passed, 0 failed, 54 skipped |
| All public tests | Windows Server on GitHub Actions | 336 of 340 files ran. 3,979 passed, 0 failed, 24 skipped. Of the other 4, one is only for Linux and three run only with `HB_CHECK_BUNDLE=1` |
| Tests that need Windows | Windows 11 | 749 passed, 0 failed, 19 skipped. Five files that start PowerShell ran only on GitHub’s Windows machines |
| Packaged connector handshake | Windows, DSH’s Node and Electron | 4/4 runtime combinations passed. DSH modules were stubbed and no Desktop window ran |
| Panel in a real DSH window, light and dark | Linux, DSH `0.4.0-rc.1` with Smart Flash 0.8.0, a development build | 63/63 checks and 70 screenshots in each theme. DSH `0.3.0-rc.2`: 63/63, light only |
| Plugin installed alone, with no Node or connector on the computer | Real DSH window, Linux | 19/19 |
| **Write config**: preview, confirm, update an old path, refusals | Real DSH window, Linux, temporary settings files | 8/8 on DSH `0.4.0-rc.1` and 8/8 on `0.3.0-rc.2` |
| Tools that share a settings file, or read two | Real DSH window, Linux, temporary settings files | 4/4 in each theme |
| Tasks from named tools: list and cancel | Real DSH window, Linux, scripted tools | 7/7 in each theme |
| First look: pick a tool, save its access, and its setup opens | Real DSH window, Linux | 10/10 in each theme |
| Installed tools listed first | Real DSH window, Linux | 5/5 in each theme |
| Smart Flash older than 0.6.13 sends nothing | Real DSH window, Linux | 3/3 on each DSH version, with Smart Flash 0.6.12 |
| Codex CLI, Claude Code, OpenCode and Hermes with the 0.6.6 connector | Isolated offline Linux, scripted model and test receiver | 4/4. Codex CLI `0.180.0` and Claude Code `2.1.358` ran the task themselves. For OpenCode `2.6.7` and Hermes `0.19.0`, a test program ran it with the settings those tools read. The full Hermes app was not started |
| [Long waits](#long-waits-in-official-programs) in 12 official programs | Isolated offline Linux, scripted model and test receiver, a development build of 0.6.6 | 11 of 12 completed the wait listed below. Mistral Vibe was cut off at 60 seconds. With the final build, all 12 completed a 5-second task |
| Saved tool and T3 after DSH is closed or killed, then reopened | Real DSH window, Linux, DSH `0.4.0-rc.1` and `0.3.0-rc.2` | 7/7 on each DSH version. Both reconnected by themselves. The task cut off by the kill waited for review and did not run again |

### Long waits in official programs

Each program called `bridge_health`, `bridge_submit` and `bridge_wait` itself, once with the entry that 0.6.4 writes and once with the one that 0.6.6 writes. It asked to wait 600 seconds, and the result was ready after 590. For Gemini CLI and Qwen Code the task never ended, so a complete wait took all 600 seconds.

| Program | With the 0.6.4 entry | With the 0.6.6 entry |
| --- | --- | --- |
| Cline `3.0.77` | Cut off at 60 s | Result at 590 s |
| Kimi Code `2.11.1` | Cut off at 60 s | Result at 590 s |
| OpenClaw `2026.12.22` | Cut off at 60 s | Result at 590 s |
| Factory Droid `1.42.0` | Cut off at 180 s | Result at 590 s |
| ZeroClaw `0.9.1` | Cut off at 180 s | Result at 590 s |
| Goose `1.64.0` | Cut off at 300 s | Result at 590 s |
| Qwen Code `0.33.1` | Cut off at 600 s | Complete wait, 600 s |
| Gemini CLI `0.74.1` | Complete wait, 600 s | Complete wait, 600 s |
| Copilot CLI `1.0.129` | Result at 590 s | Result at 590 s |
| Command Code `1.100.3` | Result at 590 s | Result at 590 s |
| HKUDS Nanobot `0.5.1` | Result at 590 s | Result at 590 s |
| Mistral Vibe `3.2.9` | Cut off at 60 s | **Cut off at 60 s** |

Mistral Vibe ends each program that calls a tool after 60 seconds, and no setting changes that. Waits of 50 and 55 seconds worked. ZeroClaw cut off a wait of the full 600 seconds, so keep it at 590 or less.

### Official Linux packages

**29 official Linux packages** have been run so far, and 16 of them again for 0.6.6: the 12 above, Codex CLI, Claude Code, OpenCode and Hermes. The other 13 last ran on 0.5.14, or on 0.5.18 for Continue CLI. They reached three different depths.

| What happened | Packages |
| --- | --- |
| **The CLI itself** called `bridge_health`, `bridge_submit` and `bridge_wait` (22) | Codewhale, Codex CLI, Claude Code, Copilot CLI, Goose, Crush, Kimi Code, PicoClaw, OpenClaw, ZeroClaw, Junie CLI, CodeBuddy, Nanocoder, Cline, Mistral Vibe, Command Code, HKUDS Nanobot, ForgeCode, Continue CLI, Factory Droid, Gemini CLI, Qwen Code |
| The CLI or package loaded the settings or connected. **A test program** sent the task (5) | OpenCode V2, Hermes, Kilo Code, MiMo Code, Grok Build |
| The CLI connected or listed the tools. **No task was sent** (2) | Pi, Oh-My-Pi |

**None of these runs connected to DSH Desktop.** A test program stood in for DSH, with permissions prepared in advance. Where a model was needed, a script on `127.0.0.1` supplied its replies. The runs show that a CLI can complete the calls once a model asks for them. They do not show that a live model would choose these tools.

How each package was set up is listed with the [0.5.18](#official-linux-packages-1) and [0.5.14](#official-linux-cli-packages-on-v0514-1818-passed) results. Counting T3 Code and these 29 packages, **25 of the 55 catalog entries** have been checked only for generated settings, file edits and `doctor --clients`.

### Not verified for v0.6.6

- Any run on a real Mac.
- DSH Desktop together with a real copy of most of the 55 tools. In the window runs, a test program played the tool.
- Any DSH version newer than `0.4.0-rc.1`.
- Installing, upgrading and rolling back with the deploy script. It has not changed since 0.6.4, where all 179 checks passed.

## v0.6.4 results

The public checkout contains a subset of the tests, so its results are counted separately.

| Check | Environment | Result |
| --- | --- | --- |
| Full Linux test run | DSH `0.4.0-rc.1` | 416/416 files. 4,407 passed, 0 failed, 18 skipped |
| Full Linux test run | DSH `0.3.0-rc.2` | 416/416 files. 4,407 passed, 0 failed, 18 skipped |
| TypeScript checks | DSH `0.3.0-rc.2` and `0.4.0-rc.1` | 0 errors |
| Standalone public checkout | Offline Linux CI, DSH `0.3.0-rc.2` and `0.4.0-rc.1` | Same result on each DSH version: build, 4 connector bundles, `check-mcp` 9/9, 55-client page check and both type checks passed. 334/334 test files. 3,782 passed, 0 failed, 25 skipped |
| Tests that need Windows | Windows | 613 passed, 0 failed, 19 skipped. Install, upgrade and rollback: 179/179 |
| Packaged connector handshake | Windows, DSH’s Node and Electron | 4/4 runtime combinations passed. DSH modules were stubbed and no Desktop window ran |
| Panel in a real DSH window, light and dark | Linux, DSH `0.4.0-rc.1` with Smart Flash 0.8.0, a development build | 63/63 checks and 70 screenshots in each theme. DSH `0.3.0-rc.2`: 63/63, light only |
| Plugin installed alone, with no Node or connector on the computer | Real DSH window, Linux | 19/19 |
| **Write config**: preview, confirm, update an old path, refusals | Real DSH window, Linux, temporary settings files | 8/8 on DSH `0.4.0-rc.1` and 8/8 on `0.3.0-rc.2` |
| Tasks from named tools: list and cancel | Real DSH window, Linux, scripted tools | 7/7 in each theme |
| First look: pick a tool, save its access, and its setup opens | Real DSH window, Linux | 10/10 in each theme |
| Installed tools listed first | Real DSH window, Linux | 5/5 in each theme |
| Smart Flash older than 0.6.13 sends nothing | Real DSH window, Linux | 3/3 on each DSH version, with Smart Flash 0.6.12 |
| Official Linux packages with the 0.6.4 connector | Isolated offline Linux, scripted model and test receiver | 4/4. Codex CLI `0.180.0` and Claude Code `2.1.358` ran the task themselves. For OpenCode `2.6.7` and Hermes `0.19.0`, a test program ran it with the settings those tools read. The full Hermes app was not started |
| Saved tool and T3 after DSH is closed or killed, then reopened | Real DSH window, Linux, DSH `0.4.0-rc.1` and `0.3.0-rc.2` | 7/7 on each DSH version. Both reconnected by themselves. The task cut off by the kill waited for review and did not run again |

| View | English | 简体中文 |
| --- | --- | --- |
| First look, no tool yet | [Light](assets/dsh040-0604-first-look-en.png) · [Dark](assets/dsh040-0604-first-look-en-dark.png) | [浅色](assets/dsh040-0604-first-look-zh.png) · [深色](assets/dsh040-0604-first-look-zh-dark.png) |
| First look, 360 px | [Light](assets/dsh040-0604-narrow-en.png) · [Dark](assets/dsh040-0604-narrow-en-dark.png) | [浅色](assets/dsh040-0604-narrow-zh.png) · [深色](assets/dsh040-0604-narrow-zh-dark.png) |
| Adding one more tool | [Light](assets/dsh040-0604-tools-first-en.png) · [Dark](assets/dsh040-0604-tools-first-en-dark.png) | [浅色](assets/dsh040-0604-tools-first-zh.png) · [深色](assets/dsh040-0604-tools-first-zh-dark.png) |
| Preview before writing settings | [Light](assets/dsh040-0604-write-preview-en.png) · [Dark](assets/dsh040-0604-write-preview-en-dark.png) | [浅色](assets/dsh040-0604-write-preview-zh.png) · [深色](assets/dsh040-0604-write-preview-zh-dark.png) |
| Settings written | [Light](assets/dsh040-0604-write-config-en.png) · [Dark](assets/dsh040-0604-write-config-en-dark.png) | [浅色](assets/dsh040-0604-write-config-zh.png) · [深色](assets/dsh040-0604-write-config-zh-dark.png) |
| Tasks from two named tools | [Light](assets/dsh040-0604-tasks-en.png) · [Dark](assets/dsh040-0604-tasks-en-dark.png) | [浅色](assets/dsh040-0604-tasks-zh.png) · [深色](assets/dsh040-0604-tasks-zh-dark.png) |
| Saved tools | [Light](assets/dsh040-0604-tools-en.png) · [Dark](assets/dsh040-0604-tools-en-dark.png) | [浅色](assets/dsh040-0604-tools-zh.png) · [深色](assets/dsh040-0604-tools-zh-dark.png) |

### Not verified for v0.6.4

- Any run on a real Mac.
- DSH Desktop together with a real copy of most of the 55 tools. In the window runs, a test program played the tool.
- Any DSH version newer than `0.4.0-rc.1`.

## v0.5.18 results

The public checkout contains a subset of the tests, so its results are counted separately.

| Check | Environment | Result |
| --- | --- | --- |
| Full Linux test run | DSH `0.4.0-rc.1` | 406/406 files, 4,225 tests: 4,207 passed, 0 failed, 18 skipped. [Which source this used](#what-the-full-run-covered) |
| Full Linux test run | DSH `0.3.0-rc.2` | **Not run for 0.5.18** |
| TypeScript checks | DSH `0.3.0-rc.2` and `0.4.0-rc.1` | `tsc` 0/0 errors on each |
| Standalone public checkout | Offline Linux CI (DSH `0.3.0-rc.2` and `0.4.0-rc.1`) | Passed on both DSH lines: plugin build (`0.1.0-sim.2` sim runtime), 5 connectors (`0` static `node:sqlite`), `check-mcp` 9/9, 55-client page parity, dual `tsc` 0/0, 314/314 files (3,420 passed, 0 failed, 16 skipped) each |
| Quick local checks | Windows | 5/5 passed in 1.7 s |
| Packaged connector handshake | Windows, DSH’s Node `24.22.3` and Electron `44.11.5` | 4/4 runtime combinations passed. DSH modules were stubbed and no Desktop window ran |
| Panel in a real DSH window | Linux, DSH `0.4.0-rc.1` with Smart Flash `0.6.18`, **light theme only** | 35/35 passed, 42 captures, 0 crashes, 0 page or console errors, 0 official-balance or external requests |
| Continue CLI `1.5.47` | Isolated offline Linux, scripted model and test receiver | 5/5 passed in 28 s |

### What the full run covered

The full run used the source just before the final one. All its tests passed, but its type check failed on one test file. The fix swapped two arguments of one assertion in `tests/host-compat-guard-128.spec.ts`. That single line is the only difference from `aa5eeca88c2b`, and no product code changed. On the final source, that file passed 30/30 on DSH `0.4.0-rc.1` and the type checks were clean on both DSH versions. The whole suite was not repeated.

The quick local checks cover source encoding and wording tables, revocation while the SQLite ledger is locked, a delayed DSH startup, PowerShell 5.1 commands for paths with spaces, and the five connector bundles, which contain 0 static `node:sqlite` imports.

### What the panel run covered

The run opened the panel in English and Chinese, at 1280 px and 360 px. It showed prepared test permissions for `cursor`, `hermes` and a damaged record. It clicked **Revoke** and **Clean up**, checked the messages and confirmed that the other records were unchanged.

**It did not save a new permission.** The collapsed **Add another tool** entry was shown, but the run did not expand the form or press **Save for this chat**. Automated tests cover saving, with stand-ins for DSH sessions. The run sent no tasks. The dark theme and the wider Desktop suites were not run for 0.5.18.

| View | English | 简体中文 |
| --- | --- | --- |
| Saved tools | [Light](assets/dsh040-profiles-en.png) | [浅色](assets/dsh040-profiles-zh.png) |

### Official Linux packages

**29 official Linux packages** have been exercised. 28 ran on Bridge 0.5.14 and were not repeated. Continue CLI ran on 0.5.18. They reached three different depths.

| What happened | Packages |
| --- | --- |
| **The CLI itself** called `bridge_health`, `bridge_submit` and `bridge_wait` (19) | Codewhale, Codex CLI, Claude Code, Copilot CLI, Goose, Crush, Kimi Code, PicoClaw, OpenClaw, ZeroClaw, Junie CLI, CodeBuddy, Nanocoder, Cline, Mistral Vibe, Command Code, HKUDS Nanobot, ForgeCode, Continue CLI |
| The CLI or package loaded the settings or connected. **A test program** sent the task (6) | OpenCode V2, Hermes, Kilo Code, MiMo Code, Factory Droid, Grok Build |
| The CLI connected or listed the tools. **No task was sent** (4) | Gemini CLI, Qwen Code, Pi, Oh-My-Pi |

**None of these runs connected to DSH Desktop.** A test program stood in for DSH, with permissions prepared in advance. Where a model was needed, a script on `127.0.0.1` supplied its replies. The runs show that a CLI can complete the calls once a model asks for them. They do not show that a live model would choose these tools.

The [first 18 packages](#official-linux-cli-packages-on-v0514-1818-passed) are listed with the 0.5.14 results. The other 11 are below.

| Package | Bridge | How it was set up | What to know |
| --- | --- | --- | --- |
| OpenClaw `2026.12.22` | 0.5.14 | `init --write` | `mcp probe` listed all 11 tools. Tasks ran through `agent exec`, not its Gateway service |
| ZeroClaw `0.9.1` | 0.5.14 | `init --write`, then the bundle grant that `init` asks for | A minimal agent was prepared in advance |
| Junie CLI `4327.12` | 0.5.14 | `init --write` | `doctor` always adds one note about the file it shares with JetBrains AI |
| CodeBuddy `2.192.0` | 0.5.14 | `init --write` | On-demand tool loading was switched off |
| Nanocoder `1.32.0` | 0.5.14 | `init --write` | Ran in its `yolo` mode |
| Cline `3.0.77` | 0.5.14 | `init --write` | Linux only. See [Windows paths with spaces](MULTI-HARNESS-GUIDE.md#windows-paths-with-spaces) |
| Mistral Vibe `3.2.9` | 0.5.14 | The test pasted the printed block | The model must search for the tools first |
| Command Code `1.100.3` | 0.5.14 | The test ran the printed command | The model must search for the tools first. `doctor` reports `manual_only` by design |
| HKUDS Nanobot `0.5.1` | 0.5.14 | `init --write` | The model must search for the tools first. It took two searches to find all 11 |
| ForgeCode `2.14.0` | 0.5.14 | `init --write` | It asks whether to trust the project’s `.mcp.json`. The test recorded “accept” in its settings. The prompt itself was not tested |
| Continue CLI `1.5.47` | 0.5.18 | The test copied the printed YAML list | See below |

CodeBuddy, Nanocoder, Mistral Vibe, Command Code and Continue CLI ran with their own options for skipping approval prompts.

**Continue CLI.** The two task runs used `~/.continue/config.yaml` and `cn --mcp ./dsh-bridge.yaml`. Each found all 11 tools and completed the three calls. `doctor --clients` also gave the expected result for a YAML entry, an IDE-only entry, both together and a mapping written by mistake. The other two checks confirmed the connector and `cn` versions. The Continue IDE extension was not run.

Counting T3 Code and these 29 packages, **25 of the 55 catalog entries** have been checked only for generated settings, file edits and `doctor --clients`.

### Not verified for v0.5.18

- The full test suite on DSH `0.3.0-rc.2`, and the wider Desktop window suites on either DSH version.
- Saving a new permission from the panel in a real DSH window, and the new panel sections in the dark theme.
- Automatic reconnection of a separately saved client after a real DSH window restarts.
- Any DSH version newer than `0.4.0-rc.1`. The interface check was tested by removing interfaces from a simulated DSH.
- Native macOS Desktop hardware and real-machine multi-hop peering.

## v0.5.16 results

The full Linux run passed on both DSH `0.3.0-rc.2` and `0.4.0-rc.1`, with 402/402 files, 4,127 passed, 0 failed and 18 skipped on each. Both `tsc` checks returned 0 errors. No public checkout, Desktop window or official CLI run is recorded for this version.

## v0.5.14 results

The public checkout contains a subset of the tests. Its independent build and test results are tracked separately.

| Check | Environment | Result |
| --- | --- | --- |
| Full Linux integration and both TypeScript checks | DSH `0.3.0-rc.2` | 399/399 files, 4,084 passed, 0 failed, 18 skipped. `tsc` 0/0 errors |
| Full Linux integration and both TypeScript checks | DSH `0.4.0-rc.1` | 399/399 files, 4,084 passed, 0 failed, 18 skipped. `tsc` 0/0 errors |
| Standalone public checkout (offline Linux CI) | DSH `0.3.0-rc.2` | Plugin build (`0.1.0-sim.2` simulation runtime), 5 connectors (`0` static `node:sqlite`), `check-mcp` 9/9, 55-client page parity, `tsc` 0/0, 307/307 files (3,297 passed, 0 failed, 16 skipped) |
| Standalone public checkout (offline Linux CI) | DSH `0.4.0-rc.1` | Plugin build (`0.1.0-sim.2` simulation runtime), 5 connectors (`0` static `node:sqlite`), `check-mcp` 9/9, 55-client page parity, `tsc` 0/0, 307/307 files (3,297 passed, 0 failed, 16 skipped) |
| Windows focused tests | 12 suites | 181/181 passed, 0 failed, 0 skipped |
| Smart Flash `0.6.18` compatibility | 58 recognized tools on each side, 11 clients in coexistence cases | 28/28 cases passed |
| Light and dark themes, English and Chinese | DSH `0.4.0-rc.1` with Smart Flash `0.6.16`, 55-entry panel | 38/38 checks passed (19/19 light · 26 captures + 19/19 dark · 26 captures; 52 captures total), 0 crashes, 0 page/console errors, 0 official or external requests |
| Joint Electron Desktop run | DSH `0.3.0-rc.2` with Smart Flash `0.6.16` | 9 suites, 102/102 passed (6 core suites 75/75, keep-warm 9/9, repeated restart 7/7, abnormal exit 11/11) |
| Joint Electron Desktop run | DSH `0.4.0-rc.1` with Smart Flash `0.6.16` | 12 suites, 153/153 passed (6 core 75/75, keep-warm 9/9, light/dark bilingual visual 38/38 · 52 captures, `0.3 → 0.4` same-data upgrade 13/13, repeated restart 7/7, abnormal exit 11/11); combined **255/255** |
| Fixed-account follow-up | DSH `0.4.0-rc.1` with Smart Flash `0.6.16` | **14/15** (not part of the 255): a follow-up pinned to one account moved to another subscription line instead of waiting. Failed on 0.5.10, 0.5.12 and 0.5.14; with the same Smart Flash package, 0.5.8 passed twice earlier and also failed in a run about a minute after the 0.5.14 run (no Bridge task was running at that moment). Not unique to newer versions; cause not confirmed |
| First 18 official Linux CLI packages & compiled `DesktopHost` | Isolated offline Linux UDS test host (18 CLIs) + real compiled `DesktopHost` with in-memory session driver (5 checks) | **18/18** official Linux packages passed (8 CLI-driven round-trips + 10 config/connect/11-tool checks) + **5/5** compiled `DesktopHost` multi-CLI concurrency, revocation & mutual peering checks |

Both light and dark visual runs used an isolated Desktop window with test data and sent zero official-balance or external requests (covering the 55-client catalog, Grok Build / MiMo Code / Codewhale setup paths, iFlow CLI and Roo Code shutdown dates, and 360 px narrow layouts). The default plugin build in the standalone public checkout uses the simulation runtime `0.1.0-sim.2`, and offline public CI ran directly against that standalone tree while Windows-specific behavior is covered separately by the 12 Windows focused suites. None of these runs establish a separately named client’s automatic reconnection after a real DSH Desktop window restart; that still awaits separate real-window confirmation. See the [changelog](../CHANGELOG.md#what-was-tested) for version-by-version comparison.

### Standalone public repository offline CI (v0.5.14)

The standalone public checkout was verified offline on Linux x64 independently against both DSH `0.3.0-rc.2` and DSH `0.4.0-rc.1`, passing every step on both versions:

| Check | Scope | Result (per DSH version) |
| --- | --- | --- |
| `npm run build` | Default public source build (simulation runtime `0.1.0-sim.2`) and CLI build | 0 errors, exit 0 |
| Standalone connector bundles | `dsh-bridge.mjs`, `desktop-session.mjs`, `doctor.mjs`, `owner-device.mjs`, `peer-bridge.mjs` (`0` static `node:sqlite` imports) | 5/5 built, 0 errors, exit 0 |
| `node scripts/check-mcp.mjs` | Isolated MCP stdio handshake (`0.1.0-sim.2`), 11 tools, `bridge_health`, `bridge_submit`, duplicate `requestId` deduplication, `bridge_wait` | 9/9 passed, exit 0 |
| `node docs/site-data.mjs --check` | Catalog parity (55 clients), offline asset and link integrity, EN/ZH tag parity | Exit 0 |
| Strict TypeScript checks | `tsconfig.json` and `tsconfig.client.json` | 0 / 0 errors, exit 0 |
| Curated public Vitest suite (`tests/`, incl. `tests/suites/`) | Self-contained public repository specs | 307/307 files, 3,297 passed, 0 failed, 16 platform-specific skipped |

Platform-specific skips on Linux cover Windows named-pipe/ACL and packaged-release checks; Windows behavior is verified separately by the 12 Windows focused suites (`181/181` passed, `0` failed, `0` skipped).

### Dual-version real Electron desktop runs (v0.5.14)

Real Electron DSH Desktop runs paired Bridge `v0.5.14` with Smart Flash `0.6.16` in isolated data directories with test accounts, passing **255/255** checks across **21** suites on both DSH lines. One separate window check failed (`14/15`, not part of the 255; see row below):

| DSH line | Suites | Breakdown | Result |
| --- | --- | --- | --- |
| **DSH `0.3.0-rc.2`** | 9 suites | 6 core suites (75/75), keep-warm (9/9), repeated restart endurance (7/7), abnormal-exit endurance (11/11) | **102/102 passed** |
| **DSH `0.4.0-rc.1`** | 12 suites | 6 core suites (75/75), keep-warm (9/9), light & dark bilingual 55-client visual QA (19/19 light · 26 captures + 19/19 dark · 26 captures = 38/38 · 52 captures), same-data `0.3 → 0.4` upgrade (13/13), repeated restart endurance (7/7), abnormal-exit endurance (11/11) | **153/153 passed** |
| **Combined total** | **21 suites** | Both DSH lines | **255/255 passed, 0 failed** |
| **Fixed-account follow-up** | DSH `0.4.0-rc.1` (separate check, not part of the 255) | One window check failed (`14/15`). A follow-up pinned to one account should wait for a free slot, but it moved to another subscription line. The check failed on 0.5.10, 0.5.12 and 0.5.14. With the same Smart Flash package, 0.5.8 passed it twice, then failed it in a run about a minute after the 0.5.14 run. No Bridge task was running at that moment. The failure is not unique to newer versions, but its cause is not confirmed | **14/15** (cause not confirmed) |

### Client coverage

In 0.5.14, the [catalog](MULTI-HARNESS-GUIDE.md#55-configuration-entries) covered 29 terminal agents, 8 AI IDEs, 8 IDE extensions and 10 orchestrators, desktop apps and general tools. The 55 entries included Generic MCP and two discontinued clients, iFlow CLI and Roo Code. Aider, Plandex and Emacs gptel received guidance only. Of the 55, `init` could edit settings files for 43 clients and `doctor --clients` could look for 48. Twelve required manual setup and seven required a check in the app.

The panel saves T3. [Named profiles](PROFILE-REMEMBER-GUIDE.md) let other clients reconnect separately. Only T3 can start parallel workers. Windows focused tests exercised named permissions and revocation with a model stand-in.

#### Official Linux CLI packages on v0.5.14 (`18/18` passed)

All 18 official Linux packages passed offline in isolated namespaces over POSIX `0700`/`0600` encrypted Unix domain sockets (`doctor --clients` reported `config_visible` with `adviceCount: 0` across every package, alongside standalone ACP 9-tool UDS verification). Each package is listed by its exact verified depth:

| Verification depth | Official Linux packages (v0.5.14) | What was verified |
| --- | --- | --- |
| **CLI-driven round-trip via native `mcp call` (1)** | **Codewhale `0.10.5`** | `init --write` preserved settings (and both `init` and CLI rejected dual `servers` + `mcpServers`); `mcp list` / `mcp validate` / `mcp tools` (11 tools); official `codewhale mcp call` completed `bridge_health → bridge_submit → bridge_wait` using Codewhale’s official `mcp_backend = "rust"` setting (its default sandbox backend failed in the isolated namespace) |
| **CLI-driven round-trip via `127.0.0.1` loopback model endpoint (7)** | **OpenAI Codex CLI `0.180.0`**, **Anthropic Claude Code `2.1.358`**, **GitHub Copilot CLI `1.0.129`**, **Block Goose `1.64.0`**, **Charmbracelet Crush `1.2.1`**, **Moonshot Kimi Code `2.11.1`**, **Sipeed PicoClaw `0.3.1`** | Official CLI read generated/pasted settings (`init --write` for Codex, Claude Code, Copilot CLI, Crush, Kimi Code; manual preview paste for Goose, PicoClaw), connected over stdio, discovered all 11 bridge tools, and **the official CLI itself** ran `bridge_health → bridge_submit → bridge_wait` against a `127.0.0.1` scripted loopback model endpoint and offline encrypted UDS test host (`0` denials on Claude Code; `codex mcp get` verified `startup_timeout_sec = 15`, `tool_timeout_sec = 620`, masked `DSH_HOME`) |
| **CLI/package config load or live connect + test-runner UDS round-trip (6)** | **OpenCode V2 `2.6.7`**, **NousResearch Hermes `0.19.0`** (PyPI wheel + Python `3.12.16`), **Kilo Code `7.11.3`**, **MiMo Code `0.1.18`** (baseline), **Factory Droid `1.42.0`** (manual paste), **Grok Build `1.0.116`** | OpenCode `debug config` and Hermes’s official config/security validator (`securityIssues: []`, `timeout: 620`) parsed the generated settings. Kilo Code and MiMo Code reported `connected`. Droid and Grok Build also reported all 11 tools. A test program then ran the launch command from the settings and completed the encrypted UDS `health → submit → wait` round-trip. The full Hermes app was not run |
| **CLI live connection or 11-tool discovery, no task dispatched (4)** | **Google Gemini CLI `0.74.1`**, **Qwen Code `0.32.0`**, **Pi `1.12.0`**, **Oh-My-Pi `19.8.15`** | Official CLI launched `dsh-bridge.mjs` over stdio and reported `Connected` (Gemini CLI, Qwen Code) or connected and discovered all 11 bridge tools (Pi, Oh-My-Pi) |

#### Real compiled `DesktopHost` concurrency & mutual peering (`5/5` passed)

A separate offline Linux suite bundled the production `DesktopHost` core (DSH sessions, the Smart Flash service and task replies were in-memory stand-ins; no Electron window ran) together with the packaged connectors (`dsh-bridge.mjs`, `doctor.mjs`, `owner-device.mjs`, `peer-bridge.mjs`):

1. **Multi-profile enrollment:** `owner-device.mjs` enrolled `default` plus 4 named profiles (`codex`, `claude-code`, `pi`, `hermes`) with 5 unique device IDs/keys, verified `0600`/`0700` POSIX permissions on records and UDS sockets, `0` secret leaks on stdout, and live `doctor` `ready` (11 tools).
2. **Copy / cross-profile spoofing rejection:** Forged copy and cross-profile records were rejected with `PAIR_REQUIRED`, reached `0` host calls, were flagged `unreadable` by `owner-device.mjs`, and left valid profiles intact.
3. **Concurrent 4-profile isolation:** Four saved permissions were used at once. Codex CLI `0.180.0` and Claude Code `2.1.358` sent their own tasks, with scripted model replies. Pi `1.12.0` connected and listed the tools. Hermes `0.19.0` only loaded its settings (the full Hermes app was not run). A test program sent the Pi and Hermes tasks with their saved permissions. All four tasks stayed separate across distinct SQLite job scopes, and all **12/12** cross-profile lookups returned `UNKNOWN_JOB`.
4. **Hot revocation & in-flight review hold:** Hot-revoking `codex` immediately returned `PAIR_REQUIRED` for Codex while Claude Code and Hermes kept completing tasks; hot-revoking `pi` in flight aborted Pi (`uncertain` / `PAIR_REVOKED`), triggered a real `SESSION_MUST_RECONCILE` hold without leaking job IDs across profiles, left Claude Code and Hermes un-aborted to complete, and unlocked resumption after reconciliation. Codex CLI and Claude Code ran in the first check; a test program sent the Hermes task and held all three sessions in the in-flight check.
5. **Two-way encrypted local peering:** Real `peer-bridge.mjs` paired and served `peer-alpha ↔ peer-beta` (`0700`/`0600` files and sockets), completed forward and reverse dispatches with redaction, enforced `in` revocation (`REVOKE_PENDING`, exit 3; blocked inbound send/serve while reverse remained active), reconciled cleanly, and shut down.

**Transparent boundaries for these v0.5.14 runs:**
- Counting T3 Code and these **18** official Linux packages at their stated depths left **36 entries** in the 55-client catalog. Eleven more packages have run since, as listed [above](#official-linux-packages-1). The rest are verified only for configuration template generation, `--write`/`--remove` (where supported), and read-only `doctor --clients` diagnostics—without running each upstream application.
- The 18 single-client runs used an isolated offline encrypted UDS test receiver (not full Electron DSH Desktop); the 7 CLI-driven task turns (all except Codewhale’s direct `mcp call`) used a `127.0.0.1` scripted loopback model endpoint, not a live online model or subscription.
- The 5 concurrency and peering runs used the real compiled `DesktopHost` core with an in-memory session driver rather than a full Electron Desktop window.
- Automatic reconnection of a separately named client after a real DSH Desktop window restart still awaits separate real-window confirmation. Native macOS Desktop hardware and real-machine multi-hop peering remain untested.

### v0.5.14 panel captures

All 7 views below were captured on DSH `0.4.0-rc.1` with Bridge `v0.5.14` and test data in both light and dark themes:

| View | English | 简体中文 |
| --- | --- | --- |
| Connection and quota | [Light](assets/dsh040-panel55-en.png) · [Dark](assets/dsh040-panel55-en-dark.png) | [浅色](assets/dsh040-panel55-zh.png) · [深色](assets/dsh040-panel55-zh-dark.png) |
| Search (Grok Build) | [Light](assets/dsh040-connect55-en.png) · [Dark](assets/dsh040-connect55-en-dark.png) | [浅色](assets/dsh040-connect55-zh.png) · [深色](assets/dsh040-connect55-zh-dark.png) |
| Search (Codewhale) | [Light](assets/dsh040-codewhale-en.png) · [Dark](assets/dsh040-codewhale-en-dark.png) | — |
| 360 px narrow | [MiMo Code (light)](assets/dsh040-connect55-narrow-en.png) · [Dark](assets/dsh040-connect55-narrow-en-dark.png) | [Grok Build（浅色）](assets/dsh040-connect55-narrow-zh.png) · [深色](assets/dsh040-connect55-narrow-zh-dark.png) |

## Historical results through v0.5.8

The following records apply to the versions shown. The current build is tracked above.

**Verified for v0.5.8.**

- **Standalone public checkout (Linux x64 offline CI, both DSH `0.3.0-rc.2` and `0.4.0-rc.1`).** `npm run build`, all five standalone connector outputs (`0` static `node:sqlite` imports), `check-mcp` (`9/9`), `docs/site-data.mjs --check`, strict TypeScript checks (`tsconfig.json` and `tsconfig.client.json`, `0/0`), and the public Vitest suite (`299` spec files, `3,190` passed, `0` failed, `16` platform-specific skipped) all exited `0` on both DSH versions.
- **Full integration suite & Windows focused suites.** The full integration suite passed on both DSH `0.3.0-rc.2` and `0.4.0-rc.1` (`390/390` spec files, `3,973` passed, `0` failed, `18` skipped, dual `tsc` `0/0`). On Windows x64, `20` focused suites covering named pipes, permissions, and `peer-cli` end-to-end flows reached `233` passed, `0` failed, and `2` non-Windows platform skipped (combined from an initial `232` passed / `1` failed / `2` skipped run—where a single test stopped early at `140 ms`—plus a `15/15` single-file rerun of `tests/peer-cli-110.spec.ts` after adjusting only that test's wait window).
- **Real Electron desktop runs (`v0.5.8` × Smart Flash `0.6.16 RC2`).** `271/271` checks passed with `0` failures across both DSH lines on the `v0.5.8` release candidate (`117/117` across `10/10` suites on DSH `0.3`, and `154/154` on DSH `0.4` including the `0.3 → 0.4` upgrade and `28`-screenshot light/dark bilingual visual inspection). The Desktop panel source did not change afterward, and the final `v0.5.8` build passed an additional `22/22` spot-check on DSH `0.4`.
- **Real official third-party CLIs & packages.** Passed `5/5` in an isolated offline Linux sandbox (`unshare`, zero network, unprivileged, POSIX `0700`/`0600` encrypted UDS) with official Linux builds of OpenAI Codex CLI `0.180.0`, Claude Code `2.1.358`, and Gemini CLI `0.74.1`, plus standalone ACP 9-tool UDS and `doctor --clients`. In the same offline Linux sandbox, four additional popular community official Linux packages passed with `doctor --clients` all reporting `config_visible` (`adviceCount: 0`): **Qwen Code `0.32.0`** (`mcp list` `Connected`), **Pi `1.12.0`** (`pi mcp list --json` connected and discovered all `11` bridge tools), **Oh-My-Pi `19.8.15`** (`omp` discovered all `11` bridge tools), and **NousResearch Hermes `0.19.0`** (official PyPI wheel loaded `~/.hermes/config.yaml` with `securityIssues: []` plus an encrypted UDS `health → submit → wait` round-trip). Isolated Windows host runs (on the `v0.5.8` release candidate, using real models via Claude Code `2.1.358` and Codex CLI `0.180.0` against a standalone ACP host and a temporary Codex adapter script) also verified encrypted named-pipe round-trips (`37 * 43 = 1591`; `peer-v1` ↔ Codex CLI `0.180.0` `29 * 31 = 899` with post-revocation `OUT_DISABLED`). Codex CLI read the generated entry with the expected values. The generated OpenCode structure matches the one OpenCode `v2.6.7` writes itself. **Scope caveat:** These runs used pre-created test grants and a test receiver instead of DSH Desktop. In the Linux sandbox, model replies came from a scripted local endpoint. They do not verify pairing with DSH Desktop.

**Unverified boundaries for v0.5.8.**

- In v0.5.8, automatic reconnection and parallel workers were limited to T3 Code.
- Outside T3 Code and the `7` official packages exercised below (Codex CLI, Claude Code, Gemini CLI, Qwen Code, Pi, Oh-My-Pi, and Hermes's official Python wheel config loader), the remaining **41** catalog entries in the 49-client catalog (including OpenCode `v2.6.7`, checked for config structure only, alongside terminal, IDE, extension, orchestrator, and generic entries) are verified for configuration template generation, safe file write/undo (`--config --dry-run`/`--write`/`--remove`), and read-only `doctor --clients` diagnostics—not by installing and live-connecting every upstream application.
- Native **macOS** Desktop hardware runs and real-machine **multi-hop peering** have not been tested yet.

### DSH versions

One build supports both DSH lines. The bridge probes which host capabilities are present at runtime rather than branching on the DSH version number.

| v0.5.8 check | DSH `0.3.0-rc.2` | DSH `0.4.0-rc.1` |
| --- | --- | --- |
| Standalone public repo build & checks (`npm run build`, 5 connectors, `check-mcp` 9/9, `site-data.mjs --check`) | Passed (exit 0) | Passed (exit 0) |
| Strict TypeScript checks (`tsconfig.json` & `tsconfig.client.json`) | 0 / 0 errors | 0 / 0 errors |
| Public Vitest suite (`tests/`, including `tests/suites/`) | 299 files, 3,190 passed, 0 failed, 16 skipped | 299 files, 3,190 passed, 0 failed, 16 skipped |
| Full integration suite (Linux x64 offline) | 390/390 files, 3,973 passed, 0 failed, 18 skipped | 390/390 files, 3,973 passed, 0 failed, 18 skipped |
| Real Electron desktop windows (Smart Flash `0.6.16 RC2`) | 10/10 suites, 117/117 passed (release candidate; panel source unchanged) | 154/154 passed on release candidate (incl. 0.3 → 0.4 upgrade & 28-capture light/dark bilingual visual inspection), plus 22/22 final-build spot-check |

Later DSH releases need their own verification run. A passing runtime capability probe is not a substitute for an end-to-end test run.

### Standalone public repository CI (v0.5.8)

The standalone public repository was verified offline on Linux x64 against both DSH `0.3.0-rc.2` and DSH `0.4.0-rc.1` with identical results on both versions:

| Check | Scope | Result (per DSH version) |
| --- | --- | --- |
| `npm run build` | Simulation plugin and CLI build | Exit 0 |
| Standalone connector bundle | `dsh-bridge.mjs`, `desktop-session.mjs`, `doctor.mjs`, `owner-device.mjs`, `peer-bridge.mjs` (`0` static `node:sqlite`) | 5/5 built, exit 0 |
| `node scripts/check-mcp.mjs` | Isolated MCP stdio handshake, tool list, health, submit, deduplication, and wait | 9/9 passed, exit 0 |
| `node docs/site-data.mjs --check` | Catalog parity (49 clients), offline asset and link integrity, EN/ZH tag parity | Exit 0 |
| Strict type checks | `tsconfig.json` and `tsconfig.client.json` | 0 / 0 errors, exit 0 |
| Public Vitest suite (`tests/`, including `tests/suites/`) | All self-contained public repository specs | 299 spec files, 3,190 passed, 0 failed, 16 platform-specific skipped |

### Automated test history & Windows focused suites

Offline Linux x64 runs use identical test suites per DSH version; counts below are **per DSH version** unless noted as Windows x64.

| Harness Bridge | Scope | Spec files passed | Tests passed | Failed | Skipped |
| --- | --- | ---: | ---: | ---: | ---: |
| **v0.5.8** | **Public checkout (`tests/`, per DSH version)** | **299/299** | **3,190** | **0** | **16** |
| **v0.5.8** | **Full integration suite (per DSH version, dual `tsc` 0/0)** | **390/390** | **3,973** | **0** | **18** |
| **v0.5.8** | **Windows x64 focused suites (named pipes, permissions, `peer-cli` E2E; initial + 1-file rerun)** | **20/20** | **233** | **0** | **2** |
| v0.5.6 | Full integration suite (per DSH version) | 386/386 | 3,917 | 0 | 18 |
| v0.5.4 | Full integration suite (per DSH version) | 385/385 | 3,910 | 0 | 18 |
| v0.5.2 | Full integration suite (per DSH version) | 384/384 | 3,850 | 0 | 19 |
| v0.5.0 | Full integration suite (per DSH version) | 379/379 | 3,785 | 0 | 19 |
| v0.4.108 | Full integration suite (per DSH version) | 368/368 | 3,584 | 0 | 18 |

- The public checkout contains the self-contained subset (`299` spec files), while the full integration repository adds release-packaging and integration suites (`390` spec files).
- On Linux x64, skipped tests cover Windows-only named-pipe/ACL checks and packaged-release/environment-gated checks.
- On Windows x64, the `20` focused suites exercise Windows named pipes, local permission enforcement, and `peer-cli` end-to-end execution, reaching `233` passed, `0` failed, and `2` non-Windows POSIX-only checks skipped. This total combines the initial `20`-suite run (`232` passed, `1` failed in `tests/peer-cli-110.spec.ts` where the test stopped early at `140 ms`, `2` skipped) with a `15/15` single-file rerun of `tests/peer-cli-110.spec.ts` after adjusting only that test's wait window (no product code changed).

### Real Electron desktop windows

Desktop runs launch DSH Desktop on Linux with isolated data directories and test accounts. For `v0.5.8`, the full `271/271` dual-version run was completed on the `v0.5.8` release candidate; subsequent final-build changes touched only CLI/config/peering files (`client-config-gen.ts`, `peer-cli.ts`, `peer-coordinator.ts`, `peer-ux.ts`), leaving the Desktop panel source unchanged, and the final `v0.5.8` build passed an additional `22/22` spot-check on DSH `0.4`.

| Harness Bridge | Smart Flash | Coverage | Result |
| --- | --- | --- | --- |
| **v0.5.8** | **0.6.16 RC2** | **DSH 0.3 full run (`10/10` suites; release candidate, panel source unchanged)** | **117/117 checks passed** |
| **v0.5.8** | **0.6.16 RC2** | **DSH 0.4 full run, `0.3 → 0.4` upgrade, and `28`-screenshot light/dark bilingual visual inspection (release candidate, panel source unchanged)** | **154/154 checks passed** |
| **v0.5.8** | **0.6.16 RC2** | **Combined dual-version Electron total (release candidate)** | **271/271 checks passed, 0 failed** |
| **v0.5.8** | **0.6.16 RC2** | **DSH 0.4 final-build spot-check** | **22/22 checks passed, 0 failed** |
| v0.5.6 | 0.6.16 RC1 | Upgrade (`0.3 → 0.4`), 49-client panel, and two DSH 0.4 suites | 13/13, 9/9, and 26/26 checks |
| v0.5.4 | 0.6.15 | Upgrade, seven suites, and restart checks on DSH 0.4 | 130/130 checks |
| v0.5.2 | 0.6.15 | Full run on both DSH versions, including upgrade | 260/260 checks |
| v0.5.2 | 0.6.14 | Full run on both DSH versions, including upgrade | 260/260 checks |
| v0.5.0 | 0.6.14 | Full run on both DSH versions, including upgrade | 260/260 checks |
| v0.4.108 | 0.6.14 | Seven DSH 0.4 suites | 90/90 checks |

Across the v0.5.8 desktop run:

- Remembered connections survived the `0.3 → 0.4` upgrade without re-pairing, and earlier job results remained readable.
- Interrupted work paused the affected session as **Pending review** (`uncertain`) and was never re-dispatched automatically.
- Cancellation and revocation stopped active work; `28` real light/dark English and Chinese captures verified layout, narrow widths, and panel states with no crashes, no page errors, no unexpected network traffic, and no official-balance charges.

#### Reference panel captures in this repository

The reference images checked into `docs/assets/` were captured on DSH `0.4` with test data (unpaired unless noted):

| Capture | Captured on | What it shows |
| --- | --- | --- |
| [English](assets/dsh040-connect49-en.png), [Chinese](assets/dsh040-connect49-zh.png) | v0.5.6 | The 49-client list with Hermes Agent selected |
| [English at 360 px](assets/dsh040-connect49-narrow-en.png), [Chinese at 360 px](assets/dsh040-connect49-narrow-zh.png) | v0.5.6 | The client list in a narrow 360 px window |
| [English](assets/dsh040-panel-en.png), [Chinese](assets/dsh040-panel-zh.png) | v0.5.2 | Connection name, quota, and reset times |
| [Pending review](assets/dsh040-review-zh.png), Chinese only | v0.5.2 | An interrupted task awaiting review above completed tasks after upgrade |

### Real official third-party CLI verification (v0.5.8)

These runs used pre-created test grants and a test receiver instead of DSH Desktop. In the Linux sandbox, model replies came from a scripted local endpoint. They do not verify pairing with DSH Desktop.

#### Isolated Linux offline sandbox — core official CLIs (`5/5` passed)

Run inside an unprivileged Linux `unshare` namespace with no network access over POSIX `0700`/`0600` encrypted Unix domain sockets, using pre-created test grants, a local test receiver (not DSH Desktop), and a scripted local model endpoint for Codex CLI and Claude Code:

| Check | Official client / surface | Verified behavior | Result |
| --- | --- | --- | --- |
| 1 | **OpenAI Codex CLI `0.180.0`** (official Linux build) | `codex mcp list` / `codex mcp get` (Codex CLI read the generated entry with the expected values), discovery of all `11` MCP tools, and full encrypted tool call sequence (`bridge_health → bridge_submit → bridge_wait`) against a scripted local endpoint and test receiver | Passed |
| 2 | **Claude Code `2.1.358`** (official Linux build) | Discovery of all `11` MCP tools and end-to-end encrypted tool call sequence (`bridge_health → bridge_submit → bridge_wait`) with `0` denials against a scripted local endpoint and test receiver | Passed |
| 3 | **Gemini CLI `0.74.1`** (official Linux build) | `gemini mcp list` live connection reported `Connected` (no task dispatched) | Passed |
| 4 | Standalone ACP host (`9` tools) | Encrypted UDS transport (`0700`/`0600`) and tool calls against the test receiver | Passed |
| 5 | `doctor --clients` | Full read-only client configuration inspection (`config_visible`, `adviceCount: 0`) | Passed |

#### Isolated Linux offline sandbox — community official Linux packages (`4` passed + `doctor`)

Run in the same isolated offline Linux `unshare` namespace (zero network, unprivileged, POSIX `0700`/`0600` encrypted UDS) using official 2026 Linux releases, pre-created test grants, and the same test receiver / official config validator (no external model API calls, and not paired with DSH Desktop):

| Official package | Verified behavior | Result |
| --- | --- | --- |
| **Qwen Code `0.32.0`** (official npm Linux package) | `init --write` preserved existing `~/.qwen/settings.json`; `qwen mcp list` launched `dsh-bridge.mjs` over stdio and reported `Connected`; `doctor --clients` reported `config_visible` (`adviceCount: 0`) | Passed |
| **Pi `1.12.0`** (official Linux x64 release) | `init --client pi` preview output validated; `pi mcp list --json` connected (`state: "connected"`) and discovered all `11` bridge tools; `doctor --clients` reported `config_visible` (`adviceCount: 0`) | Passed |
| **Oh-My-Pi `19.8.15`** (official `omp` Linux x64 binary) | `init --write` preserved `~/.omp/agent/mcp.json`; offline `omp` tool discovery spawned `dsh-bridge.mjs` and discovered all `11` bridge tools; `doctor --clients` reported `config_visible` (`adviceCount: 0`) | Passed |
| **NousResearch Hermes `0.19.0`** (official PyPI wheel + offline Python 3.12) | `init --write` preserved `~/.hermes/config.yaml`; Hermes's official config loader and security validator loaded `dsh-bridge` with `securityIssues: []` (`timeout: 620`), and running its parsed stdio command completed an encrypted UDS `bridge_health → bridge_submit → bridge_wait` round-trip against the test receiver; `doctor --clients` reported `config_visible` (`adviceCount: 0`) (full `hermes` CLI runtime was not installed offline) | Passed |

For **OpenCode `v2.6.7`**, `doctor --clients` reported `config_visible` (`adviceCount: 0`) on `opencode.json` and the generated OpenCode structure matches the one OpenCode `v2.6.7` writes itself; OpenCode did not connect in offline `opencode mcp list` discovery and was counted as a structure check in that version.

#### Isolated Windows host verification with installed clients (release candidate)

Run on the `v0.5.8` release candidate in isolated temporary workspaces and directories against installed Windows CLI binaries over encrypted Windows named pipes. Claude Code and Codex CLI used real models, while the receiver side was a standalone ACP host plus a temporary Codex adapter script rather than DSH Desktop. These runs used pre-created test grants (for Claude Code) or local `peer pair` (for `peer-v1`) and a test receiver instead of DSH Desktop; they do not verify pairing with DSH Desktop.

| Path exercised | Verified behavior | Result |
| --- | --- | --- |
| **Claude Code `2.1.358`** → `dsh-bridge.mjs` → encrypted named pipe → standalone ACP host + temporary **OpenAI Codex CLI `0.180.0`** adapter | Real-model end-to-end round-trip task execution (`37 * 43 = 1591`; archived in the run JSON report) | Passed |
| `peer-v1` (`peer pair → serve → send → revoke`) over encrypted named pipe ↔ temporary **OpenAI Codex CLI `0.180.0`** ACP adapter | Real-model round-trip execution (`29 * 31 = 899`) and immediate rejection after `peer revoke` (`OUT_DISABLED`; recorded in the prior release-candidate run log before a single-experiment `1591` rerun overwrote the JSON file) | Passed |
| `codex mcp list/get` & **OpenCode `v2.6.7`** | Codex CLI read the generated entry with the expected values. The generated OpenCode structure matches the one OpenCode `v2.6.7` writes itself. | Passed (config parity) |

Expected formats and paths follow public documentation and upstream client source. Upstream client releases can change configuration schemas or default locations; vendors have not certified these templates.

## Unverified boundaries and limits

- **Third-party CLI runs did not pair with a full Electron DSH Desktop window.** The 18 single-client Linux runs used pre-created test grants and an offline encrypted UDS test receiver (with `127.0.0.1` scripted loopback model replies for the 7 CLI-driven model turns), and the 5 concurrency/peering runs used the real compiled `DesktopHost` core with an in-memory session driver rather than a full Electron Desktop window. Automatic reconnection of a separately named client after a real DSH Desktop window restart still awaits separate real-window confirmation.
- **Native macOS Desktop and multi-hop peering.** Native macOS hardware Desktop runs and real-machine multi-hop peer chains have not been tested yet.
- **Subscription quota and billing.** Live bridge tasks consume subscription quota. Smart Flash `0.6.13` or later confirms `officialBalanceServesT3: false` to keep bridge jobs and their subagents off official pay-as-you-go balance. Automated and desktop tests use isolated test backends and do not measure upstream model provider availability or latency.
- **Local peering is opt-in and off by default.** Peer grants and receivers remain separate from Desktop pairing.
- **Receipt and deduplication limits.** Repeating the same `requestId` within the same scope returns the original job receipt. If dispatch was interrupted (`uncertain`), inspect the original conversation before clearing review; a local ledger cannot undo or deduplicate side effects already performed by an external tool.

## Source inventory

The [source map](ARCHITECTURE.md#source-module-map) links what users see to the files under `src/`. The nine public scripts are listed in [Contributing](../CONTRIBUTING.md#repository-layout).

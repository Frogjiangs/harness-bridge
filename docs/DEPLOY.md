**English** · [简体中文](DEPLOY.zh-CN.md)

# Deployment, Upgrade, Rollback, and Uninstall Guide

This guide covers installing, upgrading, rolling back, and cleanly removing **Smart Flash** and **Harness Bridge**, plus syncing the T3 connector.

## Two installation paths

Pick the path that matches your setup:

### ① Standalone single-plugin install (recommended for mixed versions like Smart Flash `0.6.13` + Harness Bridge `0.4.102`)

Use this when you want to install or update **Harness Bridge** on its own, including when it runs alongside a different Smart Flash version. It needs no local checkout, no Node, and no network on the command line.

1. Go to the repository's **GitHub Releases** page and download `personal-harness-bridge-0.4.102.tgz` (use the `.tgz` from the release you want).
2. Open DSH, go to **Plugins** in the left sidebar, and install/import the downloaded `.tgz` package there.
3. Extract the `connector/` folder that ships with the same release into a fixed, independent directory — for example `%LOCALAPPDATA%\DSH-Bridge\connector\current` on Windows or `~/.local/share/dsh-bridge/connector/current` on macOS/Linux. Keep this path stable so future upgrades do not require editing T3.
4. Point T3's MCP settings for `dsh-bridge` at `connector/dsh-bridge.mjs` inside that fixed directory (or paste the MCP JSON snippet printed by the connector tools). See [LIVE-BRIDGE.md](LIVE-BRIDGE.md) for the full configuration example.
5. Restart any open T3 session so it loads the new connector and tool list.

**To update later:** install the newer `.tgz` from the DSH plugin page, replace the files in your fixed `connector/` directory with the newer release's `connector/`, and reopen T3 sessions.
**To roll back:** reinstall the previous `.tgz` in DSH and restore the previous `connector/` files into the same directory.
**To uninstall:** follow [Uninstallation](#uninstallation).

### ② Matching-version offline CLI deployment

Use this when Smart Flash and Harness Bridge come from the same release bundle and you want the one-command offline workflow via `deploy-desktop.mjs`, on **Windows, macOS, or Linux**:

```text
preflight → install --apply   (first install or upgrade)
preflight → rollback --apply  (rollback or undo a first install)
```

The rest of this document describes this path in detail.

- **Supported DSH versions:** **DeepSeek Harness Desktop `0.3.0-rc.2` or later (0.3 line) or `0.4.0-rc.1` or later (0.4 line)** on Windows / macOS / Linux. The tool uses DSH's bundled Node 24 and the existing local pnpm offline cache; it does not need project source code, internet access, or a `node` on your system PATH.
- **macOS / Linux note:** `deploy-desktop.mjs` natively supports macOS (`DeepSeek Harness.app` or `DeepSeek Harness.app/Contents`) and Linux (an extracted/installed directory containing `deepseek-harness` or `DeepSeek Harness`). The default `DSH_HOME` is `~/.dsh`, and the recommended fixed connector directory is `~/.local/share/dsh-bridge/connector/current`. For a quick command reference, see [Quick deployment on macOS and Linux](#quick-deployment-on-macos-and-linux).
- **Where to start:**
  - Windows, neither plugin installed before: do [Preparation](#preparation-quit-dsh-and-locate-the-directories) → [First-time installation](#first-time-installation).
  - Windows, an older version already installed: do [Preparation](#preparation-quit-dsh-and-locate-the-directories) → [Upgrading an existing installation](#upgrading-an-existing-installation); if something goes wrong, see [Rolling back to the previous version](#rolling-back-to-the-previous-version).
  - macOS / Linux users: see [Quick deployment on macOS and Linux](#quick-deployment-on-macos-and-linux).
  - Done with the plugins: see [Uninstallation](#uninstallation).

## Preparation: quit DSH and locate the directories

Do these three steps before every install, upgrade, or rollback (run all following commands in the **same PowerShell window**):

### 1. Fully quit DSH

Wait until all sessions are idle and any "pending review" items are handled, then exit from the top-left **App → Quit** menu in DSH. **Clicking the window's × only minimizes to the tray** — if DSH is in the tray, right-click the Windows system tray icon and choose **Quit DeepSeek Harness**, then wait ten seconds or so to confirm the process has fully exited. Do not open DSH during maintenance.

### 2. Find the DSH program directory and `DSH_HOME`

Open PowerShell in the release directory (the folder containing `deploy-desktop.mjs` and the `.tgz` files) and run:

```powershell
$AppDir = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$AppDir = "$AppDir".Trim('"')
$DshHome = Join-Path $env:USERPROFILE '.dsh'
$DshNode = "$AppDir\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Test-Path -LiteralPath $DshNode, "$DshHome\profiles\desktop"
```

Continue only when both lines print `True`:
- First line is `False`: right-click the DeepSeek Harness desktop shortcut → **Properties**, assign the folder containing `DeepSeek Harness.exe` from the **Target** field to `$AppDir = 'that folder'`, and rerun the last two lines above.
- Second line is `False`: assign the directory you actually use to `$DshHome = 'that directory'` (it should contain `profiles\desktop`; do not point directly inside `profiles\desktop`), and rerun the last line.

### 3. Confirm the local pnpm offline cache

Offline install and rollback rely on the pnpm offline store and metadata cache already on this machine; do not switch to an online install. First confirm the Desktop profile's offline store path is valid (if a brand-new DSH has not yet generated `.modules.yaml`, open DSH once to initialize its plugin environment, then quit it fully):

```powershell
$Modules = Get-Content -LiteralPath (Join-Path $DshHome 'profiles\desktop\node_modules\.modules.yaml') -Raw -Encoding utf8 | ConvertFrom-Json
$Modules.storeDir
Test-Path -LiteralPath $Modules.storeDir
```

After the last line prints `True`, copy the local `pnpm-cache` to an independent directory (outside `DSH_HOME`, the backup directory, and the release directory):

```powershell
$PnpmCache = Join-Path $env:LOCALAPPDATA 'pnpm-cache'
if (-not (Test-Path -LiteralPath $PnpmCache)) { $PnpmCache = Join-Path $env:USERPROFILE '.pnpm-cache' }
Test-Path -LiteralPath $PnpmCache
$OfflineData = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\offline-data'   # can be any independent directory on any drive
New-Item -ItemType Directory -Path (Join-Path $OfflineData 'pnpm-cache') -Force | Out-Null
Copy-Item -Path (Join-Path $PnpmCache '*') -Destination (Join-Path $OfflineData 'pnpm-cache') -Recurse -Force
```

If the third line prints `False`, run `Get-ChildItem -LiteralPath $env:LOCALAPPDATA, $env:USERPROFILE -Directory -Filter '*pnpm-cache'` to find the actual cache directory, assign it to `$PnpmCache`, and copy again. Upgrades and rollbacks can share this same `$OfflineData`.

## First-time installation

Applies when neither plugin is declared, enabled, or installed in the Desktop profile. Keep the release directory in a fixed location on this machine, and do not delete or move the two `.tgz` files or the `connector\` folder inside it.

### Fixed connector directory and custom directory notes

- **Recommended default path:** `%LOCALAPPDATA%\DSH-Bridge\connector\current` on Windows (in PowerShell: `Join-Path $env:LOCALAPPDATA 'DSH-Bridge\connector\current'`); `~/.local/share/dsh-bridge/connector/current` on macOS / Linux.
- **Why passing `--connector-dir` is recommended:** on a successful install, upgrade, or rollback, the tool automatically and atomically replaces the 4 same-version connector files inside it (`dsh-bridge.mjs`, `doctor.mjs`, `owner-device.mjs`, `desktop-session.mjs`), writes `<DSH_HOME>/state/harness-bridge/connector-dir.json`, and prints a ready-to-paste T3 MCP configuration, so future version changes never require editing the T3 path.
- **`--backup-dir` is created automatically:** as long as the backup directory passes the independent-location and non-symlink checks, it will be created automatically at `--apply` time even if it does not exist yet — you no longer need to create an empty directory first.
- **How to configure a custom connector directory:** you can set `$ConnectorDir` to any local drive directory independent of `DSH_HOME`, the release directory, and the backup directory (for example `C:\Tools\dsh-bridge-connector`; its parent directory must exist). If the panel does not auto-detect your custom directory when you choose "Remember this computer", simply enter the `dsh-bridge.mjs` path in your custom directory directly in the T3 MCP settings, or set the `DSH_BRIDGE_CONNECTOR_DIR` environment variable to that directory before launching DSH.

### Run preflight and install

1. Set paths and arguments:

```powershell
$Target = (Get-Location).Path
$Backup = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\backup'                # must be independent of DSH_HOME and the release directory
$ConnectorDir = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\connector\current' # recommended default; may be a custom independent directory
$Deploy = Join-Path $Target 'deploy-desktop.mjs'
New-Item -ItemType Directory -Path $Backup -Force | Out-Null
$DeployArgs = @('--app-dir', $AppDir, '--dsh-home', $DshHome,
    '--backup-dir', $Backup, '--connector-dir', $ConnectorDir,
    '--offline-local-data', $OfflineData)
```

2. Run a read-only preflight first, then install:

```powershell
& $DshNode $Deploy preflight @DeployArgs
```

Once you see `preflight-ok`, confirm both plugins in `current` are `null` and `version` is the target version, then run:

```powershell
& $DshNode $Deploy install @DeployArgs --apply
```

3. Note the `backup` path printed in the terminal. Once you see `installed` and both plugins are at the target version:
   - Paste the T3 MCP JSON configuration printed by the tool into T3's MCP settings (full configuration examples in [LIVE-BRIDGE.md](LIVE-BRIDGE.md)).
   - Open DSH, confirm in **Plugins** on the left that Smart Flash and Harness Bridge have loaded, and configure at least one subscription account in Smart Flash.

### Undoing a first-time installation in one step

Keep DSH fully quit, run the read-only preflight, then apply the rollback (if the backup directory contains more than one backup, add `--upgrade-backup '<backup path printed by the original install>'`):

```powershell
& $DshNode $Deploy rollback @DeployArgs
# After confirming preflight-ok and version is null, run:
& $DshNode $Deploy rollback @DeployArgs --apply
```

The rollback removes both plugins and restores the pre-install package manifest (other plugins are unaffected). If you already configured `dsh-bridge` in T3, delete that entry and clean up `$ConnectorDir` as well.

## Upgrading an existing installation

### 1. Check before upgrading, and keep a way back

- **Check the billing switch and in-flight tasks first:** confirm Smart Flash's **Official Balance** switch is in the expected state (off by default; upgrades, rollbacks, and power loss never turn it on automatically; with Smart Flash 0.6.13 and later, T3 tasks use subscription only and never the official balance). Wait for all in-flight tasks to finish, handle any "pending review" items, and save answers you need.
- **Keep both old and new release directories:** do not delete or move either version's release directory (each containing its own two `.tgz` files and `connector\`). Note the existing `dsh-bridge` configuration in T3 and an **already completed original task ID from the main session**.
- **Back up local state (optional but recommended):** copy `DSH_HOME\state\harness-bridge` (tasks and authorizations) and `DSH_HOME\state\smart-flash-subscriptions` (line configuration) as a local private backup. **Never share a backup containing authorization files.**

### 2. Set up arguments and run the upgrade

Set `$PreviousVersion` to the actual currently installed version, and point `$Recovery` at the matching old release directory:

```powershell
$Target = (Get-Location).Path
$Manifest = Get-Content -LiteralPath .\release-manifest.json -Raw -Encoding utf8 | ConvertFrom-Json
$PreviousVersion = '<the currently installed previous version>'
$Recovery = Join-Path (Split-Path -Parent $Target) "desktop-$PreviousVersion"
$Manifest.version, $PreviousVersion, $Recovery
$Backup = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\backup'
$ConnectorDir = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\connector\current'
$Deploy = Join-Path $Target 'deploy-desktop.mjs'
New-Item -ItemType Directory -Path $Backup -Force | Out-Null
$DeployArgs = @('--app-dir', $AppDir, '--dsh-home', $DshHome,
    '--previous-version', $PreviousVersion, '--recovery-dir', $Recovery,
    '--backup-dir', $Backup, '--connector-dir', $ConnectorDir,
    '--offline-local-data', $OfflineData)
```

Run the read-only preflight first:

```powershell
& $DshNode $Deploy preflight @DeployArgs
```

Once you see `preflight-ok` and have verified `current` and `version` are correct, run:

```powershell
& $DshNode $Deploy install @DeployArgs --apply
```

Note the printed `backup` (the pre-upgrade baseline backup). Once you see `installed` and both plugins are at the target version, you can continue. If an error occurs midway: on `CLI_FAILED`, complete the offline cache and simply rerun the same install command; for any other error, keep DSH quit and go to [Rolling back to the previous version](#rolling-back-to-the-previous-version) — do not reinstall over the baseline.

### 3. Sync T3, reopen, and verify against the original task ID

1. **If you used `--connector-dir`:** the tool has already atomically replaced the 4 connector files in `$ConnectorDir`; no need to change the T3 path. **Already-open T3 sessions must be reopened** to load the new connector and tool list (if "Remember this computer" is enabled, keep the existing trailing `"--remembered"` and `"--workspace"` arguments in `args`).
   - If you did not use `--connector-dir`, manually change the first argument of `dsh-bridge` in T3's MCP settings to the new version's `connector\dsh-bridge.mjs` (and back to the old one on rollback); leave all other arguments and `DSH_HOME` unchanged.
2. Open the same DSH desktop, confirm both plugins' versions and loaded state under **Plugins** on the left, open the original session, and confirm authorizations and subscription configuration are intact.
3. Reopen a new T3 session and use `doctor.mjs` to verify the original task ID read-only (`--remembered` only for remembered sessions):

```powershell
$ActiveConnector = $ConnectorDir   # if not using --connector-dir, use Join-Path $Target 'connector' (on rollback, use the connector under $Recovery)
$OriginalTask = '<the original task ID you noted earlier>'
$env:DSH_HOME = $DshHome
& $DshNode (Join-Path $ActiveConnector 'doctor.mjs') --remembered --status $OriginalTask
```

> `doctor.mjs` only reads — it sends nothing and consumes no quota. `desktop-session.mjs --send-once` in the same directory **really sends a test task to the model and consumes quota**; do not use it for routine verification.

4. In T3, confirm `bridge_connection({})` and `bridge_health({})` report the real subscription mode, and use `bridge_status({id, trace:true})` to verify the original task ID. If it is not found, reconcile in the original DSH session first — do not resend.

## Rolling back to the previous version

### Before you roll back

- **Turn off Official Balance and quit normally first:** if Smart Flash's **Official Balance** is currently on, explicitly turn it off in the UI and confirm it is saved before rolling back (with 0.6.13 and later, T3 tasks do not use the official balance anyway; if the rollback target is an older Smart Flash or bridge version, be sure to turn it off first). Stop active tasks in DSH and quit it fully — **never force-kill the process**.
- **Handle in-flight tasks and pending review first:** before rolling back, wait for parallel tasks to finish, handle any "pending review" items, and save answers you need. If you roll back to an older version that does not support some new feature, task data is preserved as-is and nothing is resent, but the older version may temporarily not see some new records (for example `UNKNOWN_JOB`); upgrading again restores them. **Never resend old tasks.**
- **DSH host version compatibility:** the rollback target must support the currently running DSH Desktop version (for example, once DSH has upgraded from 0.3 to 0.4 you cannot go back to DSH 0.3, and you cannot roll plugins back to an older package that does not support the current DSH version).
- **State directories are preserved:** `deploy-desktop.mjs rollback` only restores plugin versions, the T3 connector, and the package manifest of other plugins recorded in the pre-upgrade backup. It does not delete session records, `state/harness-bridge`, or `state/smart-flash-subscriptions`.

### Run the rollback

Keep DSH fully quit, and use the **new release directory's** `deploy-desktop.mjs` to run the read-only preflight first, then apply the rollback:

```powershell
$RollbackArgs = $DeployArgs
# If the install reported an error, or the backup directory contains multiple backups, uncomment the line below and fill in the backup path printed by the original install:
# $RollbackArgs += @('--upgrade-backup', (Join-Path $Backup 'dsh-desktop-upgrade-<number>'))
& $DshNode $Deploy rollback @RollbackArgs
```

Once you see `preflight-ok`, confirm `version` is the previous version you want to return to and `upgradeBackup` is the backup from before this round's install, then run:

```powershell
& $DshNode $Deploy rollback @RollbackArgs --apply
```

Seeing `rolled-back` means it is done. Reopen DSH and T3 sessions and verify against the original task ID as described in "Upgrading an existing installation → Step 3".

### Common errors and what to do

| Error | Cause and fix |
|---|---|
| `DESKTOP_RUNNING` | DSH is still running (possibly minimized to the tray). Fully quit via **App → Quit** or the tray menu, wait ten seconds or so, and rerun |
| `PROFILE_LOCK` | DSH just exited or a native plugin operation has not finished. Wait a few seconds, confirm all processes have stopped, and try again; if a lock file remains after a previous crash, open DSH once and quit it normally |
| `BASELINE` | The actually installed version does not match `--previous-version`. Fix `$PreviousVersion` and `$Recovery` according to the actual version reported in the error, then preflight again |
| `DSH_HOME` | `profiles\desktop` was not found under the directory. Check `$DshHome` (do not point inside `profiles\desktop`) |
| `HOST_VERSION` / `PACKAGE_INVALID` | DSH version is outside the supported range, or the target package is incompatible with the current DSH version |
| `PLUGIN_CONFLICT` | Dependencies, bundles, or installed-plugin records in the profile are inconsistent. Restore a consistent state or check the current version first |
| `CONNECTOR_LOCATION` / `BACKUP_LOCATION` | The fixed connector directory or backup directory falls inside `DSH_HOME`, the app directory, or a package directory, or the backup directory points to a symlink. Switch to a fully independent real directory and rerun |
| `PLATFORM` | The current OS is outside the supported Windows / macOS / Linux range |
| `CONNECTOR_BUSY` | Files in the fixed connector directory are in use by an open T3 session. Close the relevant T3 sessions and rerun the same command |
| Install reports `CLI_FAILED` | Usually a missing offline store or `pnpm-cache` (e.g. `ERR_PNPM_NO_OFFLINE_META`). Complete the offline cache and rerun the same command — no need to manually delete backups |
| Rollback reports `CLI_FAILED` (says state was recorded) | Keep DSH quit, complete the cache or confirm the old packages are complete in `$Recovery`; rerun read-only `rollback` with the same `--upgrade-backup` (until you see `resumeRollback: true`), then run `rollback --apply` |
| `UPGRADE_BACKUP_AMBIGUOUS` / `UPGRADE_BACKUP_REQUIRED` | Multiple or no unique baseline backups exist in the backup directory. Use `--upgrade-backup` to explicitly point at the backup path from the original install report, then preflight again |
| `ROLLBACK_CONFLICT` / `PRESERVATION` | Extra changes were made to the profile after a failure. Stop, keep the original error text and backup, and do not manually delete failure receipts to bypass the check |
| Leftover `.dsh-desktop-staging-*` in the backup directory | Temporary half-finished files from an interruption; the tool ignores them automatically. Once you confirm no deploy command is running, you may delete them |

## Quick deployment on macOS and Linux

On macOS (`darwin`) and Linux (`linux`), fully quit DSH Desktop first (on macOS press `Cmd+Q` or use **App → Quit**; on Linux use **App → Quit** or the tray menu and confirm no process remains), then open a terminal in the release directory and run the commands below.

### Default paths at a glance

| Item | macOS | Linux |
|---|---|---|
| `--app-dir` | `/Applications/DeepSeek Harness.app` (also accepts `DeepSeek Harness.app/Contents`) | `<DSH extracted or installed directory>` (containing `deepseek-harness` or `DeepSeek Harness`) |
| DSH bundled Node 24 | `"$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"` | `"$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"` |
| `--dsh-home` | `~/.dsh` | `~/.dsh` |
| Recommended default `--connector-dir` | `~/.local/share/dsh-bridge/connector/current` | `~/.local/share/dsh-bridge/connector/current` |
| Recommended `--backup-dir` (auto-created on `--apply`) | `~/.local/share/dsh-bridge/backup` | `~/.local/share/dsh-bridge/backup` |

### Quick commands for first install / upgrade / rollback (bash / zsh)

```bash
# macOS example (on Linux, set APP_DIR to the extracted directory and DSH_NODE to "$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node")
APP_DIR="/Applications/DeepSeek Harness.app"
DSH_NODE="$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
DSH_HOME="$HOME/.dsh"
BACKUP_DIR="$HOME/.local/share/dsh-bridge/backup"
CONNECTOR_DIR="$HOME/.local/share/dsh-bridge/connector/current"

# 1. First install: read-only preflight first, then --apply (BACKUP_DIR is created automatically if missing)
"$DSH_NODE" ./deploy-desktop.mjs preflight \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"

"$DSH_NODE" ./deploy-desktop.mjs install --apply \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"

# 2. To upgrade an existing version, add --previous-version <old version> --recovery-dir <old release directory>
#    To point at a specific offline pnpm-cache directory, also pass --offline-local-data <independent directory containing pnpm-cache>
# 3. Roll back to the previous version (or undo a first install): run the read-only rollback preflight first, then add --apply
"$DSH_NODE" ./deploy-desktop.mjs rollback \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"
```

After installation, paste the T3 MCP configuration printed in the terminal into T3 settings (details in [Live Bridge guide (LIVE-BRIDGE.md)](LIVE-BRIDGE.md)), then reopen DSH and your T3 sessions.

## Uninstallation

Simply uninstalling the plugins does **not** delete historical tasks, subscription access settings, or the "remember this computer" authorization (which lets T3 reconnect without pairing after a reinstall), and it does not delete parallel "T3 · …" work sessions. To remove everything completely, do the following in order:

1. Wait for sessions to be idle, click **Revoke remembered computer** at the bottom of the bridge panel under **Manage connection**, then fully quit DSH.
2. After confirming DSH has fully exited, use DSH's bundled Node 24 to clear the local authorization (`$DshNode`, `$DshHome`, and `$ConnectorDir` as in [Preparation](#preparation-quit-dsh-and-locate-the-directories)):

```powershell
$env:DSH_HOME = $DshHome
& $DshNode (Join-Path $ConnectorDir 'owner-device.mjs') forget
```

Seeing `{"remembered":false}` means it is cleared (if you did not use a fixed connector directory, change the path above to `.\connector\owner-device.mjs` in the release directory).
3. Delete `dsh-bridge` from T3's project MCP settings. If you used a fixed connector directory (default `%LOCALAPPDATA%\DSH-Bridge\connector\current`), delete that directory as well.
4. Open DSH, switch any session still using **"Flash 1214 · Smart Subscription"** (including parallel "T3 · …" work sessions) back to a native model, and archive or delete any work sessions you no longer need. Then, under **Plugins** on the left in DSH, disable and uninstall Harness Bridge and Smart Flash.
5. If you also want to remove old task records and access settings: fully quit DSH again, and either move away for backup or delete these two directories (once deleted, old tasks can no longer be looked up by their original IDs):
   - `DSH_HOME\state\harness-bridge`
   - `DSH_HOME\state\smart-flash-subscriptions` (includes the `logs/` local run logs; safe to delete entirely)

Related docs: [Live Bridge guide (LIVE-BRIDGE.md)](LIVE-BRIDGE.md) · [Project home (README.md)](../README.md)

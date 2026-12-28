# Install, upgrade or remove Harness Bridge

**English** · [简体中文](DEPLOY.zh-CN.md) · [Overview](../README.md) · [Operator guide](LIVE-BRIDGE.md) · [Client guide](MULTI-HARNESS-GUIDE.md)

| What you have | Where to start |
| --- | --- |
| A plugin archive, `personal-harness-bridge-<version>.tgz` | [Install the Desktop plugin](#install-the-desktop-plugin) |
| A complete offline bundle with two plugin archives, a connector folder and a deployment script | [Offline maintenance](#offline-maintenance) |
| Only the source code | [Preview from source](#preview-from-source) |

This guide covers **0.6.6**. [Packages](https://github.com/Frogjiangs/harness-bridge/releases) from before 0.6.4 install differently, so check the version you have.

## Install the Desktop plugin

The [manifest](../package.json) declares DSH `^0.3.0-rc.2 || ^0.4.0-rc.1`. The two reference versions are `0.3.0-rc.2` and `0.4.0-rc.1`. DSH 0.4 migrates workspace records, and rolling back Bridge cannot undo that. Bridge has not been run on a real Mac.

1. **Prepare DSH.** Install [DeepSeek Harness Desktop](https://www.deepseek.com/en/harness/). Enable [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) **0.6.13 or later** and add a paid subscription account it supports, such as OpenCode Go or Ollama Cloud ([full list](https://github.com/Frogjiangs/dsh-smart-flash#readme)). With an older version Bridge sends no tasks and the panel asks you to update. Version 0.6.14 and later also reports free slots and route limits.
2. **Get the plugin archive.** Put `personal-harness-bridge-<version>.tgz` in a folder you will keep, and compare its checksum if one is supplied. If you are upgrading, first read [Before switching versions](#before-switching-versions).
3. **Install it.** In DSH choose **Plugins → Add plugin → Install third-party plugin**, select the `.tgz` and enable Harness Bridge.
4. **Connect a tool.** Open a project conversation and follow the [quick start](../README.md#install), or see [Add a tool from the DSH panel](PROFILE-REMEMBER-GUIDE.md#add-a-tool-from-the-dsh-panel).

**You do not install the connector yourself.** The connector is the small program your tool starts to reach DSH. The plugin carries it and, on first start, puts four scripts in `DSH_HOME/connector/current`. `DSH_HOME` is the DSH data folder, `~/.dsh` by default.

```text
~/.dsh/connector/current/
  dsh-bridge.mjs
  doctor.mjs
  owner-device.mjs
  peer-bridge.mjs
```

- If you already have a connector of the same or a newer version, the plugin uses that one instead. It checks, in this order, the folder recorded by the offline installer, the one you name in `DSH_BRIDGE_CONNECTOR_DIR`, `DSH_HOME/connector`, a `connector` folder beside the installed `.tgz` and, on Windows, `%LOCALAPPDATA%\DSH-Bridge\connector\current`. Set `DSH_BRIDGE_CONNECTOR_DIR` to an absolute path before starting DSH.
- An older connector in another folder stays where it is, so tools already set up with it keep working. The panel marks them **Outdated** and offers **Update config**.
- If the panel says the connector is missing, check that `DSH_HOME/connector/current` can be written to and restart DSH. The plugin leaves that folder alone if it finds files there that it did not create.

## Find Node and the connector

Commands copied from the panel already contain both full paths, so you can skip this section unless you type commands yourself. DSH ships its own Node 24. If `node` is missing or older in your terminal, use the full path from this table instead. In PowerShell, put `&` before a quoted program path.

| Platform | Node path relative to the DSH application directory |
| --- | --- |
| Windows | `resources/runtime/primary-runtime/dependencies/node/bin/node.exe` |
| macOS, starting at the `.app` | `Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node` |
| Linux, starting at the application folder | `resources/runtime/primary-runtime/dependencies/node/bin/node` |

Open the connector folder and try a command. It is the folder of `dsh-bridge.mjs` in the commands from the panel, usually `~/.dsh/connector/current`.

If DSH uses a custom data folder, the connector is in `connector/current` inside that one. Set `DSH_HOME` to the data folder first, which is the one that contains `profiles/desktop`. Then replace the first line with `cd "$DSH_HOME/connector/current"`, or `cd "$env:DSH_HOME\connector\current"` in PowerShell.

```sh
cd ~/.dsh/connector/current
node dsh-bridge.mjs --version
node dsh-bridge.mjs init --detect
```

`init --detect` lists the tools it finds on this computer. Tools that are set up show where their settings are. The others come with a command to copy. It changes nothing. Commands follow your system language. Add `--lang en` or `--lang zh` to choose one, or set `HB_LANG`. What your tool’s AI reads follows it too. If a Mac or Linux tool shows the wrong language, set `HB_LANG` in its Bridge entry.

To check settings files, run this from your project root. That way it includes project settings.

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients
```

This lists all 55 entries. Add `--client cursor` to check one tool. The read-only check looks for settings files for 49 and points to manual settings for six, including T3. For setup by hand, see the [client guide](MULTI-HARNESS-GUIDE.md#choose-your-client) and [manual pairing](LIVE-BRIDGE.md#manual-pairing).

## Preview from source

Use this to read the generated settings before you install anything. You need Node.js `^24.22.3 || >=26.13.1` and `pnpm@11.21.0`. All packages, including `@deepseek-ai/*`, are on the public npm registry. If `pnpm` is not installed, replace `pnpm install` below with `npx pnpm@11.21.0 install`. On Node 24 you can instead run `corepack enable` once. From the repository root:

```sh
pnpm install
node scripts/build-connector.mjs
cd dist/subscription
node dsh-bridge.mjs --version
node dsh-bridge.mjs init --client hermes
```

The build writes four scripts to `dist/subscription/`. They report version `0.0.0-dev`, which is expected for a source build. `init` only prints settings here. You need no DSH session or subscription. The Hermes entry leaves out `DSH_HOME` unless you set a custom one.

**`pnpm run build` makes a simulation plugin. Keep it out of the DSH you use every day.** It never runs real tasks and identifies itself as `0.1.0-sim.2`. The private package manifest carries the source version, 0.6.6. For Desktop, use a released plugin archive.

## Before switching versions

- Save results and job IDs. Finish active work and review any uncertain outcomes in their original DSH conversations.
- Save the client configuration and any `.bak` privately. If a client uses a connector in a folder you plan to delete, first run its original command with `--remove` in place of `--write` and every other option unchanged, then add the entry again after installing. The panel can also do this with **Update config**.
- Keep the previous plugin archive. For offline upgrades, keep the complete old bundle and the installation report.
- Quit clients and use **App → Quit** in DSH. Closing a window can leave it in the tray. On macOS and Linux, quit every host using the same ledger before switching versions. Leave lock files in place.
- For a direct upgrade or rollback, install the other plugin archive as above and restart DSH. Check that it supports your current DSH. Then restart your tools and look up old jobs by ID.
- **Upgrading from a version before 0.6.4?** Smart Flash must be 0.6.13 or later. The connector now has four files. If `desktop-session.mjs` is left in the folder, you can delete it. See [upgrade notes](../CHANGELOG.md#before-you-upgrade).

## Offline maintenance

Use this path only with a **complete offline bundle**. Run its `deploy-desktop.mjs` beside the two matching plugin archives and `connector/`. A standalone Bridge download plus a separately versioned Smart Flash package cannot substitute for this bundle. The repository’s [source script](../scripts/deploy-desktop.mjs) also needs `--version <TARGET_VERSION>` and, for installation preflight and install, `--package-dir <BUNDLE_DIR>`.

Keep DSH closed throughout. The Desktop profile must already exist, with its offline pnpm store and metadata cache. To select a separate cache, add `--offline-local-data <DIR>` pointing to the parent of `pnpm-cache`. Use separate local folders for backups and the connector, outside the bundle and DSH home. `--apply` creates the backup folder if it is missing. We suggest `%LOCALAPPDATA%\DSH-Bridge\connector\current` on Windows and `~/.local/share/dsh-bridge/connector/current` on macOS and Linux for the connector. Each install or rollback replaces the four scripts there, so client settings keep working. Replace all placeholders with absolute paths or the indicated version number.

### Windows PowerShell

From the new bundle directory, prepare the arguments. Use the actual DSH home if customized. Both checks should return `True`.

```powershell
$AppDir = '<DSH_APP_DIR>'
$DshHome = Join-Path $HOME '.dsh'
$DshNode = Join-Path $AppDir 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
$Common = @('--app-dir', $AppDir, '--dsh-home', $DshHome,
  '--backup-dir', '<BACKUP_DIR>', '--connector-dir', '<CONNECTOR_DIR>', '--lang', 'en')
Test-Path -LiteralPath $DshNode, (Join-Path $DshHome 'profiles/desktop')
```

**Upgrade only.** Add the installed Bridge version and its original bundle directory. Omit this line for a first install and its rollback.

```powershell
$Common += @('--previous-version', '<OLD_BRIDGE_VERSION>', '--recovery-dir', '<OLD_BUNDLE_DIR>')
```

### macOS or Linux with Bash

Set `APP_DIR` to the `.app` on macOS or the extracted directory containing the executable and `resources/` on Linux. For an AppImage, use a stable extracted directory.

```bash
APP_DIR="<DSH_APP_DIR>"
DSH_HOME="$HOME/.dsh"
DSH_NODE="$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
if [[ "$APP_DIR" == *.app ]]; then
  DSH_NODE="$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
fi
common=(--app-dir "$APP_DIR" --dsh-home "$DSH_HOME"
  --backup-dir "<BACKUP_DIR>" --connector-dir "<CONNECTOR_DIR>" --lang en)
```

**Upgrade only.** Add the installed Bridge version and its original bundle directory.

```bash
common+=(--previous-version "<OLD_BRIDGE_VERSION>" --recovery-dir "<OLD_BUNDLE_DIR>")
```

### Preview and apply

Use the command for your shell in each step. A first install requires both plugins to be absent. If only Smart Flash is installed, use the [direct installation](#install-the-desktop-plugin).

**1. Preview without writing.**

```powershell
& $DshNode ./deploy-desktop.mjs preflight @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs preflight "${common[@]}"
```

Check `status: preflight-ok`, `current` and `version`. If `updateScope.mode` is `bridge-only`, confirm `preservedFlash` matches the independent Smart Flash you intend to keep. Always use the installed **Bridge** version for `--previous-version`.

**2. Install only after checking that report.**

```powershell
& $DshNode ./deploy-desktop.mjs install --apply @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs install --apply "${common[@]}"
```

Save the `installed` report and its `backup` path. Check the connector version, reload DSH and the client, and look up any earlier jobs by their original IDs.

### Roll back the offline installation

Quit all affected processes again. Use the **new bundle’s** script with the same arguments and original backup directory. If multiple backups exist, append `--upgrade-backup <ORIGINAL_BACKUP_PATH>` to both rollback commands for your shell.

```powershell
& $DshNode ./deploy-desktop.mjs rollback @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs rollback "${common[@]}"
```

Check `preflight-ok`, `upgradeBackup` and the target `version`. A `null` target undoes a first install and removes both plugins. To apply that plan, add `--apply` to the same `rollback` command. Wait for `rolled-back`. Rollback restores managed package state and the configured connector for an upgrade. It does not restore conversations, task databases or device grants.

If you see `RECEIPT_UNVERIFIED`, `PACKAGE_MISMATCH` or a missing offline package, keep DSH closed. Recover the original archive, receipt or cache and repeat the preview with the same backup. A fresh install would create a different baseline.

## Remove Bridge

1. In **Bridge → Manage connection**, choose **Disable bridge**. If other tools have saved access, the button reads **Disable and revoke all access** or **Disable and revoke other tools**, and the confirmation lists them. This closes the conversation to Bridge and revokes every separately approved tool on this computer, including tools for other conversations, and T3 if it is using its saved access here. Check in DSH that running tasks stopped. Then run `node owner-device.mjs status --all-profiles` and remove any name still listed with `node owner-device.mjs forget --profile <name>`. Run `node owner-device.mjs forget` for T3. [Check saved permissions](PROFILE-REMEMBER-GUIDE.md#before-you-uninstall) and revoke [peer directions](MULTI-HARNESS-GUIDE.md#optional-local-peering) separately.
2. Remove each client entry while the connector is still there. For an entry added in the panel or with `--write`, run the original command with `--remove` in place of `--write`. Keep every other option, such as `--config`, `--remembered`, `--profile` and `--project`. Use the Node that the entry’s `command` shows. For entries written in the panel, that is [DSH’s own Node](#find-node-and-the-connector). For an entry you edited, follow the removal instructions from `init --client <ID>`. Restart the client and stop any peer receivers.
3. Disable and uninstall Harness Bridge in DSH. Keep Smart Flash if you still use it. Once no client uses the connector, you can delete its folder.
4. Uninstalling leaves conversations and local history in place. Keep `DSH_HOME/state/harness-bridge` private. Removing it loses historical job lookups.

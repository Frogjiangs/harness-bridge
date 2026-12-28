# Connect a coding tool to DSH

**English** · [简体中文](MULTI-HARNESS-GUIDE.zh-CN.md) · [Overview](../README.md) · [Installation](DEPLOY.md) · [Pairing and tasks](LIVE-BRIDGE.md)

For most tools the shortest way is **Write config** in the DSH panel. The [quick start](../README.md#install) covers it in three steps. This page is for the other cases: tools the panel cannot write, settings files in unusual places, and setup from a terminal. It covers Harness Bridge 0.6.4.

| Your tool | How to add Bridge |
| --- | --- |
| One of 37 tools, including Codex CLI, Cursor, Hermes, Gemini CLI and OpenCode | Click **Write config** in the panel. [What it does and when it refuses](PROFILE-REMEMBER-GUIDE.md#write-the-settings-from-the-panel) |
| `claude-code`, `t3`, `windsurf`, `trae`, `roo-code`, `vscode-copilot` | Run the command from the panel, then add the printed settings or [let it edit a file you name](#edit-one-file) |
| 12 others, including Pi, Goose and Zed | Run the command from the panel and [add the settings by hand](#edit-one-file) |

[Local peering](#optional-local-peering) is separate and experimental. It connects two independent local processes and stays off by default.

## Preview a configuration

1. Open **Bridge** and unfold **T3 Code, or pair with a six-digit code → Connect another coding tool (55)**. Tools found on this computer are listed first. A mark shows whether Bridge is already in their settings: **Set up**, **Outdated** (it points to an old connector) or **Needs a check** (the entry may be turned off, incomplete or point elsewhere, or the file could not be read). You can also search by name, ID or alias, for example `hermes`, `pi` or `omp`, or use **Choose from all 55**.
2. Select the tool and check the suggested location and format. Where there is no **Write config** button, copy the command and run it in a terminal (PowerShell on Windows). It already contains the full paths to Node and the connector.
3. To type commands yourself, go to the [connector folder and use DSH’s Node 24](DEPLOY.md#find-node-and-the-connector). `node dsh-bridge.mjs init --detect` lists the tools found on this computer. Those not set up yet come with a command to copy. With no `--config`, `init` prints a template and removal instructions. It does not edit settings, open conversations, pair or send work. Review any add command printed in the output before running it separately.

A tool connected from this card needs a [six-digit code](LIVE-BRIDGE.md#manual-pairing) each time. To skip the code, use the [form at the top of the panel](PROFILE-REMEMBER-GUIDE.md#add-a-tool-from-the-dsh-panel) instead.

The panel as it first opens, at 1280 px ([light](assets/dsh040-0604-first-look-en.png) · [dark](assets/dsh040-0604-first-look-en-dark.png)) and 360 px ([light](assets/dsh040-0604-narrow-en.png) · [dark](assets/dsh040-0604-narrow-en-dark.png)) · Pi at 360 px, with a command to copy ([light](assets/dsh040-0604-narrow-command-en.png) · [dark](assets/dsh040-0604-narrow-command-en-dark.png))

## Choose your client

Run the `node` examples from the connector folder unless a different location is specified. Keep existing servers when merging. Use the generated paths for Node and `dsh-bridge.mjs`. To override them, pass `--node` and `--entry` with absolute paths. `--platform win32` or `--platform posix` changes quoting and suggested locations without converting paths. The examples use `--lang en`. Without it, output follows your system language.

### Hermes

```sh
node dsh-bridge.mjs init --client hermes --lang en
```

1. Find the active `config.yaml`. **`HERMES_HOME` takes precedence** when set. Use the file in that directory even if the panel suggests a default. Otherwise use `%LOCALAPPDATA%\hermes\config.yaml` on native Windows or `~/.hermes/config.yaml` on macOS and Linux.
2. To preview the change against that file, choose the command for your shell. Run it in the same environment as Hermes.

**PowerShell on native Windows**

```powershell
$HermesDir = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$Config = Join-Path $HermesDir 'config.yaml'
node dsh-bridge.mjs init --client hermes --config "$Config" --dry-run --lang en
```

**Bash on macOS or Linux**

```bash
config="${HERMES_HOME:-$HOME/.hermes}/config.yaml"
node dsh-bridge.mjs init --client hermes --config "$config" --dry-run --lang en
```

3. If the path and entry look right, replace `--dry-run` with `--write` on the last line. Alternatively, merge `dsh-bridge` under the existing YAML `mcp_servers:` key by hand. Keep just one such key. Put `timeout: 620` on the server alongside `command` and `args` so a 600-second `bridge_wait` can return.
4. Reload Hermes, run `node doctor.mjs --clients --client hermes --lang en` and [confirm the connection](#confirm-the-connection). Keep the same `HERMES_HOME` for the diagnostic.

### Pi

```sh
node dsh-bridge.mjs init --client pi --lang en
```

Pi has two setup paths. Choose one and merge `mcpServers.dsh-bridge` **manually** into one file. Pi has no `--config` action.

- **Built-in MCP.** Remove the `lifecycle` field from the generated entry, keeping valid JSON. Use `~/.pi/agent/mcp.json` for your user or `.pi/mcp.json` at the project root.
- **pi-mcp-adapter.** If you need the adapter, run `pi install npm:pi-mcp-adapter` in a terminal. Restart Pi, run `/mcp-adapter setup` in Pi and choose a file such as `~/.config/mcp/mcp.json` or the project’s `.mcp.json`. Keep `"lifecycle": "keep-alive"`. This prevents the adapter’s default 10-minute lazy idle shutdown. Pairing still expires on its own schedule.

Restart Pi and [check the chosen file](#check-client-settings) with `--client pi`. To undo setup, delete only the `dsh-bridge` member of `mcpServers` in that file and reload Pi.

### Oh-My-Pi

```sh
node dsh-bridge.mjs init --client oh-my-pi --lang en
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --dry-run --lang en
```

1. Choose the user file shown above or replace it with the absolute path to `.omp/mcp.json` in your project. The parent directory must exist. The alias `omp` selects this same template.
2. Keep `"type": "stdio"` in `mcpServers.dsh-bridge`. After previewing, change `--dry-run` to `--write` or merge the JSON by hand. Leave out the Pi adapter’s `lifecycle` field.
3. Reload Oh-My-Pi and [check the file](#check-client-settings) with `--client oh-my-pi`.

### Codex CLI

```sh
node dsh-bridge.mjs init --client codex --lang en
node dsh-bridge.mjs init --client codex --config "$HOME/.codex/config.toml" --dry-run --lang en
```

1. If `CODEX_HOME` is set, replace the path on the second line with the absolute path to `config.toml` inside that directory. Otherwise the example uses the default.
2. Review both `[mcp_servers.dsh-bridge]` and `[mcp_servers.dsh-bridge.env]`. Keep `startup_timeout_sec = 15`, `tool_timeout_sec = 620` and the generated `DSH_HOME`. Replace `--dry-run` with `--write` to add the tables or merge them by hand once.
3. Restart Codex CLI and run `node doctor.mjs --clients --client codex --lang en`. For manual removal, delete both Bridge tables and any `[mcp_servers.dsh-bridge.tools.*]` approvals, then reload.

### Continue

```sh
node dsh-bridge.mjs init --client continue --lang en
```

The IDE extension and the command-line tool `cn` read different files, so the output has two blocks. Use the one for the tool you run. If the IDE extension finds Bridge in both places, it may load it twice.

- **IDE extension.** Use the JSON block in `.continue/mcpServers/dsh-bridge.json` in your project, or in the same folder under your user directory. Only this file supports `--config` with `--write` and `--remove`.
- **`cn`, when `~/.continue/config.yaml` exists.** Keep your `models` and add the list item that starts with `- name:` under `mcpServers`. Copy the `mcpServers:` line too if the file has none. If `CONTINUE_GLOBAL_DIR` is set, use `config.yaml` in that folder.
- **`cn`, when there is no `config.yaml`.** Save the whole YAML block as `dsh-bridge.yaml` and start `cn` with it. Do not create a `config.yaml` that contains only `mcpServers`, because `cn` would then lose its default models.

```sh
cn --mcp ./dsh-bridge.yaml
```

`cn` 1.5.47 stops each tool call after 60 seconds. `bridge_wait` waits 55 seconds by default, so it fits. If you ask for a longer wait and it times out, call `bridge_wait` again with the same task ID. Do not send the task again.

To check the result, run `node doctor.mjs --clients --client continue --lang en`. It tells you if Bridge is only in the IDE folder, is in both places, or is written as a mapping instead of a list.

### Confirm the connection

After reloading, check for `dsh-bridge` and the 10 Desktop tools in the client. Ask the client to call `bridge_connection({})`. On a first connection, `paired: false` means the connector answered and still needs your approval. [Pair in DSH](LIVE-BRIDGE.md#manual-pairing), then call `bridge_connection({})` and `bridge_health({})`. Look for `paired: true` and check send access separately. You can stop without sending work.

## Edit one file

```sh
node dsh-bridge.mjs init --help --lang en
node dsh-bridge.mjs init --client cursor --config "<PROJECT>/.cursor/mcp.json" --dry-run --lang en
```

Replace `<PROJECT>` with the absolute path to an existing project. Use a regular local file in an existing directory, without symlinks or junctions. If the folder does not exist yet, the command says so and changes nothing. Create it with `mkdir`, then try again. The same steps apply to **43 templates** listed in `init --help`.

| Intent | Action |
| --- | --- |
| Preview | With `--config`, `--dry-run` is the default. Review the printed entry, target and `Would add` or `Already configured` message. |
| Add | Replace `--dry-run` with `--write`. It adds the entry or creates the file if missing. A matching entry stays unchanged. Reload the client. |
| Undo the entry | Repeat the original command with `--remove` in place of `--write`. Keep the client, file, server name, runtime, paths, profile and environment unchanged. Removal requires an exact match. Reload the client. |
| Recover the entire original file | Before changing an existing file, the connector saves its contents beside it as `<file>.dsh-bridge-<id>.bak`. Compare the backup from **before the intended change** with the current file. Restore it only if you want to replace later edits too. A newly created file has no prior backup. |

For example, after previewing the Oh-My-Pi user file above, run this command to add the server.

```sh
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --write --lang en
```

Run the following command **only when you want to undo that entry**. If you chose a project file, use the same project path here.

```sh
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --remove --lang en
```

Keep backups private and out of version control. They can contain other servers’ settings. Removing an entry leaves DSH grants intact. [Withdraw access in DSH](LIVE-BRIDGE.md#stop-work-or-withdraw-access) separately.

- File editing accepts strict JSON (even in `.jsonc`), simple Hermes YAML and supported Codex, Grok Build or ZeroClaw TOML. A JSON or JSONC file with comments or trailing commas is left unchanged, because editing would lose them. TOML and YAML files often keep their comments. Use `--dry-run` first to see if yours can be edited. Claude Code requires `--project`. New OpenCode entries use `mcp.<name>`, which both V1 and V2 can read. If the file already has `mcp.servers`, a new entry goes there. An entry you already have stays where it is. For Continue, it edits only the JSON file for the IDE extension. If ZeroClaw already has disabled MCP settings, review and enable MCP yourself first.
- If Codex has saved tool approvals for Bridge, `--remove` leaves the file unchanged and prints the manual steps. After adding ZeroClaw, follow the printed note to add the server to a bundle and assign it to your agent.
- If a same-name entry differs or syntax cannot be preserved, omit `--config` and the action. Compare the plain preview with the file and merge or remove just the Bridge entry manually.
- The 12 manual templates are `goose`, `droid`, `openhands`, `mistral-vibe`, `pi`, `letta-code`, `command-code`, `zed`, `cherry-studio`, `nanoclaw`, `picoclaw` and `generic`.

### Windows paths with spaces

On Windows, Cline CLI 3.0.77 cuts the launch command at every space. If the path to Node, the connector folder or `--workspace` contains one, Bridge does not start and Cline shows no error. Roo Code does the same when the Node path and another part both contain a space. Command Code 1.100.3 also splits these paths when it starts.

`init` warns you when this applies and prints PowerShell commands that use Windows short paths, such as `C:\PROGRA~1\nodejs\node.exe`. Run them as shown. If you had already added the entry with `--write`, the first command removes it. `doctor --clients` finds entries that still have the problem.

If the warning stays, that drive has no short paths. Move Node and the connector to folders without spaces, then add the entry again.

## Check client settings

Run from the **project root** so relative candidates refer to the correct project. Replace `<CONNECTOR_DIR>` with the absolute connector directory.

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients --lang en
node "<CONNECTOR_DIR>/doctor.mjs" --clients --client hermes,pi,oh-my-pi,codex --json --lang en
```

The read-only report covers **55 entries**. It checks listed user and current-directory candidates for **48**, and follows variables such as `CODEX_HOME`, `HERMES_HOME` and `XDG_CONFIG_HOME` that move them. Seven require a manual check in the client — `openhands`, `letta-code`, `command-code`, `windsurf`, `t3`, `cherry-studio` and `generic`. T3 and Windsurf can still use `--config` when you supply a compatible file. Pi has known paths but requires a manual merge. Add `--detected` to list only tools that are installed, set up or need attention.

The checker reads TOML 1.0, including multiline strings and lists. It also reads the `mcpServers` list in Continue’s `config.yaml`. Invalid UTF-8 returns `unknown`. Editing is more limited, so preview the change first.

| JSON status | Next step |
| --- | --- |
| `config_visible` | Check `visibleAt` and `advice`. A disabled entry can still be visible. Reload the client and confirm its tools. |
| `not_configured` | No entry was found at the checked locations. Check the working directory, home override or custom file before adding another entry. |
| `manual_only` | Open the indicated settings or import screen and check the server there. |
| `unknown` | Inspect `unknownAt`, file permissions and syntax. The check skips links, non-regular files and files over 1 MiB. |

Use `--client` repeatedly or with comma-separated IDs or aliases. The report looks at files. It does not start the tool or test a live connection. Run connection diagnostics [separately](LIVE-BRIDGE.md#local-commands-and-troubleshooting).

## 55 configuration entries

Harness Bridge 0.6.4 has setup templates for **55 MCP clients**, including one for any other MCP client. Three more tools receive guidance only, which makes 58 recognized tools.

| Group | IDs accepted by `--client` |
| --- | --- |
| Terminal agents (29) | `claude-code`, `codex`, `gemini-cli`, `qwen-code`, `opencode`, `crush`, `goose`, `droid`, `amp`, `auggie`, `openhands`, `mistral-vibe`, `pi`, `hermes`, `oh-my-pi`, `kimi-cli`, `forgecode`, `iflow`, `letta-code`, `copilot-cli`, `rovo-dev`, `amazon-q`, `warp`, `junie-cli`, `command-code`, `mimo-code`, `grok-build`, `codewhale`, `nanocoder` |
| AI IDEs (8) | `cursor`, `windsurf`, `zed`, `kiro`, `trae`, `void`, `qoder`, `codebuddy` |
| IDE extensions (8) | `cline`, `roo-code`, `kilo-code`, `continue`, `vscode-copilot`, `jetbrains-ai`, `augment`, `mcphub-nvim` |
| Orchestrators, desktop and general tools (10) | `t3`, `antigravity`, `openclaw`, `claude-desktop`, `cherry-studio`, `nanobot`, `zeroclaw`, `nanoclaw`, `picoclaw`, `generic` |

| What Bridge can do | How many |
| --- | --- |
| Print a setup preview | All 55 |
| Write its entry from the DSH panel, in your user settings | 37 |
| Add or remove its entry in a file you name | 43 |
| Look for its entry in the usual settings files | 48 |

- **Set up by hand (12).** `goose`, `droid`, `openhands`, `mistral-vibe`, `pi`, `letta-code`, `command-code`, `zed`, `cherry-studio`, `nanoclaw`, `picoclaw` and `generic`.
- **Check inside the client (7).** `openhands`, `letta-code`, `command-code`, `windsurf`, `t3`, `cherry-studio` and `generic`.

A template shows how to write the settings. It does not mean the app was installed and tested. See [verification by version](VERIFICATION.md).

## Three additional tools with guidance only

| Input | How to proceed |
| --- | --- |
| `gptel` or `emacs-gptel` | Run `init --client generic` and use its command, arguments and environment in Emacs `mcp.el`. |
| `aider` | Connect to Smart Flash’s local gateway or use a community MCP adapter. |
| `plandex` | The same two options apply. |

These inputs print advice and exit with code `2`. They do not appear in `--list`. A direct gateway connection does not include Bridge’s task IDs, pairing or cancellation.

## Clients added in 0.5.14

Preview any of them from the connector folder. This does not change your settings.

```sh
node dsh-bridge.mjs init --client grok-build --lang en
```

| Client | Settings file | What to know |
| --- | --- | --- |
| **Junie CLI** `junie-cli` | `~/.junie/mcp/mcp.json`, or `.junie/mcp/mcp.json` in a project | Shares this file with `jetbrains-ai`. The entry sets a 620-second timeout because Junie’s own default is 60 seconds. |
| **Grok Build** `grok-build` | `~/.grok/config.toml`, or `.grok/config.toml` in a project | If `GROK_HOME` is set, use `config.toml` in that folder. |
| **MiMo Code** `mimo-code` | `mimocode.jsonc` or `mimocode.json` in `~/.config/mimocode` or a project’s `.mimocode` folder | Its default timeout is 5 seconds. The entry sets 620 seconds. See the note below about which file is used. |
| **Codewhale** `codewhale` | `~/.codewhale/mcp.json`, or `.codewhale/mcp.json` in a project | See the note below before creating this file. |
| **Nanocoder** `nanocoder` | `.mcp.json` in a project, or the same file name in your user folder. That is `~/.config/nanocoder` on Linux, `~/Library/Preferences/nanocoder` on macOS and `%APPDATA%\nanocoder` on Windows | If `NANOCODER_CONFIG_DIR` is set, your user `.mcp.json` goes in that folder. The entry sets `toolTimeout` to 620 seconds. See the note below about long waits. |
| **Command Code** `command-code` | Managed by the client | Copy the printed command and run it in your project folder. Bridge does not edit its settings. |

**MiMo Code.** You can point `--config` at either file name. Bridge uses the file already in that folder, or creates `mimocode.jsonc` if there is none. If both files exist, or the file contains comments, Bridge changes nothing. Merge the settings by hand and keep one file. If `MIMOCODE_HOME` is set, your user settings are in its `config` folder. `MIMOCODE_CONFIG_DIR` adds another folder for MiMo Code to search.

**Codewhale.** Older versions used `~/.deepseek/mcp.json`. Codewhale ignores that file once `~/.codewhale/mcp.json` exists, so move your other servers across first. Project settings work only after you trust the folder and approve the file. Run `/mcp review` in Codewhale after a change. If the file already uses `servers`, Bridge keeps that layout. It will not edit a file that has both `servers` and `mcpServers`.

**Nanocoder.** The entry sets `toolTimeout` to `620000`, which is 620 seconds. For no limit, change it to `0` by hand. The released 1.32.0 package does not read `toolTimeout`, so its built-in limit may still end a long wait early.

**Command Code.** The entry applies to you in the current project. For all your projects, put `--scope user` before the server name in the add command. The command is `cmdc` on Windows and `cmd` on macOS and Linux.

### If you used the name `junie` before

Before 0.5.14, `junie` selected `jetbrains-ai`. It now selects `junie-cli`. `jetbrains` still selects `jetbrains-ai`.

To replace an entry added with the old name, use the same file and options as before. If you chose a different name with `--name`, include it in each command.

```sh
node dsh-bridge.mjs init --client jetbrains-ai --config "$HOME/.junie/mcp/mcp.json" --remove --lang en
node dsh-bridge.mjs init --client junie-cli --config "$HOME/.junie/mcp/mcp.json" --dry-run --lang en
```

If the preview looks right, replace `--dry-run` with `--write`. You can also keep the old entry and add `"timeout": 620000` to it by hand. Without that value, Junie CLI may stop waiting after 60 seconds.

To keep using a permission saved under the old name, add `--remembered --profile jetbrains-ai` to the new command.

We have not confirmed whether the JetBrains IDE plugin reads this file.

## Clients that have shut down

| Client | Shut down | What to do |
| --- | --- | --- |
| iFlow CLI `iflow` | 2026-04-17 | Remove the entry if you no longer use an installed copy. |
| Roo Code `roo-code` | 2026-05-15 | Remove the entry. The project suggests Zoo Code or Cline. `cline` has a template here. |

Both stay in the list so that you can find and remove old entries. Repeat the options you used to add the entry, with `--remove` in place of `--write`.

```sh
node dsh-bridge.mjs init --client iflow --config "$HOME/.iflow/settings.json" --remove --lang en
node dsh-bridge.mjs init --client roo-code --config "<PROJECT>/.roo/mcp.json" --remove --lang en
```

Bridge removes only an entry it recognizes in full. If you changed the entry, or the client marked it as disabled, delete `dsh-bridge` by hand and keep the other servers. Removing an entry does not withdraw permission in DSH.

## Other common clients

| Client | Which output to use |
| --- | --- |
| T3 Code / Cursor | Merge `mcpServers.dsh-bridge` into the T3 project’s MCP settings. For Cursor, use **Write config** for all projects, or merge it into one project’s `.cursor/mcp.json`. |
| Claude Code | Default output is a project-local add command for the current user. `--project` prints shared `.mcp.json` instead. |
| Neovim | Use the `mcphub-nvim` entry in `~/.config/mcphub/servers.json`. Avante and CodeCompanion use that same integration. |
| OpenCode | Copy one block. Use the first for V1, or for a file that both versions share. Use the second for V2 alone when `mcp.servers` already exists. V1 ignores the time limit in the second block and may cut off `bridge_wait`. |
| Generic MCP | Choose the block with the wrapper your client expects. Copy just one. |

## What the connector tests cover

The test suite simulates 12 clients — Hermes, Pi, Oh-My-Pi, OpenClaw, ZeroClaw, Claude Code, Codex, Cursor, T3, OpenCode, Goose and VS Code Copilot. It reads their generated settings, starts separate packaged connectors over MCP stdio and uses a real Desktop host with simulated model turns to exercise tasks, workspace limits, isolation and revocation. Actual application installation, UI loading and live subscription execution require separate verification.

## Keep pairings separate

Save T3 with **Remember this device** in the DSH panel. For other clients, use the [form at the top of the panel](PROFILE-REMEMBER-GUIDE.md#add-a-tool-from-the-dsh-panel). Only T3 can start parallel workers. To restrict T3 to one project, [remember it first](LIVE-BRIDGE.md#remember-this-device-and-run-workers), then substitute the project’s absolute path below.

```sh
node dsh-bridge.mjs init --client t3 --remembered --workspace "<PROJECT>" --lang en
```

- The panel saves T3 and any tool you add, and lists the added tools under **Tools with access**. `node owner-device.mjs status --all-profiles` shows the same list. With `--remembered`, other templates look for a separate record under their client ID or the name given with `--profile`. If there is none, they fall back to manual pairing. They never borrow T3’s record. Generating a snippet does not create a record.
- Matching profile names share one record in the same DSH home. Use distinct names to separate grants. Names allow 1–32 lowercase letters, digits, dots, underscores and hyphens. Start with a letter or digit. Avoid consecutive or trailing dots, the reserved names `t3` and `default`, and Windows device names.
- `--workspace` permits automatic reconnection only when the connector’s working directory resolves to that folder or a descendant. Outside it or if lookup fails, pair manually. This option does not grant file access. Both `--workspace` and `--profile` require `--remembered`.
- Revoke the grant at its host. Then remove the entry as directed by `init` and reload the client. Deleting an entry alone leaves the grant active. Never copy a pairing record between profiles.

## Optional local peering

**Experimental.** The `peer` subcommand sends tasks between two local command-line programs, without DSH. It loads `peer-bridge.mjs` on demand. Ordinary Desktop setup starts no peer listener, and DSH Desktop neither sends nor receives peer work. These commands operate on a separate local pair, independent of the DSH pairing code.

### Preview the steps and check local settings

Run `node dsh-bridge.mjs peer help --lang en` for syntax. The template prints example commands for the current system. You can choose `--platform win32` for PowerShell or `--platform posix` for macOS and Linux. It writes nothing. Read each step separately because the printed sequence includes a real send.

Use absolute local paths in the second command. On Windows, verify in **Properties → Security** that only your account can access the private folder before adding `--private-dir-verified` to the check and subsequent directory operations. Use `0700` for the folder on macOS and Linux.

```sh
node dsh-bridge.mjs peer acp-template --instance alpha --peer beta --alias beta --peer-alias alpha --billing local --lang en
node dsh-bridge.mjs peer check --dir "<PRIVATE_DIR>" --instance alpha --peer beta --direction out --cwd "<PROJECT>" --acp-cmd "<LOCAL_ACP_PROGRAM>" --json --lang en
```

`peer check` is offline and read-only. It checks Node, the private directory, pairing, direction, recorded billing and outstanding work. The optional `--cwd` and `--acp-cmd` check the workspace and program path without launching it. No database or listener is created. After pairing, the suggested commands include your real instance ID. A refused first pairing leaves no empty files, and exporting a key cannot overwrite Bridge state.

- `CHECK_NEEDS_ACTION` (exit 1) includes `checkStatus` and `nextSteps`. A new pair can show `not_paired`. Check the directory first, then pair only if you intend to grant access. For `needs_attention`, inspect pending revocations and uncertain work first.
- `CHECK_READY` (exit 0) means the local checks passed. Verify the receiver and its billing separately. For an existing pair, skip the pair command below.

### Grant and preview one direction

The first line writes a one-way grant from `alpha` to `beta`. Use a dedicated private directory outside the project for each pair. Verify the receiving program’s billing first. Keep `local` only for local execution, or use `subscription` for a verified subscription. The CLI blocks live pay-as-you-go dispatch.

```sh
node dsh-bridge.mjs peer pair --dir "<PRIVATE_DIR>" --instance alpha --peer beta --direction out --workspace "<PROJECT>" --billing local
node dsh-bridge.mjs peer status --dir "<PRIVATE_DIR>" --json
node dsh-bridge.mjs peer send --dir "<PRIVATE_DIR>" --to beta --peer-alias beta --cwd "<PROJECT>" --text "Summarize the README" --dry-run
```

Compare the six-digit check code on both sides and repeat `peer check` after pairing. The dry run shows the target, folder, billing source and text length. It needs no running receiver and sends nothing.

**To receive real work**, start a trusted read-only ACP program through the receiver in another terminal. Replace the executable placeholder with its absolute path. Configure the agent itself for read-only access to the chosen workspace. The receiver uses an empty `PATH`. Repeat `--acp-arg` for required arguments.

```sh
node dsh-bridge.mjs peer serve --dir "<PRIVATE_DIR>" --instance beta --alias beta --peer alpha --peer-alias alpha --cwd "<PROJECT>" --acp-cmd "<LOCAL_ACP_PROGRAM>"
```

Only remove `--dry-run` from the send command when ready to run the task. This can consume quota. A reverse transfer requires its own direction grant (`in` or `both` from alpha’s perspective) and a receiver with the roles swapped.

**Withdraw access.** Revoke the outbound grant with the following command, or use `both` to withdraw both directions. Stop the receiver with Ctrl+C after checking the result.

```sh
node dsh-bridge.mjs peer revoke --dir "<PRIVATE_DIR>" --peer beta --direction out
node dsh-bridge.mjs peer status --dir "<PRIVATE_DIR>" --json
```

`REVOKE_PENDING` means local permission was withdrawn and the other side has yet to confirm. Check the recipient for any unfinished work before retrying. Stopping the listener alone preserves the grant.

After an incoming grant is revoked, confirmation can clear when the sender returns. If a stop is unconfirmed, this direction remains blocked. Brief failures returning a result trigger up to three retries over about 1.5 seconds, then the regular 60-second check. Revocation stops retries.

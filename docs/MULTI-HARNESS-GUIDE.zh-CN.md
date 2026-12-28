# 把编程工具接入 DSH

[English](MULTI-HARNESS-GUIDE.md) · **简体中文** · [概览](../README.zh-CN.md) · [安装](DEPLOY.zh-CN.md) · [配对与任务](LIVE-BRIDGE.zh-CN.md)

大多数工具最省事的办法是在 DSH 面板点「写入配置」，[快速开始](../README.zh-CN.md#怎么装)里三步就能完成。本页讲其他情况：面板不能写入的工具、放在特殊位置的配置文件，以及在终端里配置。内容对应 Harness Bridge 0.6.6。

| 你的工具 | 怎么加上桥接器 |
| --- | --- |
| 39 款之一，包括 Codex CLI、Cursor（现名 Grok Build 桌面版）、Hermes、Gemini CLI 和 OpenCode | 在面板点「写入配置」。[它会做什么，什么时候不写](PROFILE-REMEMBER-GUIDE.zh-CN.md#在面板写入配置) |
| `claude-code`、`t3`、`trae`、`roo-code` | 运行面板给出的命令，再手动添加打印出来的配置，或[让它改你指定的文件](#指定文件写入与撤销) |
| 其余 12 款，包括 Pi、Goose 和 Zed | 运行面板给出的命令，再[手动添加配置](#指定文件写入与撤销) |

[本机互桥](#可选的本机互桥)是另一项实验功能，用来连接两个独立的本机进程，默认关闭。

## 预览配置

1. 打开「桥接」，展开「T3 Code，或用六位数字手动配对 → 连接其他编程工具（55 款）」。本机装了的工具排在最前面，并标明配置里有没有桥接器：「已配置」「要更新」（还指向旧连接器，或[缺少时限](#长时间等待)）或「需检查」（条目可能已停用、缺少设置或指向别处，也可能是文件读不了）。也可以按名称、ID 或别名搜索，例如「赫尔墨斯」、`pi` 或 `omp`，或用「从全部 55 款中选择」。
2. 选中工具，核对建议位置和格式。没有「写入配置」按钮时，复制命令到终端运行，Windows 请用 PowerShell。命令里已经带好 Node 和连接器的完整路径。
3. 想自己敲命令时，进入[连接器目录，用 DSH 自带的 Node 24](DEPLOY.zh-CN.md#找到-node-和连接器) 运行。`node dsh-bridge.mjs init --detect` 会列出本机找到的工具，还没配置的附一条可以直接复制的命令。不带 `--config` 的 `init` 会打印模板和移除说明，不改设置、不读对话、不配对，也不发任务。输出中出现的添加命令需另行执行才会生效，执行前先核对。

从这张卡片接入的工具，每次连接都要输[六位数字](LIVE-BRIDGE.zh-CN.md#手动配对)。想免输码，请改用[面板最上面的表单](PROFILE-REMEMBER-GUIDE.zh-CN.md#在-dsh-面板添加工具)。

第一次打开的面板，1280 像素宽（[浅色](assets/dsh040-0604-first-look-zh.png) · [深色](assets/dsh040-0604-first-look-zh-dark.png)）和 360 像素宽（[浅色](assets/dsh040-0604-narrow-zh.png) · [深色](assets/dsh040-0604-narrow-zh-dark.png)）· 360 像素窄屏下的 Claude Code，显示要复制的命令（[浅色](assets/dsh040-0604-narrow-command-zh.png) · [深色](assets/dsh040-0604-narrow-command-zh-dark.png)）

## 选择客户端

除非另有说明，请在连接器目录执行 `node` 命令。合并时保留其他服务。使用生成的 Node 和 `dsh-bridge.mjs` 路径，或用 `--node` 和 `--entry` 指定绝对路径。`--platform win32` 或 `--platform posix` 只改变引号写法和建议位置，不转换路径。示例都带了 `--lang zh`，不加时输出跟随系统语言。

### Hermes

```sh
node dsh-bridge.mjs init --client hermes --lang zh
```

1. 找到 Hermes 实际使用的 `config.yaml`。**优先使用 `HERMES_HOME` 指定的目录**，即使面板显示默认路径也一样。未设置时，原生 Windows 用 `%LOCALAPPDATA%\hermes\config.yaml`，macOS 和 Linux 用 `~/.hermes/config.yaml`。
2. 在与 Hermes 相同的环境里，选用对应终端的命令，预览这份文件的改动。

**原生 Windows 的 PowerShell**

```powershell
$HermesDir = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:LOCALAPPDATA 'hermes' }
$Config = Join-Path $HermesDir 'config.yaml'
node dsh-bridge.mjs init --client hermes --config "$Config" --dry-run --lang zh
```

**macOS 或 Linux 的 Bash**

```bash
config="${HERMES_HOME:-$HOME/.hermes}/config.yaml"
node dsh-bridge.mjs init --client hermes --config "$config" --dry-run --lang zh
```

3. 确认路径和条目正确后，将最后一行的 `--dry-run` 换成 `--write`。也可以手动把 `dsh-bridge` 合并到已有的 YAML `mcp_servers:` 下，保留一个 `mcp_servers:` 即可。在桥接条目里将 `timeout: 620` 与 `command`、`args` 放在同一层，给最长 600 秒的 `bridge_wait` 留出返回时间。
4. 重新加载 Hermes，保持 `HERMES_HOME` 一致，运行 `node doctor.mjs --clients --client hermes --lang zh`，再[确认连接](#确认连接)。

### Pi

```sh
node dsh-bridge.mjs init --client pi --lang zh
```

Pi 提供两种接入方式。选一种，把 `mcpServers.dsh-bridge` **手动合并**到一个文件。Pi 不支持 `--config` 操作。

- **内置 MCP。** 删除生成条目中的 `lifecycle` 字段，注意保留正确的 JSON 语法。用户级配置用 `~/.pi/agent/mcp.json`，设置了 `PI_CODING_AGENT_DIR` 时改用该目录下的 `mcp.json`。项目级用项目根目录下的 `.pi/mcp.json`。
- **pi-mcp-adapter 适配器。** 如需安装，在终端运行 `pi install npm:pi-mcp-adapter`。重启 Pi，在 Pi 里运行 `/mcp-adapter setup`，选一个配置文件，例如 `~/.config/mcp/mcp.json` 或项目的 `.mcp.json`。保留 `"lifecycle": "keep-alive"`，避免默认懒加载模式在空闲 10 分钟后关闭进程。配对授权仍按原时限到期。

重启 Pi，用 `--client pi` [检查选中的文件](#检查客户端配置)。撤销时只删除该文件 `mcpServers` 下的 `dsh-bridge` 成员，然后重新加载 Pi。

### Oh-My-Pi

```sh
node dsh-bridge.mjs init --client oh-my-pi --lang zh
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --dry-run --lang zh
```

1. 使用上面的用户级文件，或将路径换成项目中 `.omp/mcp.json` 的绝对路径。父目录须已存在。别名 `omp` 也会选中这个模板。
2. 保留 `mcpServers.dsh-bridge` 中的 `"type": "stdio"`。预览后将 `--dry-run` 换成 `--write`，或手动合并 JSON。这里无需 Pi 适配器的 `lifecycle` 字段。
3. 重新加载 Oh-My-Pi，用 `--client oh-my-pi` [检查配置文件](#检查客户端配置)。

### Codex CLI

```sh
node dsh-bridge.mjs init --client codex --lang zh
node dsh-bridge.mjs init --client codex --config "$HOME/.codex/config.toml" --dry-run --lang zh
```

1. 如果已设置 `CODEX_HOME`，将第二行的路径换成该目录内 `config.toml` 的绝对路径。未设置时可直接使用示例中的默认路径。
2. 核对 `[mcp_servers.dsh-bridge]` 和 `[mcp_servers.dsh-bridge.env]` 两张表。保留 `startup_timeout_sec = 15`、`tool_timeout_sec = 620` 和生成的 `DSH_HOME`。把 `--dry-run` 换成 `--write` 添加两张表，或人工合并一次。
3. 重启 Codex CLI，运行 `node doctor.mjs --clients --client codex --lang zh`。手动撤销时删除这两张桥接表和 `[mcp_servers.dsh-bridge.tools.*]` 下的工具授权，再重新加载。

### Continue

```sh
node dsh-bridge.mjs init --client continue --lang zh
```

Continue 已停止维护，2026-06-19 发布的 2.0.0 是[最后一版](https://github.com/continuedev/continue)，已安装的仍可使用。

Continue 的 IDE 插件和命令行工具 `cn` 读的文件不同，所以会打印两段配置，用哪个工具就选哪一段。如果两处都有桥接器，IDE 插件可能会重复加载。

- **IDE 插件。** 把 JSON 放进项目的 `.continue/mcpServers/dsh-bridge.json`，或用户目录下的同名文件夹。只有这个文件支持用 `--config` 搭配 `--write` 和 `--remove`。
- **`cn`，已有 `~/.continue/config.yaml`。** 保留原来的 `models`，把 `- name:` 开头的列表项加到 `mcpServers` 下。文件里没有 `mcpServers:` 时，连这一行一起复制。设置了 `CONTINUE_GLOBAL_DIR` 时，用该目录下的 `config.yaml`。
- **`cn`，还没有 `config.yaml`。** 把整段 YAML 存成 `dsh-bridge.yaml`，启动 `cn` 时带上它。不要新建只含 `mcpServers` 的 `config.yaml`，否则 `cn` 会失去默认模型。

```sh
cn --mcp ./dsh-bridge.yaml
```

IDE 插件和 `cn` 每次调用工具都最多等 60 秒。`bridge_wait` 默认等 55 秒，不受影响。主动等得更久而超时的话，用同一个任务编号再调用一次 `bridge_wait`，不要重发任务。

配好后运行 `node doctor.mjs --clients --client continue --lang zh` 检查。如果只配了 IDE 目录、两处都配了，或者把列表写成了映射，它都会提示。

### 确认连接

重新加载后，在客户端找 `dsh-bridge` 和桌面端提供的 10 个工具。让客户端调用 `bridge_connection({})`。首次接入时，`paired: false` 表示连接器已响应，仍需你确认配对。[在 DSH 手动配对](LIVE-BRIDGE.zh-CN.md#手动配对)后再次调用 `bridge_connection({})` 和 `bridge_health({})`，确认 `paired: true`，再单独核对发送权限。只想确认连接时，到这里即可，无需发任务。

## 指定文件写入与撤销

```sh
node dsh-bridge.mjs init --help --lang zh
node dsh-bridge.mjs init --client cursor --config "<PROJECT>/.cursor/mcp.json" --dry-run --lang zh
```

将 `<PROJECT>` 换成已有项目的绝对路径。选择本机普通文件，父目录须已存在，路径不要经过符号链接或目录联接。目录还不存在时，命令会提示并且不做任何改动。先用 `mkdir` 建好再试。`init --help` 列出的 **43 种模板**都适用以下操作。

| 目的 | 操作 |
| --- | --- |
| 预览 | 指定 `--config` 后默认使用 `--dry-run`。核对打印的条目、目标路径和「将添加」或「已匹配，未修改」提示。 |
| 添加 | 将 `--dry-run` 换成 `--write`。文件不存在时会新建，已有匹配条目时保持不变。完成后重新加载客户端。 |
| 撤销条目 | 将原命令中的 `--write` 换成 `--remove`，保持客户端、文件、服务名、运行程序、路径、配置名和环境不变。只有完全匹配的条目才会被移除。完成后重新加载客户端。 |
| 恢复整个原文件 | 每次改动已有文件前，连接器会在同一目录保存 `<文件名>.dsh-bridge-<标识>.bak`。找到**目标改动之前**的备份，与当前文件比较。确认可以覆盖之后的修改时再整份还原。首次新建文件没有旧版备份。 |

例如，已按上文预览 Oh-My-Pi 的用户级文件，确定要添加时运行下面一条命令。

```sh
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --write --lang zh
```

以后要撤销同一条目时，再运行下面这条命令。若写入时用了项目路径，这里也要用同一路径。

```sh
node dsh-bridge.mjs init --client oh-my-pi --config "$HOME/.omp/agent/mcp.json" --remove --lang zh
```

备份可能包含其他服务的私人设置，请妥善保管，不要提交到版本库。仅移除配置会保留 DSH 授权，需另行[在 DSH 撤权](LIVE-BRIDGE.zh-CN.md#停止任务或撤回授权)。

- 文件操作支持严格 JSON（包括扩展名为 `.jsonc` 的文件）、简单的 Hermes YAML 和受支持的 Codex、Grok Build、ZeroClaw TOML。带注释或尾逗号的 JSON、JSONC 文件不会改动，因为改写会丢掉它们。带注释的 TOML 和 YAML 多数可以写入，注释会保留。先用 `--dry-run` 看看你的文件能不能改。Claude Code 要加 `--project`。OpenCode 的新条目写在 `mcp.<名称>` 下，V1 和 V2 都能读。文件里已有 `mcp.servers` 时，新条目加到那里。已有的桥接条目留在原处。Continue 只能改 IDE 插件用的 JSON 文件。若 ZeroClaw 已有的 MCP 设置处于停用状态，请先手动核对并启用。
- 如果 Codex 已为桥接工具保存授权，`--remove` 不会改动文件，并会提示手动移除的步骤。写入 ZeroClaw 后，按打印的说明把服务加入服务组，再分配给指定助手。
- 同名条目有差异，或语法复杂到无法保留原配置时，去掉 `--config` 和操作选项，对照普通预览手动合并或移除桥接条目。
- 以下 12 种模板需要手动配置，包括 `goose`、`droid`、`openhands`、`mistral-vibe`、`pi`、`letta-code`、`command-code`、`zed`、`cherry-studio`、`nanoclaw`、`picoclaw` 和 `generic`。

### Windows 路径带空格

在 Windows 上，Cline 命令行 3.0.77 会在每个空格处截断启动命令。Node 的路径、连接器目录或 `--workspace` 里只要有一个带空格，桥接器就无法启动，Cline 也不会报错。Roo Code 在 Node 路径和另一处同时带空格时也会这样。Command Code 1.100.3 启动时同样会拆开带空格的路径。Trae 也不接受带空格的 Node 路径。

遇到这种情况，`init` 会给出提示，并打印改用 Windows 短路径的 PowerShell 命令，例如 `C:\PROGRA~1\nodejs\node.exe`。照着运行即可。如果之前用 `--write` 添加过条目，第一条命令会先移除它。已经写进配置的问题条目，可以用 `doctor --clients` 找出来。

如果提示一直在，说明这个磁盘没有启用短路径。请把 Node 和连接器放到不带空格的目录，再重新添加。

## 检查客户端配置

在**项目根目录**运行，以便检查该项目下的相对路径。将 `<CONNECTOR_DIR>` 换成连接器目录的绝对路径。

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients --lang zh
node "<CONNECTOR_DIR>/doctor.mjs" --clients --client hermes,pi,oh-my-pi,codex --json --lang zh
```

只读诊断涵盖 **55 项**。其中 **49 项**会检查用户目录和当前目录下列出的候选文件，`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`HERMES_HOME`、`XDG_CONFIG_HOME` 这类改过位置的变量也会跟随。另 **6 项**需要在客户端手动核对，分别是 `openhands`、`letta-code`、`command-code`、`t3`、`cherry-studio` 和 `generic`。T3 仍可用 `--config` 指定兼容文件写入。Pi 有候选路径，配置要手动合并。加 `--detected` 只列出已安装、已配置或需要处理的工具。

诊断可读 TOML 1.0，支持多行字符串和列表，也能读 Continue `config.yaml` 里的 `mcpServers` 列表。文件不是有效 UTF-8 时返回 `unknown`。写入支持的语法范围更小，请先预览。

| JSON 状态 | 下一步 |
| --- | --- |
| `config_visible` | 查看 `visibleAt` 和 `advice`。停用的条目也可能显示为可见，请重新加载客户端并核对工具。 |
| `not_configured` | 检查的位置里没找到条目。先核对工作目录、环境变量和自定义路径，避免重复添加。 |
| `manual_only` | 打开报告提示的设置页或导入界面，手动核对服务。 |
| `unknown` | 检查 `unknownAt`、文件权限和语法。诊断会跳过链接、非普通文件和大于 1 MiB 的文件。 |

可以重复使用 `--client`，也可以用英文逗号分隔多个 ID 或别名。报告只看文件，不启动软件，也不测试能否连接。实际连接要[另行诊断](LIVE-BRIDGE.zh-CN.md#本机命令与排障)。

## 长时间等待

`bridge_wait` 默认等 55 秒，最长 600 秒。不少工具给每次工具调用设了时限，到点就不再等。停下的只是等待，任务还在 DSH 里运行。用同一个任务编号再调用一次 `bridge_wait` 就行，不要重发任务。

现在生成的条目会在需要的地方把时限写成 620 秒。Zed、ZeroClaw 和新版 Void 最多只允许 600 秒，用这三款时，`bridge_wait` 请不要超过 590 秒。

**以前添加的条目可能没有时限。** 怎么补要看是哪款工具。

- **Cline、Copilot CLI、Gemini CLI、Kimi Code、Nanobot、OpenClaw、Qwen Code 和 ZeroClaw。** 面板会标「要更新」。点「写入配置」，再点「更新配置」。
- **Droid、Goose、Trae 和 Zed。** [运行 `doctor.mjs --clients`](#检查客户端配置)，它会写明缺哪一项，请手动加到条目里。
- **VS Code Copilot。** 旧条目在项目的 `.vscode/mcp.json` 里。删掉它，再点「写入配置」，加到[新位置](#改名或换了位置的客户端)。
- **Cherry Studio。** 删掉旧条目，再导入一次打印出来的 JSON。

在终端里，`init --write` 也会说明缺哪一项。参数不变，先把 `--write` 换成 `--remove` 运行一次，再用 `--write` 添加。

**下面几款要在别处设置，或者改不了。**

| 工具 | 每次调用的时限 | 怎么延长 |
| --- | --- | --- |
| ForgeCode | 默认 300 秒 | 在用户级 `.mcp.json` 旁边的 `.forge.toml` 里设 `tool_timeout_secs = 620`。 |
| Neovim（mcphub.nvim） | 默认 60 秒 | 在 `require("mcphub").setup` 里加 `mcp_request_timeout = 620000`（毫秒）。 |
| Amp、OpenHands | 300 秒 | 改不了。 |
| Continue、Letta Agent SDK、Nanocoder 1.32.0 | 60 秒 | 改不了。 |
| Mistral Vibe | 60 秒 | 改不了。Vibe 让模型写小程序来调用工具，每段程序最多跑 60 秒，条目里的 `tool_timeout_sec` 也管不到。 |

时限改不了时，`bridge_wait` 用默认的 55 秒就好。没完成就用同一个任务编号再等一次。

## 55 种配置

Harness Bridge 0.6.6 为 **55 款 MCP 客户端**提供配置模板，其中一款是适用于其他 MCP 客户端的通用模板。另有 3 款工具只给接入指引，合计能识别 58 款。

| 分类 | `--client` 接受的 ID |
| --- | --- |
| 终端 Agent（29） | `claude-code`、`codex`、`gemini-cli`、`qwen-code`、`opencode`、`crush`、`goose`、`droid`、`amp`、`auggie`、`openhands`、`mistral-vibe`、`pi`、`hermes`、`oh-my-pi`、`kimi-cli`、`forgecode`、`iflow`、`letta-code`、`copilot-cli`、`rovo-dev`、`amazon-q`、`warp`、`junie-cli`、`command-code`、`mimo-code`、`grok-build`、`codewhale`、`nanocoder` |
| AI IDE（8） | `cursor`、`windsurf`、`zed`、`kiro`、`trae`、`void`、`qoder`、`codebuddy` |
| IDE 插件（8） | `cline`、`roo-code`、`kilo-code`、`continue`、`vscode-copilot`、`jetbrains-ai`、`augment`、`mcphub-nvim` |
| 编排器、桌面与通用（10） | `t3`、`antigravity`、`openclaw`、`claude-desktop`、`cherry-studio`、`nanobot`、`zeroclaw`、`nanoclaw`、`picoclaw`、`generic` |

| 桥接器能做什么 | 数量 |
| --- | --- |
| 打印配置预览 | 全部 55 款 |
| 在 DSH 面板写入你的用户级配置 | 39 款 |
| 在你指定的文件里添加或移除条目 | 43 款 |
| 到常用的配置文件里查找条目 | 49 款 |

- **需要手动添加（12 款）。** `goose`、`droid`、`openhands`、`mistral-vibe`、`pi`、`letta-code`、`command-code`、`zed`、`cherry-studio`、`nanoclaw`、`picoclaw` 和 `generic`。
- **需要到客户端里核对（6 款）。** `openhands`、`letta-code`、`command-code`、`t3`、`cherry-studio` 和 `generic`。

有模板只说明知道配置该怎么写，不代表已经装上软件实测过。实测范围见[分版本验证结果](VERIFICATION.md)。

## 另有 3 项接入指引

| 输入 | 接入方式 |
| --- | --- |
| `gptel` 或 `emacs-gptel` | 运行 `init --client generic`，把输出的命令、参数和环境变量用到 Emacs 的 `mcp.el`。 |
| `aider` | 连接 Smart Flash 的本机网关，或使用社区 MCP 适配器。 |
| `plandex` | 同样是这两种办法。 |

这些输入只显示建议，以状态码 `2` 退出，不会出现在 `--list` 里。直接连接网关时，没有桥接器的任务编号、配对和取消功能。

## 0.5.14 新增的客户端

在连接器目录运行下面的命令可以预览，不会改动设置。换成表里的其他 ID 即可查看对应配置。

```sh
node dsh-bridge.mjs init --client grok-build --lang zh
```

| 客户端 | 配置文件 | 需要知道的事 |
| --- | --- | --- |
| **Junie CLI** `junie-cli` | `~/.junie/mcp/mcp.json`，或项目里的 `.junie/mcp/mcp.json` | 和 `jetbrains-ai` 共用这个文件，它只供 Junie 使用。Junie 默认只等 60 秒，生成的条目会设为 620 秒。 |
| **Grok Build CLI** `grok-build` | `~/.grok/config.toml`，或项目里的 `.grok/config.toml` | 设置了 `GROK_HOME` 时，用该目录下的 `config.toml`。这是终端版。桌面版（原 Cursor）请用 `cursor`。 |
| **MiMo Code** `mimo-code` | `~/.config/mimocode` 或项目 `.mimocode` 目录里的 `mimocode.jsonc` 或 `mimocode.json` | 默认只等 5 秒，生成的条目会设为 620 秒。会用到哪个文件，见下面的说明。 |
| **Codewhale** `codewhale` | `~/.codewhale/mcp.json`，或项目里的 `.codewhale/mcp.json` | 新建这个文件前，先看下面的说明。 |
| **Nanocoder** `nanocoder` | 项目里的 `.mcp.json`，或用户目录下的同名文件。Linux 在 `~/.config/nanocoder`，macOS 在 `~/Library/Preferences/nanocoder`，Windows 在 `%APPDATA%\nanocoder` | 设置了 `NANOCODER_CONFIG_DIR` 时，用户的 `.mcp.json` 放在该目录。生成的条目会把 `toolTimeout` 设为 620 秒。长时间等待见下面的说明。 |
| **Command Code** `command-code` | 由客户端自己管理 | 复制打印出来的命令，到项目目录运行。桥接器不会改它的设置。 |

**MiMo Code。** `--config` 写哪个文件名都可以。桥接器会沿用该目录里已有的那一份，两份都没有时新建 `mimocode.jsonc`。如果两份同时存在，或文件里有注释，桥接器不会改动文件，请手动合并，只保留一份。设置了 `MIMOCODE_HOME` 时，用户配置在它的 `config` 目录里。`MIMOCODE_CONFIG_DIR` 会让 MiMo Code 多查找一个目录。

**Codewhale。** 旧版使用 `~/.deepseek/mcp.json`。一旦有了 `~/.codewhale/mcp.json`，Codewhale 就不再读旧文件，所以请先把其他服务搬过去。项目里的配置要在你信任该目录并批准文件后才生效，改动后请在 Codewhale 里运行 `/mcp review`。文件已经使用 `servers` 时，桥接器会沿用这种写法。如果同时有 `servers` 和 `mcpServers`，桥接器不会改动文件。

**Nanocoder。** 生成的条目把 `toolTimeout` 设为 `620000`，也就是 620 秒。想不限时，请手动改成 `0`。已发布的 1.32.0 软件包不会读取 `toolTimeout`，所以等待较久时，仍可能因客户端自带的时限提前结束。

**Command Code。** 添加的条目只对你在当前项目里有效。想在所有项目里使用，在添加命令的服务名前加 `--scope user`。Windows 上的命令是 `cmdc`，macOS 和 Linux 上是 `cmd`。它连续 80 秒收不到进度才会停止等待。`bridge_wait` 会定时报进度，所以不用另外设置。

### 以前用过 `junie` 这个名字

在 0.5.14 之前，`junie` 指向 `jetbrains-ai`，现在改为指向 `junie-cli`。`jetbrains` 仍然指向 `jetbrains-ai`。

替换用旧名字添加的条目时，文件和参数要与当时一致。如果用 `--name` 改过服务名，每条命令都要带上。

```sh
node dsh-bridge.mjs init --client jetbrains-ai --config "$HOME/.junie/mcp/mcp.json" --remove --lang zh
node dsh-bridge.mjs init --client junie-cli --config "$HOME/.junie/mcp/mcp.json" --dry-run --lang zh
```

核对无误后，把 `--dry-run` 换成 `--write`。也可以保留旧条目，手动补上 `"timeout": 620000`。缺少这个值时，Junie CLI 可能等 60 秒就放弃。

想沿用旧名字下保存的授权，在新命令里加上 `--remembered --profile jetbrains-ai`。

这个文件只供 Junie 使用。JetBrains AI Assistant 要另外设置：在 IDE 里打开 Settings | Tools | AI Assistant | Model Context Protocol (MCP)，点 Add，粘贴 JSON 配置，再点 Apply。

## 已停运或停止维护的客户端

| 客户端 | 情况 | 怎么处理 |
| --- | --- | --- |
| iFlow CLI `iflow` | 2026-04-17 停运 | 不再使用已安装的版本时，移除条目。 |
| Roo Code `roo-code` | 2026-05-15 停运 | 移除条目。官方建议改用 Zoo Code 或 Cline，这里有 `cline` 的模板。 |
| Amazon Q CLI `amazon-q` | 2025-12-08 起停止维护 | 已安装的仍可使用。[官方建议](https://github.com/aws/amazon-q-developer-cli)改用 Kiro CLI，这里有 `kiro` 的模板。 |
| Continue `continue` | 2026-06-19 起停止维护 | 已安装的仍可使用，2.0.0 是[最后一版](https://github.com/continuedev/continue)。 |

四款都保留在清单里，方便找到并移除旧条目。沿用添加时的参数，把 `--write` 换成 `--remove`。

```sh
node dsh-bridge.mjs init --client iflow --config "$HOME/.iflow/settings.json" --remove --lang zh
node dsh-bridge.mjs init --client roo-code --config "<PROJECT>/.roo/mcp.json" --remove --lang zh
```

桥接器只移除内容完全对得上的条目。如果你改过它，或客户端给它加了停用标记，请手动删掉 `dsh-bridge`，保留其他服务。移除条目不会撤回 DSH 里的授权。

## 其他常用客户端

| 客户端 | 选用哪段输出 |
| --- | --- |
| T3 Code | 在 T3 的 Settings → Tools 里添加，或把 `mcpServers.dsh-bridge` 合并到 T3 数据目录（默认 `~/.t3`）里的 `userdata/settings.json`。然后在开着的对话里选 Restart agent session，重开智能体会话。 |
| Cursor | 想在所有项目里用，就点「写入配置」。只想用在一个项目，就合并到该项目的 `.cursor/mcp.json`。 |
| Claude Code | 默认打印只对当前用户、当前项目生效的添加命令。加 `--project` 可打印共享的 `.mcp.json` 配置。 |
| Neovim | 使用 `mcphub-nvim`，合并到 `~/.config/mcphub/servers.json`。Avante 和 CodeCompanion 共用这一接入方式。mcphub.nvim 默认 60 秒就停止等待，[可以延长](#长时间等待)。 |
| Trae | 合并到项目的 `.trae/mcp.json`，再到 Trae 的「设置 > MCP」打开「启用项目级 MCP」并确认。没打开时，Trae 不读项目配置。 |
| Augment | 编辑器插件请打开设置面板的 MCP 部分，点 Import from JSON 粘贴配置。`~/.augment/settings.json` 是 Auggie CLI 的配置。 |
| OpenCode | 只复制一段。用 V1，或两版共用一份配置时选第一段。只用 V2 且已有 `mcp.servers` 时选第二段。V1 会忽略第二段里的时限，可能中断 `bridge_wait`。 |
| 通用 MCP | 按客户端要的外层结构选，只复制一段。 |

## 改名或换了位置的客户端

`--client` 后面的 ID 没变，以前的命令照常能用。

| 客户端 | 需要知道的事 |
| --- | --- |
| Cursor `cursor` | 现名 Grok Build 桌面版，配置文件没变。终端版 Grok Build 读另一份文件，请用 `grok-build`。 |
| Windsurf `windsurf` | 现名 Devin Desktop。「写入配置」会写到新位置 `~/.config/devin/mcp_config.json`，Windows 是 `%APPDATA%\devin\mcp_config.json`。旧文件 `~/.codeium/windsurf/mcp_config.json` 默认不再读取。只有旧文件里有桥接条目时，面板会标「需检查」，点「写入配置」加到新文件就好。旧条目可以删掉。 |
| CodeBuddy `codebuddy` | 现名 WorkBuddy Code。编辑器只读 `~/.codebuddy/mcp.json`。命令行版优先读 `~/.codebuddy/.mcp.json`，没有它才读 `mcp.json`。两份都在时，面板一次写一份，写好后点「继续写另一份」。另一份写好之前，面板标的是「要更新」。两份各有自己的「撤回」，互不影响。只有 `.mcp.json` 时，面板只写这一份，编辑器看不到桥接器。要在编辑器里用，请用终端命令也加到 `mcp.json`。 |
| VS Code Copilot `vscode-copilot` | 「写入配置」会写到 `~/.copilot/mcp-config.json`。Copilot CLI 也读这份文件，所以给其中一款授权并写入，两款就都能用。再打开另一款时，面板会说不用再写。两款用的是同一份授权，派出的任务都显示写入那款的名字，例如「来自 copilot-cli」。撤销这份授权，两款都会断开。授权撤销后，或者它给了别的对话时，在另一款点「写入配置」，面板会先说明要换掉哪份授权，确认后两款都改用这一款的授权。只想用在一个项目，就合并到项目根目录的 `.mcp.json`。项目里的 `.vscode/mcp.json` 是旧位置，里面的桥接条目请删掉，免得重复。 |
| Void `void` | 新版 Void 不读旧版的配置，也没有填写命令的地方。先把桥接器加到 Claude Code、Codex 或 Cursor，再到 Void 的 Settings → Plugins → In your other apps 里添加。 |

## 连接器测试覆盖的范围

测试模拟 Hermes、Pi、Oh-My-Pi、OpenClaw、ZeroClaw、Claude Code、Codex、Cursor、T3、OpenCode、Goose 和 VS Code Copilot 共 12 种客户端。测试读取生成的配置，通过 MCP 标准输入输出分别启动打包后的真实连接器，连接真实的桌面主机代码（模型回答由测试模拟），检查任务执行、工作区限制、权限隔离和撤权。用户软件的实际安装、界面加载和真实订阅执行需要单独验证。

## 分开管理配对记录

T3 在 DSH 面板选「记住这台电脑」。其他客户端用[面板最上面的表单](PROFILE-REMEMBER-GUIDE.zh-CN.md#在-dsh-面板添加工具)授权。只有 T3 可以开启并行工作会话。若只让 T3 在某个项目自动连回，请先[为 T3 记住本机](LIVE-BRIDGE.zh-CN.md#记住本机并开启并行)，再填入项目绝对路径。

```sh
node dsh-bridge.mjs init --client t3 --remembered --workspace "<PROJECT>" --lang zh
```

- 面板可以保存 T3 和你添加的其他工具，并在「已授权的工具」里列出它们。`node owner-device.mjs status --all-profiles` 也能列出。加了 `--remembered` 的其他模板会按客户端 ID 或 `--profile` 指定的名字查找独立记录，找不到就转为手动配对，不会借用 T3 的记录。生成配置也不会创建记录。
- 同一个 DSH 数据目录下，同名配置共用记录。需要分开授权时请用不同名字。名字长 1–32 位，可含小写字母、数字、点、下划线和短横线，以字母或数字开头。不能连用点或以点结尾，也不能用保留名 `t3`、`default` 和 Windows 设备名。
- `--workspace` 只允许连接器在该目录及其子目录中自动重连，按实际工作目录解析。超出范围或无法核实时改用手动配对。这个选项不授予文件访问权限。`--workspace` 和 `--profile` 都需要 `--remembered`。
- 先在授权的宿主上撤权，再按 `init` 的移除说明删除条目并重新加载客户端。只删配置仍会保留授权。不要在配置之间复制配对记录。

## 可选的本机互桥

**实验功能。** `peer` 子命令让两个本机命令行程序互发任务，不经过 DSH。它按需加载 `peer-bridge.mjs`。普通桌面连接不会启动互桥监听，DSH 桌面端也不收发互桥任务。这里的两个本机进程单独配对，与 DSH 的六位码无关。

### 预览步骤并检查本机设置

运行 `node dsh-bridge.mjs peer help --lang zh` 查看用法。模板按当前系统打印示例，也可以用 `--platform win32` 选 PowerShell，或用 `--platform posix` 选 macOS 和 Linux。模板本身不写文件。输出中含实际发送命令，请逐步选用。

第二条命令中的路径都要换成本机绝对路径。Windows 先在「属性 → 安全」确认只有自己能访问私有目录，再给检查和后续每条操作该目录的命令追加 `--private-dir-verified`。macOS 和 Linux 的目录权限设为 `0700`。

```sh
node dsh-bridge.mjs peer acp-template --instance alpha --peer beta --alias beta --peer-alias alpha --billing local --lang zh
node dsh-bridge.mjs peer check --dir "<PRIVATE_DIR>" --instance alpha --peer beta --direction out --cwd "<PROJECT>" --acp-cmd "<LOCAL_ACP_PROGRAM>" --json --lang zh
```

`peer check` 只在本机离线读取，检查 Node、私有目录、配对、授权方向、记录的计费来源和未结束的工作。可选的 `--cwd` 和 `--acp-cmd` 用来检查工作区和程序路径。检查不会运行程序、新建数据库或启动监听。配对后，建议命令会填入本机实例编号。首次配对被拒不会留下空文件，导出密钥也不能覆盖桥接器自己的数据。

- `CHECK_NEEDS_ACTION`（退出码 1）会给出 `checkStatus` 和 `nextSteps`。首次使用可能看到 `not_paired`，先核对目录，需要授权时再配对。若为 `needs_attention`，先核对等待确认的撤权和结果不明的任务。
- `CHECK_READY`（退出码 0）表示本机检查通过。还要单独确认接收端和实际计费方式。已有授权时跳过下文的配对命令。

### 授予单向权限并预览

第一行会写入从 `alpha` 到 `beta` 的单向授权。每一对进程在项目外单设一个私有目录。先核对接收程序的计费方式，完全本地执行才选 `local`，已确认走订阅才选 `subscription`。命令行拒绝实际按量派发。

```sh
node dsh-bridge.mjs peer pair --dir "<PRIVATE_DIR>" --instance alpha --peer beta --direction out --workspace "<PROJECT>" --billing local
node dsh-bridge.mjs peer status --dir "<PRIVATE_DIR>" --json
node dsh-bridge.mjs peer send --dir "<PRIVATE_DIR>" --to beta --peer-alias beta --cwd "<PROJECT>" --text "Summarize the README" --dry-run
```

配对后核对两端的六位核对码，再运行一次 `peer check`。发送预览会显示目标、目录、计费来源和正文长度，无需接收端在线，也不发送任务。

**需要接收实际任务时**，在另一个终端启动接收端，把程序占位符替换为可信的 ACP 程序绝对路径。在该程序自身的设置里把权限限制为只读指定工作区。接收端会使用空的 `PATH`，可重复传入 `--acp-arg` 添加必要参数。

```sh
node dsh-bridge.mjs peer serve --dir "<PRIVATE_DIR>" --instance beta --alias beta --peer alpha --peer-alias alpha --cwd "<PROJECT>" --acp-cmd "<LOCAL_ACP_PROGRAM>"
```

确定执行任务后才从发送命令中去掉 `--dry-run`。实际执行可能消耗额度。反向发送还需授予相应方向的权限（从 alpha 看是 `in` 或 `both`），并交换双方角色启动接收端。

**撤回授权。** 以下命令撤回出站授权。改用 `both` 可撤回两个方向。核对结果后用 Ctrl+C 停止接收端。

```sh
node dsh-bridge.mjs peer revoke --dir "<PRIVATE_DIR>" --peer beta --direction out
node dsh-bridge.mjs peer status --dir "<PRIVATE_DIR>" --json
```

`REVOKE_PENDING` 表示本机已撤权，对端尚未确认。重试前请先到接收端核对未结束的任务。只停止监听会保留授权。

撤回接收授权后，发送端重新上线才能清掉待确认。仍有任务未确认停止时，这个方向继续暂停。结果回传遇到短暂故障时，接收端在约 1.5 秒内最多重试三次，再由原有的 60 秒检查找回结果。撤权立即停止重试。

# 让每个客户端各自免码连回

[English](PROFILE-REMEMBER-GUIDE.md) · **简体中文** · [客户端指南](MULTI-HARNESS-GUIDE.zh-CN.md) · [配对与任务](LIVE-BRIDGE.zh-CN.md) · [安装](DEPLOY.zh-CN.md)

客户端每次连接 DSH，通常都要输入六位码。你可以为某个客户端保存授权，以后它就能直接连回，重启 DSH 后也一样。每个客户端用自己的名字保存，这个名字叫**配置名**（命令里的 `--profile`）。Cursor、Hermes 和 T3 可以连到同一个 DSH 会话，各自的授权和任务列表互不共用。

本文适用于 **Harness Bridge 0.6.6**。在[连接器目录](DEPLOY.zh-CN.md#找到-node-和连接器)运行 `node dsh-bridge.mjs --version` 可以查看你的版本。0.6.4 以前的版本也能这样保存授权，但不能在面板里写入工具的配置。

**用的是 T3 Code？** 直接在 DSH 面板选「记住这台电脑」，[按 T3 的步骤操作](LIVE-BRIDGE.zh-CN.md#记住本机并开启并行)。

## 在 DSH 面板添加工具

DSH 开着就能操作，不需要先完成任务，也不用填会话别名或输六位码。

1. 打开要让这个工具使用的主会话，点输入栏的「桥接」。模型须是「Flash 1214 · 智能订阅」，权限须是「仅可查看」或「工作区内修改」。完全权限的会话不能授权。
2. 面板最上面就是「连接一个编程工具」表单。已经有工具授权时，表单收成清单下面的一行「再加一个工具」。本机装了的工具排在最前面。
3. 选一个名称，例如 `cursor`，也可以自己输入。输入 `Kilo Code` 这样的产品名时，点输入框下面给出的匹配项。
4. 选「只能查看」（默认）或「可发单」。只能查看时，工具能看连接状态，不能发任务。
5. 点「授权给当前会话」。这个工具会出现在「已授权的工具」里，有自己的「设置 cursor」和「撤销」。
6. 「设置 cursor」会自动展开。点「写入配置」，[把配置写进工具](#在面板写入配置)。没有这个按钮时，复制显示的命令到终端运行，Windows 请用 PowerShell。它只打印要添加的配置，不会改文件。
7. 重启工具，让它调用一次 `bridge_health`。面板顶部会从「等 cursor 连上」变成「已连接 cursor」。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-first-look-zh-dark.png">
  <img src="assets/dsh040-0604-first-look-zh.png" alt="「连接一个编程工具」表单，有名称输入框、本机找到的工具和各自的标记、「只能查看」和「可发单」选项，以及「授权给当前会话」按钮" width="640">
</picture>

*表单里找到了五款工具，其中两款已有桥接配置，需要处理。[各个标记的意思](MULTI-HARNESS-GUIDE.zh-CN.md#预览配置)。*

工具里如果已有手动配对用的桥接条目，请用新条目替换。以后还要用这个按钮或命令时，再展开「设置 cursor」就行。

面板不会覆盖已保存的授权。要改权限，先撤销再重新添加。没看到这张表时，先确认打开的是主会话而不是工作会话，再确认桥接插件是新版。

## 在面板写入配置

「写入配置」支持 39 款工具，写的是你用户目录里的配置，所以在每个项目里都能用。第一次点击不会写任何东西。

1. **预览。** 面板会显示要改哪个文件、加入什么内容。工具里已有旧的桥接路径时，还会对照显示新旧两个路径。旧条目只是缺少时限时，会写明要加哪一项。
2. **确认。** 点「确认写入」，更新旧条目时按钮是「更新配置」。已有的文件会先备份到同一目录的 `<文件>.dsh-bridge-<id>.bak`，其他设置不受影响。
3. **重启工具**，让它读到新配置。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-write-preview-zh-dark.png">
  <img src="assets/dsh040-0604-write-preview-zh.png" alt="Cursor 的预览，显示将新建的文件、将加入的内容，以及「确认写入」和「取消」按钮" width="640">
</picture>

*Cursor 的预览。这时还没有写入任何东西。*

「撤回」只移除刚加入的那一条，或把旧条目换回来。文件如果是桥接器新建的，撤回时会删掉。撤回在 DSH 重启前有效。如果那一条之后又被改过，或者在更新旧条目之后文件有任何改动，就不会动文件。过了这个时候，可以在终端用 `--remove`，或用备份恢复。备份里可能有其他服务的设置，请妥善保管。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-write-config-zh-dark.png">
  <img src="assets/dsh040-0604-write-config-zh.png" alt="写好 Cursor 配置后的面板，显示写入的文件、重启 Cursor 的提醒和「撤回」按钮" width="640">
</picture>

不能安全改动时，桥接器不会碰文件，并会说明原因。

| 面板的提示 | 怎么处理 |
| --- | --- |
| 没找到配置目录 | 装好这个工具，打开一次，再试。 |
| 文件里有注释或尾逗号 | 自动写入会丢掉它们。改用终端命令，把打印出来的条目手动合并进去。 |
| 环境变量或工具自己的配置改了存放位置，面板无法确定在哪 | 在终端命令末尾加 `--config <文件> --write`，自己指定文件。`CODEX_HOME`、`HERMES_HOME`、`XDG_CONFIG_HOME` 这类常见变量，只要 DSH 能读到，桥接器会自动跟随。 |
| 同时存在多份配置文件 | 只留一份，或手动合并。CodeBuddy 的两份各有用处，[面板会逐份写](MULTI-HARNESS-GUIDE.zh-CN.md#改名或换了位置的客户端)。 |
| 已有设置不同的 `dsh-bridge` 条目 | 对照打印出来的条目，自己修改或删除。 |
| 文件只读、被占用，或经过了链接 | 改好权限，关掉占用它的程序，或手动合并。 |
| 预览之后文件有变化 | 点「重新预览」。 |

如果这类变量只在终端里设过，DSH 读不到。确认之前，请核对预览里的路径。

**这 16 款没有「写入配置」按钮。** `claude-code`、`t3`、`trae` 和 `roo-code` 仍可以用终端命令[写入你指定的文件](MULTI-HARNESS-GUIDE.zh-CN.md#指定文件写入与撤销)。`goose`、`droid`、`openhands`、`mistral-vibe`、`pi`、`letta-code`、`command-code`、`zed`、`cherry-studio`、`nanoclaw`、`picoclaw` 和 `generic` 需要手动添加打印出来的配置。

## 用命令行保存客户端

这种方式要先退出 DSH，还需要一笔已完成的任务。下面以 Cursor 为例。请在连接器目录用 [DSH 自带的 Node 24](DEPLOY.zh-CN.md#找到-node-和连接器) 运行命令。如果 DSH 使用自定义数据目录，先把 `DSH_HOME` 设为该目录。

1. **先完成一笔任务。** [手动配对 Cursor](LIVE-BRIDGE.zh-CN.md#手动配对)，允许它发送任务，然后在主会话里跑一笔小任务。等状态变成 `completed`，记下任务编号。T3 在同一主会话里完成的任务也可以用。并行工作会话里的任务，以及已单独保存的客户端发出的任务，都不能用。
2. **彻底退出 DSH。** 只关窗口的话，它可能还在托盘里运行。
3. **保存授权。** 把 `<JOB_ID>` 换成你的任务编号。

   ```sh
   node owner-device.mjs remember "<JOB_ID>" --profile cursor --allow-send
   ```

   成功时会看到：

   ```json
   {"profile":"cursor","remembered":true,"allowSend":true,"changed":true}
   ```

4. **更新 Cursor 的配置。** 旧条目如果是用 `--write` 添加的，先用相同参数移除，再预览新条目。

   ```sh
   node dsh-bridge.mjs init --client cursor --config "<PROJECT>/.cursor/mcp.json" --remove
   node dsh-bridge.mjs init --client cursor --remembered --config "<PROJECT>/.cursor/mcp.json" --dry-run
   ```

   核对无误后，把 `--dry-run` 换成 `--write`。如果平时手动改配置，运行 `init --client cursor --remembered`，用打印出来的条目替换旧条目。

5. **重开 DSH，重新加载 Cursor。** 让 Cursor 调用 `bridge_connection({})`。看到 `paired: true`，就说明它没有输码也连上了。

**还要保存别的客户端？** 同一个会话里可以重复使用这个任务编号，所以手动配对只需做一次。换个名字，重复第 2 到第 5 步即可。

加了 `--remembered` 后，`init` 会用客户端 ID 作为配置名，所以 Hermes 存成 `hermes`，Codex CLI 存成 `codex`。想用别的名字时，在 `remember` 和 `init` 里写同一个 `--profile <名称>`。

如果这个名字下没有保存授权，客户端会照常要求输码，不会借用 T3 的授权。

## 选择客户端能做什么

| 面板选项 | 命令行选项 | 客户端能做的事 |
| --- | --- | --- |
| 可发单 | `--allow-send` | 发送任务，读取自己的结果，取消自己的任务。 |
| 只能查看 | `--read-only` | 检查是否已连接。不能发任务，也看不到任何任务。 |

面板默认选「只能查看」，命令行必须写明其中一个。无论选哪个，DSH 自身的文件权限仍然有效。

## 查看保存了哪些

在 DSH 打开「桥接」。「已授权的工具」会列出每个工具的名称、权限、所属会话，以及有没有连上。连着一个工具时，面板顶部会写出它的名称，例如「已连接 cursor」。连着几个时，只写有几个。任务列表里每笔任务都标着是谁派的，例如「来自 cursor」，可以在那里取消。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dsh040-0604-tools-zh-dark.png">
  <img src="assets/dsh040-0604-tools-zh.png" alt="面板列出三个已保存的工具，每个都有权限、是否连接和「撤销」按钮" width="640">
</picture>

*Claude Code 只能查看连接状态。Codex 和 Cursor 可以发任务，现在都连着。名称都是测试数据。*

也可以用下面的命令查看，DSH 运行时也能用。

```sh
node owner-device.mjs status --all-profiles
node owner-device.mjs status --profile cursor
node owner-device.mjs status
```

第一条列出所有单独保存的客户端，第二条只查一个。第三条查 T3，它不在前面的列表里。

```json
{"profiles":[{"profile":"cursor","remembered":true,"allowSend":true}]}
```

出现 `"unreadable": true` 表示记录已损坏，不能使用。面板里会显示「记录已损坏」。在面板点「清理」，或运行 `forget --profile <名称>` 清掉，再重新保存。

## 停掉一个或全部

| 你想做什么 | 怎么做 | 哪些不受影响 |
| --- | --- | --- |
| 只停一个客户端 | 在面板里点它旁边的「撤销」，或运行 `node owner-device.mjs forget --profile cursor`。DSH 可以开着。 | T3 和其他单独保存的客户端。 |
| 不让 T3 自动连回 | 在 DSH 选「管理连接 → 撤销记住本机」，或运行 `node owner-device.mjs forget`。 | 所有单独保存的客户端。 |
| 停用当前会话，并撤掉所有单独保存的客户端 | 在 DSH 选「管理连接 → 停用桥接」。按钮也可能显示「停用并撤销全部授权」或「停用并撤销其他工具的授权」。 | T3 已保存的授权。T3 正用它连着本会话时例外，会一起撤销，确认框会写明。单独去掉它，用「撤销记住本机」。 |

**它影响的不止当前会话。** 这台电脑上连到其他会话的客户端，只要是单独保存的，也会一起撤掉。确认框会先把它们列出来。重启后这些授权不会恢复。

「撤销」和「清理」点了就生效，没有二次确认。如果这个工具有任务结果不明，面板会写明去哪个会话核实。

无论用哪种方式，还没开始的任务都会取消，正在运行的任务会收到停止请求。请到会话里核对已经做了哪些改动。

只在客户端里删掉配置条目，不会撤销授权。

## 会话被暂停时

有时桥接器无法判断任务是否做完，比如 DSH 意外关闭。这笔任务会标为「待核实」。在你核对之前，任何客户端都不能在这个会话里开始新任务，以免第一笔任务情况不明时，另一个客户端又去改同样的文件。

其他客户端会收到 `SESSION_MUST_RECONCILE`，但不会知道是哪个客户端、哪笔任务引起的。

1. 在 DSH 打开主会话，再打开「桥接」。面板会列出每份授权下最早一笔待核实的任务。核实后再查看下一笔。
2. 检查会话和文件，确认工作已经停止。
3. 在这笔任务上点「已停止，继续会话…」，再点「我看过了，已停止」。还有其他待核实的任务，就逐笔处理。有两笔或更多时，「批量核实…」会把它们列在一起。

这样做不会重发任务，也不会把它标成已完成。撤销后重新保存客户端也不能解除暂停。只有你能在 DSH 面板里解除。

## 更换权限或会话

在面板里先撤销这个工具，再打开要用的会话，按需要的权限重新添加。

用命令行时，退出 DSH，先撤销，再重新保存。要换会话的话，先在新会话里手动配对，再用那里已完成的任务编号。

```sh
node owner-device.mjs forget --profile cursor
node owner-device.mjs remember "<JOB_ID>" --profile cursor --read-only
```

用同一个名字重新保存到同一个会话后，每笔新任务都要用新的 `requestId`。已经发送过的请求号不会再执行一次。

## 名字怎么取

- 长度 1 到 32 位，可用小写字母、数字、点、下划线和短横线，以字母或数字开头。
- 不能连用两个点，也不能以点结尾。
- `t3`、`default` 和 `con` 这类 Windows 设备名是保留名。
- 每个客户端用不同的名字。两个客户端同名，就会共用一份授权和任务列表。

## 只有 T3 能做的事

并行工作会话仍然只有 T3 可用。单独保存的客户端在主会话里工作，一次处理一笔任务。如果它用 `sessionId: "new"` 要求新建工作会话，会收到 `PARALLEL_OFF`。

主会话的上下文是共用的。各客户端的任务分开列出，但会话里的文字可能影响后面的回答，不管是谁发的。私密的事请另开一个会话。

## 卸载之前

1. 在主会话选「停用桥接」，并核对正在运行的任务。
2. 运行 `node owner-device.mjs status --all-profiles`。对仍列出的每个名字，运行 `node owner-device.mjs forget --profile <名称>`。
3. 运行 `node owner-device.mjs forget`，清除 T3 的授权。
4. 从每个客户端里删掉 `dsh-bridge`，再[卸载桥接器](DEPLOY.zh-CN.md#卸载桥接器)。

## 常见提示

| 提示 | 怎么处理 |
| --- | --- |
| 这个名称已有授权或记录 | 面板没有改动。先撤销或清理这个名称。列表里没有它时，换个名称。 |
| 工具标着「要更新」 | 它的配置还指向旧连接器，或者[缺少时限](MULTI-HARNESS-GUIDE.zh-CN.md#长时间等待)，等得久时会被中断。点「写入配置」，再点「更新配置」。 |
| 工具标着「需检查」 | 它的桥接条目可能已停用、缺少设置或指向别处。也可能是文件读不了、在网络路径上，或者工具现在用的是另一份配置。请打开它的配置核对，`node doctor.mjs --clients --detected` 会说明原因。 |
| 授权没有保存 | 这个工具没有获得权限。检查磁盘空间和文件夹权限后再试。 |
| `DESKTOP_RUNNING` | 彻底退出 DSH 后重试。`status` 和 `forget` 在 DSH 运行时也能用。 |
| `CONFIRMED_LIVE_JOB_REQUIRED` | 换成主会话里已完成任务的编号。任务须由 T3 或手动配对的客户端发出。 |
| `FORGET_EXISTING_FIRST` | 这个名字已保存了别的会话或权限，先运行 `forget --profile <名称>`。 |
| `INVALID_PROFILE` | 按上面的规则换一个名字。 |
| `USAGE` | 检查参数。`remember` 必须带 `--allow-send` 或 `--read-only`。 |
| `DEVICE_MAINTENANCE_FAILED` | 核对 `DSH_HOME` 是不是 DSH 正在使用的目录，以及它是否属于当前账户。 |
| 客户端仍然要求输码 | 对比客户端配置里的名字和 `status --all-profiles` 的结果，两者必须一致。 |

## 测试状态

- **自动测试**覆盖保存、撤销和连回单独命名的工具，以及配置的写入、拒绝和撤回。测试用的是 DSH 的连接和任务代码，模型由替身代替。
- **Linux 上真实的 DSH 0.4 窗口。** 在里面实际保存过授权，预览并写入过配置，连上过工具，也列出并取消过它派的任务。工具由测试程序扮演。
- **DSH 关闭或崩溃以后**，在真实的 DSH 0.3 和 0.4 窗口里，保存过的工具都能自己连回，不用先点开对话就能派下一笔。被崩溃打断的任务会等你核实，没有重新执行。
- 没有在真的 Mac 上测试过。

各版本的记录见[分版本验证结果](VERIFICATION.md)。

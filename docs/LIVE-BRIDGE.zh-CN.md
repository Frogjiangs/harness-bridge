# 配对 DSH 会话并发出任务

[English](LIVE-BRIDGE.md) · **简体中文** · [安装指南](DEPLOY.zh-CN.md) · [其他客户端](MULTI-HARNESS-GUIDE.zh-CN.md) · [概览](../README.zh-CN.md)

**第一次用？** 先看[快速开始](../README.zh-CN.md#怎么装)，那条路更短，在面板里就能接上工具，不用输码。本页讲怎么用六位数字连接、怎么设置 T3 Code，以及每个调用做什么、任务怎么找回。

先在 DSH 打开一个空闲的项目对话。你发来的任务会接在这个对话的上下文后面，这个对话叫**主会话**，私人事项请另开对话。下文的 `bridge_*` 是 MCP 工具调用，由你的编程工具发出，通常是你在它的对话里让它这么做。只有 `node` 命令需要在终端运行。

<img src="assets/dsh040-0604-input-bar-zh.png" alt="DSH 对话的输入栏，左侧是权限菜单，右侧依次是「桥接」按钮和模型菜单" width="640">

*DSH 的输入栏。从左到右依次是权限（图中为「工作区内修改」）、「桥接」按钮和模型菜单。*

## 手动配对

1. **把桥接器加到工具里。** [装好插件](DEPLOY.zh-CN.md#安装桌面插件)，打开「桥接」，展开「T3 Code，或用六位数字手动配对 → 连接其他编程工具（55 款）」。本机装了的排在最前面，也可以按名称或别名搜索。选中后如果看到「写入配置」，点它，核对文件和改动，再点「确认写入」。没有这个按钮时，复制显示的命令到终端运行，它会打印配置，由你自己加进去。T3 Code 的命令是 `node dsh-bridge.mjs init --client t3`。最后重启你的工具。
2. **准备会话。** 在 DSH `0.3.0-rc.2` 或 `0.4.0-rc.1` 打开普通的本机项目对话。模型选 Smart Flash 的「Flash 1214 · 智能订阅」，权限选「仅可查看」或「工作区内修改」。桥接器拒绝完全访问。
3. **启用桥接。** 点输入栏的「桥接」，展开「T3 Code，或用六位数字手动配对」。填会话别名，例如 `review`，点「启用桥接」，再点「复制连接名」。把完整连接名粘贴到工具的对话里，说“连上这个 DSH 会话”。工具会发出下面这个调用。

```text
bridge_pair({"alias":"<FULL_CONNECTION_NAME>"})
```

4. **亲自输入数字。** 工具会显示六位数字。请在十分钟内到 DSH 的「工具请求配对」里输入。如果工具只返回 `pending: true`，让它调用 `bridge_connection({})` 查看数字。不是你发起的请求，请拒绝。
5. **先选权限，再确认。** 默认只能查看。要让工具发任务，请先勾选「允许这个工具发送和取消任务」，再点「确认配对」。以后想改，要断开后重新配对。

| 面板显示 | 工具能做什么 |
| --- | --- |
| 只能查看 | 查看连接和任务状态，拿不到答案和任务标题。 |
| 可发单 | 发任务、读结果、取消任务、切换订阅线路。 |

这和第 2 步里的 DSH 权限是两回事，那一项决定 DSH 自己能怎么动你的文件。要核对连接，让工具调用下面两个工具。

```text
bridge_connection({})
bridge_health({})
```

确认 `paired: true`。只能查看的连接会显示 `allowSend: false` 或 `write: false`。若会话不可用，按 `diagnostics.next` 提示处理。**只想验证连接，到这里即可，无需发任务。**

临时授权默认空闲 5 分钟或累计 30 分钟失效。勾选「本次保持连接 12 小时」可延长到 12 小时，提前断开、停用或重启 DSH 也会失效。仅关闭面板仍保留授权。

## 发出一笔任务

每笔任务都用订阅额度。只有 Smart Flash 报告 `officialBalanceServesT3: false`，也就是确认不动用按量计费的 DeepSeek 官方余额，桥接器才会派单。这需要 Smart Flash 0.6.13 或更新版本。面板提示「Smart Flash 需要升级」时，升级之前不会发出任何任务。Smart Flash 里的「官方余额」开关只影响你自己在 DSH 里的对话，桥接器不会改它。

DSH 里的 Bridge 插件比连接器旧时，连接器每次派单前会先问它同一件事，得到明确回答才发。否则会提示升级 DSH 里的 Bridge。如果插件一时没有回答，会说明情况，稍后用同一个 `requestId` 再试即可。如果插件是 0.6.4 以前的，DSH 又是 0.4，派第一笔任务之前请先给对话起个名字，否则 DSH 可能会动用一次官方余额来起标题。

对话还没有名字时，桥接器会用任务第一行的开头给它起名，例如「总结一下 README」。没有名字的话，DSH 会把任务文字另外发给一个模型来起标题。这个名字会显示在 DSH 侧栏，第一行请不要写私密内容。已有的名字不会改。

工具往一个对话派过任务以后，DSH 在里面自己写的标题和时间线报告也只走订阅。走不了订阅就不写，你自己的对话不受影响。

获得发送权限后，可在配对会话里试一笔小任务。

```text
bridge_submit({"requestId":"readme-01","text":"用三点概括 README，不修改文件。"})
```

保存回执里的 `id`。将 `<JOB_ID>` 换成这个值，就可以看时间线或等待结果。

```text
bridge_status({"id":"<JOB_ID>","trace":true})
bridge_wait({"id":"<JOB_ID>"})
```

时间线分别显示排队、首次输出和完成时间。默认每次等待任务结束最多 55 秒，`timeoutMs` 最高为 600000。任务仍在运行或出现 `WAIT_UNCONFIRMED` 时，用原任务编号继续等。完整回复可以在 DSH 原对话里查看。

在 DSH 里也能跟进。打开「桥接」就能看到任务列表，按名称添加的工具派来的任务会标明来源，例如「来自 cursor」，旁边有单独的「取消」按钮。

| 字段 | 什么时候用 |
| --- | --- |
| `requestId` | 每笔新任务用新请求号。同一授权下原样重试会拿到原回执。沿用旧号但更改正文、目标会话或目录会发生冲突。 |
| `id` | 查询状态、查看进展、等待结果或取消任务时，用这个任务编号。 |
| `sessionId` | 省略时发到主会话。填 `"new"` 新开独立工作会话。追问时等前一笔结束，再用返回的会话编号。 |

## 记住本机并开启并行

**以下步骤适用于 T3 Code。** 其他工具用[面板最上面的表单](PROFILE-REMEMBER-GUIDE.zh-CN.md)保存授权，在主会话里一次处理一笔任务。只有 T3 可以开启并行工作会话。

1. 手动配对后先在主会话完成至少一笔任务。在 DSH 选择「管理连接 → 记住这台电脑」，允许发送并确认。
2. 运行 `node dsh-bridge.mjs init --client t3 --remembered` 重新生成配置。替换旧条目后重新加载 T3。旧条目若是用 `--write` 添加的，先把原命令换成 `--remove` 运行一次，再添加新条目。若只想在一个项目中自动重连，可以[限定工作区](MULTI-HARNESS-GUIDE.zh-CN.md#分开管理配对记录)。
3. 在「连接与授权」确认「T3 可以同时派多笔」已打开。`bridge_health` 里对应 `parallel.enabled` 和 `parallel.max`。默认并行上限为 4 个工作会话。可选最高 64 路的预设，也可跟随订阅容量。名额已满时，新任务排队等候。
4. 每个工作会话都要给完整指令和新请求号。新会话不带主会话的上下文，默认沿用配对项目的目录。想用别的目录，先打开「T3 可以自己选文件夹」，再传绝对路径 `cwd` 和 `sessionId: "new"`。这个开关在 `bridge_health` 里是 `parallel.folders`。若目录被拒绝，先核对项目和权限再继续。

```text
bridge_submit({"requestId":"review-01","sessionId":"new","text":"审查当前改动中可能引入的回归，不修改文件。"})
bridge_submit({"requestId":"tests-01","sessionId":"new","text":"列出覆盖当前改动的测试，不修改文件。"})
```

填入两笔任务各自返回的编号。用 `"any"` 等任一笔先返回，或用 `"all"` 等两笔都完成。

```text
bridge_wait({"ids":["<JOB_1>","<JOB_2>"],"until":"all"})
```

想亲自接手时，直接在工作会话里发消息。出现 `OWNER_JOINED` 后，桥接器停止向客户端转发后续回复，由你控制该会话。

## 中断后找回任务

先调用 `bridge_list({"open":true,"limit":100})`。若提交时没收到回执，用原请求号查询，例如 `bridge_list({"requestId":"readme-01"})`。换过会话或重新配对后，查到空列表也不能确定之前是否执行过。重试前先检查原对话。

| 看到的状态 | 下一步 |
| --- | --- |
| `waitingForUser` 或 `waitingNoClient` | 打开 DSH，在原对话里处理审批或提问，然后按原任务编号继续等待。 |
| `availableLines: 0` | 已接收的任务留在队列中。Smart Flash 0.6.14 及以上版本会报告空闲名额和 `workRoutesRestricted`。若线路受限，请核对哪些订阅可用于工作。 |
| `cancelled` 且有 `NOT_SENT` | 任务确定没有发出。仍需执行时用新请求号另发一笔。 |
| `uncertain` 或「待核实」 | 桥接器没能确认任务怎么结束的。点「去对话查看」，核对输出、项目文件和仍在运行的子任务。确认工作停止后，点「已停止，继续会话…」，再点「我看过了，已停止」。只有受影响的会话暂停。解除暂停不会重发任务，也不会把它标成已完成。 |
| 两笔或更多待核实 | 点「批量核实…」，在一张列表里查看。逐个核对对话后，点「解除 N 个会话的暂停」。暂时都不能恢复时，按钮显示「核实名单里的任务」。仍在忙的会话，或列表打开后又有变化的会话，会继续暂停。不会重发任何任务。 |
| `resultOmitted: true` | 单独查询该任务编号。若保存的回复已截断，到 DSH 原对话查看。 |

## 停止任务或撤回授权

| 目标 | 操作 |
| --- | --- |
| 取消一笔任务 | 点任务行的「取消 → 确认取消」，或调用 `bridge_cancel({"id":"<JOB_ID>"})`。运行中的任务可能先显示 `cancelling`。等最终状态返回，并核对已经发生的改动。 |
| 断开当前连接 | `bridge_disconnect({})` 结束这次连接。记住本机的授权仍然有效，已经发出的任务可能继续执行。 |
| 撤回 T3 自动连接 | 在「管理连接」选「撤销记住本机」。该授权下未发出的任务不再发出，运行中的任务会收到停止请求。手动配对仍然有效。 |
| 单独撤销一个工具 | 在面板里点它旁边的「撤销」。也可以运行命令，以 Cursor 为例是 `node owner-device.mjs forget --profile cursor`。其他工具和 T3 不受影响。 |
| 关闭本会话的桥接 | 选「管理连接 → 停用桥接」。有其他工具保存过授权时，按钮会显示「停用并撤销全部授权」或「停用并撤销其他工具的授权」，确认框会列出这些工具。它们在这台电脑上的授权都会撤销，连到其他会话的也一样。T3 正用记住的授权连着本会话时，它的授权也会撤销。否则会保留，确认框会写明，要去掉请用「撤销记住本机」。请在 DSH 核对运行中的任务是否停止。 |
| 彻底移除 | 先在桥接面板或用 `owner-device.mjs forget` 撤销所有记住的授权，再用 `peer revoke` 撤回[互桥方向](MULTI-HARNESS-GUIDE.zh-CN.md#可选的本机互桥)，然后[卸载](DEPLOY.zh-CN.md#卸载桥接器)。只删客户端条目会保留授权记录。 |

## 桌面端的 10 个工具

| 用途 | 调用方式 |
| --- | --- |
| 连接 | `bridge_pair` 发起手动配对。`bridge_connection` 查看权限和容量。`bridge_health` 给出下一步建议。`bridge_disconnect` 断开当前连接。 |
| 管理任务 | `bridge_submit` 提交任务。`bridge_cancel` 请求取消。`bridge_route` 查看订阅线路，确定要换线时才传 `pick`。 |
| 找回结果 | `bridge_status` 查询一笔或多笔任务。`bridge_wait` 等待进展或完成。`bridge_list` 用 `beforeId` 翻阅历史，用 `open: true` 和 `afterId` 翻阅未结束的任务。 |

用 `bridge_wait({id})` 等答案。要立即查看进展，用 `bridge_wait({id,after:0,timeoutMs:0})`，不返回答案正文。若回复里有 `more:true`，把 `cursor` 填入下一次的 `after`。任务结束后也能补查。0.6.4 之前，查进展要用单独的 `bridge_events` 工具。

## T3 MCP 配置示例

从下面选一种配置。运行 `node dsh-bridge.mjs init --client t3` 可以得到本机的真实路径，下面的路径只是示例。请把 Node、连接器、DSH 数据目录和工作区换成绝对路径。已有其他 MCP 服务时，只合并 `dsh-bridge` 这一项。

### 每次手动配对

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

### 记住本机

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs",
        "--remembered"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

### 只在指定项目自动连接

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "/usr/bin/node",
      "args": [
        "/opt/harness-bridge/connector/dsh-bridge.mjs",
        "--remembered",
        "--workspace",
        "/home/you/project"
      ],
      "env": {
        "DSH_HOME": "/home/you/.dsh"
      }
    }
  }
}
```

## 本机命令与排障

### 如何看懂面板状态

工具有权发任务时，面板会显示「可发单」。任务等待审批或答复时，`dshBusy` 仍可能为真。先在 DSH 里处理，再用原任务编号调用 `bridge_status`。

| 面板提示 | 接下来怎么做 |
| --- | --- |
| Smart Flash 需要升级 | 把 Smart Flash 升级到 0.6.13 或更新版本。已经是新版就重启 DSH。在这之前不会派单。 |
| 待更新 | 先刷新用量，再判断额度。 |
| 没读到用量，会自动再查 | 等待下一次读取。暂时没读到不代表余额为零。 |
| 额度用完 | 查看重置时间，或选另一个订阅。 |
| 密钥无效 | 在账号设置里更新密钥。 |
| 找不到模型 | 选择这个账号提供的模型。 |

### 客户端里找不到桥接工具

在项目根目录执行，把占位符换成连接器目录的绝对路径，通常是 `~/.dsh/connector/current`。把 `cursor` 换成你的工具，去掉 `--client cursor` 可查看全部 55 项，加 `--detected` 则只看本机找到的。

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients --client cursor
```

这条命令只读取配置文件，会查找 49 项，另外 6 项提示手动核对，不启动客户端。加 `--json` 后，每一项都有状态码。若看到 `config_visible`，先看 `advice`，再确认客户端已加载服务。若看到 `not_configured`，核对终端所在项目和用户配置目录。遇到 `unknown` 或 `manual_only`，请直接检查客户端设置。详见[诊断结果说明](MULTI-HARNESS-GUIDE.zh-CN.md#检查客户端配置)。

- **Hermes** 优先检查 `HERMES_HOME` 指定目录下的 `config.yaml`。未设置时，原生 Windows 用 `%LOCALAPPDATA%\hermes\config.yaml`，macOS 和 Linux 用 `~/.hermes/config.yaml`。为支持长时间等待，桥接条目中保留 `timeout: 620`。
- **Pi** 使用 `pi-mcp-adapter` 时保留 `"lifecycle": "keep-alive"`，避免懒加载模式空闲后关闭进程。使用内置 MCP 时去掉 `lifecycle`。**Oh-My-Pi** 使用自己的 `mcpServers` 条目，保留 `"type": "stdio"`。
- **Codex CLI** 需要在当前使用的 `config.toml` 中保留服务表和环境变量表。遇到同名服务时，先对照预览再改动。

[指定文件写入](MULTI-HARNESS-GUIDE.zh-CN.md#指定文件写入与撤销)支持 43 种模板。将原命令中的 `--write` 换成 `--remove` 可撤销完全匹配的条目。请妥善保管 `.bak` 备份。移除条目后授权仍然有效。

### 工具已加载但连接失败

在连接器目录用 [DSH 自带的 Node 24](DEPLOY.zh-CN.md#找到-node-和连接器) 执行，`DSH_HOME` 与桌面端保持一致。第一条检查已记住的 T3 能否连上，第二条还会显示一笔任务的时间线。临时配对时，将 `--remembered` 换成带引号的完整连接名。

```sh
node doctor.mjs --remembered
node doctor.mjs --remembered --status "<JOB_ID>"
```

升级后若工具列表仍是旧版，请完全退出 DSH，重开 DSH 和客户端对话。用 `node dsh-bridge.mjs --version` 对照插件版本。面板里标「要更新」的工具还指向旧连接器，或者条目[缺少时限](MULTI-HARNESS-GUIDE.zh-CN.md#长时间等待)。点「写入配置」，再点「更新配置」。临时授权需要重新配对。发送新任务前，先按原编号查已有任务。

如果用的是独立的本机 ACP 接收端，可用 [`peer check` 和 `peer acp-template`](MULTI-HARNESS-GUIDE.zh-CN.md#可选的本机互桥)检查互桥配置或查看命令示例。桌面端配对仍在上文的面板里操作。

### 生成排障报告

一条命令就能生成可以贴出去的报告。在项目根目录运行，DSH 开着或关着都可以。

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --report --out doctor-report.md
```

默认只读取本机文件，不启动连接器，也不联网。报告会列出桥接器和 Node 的版本、系统、已保存授权的数量、哪些客户端配置里有桥接器，以及本机互桥的状态。**报告不含本机用户名、密钥、配对码、会话 ID 和聊天正文。贴出去之前请自己看一遍。**

如果问题出在连接或某笔任务上，可以让它同时连接 DSH 检查。运行期间可能占用一个连接位。

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --report --remembered --status "<JOB_ID>" --out doctor-report.md
```

| 选项 | 作用 |
| --- | --- |
| `--remembered` | 用已记住的 T3 连接，报告里多一节“连接和任务诊断”。 |
| `"<FULL_CONNECTION_NAME>"` | 对手动连接做同样的检查。不要把连接名本身贴到 issue 里。 |
| `--status "<JOB_ID>"` | 加上一笔任务的时间线。要和上面两项之一同时使用。 |
| 不加 `--out` | 直接在终端显示。 |
| `--json` | 输出 JSON，不加时是 Markdown。连接结果在 `live` 字段里。 |
| `--client hermes,pi` | 只检查这几款客户端。 |
| `--dsh-home "<DIR>"` | 读取指定的 DSH 数据目录。 |
| `--include-profile-names` | 用 `profile-1` 这样的编号逐个列出已保存工具的状态。默认只显示数量。 |

`--out` 会新建 `.md`、`.txt` 或 `.json` 文件，不覆盖已有文件，也拒绝写进 DSH 和互桥的数据目录。连接部分超过 64 KiB 时不写文件。退出码 `0` 表示报告已生成，里面仍可能写着 DSH 没连上，请看报告内容。`1` 表示连接检查没能完成，或报告没能保存。`2` 表示参数有误。检查没能完成时，报告照样会保存，并写明原因。

报告里若出现 `other_home`，说明应答的 DSH 用的是另一个数据目录。请把 `DSH_HOME` 设为 DSH 实际使用的目录，这里和工具的配置里都要改。

### 更新 DSH 后桥接器停用

如果 `node doctor.mjs` 显示 `host_incompatible`，说明这个版本的 DSH 缺少桥接器需要的接口。桥接器会保持停用，不接任务。请更新 Harness Bridge，再重启 DSH。已保存的授权和任务记录不会改动。

### 离线维护

运行两条 `ledger` 命令之前，先退出 DSH 和共用账本的其他宿主。下面三条分别查看默认设备状态、账本统计和旧事件清理**预览**。

```sh
node owner-device.mjs status
node owner-device.mjs ledger-stats --json
node owner-device.mjs ledger-compact --older-than-days 30 --dry-run --json
```

去掉 `--dry-run` 会立即删除符合条件的旧事件。活动任务和未核实的任务会跳过。若需离线撤销默认的本机授权，运行 `node owner-device.mjs forget`。它会保留其他独立配置的授权。用 `node owner-device.mjs status --all-profiles` 查看各份授权，用 `node owner-device.mjs forget --profile <名称>` 单独撤销。

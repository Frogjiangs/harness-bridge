<div align="center">

<a href="docs/assets/logo-dark.svg#gh-dark-mode-only"><img src="docs/assets/logo-dark.svg#gh-dark-mode-only" width="68" alt=""></a>
<a href="docs/assets/logo-light.svg#gh-light-mode-only"><img src="docs/assets/logo-light.svg#gh-light-mode-only" width="68" alt=""></a>

<h1>Harness Bridge</h1>

**让 T3 Code 在本机 DeepSeek Harness Desktop（DSH）里同时查报错、补测试，每件事各用一个工作会话。**<br>
在同一个面板看任务进度和订阅余量，随时接手或叫停。断线后按原号查结果，桥接器不会自动重发。

[![Release v0.4.102](https://img.shields.io/badge/Release-v0.4.102-2563EB?style=flat-square)](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102)
[![DSH 0.3 & 0.4](https://img.shields.io/badge/DSH-0.3%20%26%200.4-435571?style=flat-square)](#快速上手)
[![MIT License](https://img.shields.io/badge/MIT-License-0F766E?style=flat-square)](LICENSE)

[English](README.md) · **简体中文** · [快速上手](#快速上手) · [架构设计](docs/ARCHITECTURE.zh-CN.md) · [交互演示](https://frogjiangs.github.io/harness-bridge/) · [更新日志](CHANGELOG.zh-CN.md)

</div>

<a href="docs/assets/hero-overview-zh-dark.png#gh-dark-mode-only"><img src="docs/assets/hero-overview-zh-dark.png#gh-dark-mode-only" width="100%" alt="中文桥接面板显示各账号的订阅余量和任务进度，右侧是并行上限、目录权限和输入栏中的桥接入口"></a>
<a href="docs/assets/hero-overview-zh-light.png#gh-light-mode-only"><img src="docs/assets/hero-overview-zh-light.png#gh-light-mode-only" width="100%" alt="中文桥接面板显示各账号的订阅余量和任务进度，右侧是并行上限、目录权限和输入栏中的桥接入口"></a>

<p align="center"><em>点 DSH 输入栏的「桥接」，就能看到正在执行和排队的任务。本文截图里的任务和用量均为示例。</em></p>

## 一笔任务从发出到交回，桥接器做了什么

> 开两个工作会话。一个排查登录失败的原因，另一个给令牌刷新逻辑补测试。

Harness Bridge 是运行在本机的任务控制面。T3 通过标准输入输出（stdio）调用 MCP 连接器，连接器把任务交给 DSH 插件执行。
桥接器负责记账、排队、分配工作会话和收回权限，[Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) 负责选订阅账号和调度额度。

第一笔已经完成，第二笔刚写完文件，DSH 却在回传结果前意外退出。重启后，你可以按原号取回第一笔的结果。第二笔会等你核实，避免重复改文件、再花一次额度。

### 🧾 崩溃后查原任务，结果不明就暂停

[SQLite 任务账本](src/store.ts) 开启 WAL。登记、发出和结束时，桥接器用 `BEGIN IMMEDIATE` 开启写事务，以 `synchronous=FULL` 把关键状态写入磁盘。
账本用 `(scope, requestId)` 做幂等校验。同号请求的指纹一致就返回原任务，换了内容或目标会话就拒绝。
重启后，仍在排队的任务记为 `NOT_SENT`（未发出）。断流或崩溃后无法确定执行结果的任务记为 `uncertain`（待核实），**只暂停对应会话接新任务**，不自动重发。

### 🔐 本机通信不开 TCP 端口，工作目录按真实路径核对

连接器和 DSH 通过[本机 IPC](src/local-link.ts) 通信，不监听任何 TCP 端口，包括 `localhost` 上的 HTTP 端口。Windows 用命名管道，macOS 和 Linux 用权限为 `0600` 的 Unix 域套接字。
家目录太长导致套接字路径超过 103 字节时，双方会自动算出同一个私有短路径。每次握手用 **X25519 + HKDF-SHA256 + AES-256-GCM** 建立端到端加密通道，首次配对由你在 DSH 输入 6 位码。
[目录检查](src/folders.ts) 会解析符号链接，防止绕过限制。磁盘根目录、整个家目录和系统目录都不能用。工具配置下的 `worktrees` 目录只能选里面的具体项目。

### ⚡ 后台并行，你一开口就交还会话

记住本机并允许发单后，[工作会话池](src/workers.ts) 默认最多同时跑 **4 路**。固定档最高 64 路，也能跟随订阅名额自动调整。计算上限时先为你预留 1 路，并行开启时至少保留 1 个工作会话。
同一主会话下最多排队 256 笔，单个 T3 连接最多排 128 笔。轮到任务才开新会话，不切走你正在看的页面。
DSH 开始处理你在工作会话里发的消息时，就触发 **`OWNER_JOINED`**，后续回复不再转给 T3。取消任务时，桥接器还会沿[子智能体树](src/task-tree.ts)逐级请求停止。

### 🛡️ 个人对话能用官方余额，T3 只走订阅

搭配 **Smart Flash `v0.6.13+`**，即使你为日常对话打开了官方余额，T3 和它派出的子任务也只用订阅额度。

| 位置 | 如何把 T3 限定在订阅线路上 |
| --- | --- |
| MCP 接口 | `bridge_route` 只能指定订阅线路或恢复自动选择，T3 无法指定按量线路。 |
| DSH 宿主 | 依据 `officialBalanceServesT3: false` 检查派发资格。订阅用尽就停止派发，不切到官方余额。 |
| 桥接面板 | 只把订阅线路计入可用名额，显示等待原因和已知的额度重置时间。 |

[调度器](src/live-desktop.ts)从同一份线路快照读取并行名额和计费开关。快照最多缓存 5 秒，名额变化时立即失效。
面板根据 `accounts[].endpointIds` 把线路对应到具体账号，同一服务商下的多个账号也能分清。

## 安全边界与一键撤回

<a href="docs/assets/safety-gates-zh-dark.png#gh-dark-mode-only"><img src="docs/assets/safety-gates-zh-dark.png#gh-dark-mode-only" width="100%" alt="中文面板提示先核实任务是否已停止，管理连接菜单可撤销记住本机或停用桥接"></a>
<a href="docs/assets/safety-gates-zh-light.png#gh-light-mode-only"><img src="docs/assets/safety-gates-zh-light.png#gh-light-mode-only" width="100%" alt="中文面板提示先核实任务是否已停止，管理连接菜单可撤销记住本机或停用桥接"></a>

1. **配对默认只读。** 只有你勾选「允许 T3 发送和取消任务」，T3 才能派活。桥接器拒绝「完全权限」。
2. **新会话不继承聊天记录。** 它默认沿用主会话的目录，权限不高于主会话。允许 T3 自选目录需要单独授权。
3. **结果不明，先由你核实。** 点「去对话查看」，确认任务已停并核对文件改动，再点「我看过了，已停止」。这只解除暂停，原任务不会重跑。
4. **在「管理连接」里撤回授权。** 「撤销记住本机」会关闭自动重连，独立的手动配对仍有效。要全部收回，点「停用桥接」，拒绝新连接并请求停止在途任务。

要停某一笔，直接点任务旁的「取消」。只关面板或断开连接，任务可能还在跑。

## 毫秒级时间线与故障诊断

展开「详情」，沿着 **排队 → 开始执行 → 首个输出 → 已完成** 查看毫秒级时间线。

<a href="docs/assets/trace-diagnostics-zh-dark.png#gh-dark-mode-only"><img src="docs/assets/trace-diagnostics-zh-dark.png#gh-dark-mode-only" width="100%" alt="两笔任务的中文时间线。一笔排队 5 毫秒后开始执行，另一笔在首个输出前遇到限流。右侧列出订阅线路和宿主状态。"></a>
<a href="docs/assets/trace-diagnostics-zh-light.png#gh-light-mode-only"><img src="docs/assets/trace-diagnostics-zh-light.png#gh-light-mode-only" width="100%" alt="两笔任务的中文时间线。一笔排队 5 毫秒后开始执行，另一笔在首个输出前遇到限流。右侧列出订阅线路和宿主状态。"></a>

图中第一笔只排了 **5 ms**，开始执行后等了 **163 ms** 才看到首个输出，随后又用 **192 ms** 生成完回复。
第二笔排了 12 ms 就开始执行，却在首个输出前遇到 `HTTP_429`。这时要等线路解除限流，调高并行上限也无济于事。

[时间线](src/client/trace-model.ts)覆盖 **190+ 个公开错误码**，用中文或英文解释哪里出了问题、下一步怎么做。缺少的时间点会标成「未记录」，不会算作 0 毫秒。

| 面板提示 | 下一步 |
| --- | --- |
| 队列已满（`QUEUE_FULL`） | 这次未受理。等队列空出位置，再用原请求号和原文提交。 |
| 你已接手（`OWNER_JOINED`） | 去 DSH 对话看余下的回复，T3 不再接收后续内容。 |
| 结果待核实（`uncertain`） | 按原任务号查进度，再到对应会话确认是否已停。 |

### 断线后找回原任务

让 T3 用 `bridge_list({requestId:"原请求号"})` 查到任务号 `id`，再用 `bridge_status({id, trace:true})` 查看时间线。
如果换过主会话，先回到原会话核对。[中断处理步骤](docs/LIVE-BRIDGE.zh-CN.md#中断以后怎么收拾)

### 导出脱敏诊断报告

记住本机后，可在连接器目录里用 [DSH 自带的 Node 24](docs/LIVE-BRIDGE.zh-CN.md#本机命令怎么跑与排错) 导出报告。以 PowerShell 为例，把占位符换成实际路径和任务号。

```powershell
& "<DSH_NODE_24>" .\doctor.mjs --remembered --status "<任务号>" --export bridge-report.json
```

`doctor.mjs --export` 按[字段白名单](src/diagnostics.ts)生成新文件，保留版本、连接状态、阶段耗时、错误码和处理建议。
任务原文、回答、推理内容、配对码和本机路径都不写进报告。

面板、时间线和设置页点 **EN / 中文** 即时切换。命令行工具 `doctor.mjs` 和 `owner-device.mjs` 支持 `--lang en`、`--lang zh`，也可设置 `HB_LANG`。

## 工程规模与双代 DSH 实测

| 项目 | Harness Bridge v0.4.102 |
| --- | --- |
| 源码 | [48 个 TypeScript 模块](src/)（30,518 行），2 份以 `.hb-` 限定作用域的样式表。任务账本、调度核心和 4 个纯 UI 模型运行时均不依赖 `@deepseek-ai/*`。 |
| 自动化测试 | DSH `0.3.0-rc.2` 和 `0.4.0-rc.1` 各跑同一批 **337 份 Vitest 测试文件**，每代均为 **3,282 通过 / 0 失败 / 20 跳过**。 |
| 桌面窗口联测 | 搭配 Smart Flash `v0.6.13`，两代 DSH 共 **260/260 项通过**，覆盖并行发单、退出恢复、插件换版和宿主升级。 |
| 离线部署 | Windows、macOS、Linux 均可用 [deploy-desktop.mjs](scripts/deploy-desktop.mjs) 预检、备份和回退。指定固定连接器目录后，升级和回退会原子替换同版连接器文件。 |

## 快速上手

**Windows · macOS · Linux**<br>
DSH 0.3 系列从 `0.3.0-rc.2` 起支持，0.4 系列从 `0.4.0-rc.1` 起支持。

### 1. 下载并安装

先在 DSH 安装并启用 [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) 0.6.13 或更新版，添加至少一个可用的订阅账号。

从 [v0.4.102 发布页](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102) 下载以下两个文件，用 `SHA256SUMS.txt` 校验。

| 文件 | 怎么用 |
| --- | --- |
| `personal-harness-bridge-0.4.102.tgz` | 在 DSH 选「插件 → 添加插件 → 安装第三方插件」，选中此文件并启用。 |
| `connector-v0.4.102.zip` | 解压到 `DSH_HOME` 以外的固定目录，找到 `dsh-bridge.mjs`。 |

彻底退出 DSH（包括系统托盘）再打开。看到输入栏里的 **「桥接」** 就可以继续了。

### 2. 配置 T3 MCP

在 T3 项目的 MCP 设置里添加 `dsh-bridge`，首次连接用手动配对。替换两处路径，保存后重开 T3 会话。

- `<DSH_NODE_24>` 填 DSH 自带的 Node 24 可执行文件的绝对路径。[怎么找 Node 24](docs/LIVE-BRIDGE.zh-CN.md#本机命令怎么跑与排错)
- `<CONNECTOR_DIR>` 填 `dsh-bridge.mjs` 所在目录的绝对路径。Windows 路径可用 `/` 分隔。

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs"]
    }
  }
}
```

如果自定义了 `DSH_HOME`，请[在连接器的环境变量中填入相同路径](docs/LIVE-BRIDGE.zh-CN.md#t3-mcp-配置示例可直接复制)。

### 3. 输入 6 位配对码

你和 T3 共享主会话的上下文，建议为项目新开一个会话来配对。

1. 在 DSH 主会话里选 **「Flash 1214 · 智能订阅」**，权限选「只能查看」或「工作区内修改」。
2. 点 **「桥接」**，填入会话别名，点 **「启用桥接」**，复制完整连接名。
3. 把连接名发给 T3，让它调用 `bridge_pair`。在 10 分钟内把 T3 给出的 6 位码填回 DSH。
4. 首次配对默认只读。要让 T3 派任务，勾选 **「允许 T3 发送和取消任务」**，再点 **「确认配对」**。

**检查连接。** 把下面这句话发给 T3。检查本身不消耗 DSH 订阅额度。

> 用 `dsh-bridge` 调用 `bridge_connection` 和 `bridge_health`，告诉我现在能不能发任务。先别提交任务。

**试发第一笔任务。** 面板显示 **「已连接 T3 · 可发单」** 后，把下面这句话发给 T3。这一步会用到订阅额度。

> 用 `dsh-bridge` 读一下这个项目的 README，列出在本机启动项目的步骤，不改文件。

### 可选 · 自动重连与并行

在刚配对的主会话完成一笔任务后，打开 **「管理连接 → 记住这台电脑」**，选 **「可发单」** 并确认。
确认「T3 可以同时派多笔」已打开。用下面任一配置替换首次配对的配置，填好路径后重开 T3 会话。

**所有项目都自动重连**

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered"]
    }
  }
}
```

**只在指定项目及其子目录自动重连** · 将 `<PROJECT_DIR>` 换成项目的绝对路径。其他目录仍需手动配对。

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "<DSH_NODE_24>",
      "args": ["<CONNECTOR_DIR>/dsh-bridge.mjs", "--remembered", "--workspace", "<PROJECT_DIR>"]
    }
  }
}
```

试试并行。新会话没有之前的聊天记录，把每件事要用的背景写进任务。

> 用 `dsh-bridge` 新开两个工作会话。一个审查当前代码改动，另一个列出这些改动需要补的测试。都不要改文件。

## 文档与配套项目

其他支持 MCP stdio 的编程助手也能使用这个连接器。使用指南以 T3 Code 为例。

| 想了解什么 | 从这里开始 |
| --- | --- |
| 并行派单、续问、查结果和取消 | [日常使用与排障](docs/LIVE-BRIDGE.zh-CN.md) |
| 配对、任务状态迁移和订阅隔离 | [架构设计](docs/ARCHITECTURE.zh-CN.md) |
| 代码规模、双代 DSH 单测与 260 项实窗证据 | [验证矩阵（EN）](docs/VERIFICATION.md) |
| 离线安装、升级和回退到上一版 | [部署指南](docs/DEPLOY.zh-CN.md) |
| 订阅账号、线路选择和额度分配 | [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) |

## 卸载与许可

等任务结束并处理完「待核实」，在「管理连接」里先撤销记住本机，再停用桥接。
随后[删除 T3 配置和连接器，卸载 DSH 插件](docs/LIVE-BRIDGE.zh-CN.md#彻底撤回与卸载)。已有会话和任务记录默认保留。

[贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [MIT 许可](LICENSE)

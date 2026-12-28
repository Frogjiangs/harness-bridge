# Harness Bridge 架构

[English](ARCHITECTURE.md) · **简体中文** · [安装](DEPLOY.zh-CN.md) · [接入客户端](MULTI-HARNESS-GUIDE.zh-CN.md) · [发任务与找回结果](LIVE-BRIDGE.zh-CN.md) · [源码模块表](#源码模块表)

本文对应 **0.6.4 源码**。客户端配置告诉 MCP 客户端如何启动连接器。本机 DeepSeek Harness（DSH）桌面端的会话所有者决定连接能做什么。连接断开后，任务回执仍保存在本机，客户端可以凭回执找回结果，避免重复提交。

## 从搜索客户端到建立连接

桌面面板、命令行和[项目页](index.html)共用[同一份目录](../src/client-catalog.ts)。**55 项配置**包含 Generic MCP，别名归入同一个 ID。目录列出的是配置格式。各版本实际测过哪些客户端和环境，见[验证记录](VERIFICATION.md)。

| 用户操作 | 桥接器做了什么 |
| --- | --- |
| 只安装插件 | 连接器随插件一起提供。首次启动时，插件把[四个脚本](../src/live-connector.ts)放进 `DSH_HOME/connector/current`。别处已有同版或更新的连接器时，[直接用那一份](../src/connector-selection.ts)。不是它自己放的文件，它不会覆盖。 |
| 打开「桥接」，或运行 `node dsh-bridge.mjs init --detect` | [只读扫描](../src/client-detect.ts)各工具的配置和目录。本机找到的排在最前面，配置里已有桥接器的会标「已配置」「要更新」或「需检查」。 |
| 在面板点「写入配置」 | 支持 **37 款客户端**。[写入模块](../src/client-config-panel.ts)先显示目标文件和条目，确认后才写。预览和文件内容绑定，中途文件有变化就拒绝写入。界面一侧只传客户端名称，由宿主决定写哪个文件。 |
| 用 `init --client <ID>` 预览 | [`planClientInit`](../src/client-config-gen.ts) 返回配置片段或设置命令。无需读取客户端配置、配对或请求模型。 |
| [检查指定文件](MULTI-HARNESS-GUIDE.zh-CN.md#指定文件写入与撤销) | **43 种模板**支持 `--config "<本机绝对路径>" --dry-run`。默认只预览。文件已存在时，桥接器读取该文件，检查能否添加条目。另 12 种需要手动配置。 |
| 写入或撤销条目 | `--write` 创建文件或添加条目。保留原命令的其他参数，换成 `--remove` 可移除完全匹配的条目。[文件操作模块](../src/client-config-file.ts)在替换已有文件前会在同目录备份。内容不变时无需备份。 |
| [检查本机配置](MULTI-HARNESS-GUIDE.zh-CN.md#检查客户端配置) | 在项目根目录运行 `node "<CONNECTOR_DIR>/doctor.mjs" --clients`。[只读诊断](../src/doctor-clients.ts)对 48 项检查列出的用户和项目路径，另 7 项提示到客户端手动核对。`CODEX_HOME` 这类[改过位置的变量](../src/client-locations.ts)也会跟随。停用的条目也可能显示为 `config_visible`。请重新加载客户端，在软件内确认工具是否出现。 |

**能否找到配置和能否自动编辑分开判断。** Pi 有已知路径，需要手动合并。T3 的配置位置要自己确认，明确指定兼容文件后可以自动编辑。[编辑器](../src/client-config-edit.ts)支持严格 JSON、简单的 Hermes YAML，以及部分 Codex、Grok Build 和 ZeroClaw TOML 语法。遇到同名冲突或无法安全保留的语法，会保留原配置。只读诊断支持 TOML 1.0，包括多行数组和字符串，也能读 Continue [`config.yaml`](../src/continue-yaml.ts) 里的服务列表。

**撤销手动添加或改过的条目时**，去掉 `--config` 和操作选项，对照预览核实实际服务后再移除。

- Codex 可能追加工具授权。遇到这种情况，桥接器会保留授权和服务配置。只有当前用户正在使用的 Codex 配置才能用 `codex mcp remove <名称>` 移除。其他文件请手动删除核实过的服务表和子表，包括 `.env` 和 `.tools`。
- 使用 ZeroClaw 时，还要清理 `mcp_bundles` 中对该服务的引用。
- T3 从手动配对切换到记住本机时，先按原参数移除完全匹配的条目，再用 `--write --remembered` 添加。

重新加载客户端。移除配置后授权仍然有效，需要另行[在 DSH 撤回授权](LIVE-BRIDGE.zh-CN.md#停止任务或撤回授权)。

## 一笔任务如何执行

```mermaid
flowchart TD
    Client["MCP 客户端"] <-->|"标准输入输出上的 JSON-RPC"| Connector["dsh-bridge.mjs"]
    Connector <-->|"加密的本机管道或套接字"| Host["桌面插件"]
    Owner["所有者面板"] -->|"会话和权限"| Host
    Host -->|"核对授权和请求"| Runner["任务调度器"]
    Runner <-->|"回执和事件"| Store["SQLite 账本"]
    Runner -->|"检查会话、目录和工具"| Agent["主会话或工作会话"]
    Agent -->|"核对服务和租约"| Flash["Smart Flash"]
    Flash -->|"所选订阅线路"| Provider["模型服务商"]
```

### 配对与可见范围

连接器在 Windows 上使用命名管道，在 macOS 和 Linux 上使用 Unix 域套接字。[手动配对](LIVE-BRIDGE.zh-CN.md#手动配对)时，所有者在 DSH 输入客户端显示的六位数，宿主把连接绑定到该会话。只读权限可以看状态和额度，看不到回答、工作会话标题或自定义账号名。允许发送后，还能取消任务、读取结果和切换线路。文件访问仍受 DSH 沙箱限制。

**保存授权。** T3 用面板的「记住这台电脑」保存，其他工具用面板最上面的「连接一个编程工具」保存。[单独命名的工具](PROFILE-REMEMBER-GUIDE.zh-CN.md)在主会话里工作，只有 T3 可以开启并行工作会话。

- 添加工具时，宿主先为它打开专用的本机监听，再保存记录，并且从不覆盖已有记录。保存失败时会关闭监听，工具得不到授权。
- 记录缺失或 `--workspace` 校验失败时回到手动配对。只有连接器的实际工作目录位于指定目录或其子目录下，才能自动重连。
- 宿主根据核实过的绑定确定任务范围，访问时再检查会话。[使用不同的配置名](MULTI-HARNESS-GUIDE.zh-CN.md#分开管理配对记录)可以分开授权与历史记录。所有者的面板可以[列出并取消](../src/profile-jobs.ts)这个会话里各个命名工具的任务。
- 任何一笔结果不明的任务都会暂停整个会话，直到所有者在 DSH 逐笔核实。

### 启动前的检查

DSH 加载插件时，桥接器会先[检查宿主接口](../src/host-compat.ts)，逐个确认所需的服务和方法是否存在。检查时不调用模型，不打开会话，也不读取授权。它会等 DSH 加载完，再判断是否真的缺少接口。

缺少接口时，桥接器不打开任务账本，也不开始监听，只[记下](../src/activation.ts)缺了哪些接口，供 `doctor` 显示 `host_incompatible`。缺少的服务稍后出现时会重新检查。如果某个 DSH 版本直接拒绝加载插件，就走不到这一步。

### 回执与恢复

1. `bridge_submit` 校验请求并写入 SQLite。同一授权范围内，`requestId` 相同且请求内容和目标一致时，返回原回执。沿用同一编号却提交冲突内容会被拒绝。
2. 调度器**先写入 `running`，再调用执行端**。排队中的任务尚未发出。发出后即使丢了回执，任务也可能已经执行。回到原授权范围，用 `bridge_list` 和原来的 `requestId` 找回任务编号。
3. 按编号用 `bridge_status` 或 `bridge_wait` 跟进。等待审批或回答时，`dshBusy` 仍为真。在 DSH 回应后继续查同一笔任务。用 `bridge_wait({id,after:0,timeoutMs:0})` 可以立即查进展，不返回答案正文。
4. `bridge_cancel` 发出停止请求，等待子任务退出时可能显示 `cancelling`。如果结果为 `uncertain`，该会话暂停接收新任务，等待[所有者核实](LIVE-BRIDGE.zh-CN.md#中断后找回任务)。确认后会话重新开放，原回执仍是 `uncertain`，桥接器不会重发。

### 工作会话与费用

省略 `sessionId` 时使用已配对的主会话，共享它的上下文。`sessionId: "new"` 请求独立工作会话，要求 T3 已记住本机、允许发送并开启并行。自选 `cwd` 还要获得目录权限。宿主解析实际路径，把自选目录的权限限制在 `workspace-write` 以内，再回读工作会话设置。所有者接管后，`OWNER_JOINED` 会停止向客户端转发后续回答。

Smart Flash 管理服务商凭据、容量和选路。没有它也能打开面板和本机诊断。每次派单前，桥接器都要求 Smart Flash 报告 `officialBalanceServesT3: false`，**0.6.13** 起才有这一项。得到别的回答或没有回答时，不发出任何请求，面板会提示升级。每个请求真正发出前还会再核对一次。连接器遇到旧版 Bridge 插件时，每次提交前也要先得到同样的回答。DSH 自己附带的请求跟着任务走：对话没有标题时，桥接器用任务第一行起名，DSH 就不必再请模型起标题。任务记录显示接过桥接任务的对话里，DSH 自己写的标题和时间线报告只准走订阅线路，重启后也一样。任务的工具留到以后才发的请求，仍算这笔任务的。所以桥接任务及其子任务只用订阅额度，不用按量计费的官方余额。所有者自己的 DSH 对话由 Smart Flash 里的开关决定，桥接器不改它。

宿主把任务绑定到当时的服务实例，发出请求时核对租约。服务消失或被替换时，请求会停止。面板读取服务提供的线路快照，区分容量未知和明确为零。日常读取使用缓存，所有者主动刷新时才请求更新额度。

## 可选的本机互桥

[本机互桥](MULTI-HARNESS-GUIDE.zh-CN.md#可选的本机互桥)是实验功能，默认关闭。连接器只在执行 `peer` 子命令时加载 `peer-bridge.mjs`。桌面配对和互桥授权各自独立。

- `node dsh-bridge.mjs peer help` 列出命令。`peer acp-template` 只打印步骤。省略 `--billing` 时，输出不含 `pair`、`serve` 和 `send` 命令。先核实接收程序实际如何计费、是否会自动改用按量线路，再选 `--billing local` 或 `--billing subscription` 查看完整步骤，其中包含实际发送命令。
- **独立命令行只记录所有者声明的费用来源，无法核实上游账单。** 费用来源未知或为按量计费时，实际发送会被拦截。
- `peer check` 离线只读检查本机状态，不建库、不启动程序、不联系接收端。退出码 `0` 表示本机检查已通过，`1` 表示仍需处理（配对前出现属正常），`2` 表示参数错误。加 `--json` 可查看 `checkStatus` 和 `nextSteps`。
- `peer pair` 写入指定方向的授权。`peer send --dry-run` 预览目标、工作目录、费用来源和正文长度。实际发送可能消耗额度。用 `peer revoke` 指明要撤回的方向。若仍在等对端确认，请到接收端核对未结束的工作。
- 读取状态时先等账本解锁，再启用预写日志。空账本按新文件处理，已有内容但损坏的账本仍会被拒绝。结果回传短暂失败时，接收端依次等待 150、400、900 毫秒重试。撤权立即停止重试，原有的 60 秒检查仍保留。
- 只有用 `peer serve` 启动的接收端会接互桥任务。它在 `--cwd` 指定的目录里运行你指定的 ACP 程序，只读限制要在该程序里设置。DSH 桌面端不收发互桥任务，连接失败时也不会改用 ACP。

## 源码模块表

| 要追踪的行为 | 源码入口 |
| --- | --- |
| 搜索客户端、生成预览 | [面板卡片](../src/client/panel/ClientConnectCard.tsx)、[搜索](../src/client-search.ts)、[配置位置](../src/client-locations.ts)、[本机扫描](../src/client-detect.ts)、[连接器路径](../src/connector-path.ts)、[配置生成](../src/client-config-gen.ts) |
| 放置或选择连接器 | [首次启动](../src/live-connector.ts)、[在已装的几份里选一份](../src/connector-selection.ts) |
| 在面板写入配置 | [面板操作](../src/client/panel/ClientConfigWriter.tsx)、[预览、写入和撤回](../src/client-config-panel.ts)、[支持的客户端](../src/client-write-support.ts)、[改过的位置](../src/client-config-moves.ts) |
| 修改指定文件、检查配置 | [命令分发](../src/subscription-cli.ts)、[格式规则](../src/client-config-edit.ts)、[文件与备份](../src/client-config-file.ts)、[诊断入口](../scripts/doctor.mjs)、[客户端报告](../src/doctor-clients.ts)、[Continue YAML 读取](../src/continue-yaml.ts) |
| 建立连接、核对授权 | [MCP 工具注册](../src/mcp.ts)、[协议](../src/protocol.ts)、[本机传输](../src/local-link.ts)、[自动重连](../src/remembered-client.ts)、[授权范围](../src/grant-scope.ts) |
| 加载桌面插件、核对所有者操作 | [插件入口](../src/live-index.ts)、[接口检查](../src/host-compat.ts)、[加载记录](../src/activation.ts)、[桌面控制器](../src/desktop.ts)、[所有者 RPC](../src/desktop-remote.ts)、[宿主能力](../src/dsh-caps.ts)、[面板](../src/client/BridgePanel.tsx)、[已保存的工具](../src/client/panel/RememberedProfiles.tsx)、[添加工具](../src/client/panel/EnrollProfile.tsx) |
| 恢复回执、停止任务 | [请求处理](../src/job-api.ts)、[调度器](../src/runner.ts)、[账本](../src/store.ts)、[命名工具的任务](../src/profile-jobs.ts)、[子任务](../src/task-tree.ts)、[待核实操作](../src/client/panel/PendingReviewGate.tsx) |
| 检查工作会话与订阅权限 | [工作会话](../src/workers.ts)、[目录](../src/folders.ts)、[工具限制](../src/desktop-agent.ts)、[发出请求](../src/live-agent.ts)、[线路快照](../src/live-service.ts)、[容量](../src/live-desktop.ts) |
| 核对互桥授权与执行 | [互桥命令行](../src/peer-cli.ts)、[帮助和就绪检查](../src/peer-ux.ts)、[互桥协调](../src/peer-coordinator.ts)、[独立 ACP 适配器](../src/standalone-acp-adapter.ts) |
| 查找失败原因 | [健康报告](../src/health-report.ts)、[连接诊断](../src/diagnostics.ts)、[排障报告](../src/doctor-report.ts)、[时间线](../src/client/TraceView.tsx)、[安全说明](../SECURITY.md) |

公开构建和测试脚本见[贡献指南](../CONTRIBUTING.md#repository-layout)。

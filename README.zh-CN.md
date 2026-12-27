<div align="center">

# Harness Bridge

**在 T3（MCP）与 DeepSeek Harness Desktop 之间，提供安全、可并行、可恢复的任务控制面。**

[![Release](https://img.shields.io/badge/Release-v0.4.102-0F172A?style=flat-square)](CHANGELOG.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![MCP Tools](https://img.shields.io/badge/MCP-11%20Tools-1E293B?style=flat-square)](#mcp-tools-reference)
[![DSH Desktop](https://img.shields.io/badge/DSH%20Desktop-0.3%20%7C%200.4-0F766E?style=flat-square)](#verification--quality-evidence)
[![Bilingual UI](https://img.shields.io/badge/Bilingual%20UI-EN%20%2F%20%E4%B8%AD%E6%96%87-2563EB?style=flat-square)](#interface-preview)
[![License: MIT](https://img.shields.io/badge/License-MIT-059669?style=flat-square)](LICENSE)

[English](README.md) · **简体中文** · [交互展示页](docs/index.html) · [架构说明](docs/ARCHITECTURE.zh-CN.md) · [快速上手](#quick-start) · [MCP 工具](#mcp-tools-reference)

</div>

---

**Harness Bridge** 让外部 MCP 编码助手（例如 T3）直接在你本机的 **DeepSeek Harness（DSH）Desktop** 里派发并管理真实的编码任务——消耗你已有的订阅额度，零 TCP 开放端口，SQLite 幂等账本，隔离的并行工作会话，以及内置一键 **`EN / 中文`** 切换的双语界面。

它定位为 **Smart Flash**（数据面订阅路由）的**控制面**搭档：Smart Flash 负责多账号订阅均衡与流式故障转移；Harness Bridge 负责本机授权、SQLite 任务账本、并行工作会话、阶段 Trace 与即时撤销。完整对话与代码改动始终留在你本机的 DSH 会话中。

> **交互展示页：** 打开 [docs/index.html](docs/index.html)（可直接部署到 GitHub Pages），体验即时 **`EN / 中文`** 切换、明暗主题和可复制的 MCP 配置。

---

## 界面预览 <a id="interface-preview"></a>

以下截图采集自 **DSH `0.4.0-rc.1` × Harness Bridge `v0.4.102` × Smart Flash `v0.6.13`** 的真实桌面会话。面板与设置页均内置一键 **EN / 中文** 双语切换，无需重启。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-overview-light.png">
  <img src="docs/assets/hero-overview-dark.png" alt="桥接面板显示连接状态、各账号订阅余量与并行任务耗时，右侧是并行上限、目录权限和 DSH 输入栏的桥接入口" width="100%">
</picture>

**控制面板、并行围栏与 DSH 入口**　从输入栏打开桥接，查看订阅余量，设置并行上限和可用目录。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/safety-gates-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/safety-gates-light.png">
  <img src="docs/assets/safety-gates-dark.png" alt="待核实任务的二次确认框，以及管理连接中的撤销设备授权和停用桥接按钮" width="100%">
</picture>

**待核实安全闸门与一键撤销**　结果不明时只暂停相关会话。核实后不会重发任务，也可随时撤销设备授权。

<details>
<summary>查看任务时间线与只读宿主诊断</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/trace-diagnostics-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/trace-diagnostics-light.png">
  <img src="docs/assets/trace-diagnostics-dark.png" alt="展开的任务时间线显示各阶段耗时与失败原因，旁边是只读的智能选路和宿主诊断信息" width="100%">
</picture>

</details>

---

## 为真实故障场景而设计

把外部 Agent 接到桌面 IDE 并不难，难的是让你放心把真实仓库和真实额度交给它。Harness Bridge 的每条核心防护都对应一个真实故障场景，并落在 `src/` 中可审计的模块里：

### 1. 断线或重试，不会重复执行任务
- **场景：** MCP 客户端请求中途断开，或 Agent 超时后重试提交。
- **怎么做：** 每次提交都以 `(scope, requestId)` 为键写入本地 `node:sqlite` WAL 账本（`live-desktop-jobs.sqlite`），使用原子 `BEGIN IMMEDIATE` 事务和 SHA-256 请求指纹。相同 `requestId` 与相同内容重试时直接返回原回执，不会再起一次运行；改动提示词或目录会返回 `conflict`。任何丢失的任务号都可以用 `bridge_list({ requestId })` 找回。
- **代码位置：** [`src/store.ts`](src/store.ts) · [`src/runner.ts`](src/runner.ts)

### 2. 崩溃或取消未获确认，触发待核实安全闸门
- **场景：** DSH 意外退出、任务执行中授权被撤销，或取消请求在提示词已发出后超时。
- **怎么做：** 任务在真正派发**之前**先以 `running`（`synchronous=FULL`）持久落盘。发送前中止会干净地记为 `cancelled (NOT_SENT)`；发送后被打断的任务记为 `uncertain`，并**只锁定它所在的那一个会话**（`SESSION_MUST_RECONCILE`），不影响其他会话，直到你在 DSH 里核对完对话。解除暂停只记录你的核实结果，**绝不会静默重发**原任务。
- **代码位置：** [`src/runner.ts`](src/runner.ts) · [`src/store.ts`](src/store.ts) · [`src/desktop.ts`](src/desktop.ts)

### 3. 并行工作会话，用户一发言立刻接手（`OWNER_JOINED`）
- **场景：** 你想让 T3 同时铺开 4 个独立编码子任务、又不弄乱主对话，并且希望中途随时能自己上手而不和 Agent 抢会话。
- **怎么做：** 完成「记住本机」后，T3 可以把并行任务派进隔离的 `T3 · …` 工作会话（默认上限 **4**，面板固定预设最高 **64**，也可自动跟随订阅可用名额，同时始终为你的前台会话预留 **1** 路；每个绑定主会话的队列最多等待 **256** 笔，其中同一 T3 连接最多等待 **128** 笔）。只要你在某个工作会话里输入消息，Harness Bridge 会立刻把控制权交还给你（`OWNER_JOINED`），停止把后续回复转给 T3，并禁止继续往该会话自动派单（同一会话已有任务在排队或运行时，续发会返回 `SESSION_BUSY`）。
- **代码位置：** [`src/workers.ts`](src/workers.ts) · [`src/desktop.ts`](src/desktop.ts) · [`src/desktop-agent.ts`](src/desktop-agent.ts)

### 4. 纯本机加密通信，默认只读
- **场景：** 你不希望多开一个 localhost 端口、不希望后台静默配对，也不希望 Agent 在你同意之前改文件。
- **怎么做：** 零 TCP 监听。独立连接器只通过 Windows Named Pipe 或 POSIX `0600` Unix Domain Socket（当 `sun_path` 超过 103 字节时确定性回退）与 DSH 通信，使用 Ed25519 主机身份认证，并以 **X25519 + HKDF-SHA256 + AES-256-GCM** 端到端加密。首次 6 位确认码配对必须由本人在 DSH 内确认，默认**只读**，并拒绝 `danger-full-access` 会话。
- **代码位置：** [`src/local-link.ts`](src/local-link.ts) · [`src/identity.ts`](src/identity.ts) · [`src/remembered-device.ts`](src/remembered-device.ts)

### 5. 严格的「仅订阅」费用边界
- **场景：** 你为自己日常聊天开着 DeepSeek 官方余额，但绝不想让 T3 自动派出的任务或子智能体花掉按量付费的钱。
- **怎么做：** 搭配 **Smart Flash `v0.6.13+`**（`officialBalanceServesT3 === false`）时，T3 任务及其派生的子智能体严格只从订阅额度扣减，绝不回退到官方余额；`bridge_route` 也会在协议校验阶段拒绝按量付费线路。*（Smart Flash 低于 `0.6.13` 的版本，若要零按量消耗，请手动关闭官方余额。）*
- **代码位置：** [`src/live-agent.ts`](src/live-agent.ts) · [`src/live-service.ts`](src/live-service.ts) · [`src/protocol.ts`](src/protocol.ts)

### 6. 按需开启的按目录隔离与软链接围栏
- **场景：** 你允许 T3 在指定项目子目录里新开工作会话，但不想让它越界跑到用户主目录、系统目录或点配置目录。
- **怎么做：** 自定义 `cwd` 默认关闭，仅对新开的工作会话（`sessionId: "new"`）开放，并用规范 `realpath` 校验（拒绝磁盘根目录、用户主目录、临时目录、系统目录、`DSH_HOME`、`.claude` 等点配置目录以及 UNC/网络路径），权限上限为 `workspace-write`。
- **代码位置：** [`src/folders.ts`](src/folders.ts) · [`src/workers.ts`](src/workers.ts)

---

## 架构速览

外部 MCP 客户端只通过标准输入输出连接单文件独立连接器 `dsh-bridge.mjs`。Harness Bridge 通过可选的 Cordis 服务契约（`smartFlashSubscriptions` v1）把控制面编排与 Smart Flash 的数据面路由解耦。

```mermaid
flowchart LR
  T3["T3 / MCP 客户端"] <-->|"MCP stdio（11 个工具）"| Conn["dsh-bridge.mjs（本地连接器）"]
  Conn <-->|"Named Pipe / 0600 Unix Socket（X25519 + AES-256-GCM）"| Host["DSH Desktop 插件（控制面）"]
  Owner["本机 DSH 用户"] -->|"6 位确认码配对与核实闸门"| Host
  Host <--> DB[("SQLite WAL 账本（requestId + Trace）")]
  Host --> Pool["隔离工作会话池（OWNER_JOINED 守护）"]
  Pool -->|"smart-flash-live/flash-1214（仅订阅）"| Flash["Smart Flash（数据面）"] --> Subs["订阅账号池"]
```

| 层级 | 插件 | 负责 | 绝不触碰 |
| :--- | :--- | :--- | :--- |
| **控制面** | **Harness Bridge** *（本仓库）* | 加密本机通信、6 位配对与记住的本机授权、SQLite 任务账本、并行会话池、`OWNER_JOINED` 交还、待核实闸门、双语控制面板 | 上游 API 密钥、服务商原始地址、模型流式路由、个人推理块 |
| **数据面** | **Smart Flash** *（配套仓库）* | 多账号订阅池、额度统计、动态并发控制、流式故障转移、物理租约执行 | MCP 套接字、SQLite 任务幂等、会话权限、人工配对流程 |

完整端到端拓扑、待核实状态机、DSH `0.3` / `0.4` 兼容层与 `src/` 模块地图，请参阅 **[docs/ARCHITECTURE.zh-CN.md](docs/ARCHITECTURE.zh-CN.md)**。

---

## 快速上手 <a id="quick-start"></a>

### 1. 前置条件与安装

- **DeepSeek Harness Desktop**：`0.3.0-rc.2+`（0.3 系列）或 `0.4.0-rc.1+`（0.4 系列），直接使用其自带的 **Node.js 24**（`^24.22.3` 或 `>=26.13.1`）。
- **配套插件 Smart Flash**：请先安装并启用 **Smart Flash**，且至少配置 1 个订阅账号。**强烈推荐 `v0.6.13+`**，这样 T3 任务严格只走订阅，DSH `0.4` 的辅助请求（标题、翻译等）也不会走官方余额。

#### 单插件独立安装（推荐用于 Smart Flash `0.6.13` + Harness Bridge `0.4.102`）

从 GitHub Releases 下载 **`v0.4.102`** 发行资产并校验 `SHA256SUMS.txt`：

1. **安装 DSH 插件**：打开 **插件 → 添加插件 → 安装第三方插件**，选择 `personal-harness-bridge-0.4.102.tgz`，点击 **启用**，然后**彻底退出** DSH（含系统托盘）并重新打开，直到输入栏出现 **「桥接」**。
2. **解压独立连接器**：把 `connector/`（`dsh-bridge.mjs`、`doctor.mjs`、`owner-device.mjs`、`desktop-session.mjs`）解压到一个**位于 `DSH_HOME` 之外**的固定目录，例如：
   - **Windows：** `%LOCALAPPDATA%\DSH-Bridge\connector\current`
   - **macOS / Linux：** `~/.local/share/dsh-bridge/connector/current`

> **同版双插件离线部署脚本（`deploy-desktop.mjs`）：** [docs/DEPLOY.zh-CN.md](docs/DEPLOY.zh-CN.md) 记录了 `scripts/deploy-desktop.mjs`（`preflight` / `install` / `rollback`）在 Windows、macOS、Linux 上部署**同版本**离线双插件发行包的用法。请**不要**把版本不匹配的插件包（`Smart Flash 0.6.13` 与 `Harness Bridge 0.4.102`）改名硬凑成一对安装——按上面步骤把两个插件各自独立安装即可。

### 2. 配置 T3 MCP

把 T3 指向 DSH 自带的 Node 24 与固定的 `dsh-bridge.mjs` 路径（使用绝对路径；使用默认 `DSH_HOME` 时可省略 `env`），然后重开 T3 会话。

**方式 A · 手动配对（从这里开始，默认只读）**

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

**方式 B · 记住本机（自动重连并解锁并行工作会话）**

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

**方式 C · 限定工作区重连**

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

### 3. 配对并验证（不消耗额度）

1. 在一个空闲的 DSH 根会话中选择 **「Flash 1214 · 智能订阅」**，并把权限设为 **「只能查看」** 或 **「工作区内修改」**（`danger-full-access` 会被拒绝）。
2. 点击输入栏的 **「桥接」**，填写会话别名，启用桥接，并复制**完整连接名**。
3. 在 T3 中调用 `bridge_pair({ alias: "<完整连接名>" })`，10 分钟内在 DSH 输入 6 位确认码，按需勾选 **「允许 T3 发送和取消任务」**。
4. 先调用 `bridge_connection({})` 与 `bridge_health({})` 验证连通与权限——这两步不会消耗额度。

完成至少 1 笔真实任务后，在 DSH 打开 **「管理连接」→「记住这台电脑」**，即可切到方式 B 或 C 并解锁并行工作会话。开启记住本机后，你还可以随时用 DSH 自带的 Node 24 运行只读本机体检：

```bash
"$DSH_NODE" "$CONNECTOR_DIR/doctor.mjs" --remembered
```

---

## MCP 工具参考 <a id="mcp-tools-reference"></a>

全部 11 个工具都在 [`src/mcp.ts`](src/mcp.ts) 中通过标准 MCP stdio 注册。只读连接不会返回答案正文、工作会话标题和敏感的任务号。

### 连接与诊断

| 工具 | 权限 | 作用 |
| :--- | :---: | :--- |
| `bridge_pair` | 只读 | 使用完整连接名发起 6 位本人确认配对。 |
| `bridge_connection` | 只读 | 查看配对状态、当前发送权限与并行工作名额。 |
| `bridge_health` | 只读 | 检查就绪状态、队列深度、宿主忙闲与可执行的 `diagnostics.next`。 |
| `bridge_disconnect` | 只读 | 关闭当前 MCP 连接（记住的本机授权与在途任务不受影响）。 |

### 任务执行与恢复

| 工具 | 权限 | 作用 |
| :--- | :---: | :--- |
| `bridge_submit` | 写入 | 向绑定的主会话、`sessionId: "new"` 或已有工作会话提交任务（`requestId` 幂等）。 |
| `bridge_wait` | 只读* | 等待进展、单笔终态，或批量（1–32 个任务号）的 `any` / `all` 收口。 |
| `bridge_status` | 只读* | 查看状态、可见结果和可选阶段时间线（单查 `trace: true`）。 |
| `bridge_list` | 只读 | 分页翻看历史（默认 20、最多 100，不含答案正文）、列出未结任务，或按 `requestId` 找回任务号。 |
| `bridge_events` | 只读 | 用单调递增的 `seq` 游标（`after`）流式读取脱敏进展事件。 |
| `bridge_cancel` | 写入 | 取消 1–32 个任务，并连带停止其派生的子智能体与后台命令任务。 |

<sub>*只读连接可以查询状态和等待完成，但在获得发送权限前不会返回完整答案正文。</sub>

### 订阅路由

| 工具 | 权限 | 作用 |
| :--- | :---: | :--- |
| `bridge_route` | 读 / 写 | 查看订阅线路与额度；具备写权限时可选择 `auto` 或已登记的订阅线路（按量付费线路会被拒绝）。 |

---

## 安全模型与边界说明

- **仅本机本人可控：** 无 TCP 端口；本机 IPC 仅限当前系统用户（`0600` 套接字 / 命名管道；授权文件拒绝软链接和目录联接）。配对、记住本机和解除待核实暂停都必须由本人在 DSH 里显式操作。
- **有范围的委派，而非盲目放权：** 省略 `sessionId` 会派往绑定的主会话；并行任务运行在隔离的 `T3 · …` 会话中，遇到 `OWNER_JOINED` 立即交还。撤销授权或停用桥接会立即请求取消在途任务及其子智能体。
- **明确的非目标与如实说明：**
  - *不是「全局恰好执行一次」：* 幂等依赖本地 SQLite 账本与 `(scope, requestId)`。断开连接不会取消已发出的任务，重启也绝不自动重试——结果不明的运行会停在 `uncertain`，等你本人核实。
  - *本地持久化：* `live-desktop-jobs.sqlite` 会在 `DSH_HOME/state/harness-bridge` 下保存脱敏结果、工作目录和简短标题（切勿分享 `DSH_HOME` 备份）。登记、发送前 `running` 和终态转换使用 `synchronous=FULL`；独立进展事件与工作会话元数据可使用 `NORMAL`。
  - *计费边界：* T3 严格仅走订阅的隔离依赖 Smart Flash `v0.6.13+`。完整威胁模型与漏洞上报方式请务必阅读 [SECURITY.md](SECURITY.md)。

---

## 验证与质量证据 <a id="verification--quality-evidence"></a>

以下数字均来自 **`v0.4.102`** 发行树的已核实测量：

| 维度 | 核实结果（`v0.4.102`） |
| :--- | :--- |
| **源码规模** | `src/` 下 **48 个 TypeScript 模块（30,562 行）**（45 个 `.ts` + 3 个 `.tsx`，含双语 `src/client/i18n.ts` 与 `src/cli-i18n.ts`）；含 2 份 `.hb-` 作用域 CSS（2,648 行）共 **50 个文件（33,210 行）**。核心模块与 4 个纯 UI 模型（`panel-errors.ts`、`panel-meters.ts`、`panel-jobs.ts`、`trace-model.ts`）对 `@deepseek-ai/*` 运行时零依赖。 |
| **自动化测试套件** | **337 份集群验证的 Vitest 测试文件**（源码共 338 份，另有 1 份仅限 Windows 句柄的用例在 Linux 上排除）分别在 **DSH `0.3.0-rc.2`** 与 **DSH `0.4.0-rc.1`** 上运行，各得 **`3,282 通过 / 0 失败 / 20 跳过`**（同一套题在两代宿主各跑一遍），宿主与客户端 `tsc` 检查均以 `0` 退出。 |
| **真实窗口矩阵** | 搭配 **Smart Flash `v0.6.13`**，在 DSH `0.3.0-rc.2` 与 `0.4.0-rc.1` 上 **`10/10` 组真实窗口（`22/22` 套、`260/260` 项）全绿**——无失败，T3 任务零官方余额扣费。 |
| **平台覆盖** | Windows、macOS、Linux 的代码路径与部署脚本均已实现并有单元测试。桌面真实窗口联测覆盖 Linux 与 Windows 环境；**不宣称**已在 macOS 原生机型上完成实测。 |

---

## 版本演进时间线

| 版本 | 日期 | 里程碑 |
| :--- | :--- | :--- |
| `v0.4.102` | `2026-12-27` | 首个公开开源版本：完整中英双语界面与诊断 CLI、三平台离线部署、POSIX 103 字节套接字路径回退，以及与 Smart Flash `v0.6.13` 的仅订阅契约对齐 |
| `v0.4.100` | `2026-12-27` | 深度兼容 DSH `0.4.0-rc.1` 并同时支持 `0.3.0-rc.2`，模块化纯函数 `TraceView` 模型与 190+ 人类可读错误码，加固目录与取消树检查 |
| `v0.4.84` | `2026-12-26` | 并行工作会话（默认 4 路，面板预设最高 64 或自动扩展并为用户预留 1 路）、按项目目录围栏与多账号订阅余量显示 |
| `v0.3.x` | `2026-12-17–20` | 持久记住本机（`--remembered`）、`owner-device.mjs`、待核实（`uncertain`）防重发安全闸门与即时 `OWNER_JOINED` 交还 |
| `v0.2.16` | `2026-12-16` | 完整 11 个 MCP 工具接口、带 `(scope, requestId)` 幂等的本地 SQLite WAL 任务账本与紧凑执行时间线 |
| `v0.2.0` | `2026-12-16` | 初始纯本机 IPC 桥接（命名管道 / Unix 套接字、零 TCP 端口、6 位手动配对、默认只读） |

完整更新记录见 [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)（英文版见 [CHANGELOG.md](CHANGELOG.md)）。

---

## 本地开发

> **为什么 `package.json` 写的是 `0.1.0-sim.2`（`"private": true`）：** 仓库根目录刻意保留隔离模拟器版本，防止误执行 `pnpm pack` 与正式发行版（`v0.4.102`）冲突。安装到 DSH Desktop 请使用 GitHub Releases；独立连接器请用 `build-connector.mjs` 显式构建。

```bash
pnpm install                                       # 需要 Node 24+ 与 pnpm 11.21.0
pnpm run check                                     # 宿主 + 客户端 TypeScript 检查
pnpm test                                          # Vitest 单元与界面测试套件
pnpm run build                                     # 隔离模拟器构建（切勿装进日用 DSH）
pnpm run check:mcp                                 # 隔离 MCP 协议自检
node scripts/build-connector.mjs 0.4.102 --release # 打包独立连接器脚本
```

---

## 文档与配套项目

- **配套仓库 — Smart Flash（`dsh-smart-flash`）**：面向 DSH Desktop 的多账号订阅路由、感知缓存的调度、自适应并发控制与流式故障转移。
- **[交互展示页（`docs/index.html`）](docs/index.html)** — 双语（`EN / 中文`）总览、架构图示与可复制的 MCP 配置。
- **[架构说明（`docs/ARCHITECTURE.zh-CN.md`）](docs/ARCHITECTURE.zh-CN.md)** — 控制面/数据面契约、状态机、隔离围栏与模块地图。
- **[使用与排障手册（`docs/LIVE-BRIDGE.zh-CN.md`）](docs/LIVE-BRIDGE.zh-CN.md)** — 日常用法、配对流程、诊断与恢复手册。
- **[部署、回退与卸载（`docs/DEPLOY.zh-CN.md`）](docs/DEPLOY.zh-CN.md)** — Windows、macOS、Linux 上的同版离线双插件部署与整包回退。
- **[English README](README.md)** · **[更新日志（CHANGELOG.md）](CHANGELOG.md)** · **[安全策略（SECURITY.md）](SECURITY.md)** · **[参与贡献（CONTRIBUTING.md）](CONTRIBUTING.md)** · **[MIT 许可证（LICENSE）](LICENSE)**

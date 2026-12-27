[English](ARCHITECTURE.md) · **简体中文**

# Harness Bridge 架构设计（Architecture）

Harness Bridge 是面向本地多 Agent 协同的 **MCP 控制面桥接系统**：它让外部 MCP 客户端（如 T3 Code）通过受控的本机加密通道，向本机运行中的 DeepSeek Harness（DSH）Desktop 会话派发异步任务、实时观测阶段时间线与订阅线路状态，并在异常或权限收紧时强制守住“不静默重发、不越权执行、不意外扣费”的安全底线。

---

## 解决的六大核心工程难题

1. **崩溃与断流后的安全幂等与防重发**
   - `store.ts` 内嵌 Node 24 原生 `node:sqlite`（WAL + `BEGIN IMMEDIATE` 串行写事务），登记、发出、终态三处边界强制 `synchronous = FULL`，配合 `claimScope` 独立保留锁防跨进程写冲突。
   - 按 `(scope, requestId)` 唯一约束与加盐指纹实现幂等回放（账本不落盘 Prompt 原文）；同号异内容抛 `conflict`，跨会话复用抛 `REQUEST_USED_ELSEWHERE`。
   - `store.start()` 在调起模型前原子落盘 `running`：发前中断冷启归为 `NOT_SENT`；发后崩溃、断流或取消超时一律转终态 `uncertain` 并触发会话级待核实闸门（`SESSION_MUST_RECONCILE`，`prune` 永不清理），须本机核实停稳写入 `reviewed_jobs` 才放行新单，原任务永不重发。

2. **零公网端口跨三端加密本机 IPC**
   - `local-link.ts` 不开任何 TCP/HTTP 端口（含 `localhost`）：Windows 走用户哈希命名管道，macOS/Linux 走 `0700` 私有目录 + `0600` Unix 域套接字；`resolveUnixTarget()` 针对 103 字节 `sun_path` 上限按四级纯函数确定性回退，双端无需探测磁盘即收敛至同一路径。
   - 握手执行 `commit → hello → reveal` 防中间人操控，由临时 X25519 + HKDF-SHA256 派生双向独立 AES-256-GCM 密钥（隐式单调计数器 Nonce 防重放乱序）与人工 6 位确认码。
   - 配对后叠加 `identity.ts` 的 Ed25519 随机挑战防管道抢注，并以 `control` / `wait` 双车道流控与相同等待去重，避免长轮询饿死取消与健康查询。

3. **「人优先」多路并行调度与不抢焦点隔离**
   - `workers.ts` 与 `runner.ts` 后台按需新建独立工作会话，不切视图、不抢焦点；默认 4 路、固定档最高 64 路或随订阅自动扩缩，`effectiveLimit()` 恒为主会话预留 1 路（并行开启保底 1 路，单主会话排队上限 256 / 单连接 128，跨连接轮询公平调度）。
   - 发消息前同步登记 `bridge_message_ids`（消息 ID + SHA-256 指纹）与 `bridge-splice` 序号；一旦检测到用户在工作会话插话、编辑消息或改权限，立即触发 `OWNER_JOINED` 永久交还控制权并停止向外转发后续回复。
   - `task-tree.ts` 追踪嵌套子智能体、后续唤醒轮次与 `dsh-tool-jobs` 后台命令，撤权、停用或中途降权（`MODE_NARROWED`）时经 `stopTree` / `stopDelegated` / `stopWider` 级联叫停全树。

4. **防符号链接穿越的目录与授权路径围栏**
   - `folders.ts` 的 `workFolder()` 先按字面拦截 UNC 网络/设备路径与相对路径，再经 `realpathSync.native` 解析规范真路径，屏蔽磁盘根、用户家目录、临时目录根、`DSH_HOME`、系统目录、受保护点号配置目录及其 `worktrees` 容器（仅放行具体项目子目录）。
   - 自定义目录权限封顶 `workspace-write`（绝不放行 `danger-full-access`），工作会话创建后回读复验，不一致即标记 `refused` 并归档。
   - `remembered-device.ts` 与 `local-link.ts` 同步以 `lstat` 拦阻授权目录、凭据文件与套接字路径上的软链/联接，并校验凭据单硬链（`nlink === 1`）与私有权限。

5. **跨插件三层 Fail-Closed 仅订阅计费隔离**
   - 配合 Smart Flash `v0.6.13+` 声明的 `officialBalanceServesT3: false`，即便日常对话开启官方按量余额，外部派单与子任务仍在三层兜底：协议层 `NON_SUBSCRIPTION_ROUTES` 禁指定按量线路；宿主层 `live-agent.ts` 核验 `owns()` 与仅订阅标记，额满即拒、绝不静默切按量；面板层 `flashTotal` 仅计订阅名额，`panel-meters.ts` 准确提示不可用原因。
   - 读路径严格同步零网络 I/O（数据面违约返回 thenable 立即判 `ROUTE_UNAVAILABLE`），`live-desktop.ts` 以 5 秒会话级共享投影缓存（`LINES_TTL_MS`）同快照读取并行名额与计费开关，由 `linesVersion()` / `onLinesChanged` / `pick()` 事件即时失效，仅手动 `refresh()` 才刷新上游额度。

6. **零宿主 SDK 运行时锁定与可观测排障**
   - `desktop.ts`、`workers.ts` 仅 `import type` 引用宿主类型，`dsh-home.ts` 零依赖复刻路径规则，`build-connector.mjs` 静态拦截模拟代码混入单文件 `dsh-bridge.mjs`；4 个纯 UI 状态模型（`panel-errors` / `panel-meters` / `panel-jobs` / `trace-model`）零 `@deepseek-ai/*`、零 React/DOM 依赖，支持纯 Node 毫秒级单测穷举。
   - `TraceView` 基于 `trace-model.ts` 构建毫秒级阶段时间线（缺口显式标 `gap`，超时绝不误判成功），内置 190+ 公开错误码（`ERROR_CATALOG`）中英文人话归因与下一步指引，未登记错误自动隐藏原文。
   - `scripts/doctor.mjs` 联合 `diagnostics.ts` 按字段白名单导出脱敏诊断 JSON，保留版本、阶段耗时、断点与恢复建议，绝不落盘任务正文、回答、推理过程、配对码与本机路径。

---

## 1. 双层协同全景：控制面与数据面的职责切分

系统采用清晰的双插件解耦架构：**Harness Bridge 负责控制面（Control Plane）**，**Smart Flash 负责数据面（Data Plane）**。两者之间不存在静态强依赖——Bridge 仅通过 Cordis 宿主上下文动态感知可选服务 `smartFlashSubscriptions`，即使 Smart Flash 未安装、被禁用或热重载，Bridge 宿主与本地诊断能力仍能正常加载并安全降级（Fail-Closed）。

| 维度 | Harness Bridge（控制面） | Smart Flash（数据面） |
| :--- | :--- | :--- |
| **核心职责** | 本地 IPC 加密通信、人工配对与记住本机授权、SQLite 幂等任务账本、并发槽位与排队调度、多工作会话与子智能体隔离、待核实闸门、本地所有者面板 | 订阅账号池与端点编排、多窗口额度计量与新鲜度判定、动态并发限流、自动选路与冷却退避、物理租约签发与上游模型流转发 |
| **安全边界** | 绝不读取模型 API Key / 上游 URL / 个人推理过程；仅向外部暴露脱敏后的公开文本、阶段时间戳与白名单错误码 | 绝不管理 MCP 连接、任务幂等或会话权限；仅对拥有合法租约（`owns` / `leaseBilling`）的逻辑请求放行物理出口 |
| **加载与生命周期** | 仅静态注入 DSH 原生服务；通过子 Fiber（`bindSmartFlash`）动态挂载 Smart Flash 能力并按实例引用（`Symbol.for('cordis.original')`）绑定每个在途任务 | 独立热插拔；卸载或重载瞬间撤销能力注册，Bridge 在途任务的下一步与下一次模型请求立即在发往上游前被拦截（`SUBSCRIPTION_UNAVAILABLE` / `SUBSCRIPTION_RELOADED`） |

### 1.1 核心契约边界（`smartFlashSubscriptions` v1）

控制面与数据面通过窄协议（`apiVersion: 1`，定义于 `src/live-service.ts` 与 Smart Flash 订阅契约）通信，严格遵循“只投影白名单字段、绝不复制原始配置对象”的原则：

1. **`SubscriptionProjection`（稳定路由投影）**
   - Bridge 调用 `service.project(sessionId)` 获取同步快照，并由 `live-service.ts` 的 `liveRoute()` 逐字段重建为 `LiveRouteView`（仅读取对象自有属性，丢弃任意未声明字段与原型链属性）。
   - 精确区分 **`active`（当前真正在途的主请求派发）** 与 **`lastDispatch` / `lastReceipt`（最近一次历史派发及回执）**，并将标题生成等宿主辅助请求隔离在独立 **`auxiliary` 通道**，避免辅助请求污染主任务状态；同时兼容旧版 `view()`（协议 `0`，仅将旧版 `active` 降级映射为 `lastUsed`，绝不伪造在途状态）。
   - 携带脱敏后的 `waiting`（等待原因枚举 `capacity | quota_check | rate_limited | quota_reset`）、`picked`（最近切线方 `t3 | user` 与时刻）、`lines`（当前可用订阅并发总数）、`subscriptionRoutes`（已启用的纯订阅线路白名单）、`lastFailureCode`（封闭上游公开错误码）及 `speedHoldReason`。

2. **`LiveAccountMeter`（按账号合并的用量与并发视图）**
   - 将共享同一凭据的多个端点合并为按账号维度的 `LiveAccountMeter`（在 Bridge 侧校验后映射为 `LiveAccountView`），包含 `route`、`group`、`label`、`meter`（多窗口剩余额度与重置时刻）、`limit`、`limitSource`（`official | learned | user | default`）、`inFlight`、`usable`、`autoNext` 及安全短标识 `endpointIds`。
   - **只读连接脱敏**：当外部连接为只读权限（`readOnly: true`）时，`liveRoute()` 自动剥离用户自定义账号名 `label`，并将 `group` 重写为连续匿名序号 `account-1..n`，防止通过只读通道探测本机配置标签。

3. **`officialBalanceServesT3` 与计费隔离**
   - Bridge 派发的每轮任务（含派生工作会话及后台子智能体）均通过 `observeDispatch(sessionId, cb, { subscriptionOnly: true })` 声明受限属性；同时在 `live-agent.ts` 的 `dispatch()` 物理出口门禁校验 `owns()` 与 `isSubscriptionDispatch()` / `isOfficialDispatch()`。
   - 即使本机所有者为自己的日常对话开启了 DeepSeek 官方按量余额（`officialBalanceEnabled: true`），只要数据面声明 **`officialBalanceServesT3 === false`**，Bridge 在三处同步 Fail-Closed：
     - **准入层**（`live-agent.ts` `officialBalanceCanServe`）：订阅耗尽或未配置时直接拒绝（`SUBSCRIPTION_EXHAUSTED` / `SUBSCRIPTION_NOT_CONFIGURED`），绝不静默回退到按量计费；
     - **并发与健康层**（`live-desktop.ts` / `desktop.ts`）：按量线路永远不计入 `flashTotal` 并行名额，且 `bridge_route` 白名单（`NON_SUBSCRIPTION_ROUTES`）硬编码禁止外部指定任何按量线路；
     - **展示层**（`client/panel-meters.ts` `linesDown`）：不再误报“走官方余额”，准确提示订阅不可用原因与预计恢复时间。

4. **无状态投影缓存与按需 `refresh()`**
   - **读路径严格同步、零网络 I/O**：`project()`、`snapshot()` 与面板轮询 `{ kind: 'read' }` 永远只读 Smart Flash 内存缓存。`live-desktop.ts` 显式检测返回值是否为 `thenable`——若数据面违约返回 Promise，控制面立即吸收其潜在拒绝并判定 `ROUTE_UNAVAILABLE`，确保面板刷新与 MCP 查询绝不被上游慢响应拖死。
   - **轻量投影缓存 + 事件驱动失效**：由于并发调度器在每次派发前都会查询可用线路数，`live-desktop.ts` 对 `lines` 与 `officialBalanceServesT3` 维护 TTL 为 `5,000 ms`（`LINES_TTL_MS`）的会话级无状态投影缓存，并绑定 `linesVersion()` 单调版本号；一旦发生 `onLinesChanged`（经 `onCapacity` 微任务合并通知）、线路切换 `pick()` 或手动刷新，缓存立即失效并触发 `runner.kick()` 唤醒排队任务。
   - **显式按需 `refresh()`**：仅当本机所有者在面板主动触发 `{ kind: 'read', refresh: true }` 时，`desktop.ts` 才调用 `port.refresh()` 清理本地投影缓存并以非阻塞方式通知 Smart Flash 重新拉取上游额度，避免后台轮询造成额度接口限流。

---

## 2. 核心架构图

### 2.1 端到端架构拓扑

外部 MCP 客户端只与独立单文件连接器 `dsh-bridge.mjs` 对话；后者经由纯本机加密 IPC 连接到运行于 DSH Desktop 进程内的插件宿主；本地所有者面板则通过 DSH 原生 loopback RPC 直接管控本会话，彻底隔离外部客户端与本机所有者的权限面。

```mermaid
flowchart LR
    subgraph ClientSide["外部 MCP 客户端进程"]
        MCPClient["MCP Client (如 T3 Code)"]
    end

    subgraph Connector["独立连接器进程 (dsh-bridge.mjs · Node 24)"]
        McpSrv["MCP Stdio Server (mcp.ts / subscription-cli.ts)"]
        ClientMode["连接客户端 (DesktopClient 手动 / RememberedClient 记住本机)"]
        ClientLanes["双车道门控 (Lanes: control 并发队列 / wait 去重长轮询)"]
        HealthDiag["本地健康诊断 (health-report.ts 读取 activation.json)"]
    end

    subgraph LocalIPC["纯本机加密通道 (local-link.ts)"]
        Pipe["Windows Named Pipe 或 POSIX 0600 Unix Socket"]
        Crypto["X25519 + HKDF-SHA256 + AES-256-GCM 双向计数加密"]
    end

    subgraph DshHost["DSH Desktop Host 插件 (live-index.ts)"]
        OwnerUI["本地所有者面板 (client/BridgePanel + TraceView)"]
        OwnerRPC["Loopback RPC 守卫 (desktop-remote.ts · 仅本机 owner)"]
        Controller["会话与授权主控 (desktop.ts / live-desktop.ts)"]
        JobApi["命令校验与读写脱敏 (commands.ts / job-api.ts / safe-event.ts)"]
        RunnerMod["异步执行调度器 (runner.ts)"]
        StoreMod["SQLite 任务账本 (store.ts · WAL + FULL)"]
        IsoMod["多会话与边界隔离 (workers.ts / task-tree.ts / folders.ts)"]
        AgentGuard["最外层执行守卫 (desktop-agent.ts / live-agent.ts)"]
        PortBridge["数据面契约适配器 (live-service.ts · 能力注册与白名单投影)"]
    end

    subgraph DataPlane["Smart Flash 数据面插件 (可选能力)"]
        SFService["smartFlashSubscriptions v1 (project / owns / leaseBilling / refresh)"]
        SFRouter["订阅池调度、额度计量与物理模型流转发"]
    end

    MCPClient <-->|"JSON-RPC over stdio"| McpSrv
    McpSrv --> ClientMode
    McpSrv --> HealthDiag
    ClientMode --> ClientLanes
    ClientLanes <-->|"Uint32BE 长度前缀帧"| Crypto
    Crypto <--> Pipe
    Pipe <-->|"control / wait 独立车道"| Controller

    OwnerUI <-->|"Typert Loopback RPC"| OwnerRPC
    OwnerRPC --> Controller
    Controller --> JobApi
    JobApi --> RunnerMod
    RunnerMod <-->|"BEGIN IMMEDIATE CAS"| StoreMod
    RunnerMod --> IsoMod
    RunnerMod --> AgentGuard
    Controller --> PortBridge
    AgentGuard -->|"pre-step / llm:stream 租约核验"| PortBridge
    PortBridge -.->|"动态 ctx.get 按需绑定"| SFService
    SFService --> SFRouter
```

### 2.2 任务生命周期与「待核实安全闸门」状态机

所有状态迁移均通过 SQLite 事务内 CAS（`store.ts#transition`）驱动，确保在进程崩溃、连接中断、授权撤销或权限收紧时，**只要模型请求已跨出本地边界，系统就只落盘 `uncertain` 并锁住对应会话的新单入口，绝不自动重发**。

```mermaid
stateDiagram-v2
    state "requestId 幂等与围栏校验" as IdempotentCheck
    state "queued（已登记未发送）" as Queued
    state "running（已落盘 session_id 与 running_at）" as Running
    state "cancelling（已发出 abort 等待确认）" as Cancelling
    state "completed（终态 · 公开结果脱敏冻结）" as Completed
    state "failed（终态 · 明确失败无未决副作用）" as Failed
    state "cancelled（终态 · NOT_SENT 或确认取消）" as Cancelled
    state "uncertain（终态 · 结果不明 · 触发会话级待核实闸门）" as Uncertain
    state "pending_review 阻断新单（仅该会话抛 SESSION_MUST_RECONCILE）" as GateBlocked
    state "reviewed_jobs 已登记人工确认（原任务仍为 uncertain）" as GateLifted

    [*] --> IdempotentCheck: bridge_submit 提交 requestId 与文本
    IdempotentCheck --> [*]: 重复 requestId 且指纹一致，直接回放原回执
    IdempotentCheck --> [*]: 指纹冲突、跨会话复用或目标会话有未核实任务，拒绝提交
    IdempotentCheck --> Queued: 新任务落盘 queued，开启 synchronous=FULL

    Queued --> Cancelled: 发出前取消、超时、撤权或冷启恢复，标记 NOT_SENT
    Queued --> Running: acquire、preflight 与 start 原子提交 running

    Running --> Running: 流式进度 first-output、status.route 与 status.wait
    Running --> Completed: end_turn 或 max_tokens 且含有效公开文本
    Running --> Failed: 明确业务拒绝或上游非未知失败，如 401/402/404/OWNER_JOINED
    Running --> Cancelled: 运行端明确确认 cancelled
    Running --> Cancelling: 主动 cancel 或执行超时，触发 abortSent
    Running --> Uncertain: 请求已发出后断流、超时、热重载、撤权、降权或宿主崩溃

    Cancelling --> Cancelled: cancelMs 窗口内确认停止
    Cancelling --> Completed: 取消竞态前已完成并返回确认结果
    Cancelling --> Failed: 取消期间明确失败
    Cancelling --> Uncertain: 超过 cancelMs 未确认，标记 CANCEL_NOT_CONFIRMED / TIMEOUT_UNCONFIRMED 或宿主崩溃

    Uncertain --> GateBlocked: 写入 pendingReview 立即冻结该会话后续提交，prune 永不清理
    GateBlocked --> GateLifted: 会话空闲且 reviewActivity 非 working，本机面板 reconcile 确认
    GateLifted --> [*]: 仅放行该会话新任务，绝不重发原任务
    Completed --> [*]
    Failed --> [*]
    Cancelled --> [*]
```

### 2.3 多会话隔离与权限 / 目录围栏

Bridge 将主会话与工作会话严格分权：主会话默认受单路串行与严格准入保护；工作会话仅在“记住本机 + 可写授权 + 开启并行”时按需创建，并与 `TaskTree`、后台命令服务及 `folders.ts` 形成纵深防线。

```mermaid
flowchart TD
    Submit["外部提交 bridge_submit(sessionId?, cwd?)"] --> CheckTarget{"目标会话类型"}

    CheckTarget -->|"省略或主会话 ID"| MainGate["主会话保护门禁 (desktop-agent.ts / live-agent.ts)"]
    MainGate --> MainRules["仅活跃普通根会话 + 模型为 smart-flash-live/flash-1214 + 沙箱限 read-only 或 workspace-write"]
    MainRules --> PreStepFence["最外层守卫 FIRST = prepend:true (拦截 agent/pre-step, llm/stream, tools/pre-execute)"]
    PreStepFence --> LastingBlock["LASTING 工具拦截 (禁用 schedule / goal / enter_worktree / terminal_open / background workflow)"]

    CheckTarget -->|"sessionId = new 或已有工作会话"| WorkerAuth{"记住本机 + 可写授权 + parallel 开启?"}
    WorkerAuth -->|"否"| RejectParallel["拒绝 (PARALLEL_OFF / BOUND_SESSION_ONLY)"]
    WorkerAuth -->|"是"| SlotCheck["并发槽位与轮询公平排队 (effectiveLimit 始终为主会话预留 1 条订阅线)"]

    SlotCheck --> CwdCheck{"是否指定 cwd?"}
    CwdCheck -->|"是"| FolderGate["folders.ts workFolder() 路径围栏"]
    FolderGate --> FolderRules["拒绝 UNC 网络路径与相对路径 → realpath 解引用 → 禁止盘符根 / 用户主目录 / tmp / DSH_HOME / 系统目录 / 点号配置目录"]
    FolderRules --> ModeCap["自定义目录权限封顶 workspace-write (绝不放行 danger-full-access)"]
    CwdCheck -->|"否"| ModeInherit["继承主会话目录与沙箱权限，创建后回读复验 (不一致则标 refused 并归档)"]

    ModeCap --> OwnerWatch["OWNER_JOINED 身份监测 (workers.ts + store.ts)"]
    ModeInherit --> OwnerWatch
    OwnerWatch --> MsgIdentity["每条桥接消息发前同步登记 bridge_message_ids (消息 ID + 内容 SHA-256) 与 bridge-splice 序号"]
    MsgIdentity --> Takeover{"检测到非登记用户消息 / 消息被编辑 / 用户手动改权限?"}
    Takeover -->|"是"| YieldOwner["立即标记工作会话为 owner 永久退让，拒绝后续派发 (OWNER_JOINED)"]
    Takeover -->|"否"| RunTree["执行任务并纳入 TaskTree (task-tree.ts)"]

    PreStepFence --> RunTree
    RunTree --> SubTree["追踪嵌套子智能体 (subagent) + 后续唤醒轮次 (follow) + dsh-tool-jobs 后台命令"]
    SubTree --> RevokeEvent{"授权撤销 / 停用桥接 / 关闭目录开关 / 主会话或工作会话调低权限?"}
    RevokeEvent -->|"是"| CascadeStop["stopTree / stopDelegated / stopWider 联动终止全树子智能体 + kill 后台命令 + 阻断残留完成通知"]
    RevokeEvent -->|"否"| FinishTurn["回合完成，闲置 30 分钟且无子智能体与待核实任务后自动归档卸载"]
```

---

## 3. 关键工程取舍（Why We Built It This Way）

### 3.1 为什么用 SQLite 持久化任务账本 + `requestId` 幂等，而不是纯内存队列？

**问题背景**：MCP 客户端（如 T3 Code）随时可能因会话切换、超时重连或进程重启而中断，DSH Desktop 也可能更新重启。如果任务状态只存在内存中，断线重连后客户端无法分辨“上一笔是否已入队/已发出”，极易触发重复提交。

**工程方案与代码锚点**：
- **单文件内嵌 SQLite 持久层（`src/store.ts`）**：直接采用 Node 24 内置 `node:sqlite`（`DatabaseSync`），零原生插件编译依赖；开启 `WAL` 日志模式并在所有写操作中使用 `BEGIN IMMEDIATE` 事务串行化，保证跨连接 CAS 状态迁移与事件序列号 `seq` 绝对连续不重号。
- **作用域独立持有锁（`claimScope`）**：不长占主库写锁，而是为每个 `scope` 创建独立保留文件 `<db>.owner-<sha256>` 并执行 `BEGIN IMMEDIATE`；进程异常退出时操作系统自动回收文件锁，无陈旧 PID 锁残留问题，过期锁文件则在空闲 `setImmediate` 切片中异步清扫。
- **强一致与高吞吐的写盘分级**：核心边界迁移（任务登记 `create`、发前 `start`、终态 `transition`）强制切换 `PRAGMA synchronous = FULL` 确保持久化不丢单；高频进度事件（`append`）与工作会话活跃时间（`touchWorker`）在独立写入时降级为 `WAL + synchronous = NORMAL`，且 `runner.ts` 对流式文本字数按 `TEXT_EVERY_MS = 1000 ms` 聚合落盘，避免每次 token delta 触发磁盘 fsync 抖动。
- **零原文指纹幂等（`runner.ts#submit` + `store.ts#create`）**：按 `(scope, requestId)` 建立唯一索引，仅持久化输入文本与目录的加盐哈希指纹（绝不把用户 Prompt 写入账本）。同号同指纹直接回放原回执；同号异指纹抛 `conflict`；跨 `live:` 会话复用同号抛 `REQUEST_USED_ELSEWHERE`。
- **前向/后向可回退 Schema**：`schema` 版本稳定维持为 `1`，新特性列（`running_at`、`first_output_at`、`cancelling_at`、`dispatch_endpoint`、`bridge_message_ids`、`bound_session`、`given_mode`、`cwd`）全部采用可空追加列（`addReceiptColumns`），版本回退后旧版插件依然可无损打开同一数据库文件。

### 3.2 为什么异常重启 / 撤权后要触发「待核实闸门」而不是自动重试？

**问题背景**：DSH 里的 Agent 具备真实的文件编辑、工具调用和外部命令执行能力，且消耗真实订阅额度。一旦任务越过 `store.start()` 落盘并交给 `backend.run()`，就进入了分布式系统典型的“结果未知区间”——此时如果发生宿主崩溃、取消超时（`cancelMs = 4000 ms` 未确认）、断流（`STREAM_CLOSED`）、上游超时（`HTTP_408` / `HTTP_504`）或用户中途降权（`MODE_NARROWED`），自动重试极有可能造成**重复修改代码、重复执行副作用命令或重复消耗额度**。

**工程方案与代码锚点**：
- **精确区分“绝对未发”与“可能已发”**：`runner.ts#start()` 在同一个 SQLite 事务中原子写入 `state = 'running'`、`session_id` 与首条状态事件；此前任何中断、撤权或崩溃在冷启动恢复（`runner.ts#recoverPage`）时直接归为 `cancelled (NOT_SENT)`，不锁会话；此后任何未确认终结一律转入终态 `uncertain`（如 `PREVIOUS_OWNER_LOST`、`CANCEL_NOT_CONFIRMED`、`TIMEOUT_UNCONFIRMED`）。
- **按会话精准围栏，不误伤其他并行会话**：`store.ts#pendingReview(scope, sessionId)` 按具体会话查询最早一笔未核实的 `uncertain` 任务。主会话被锁时，只拒绝发往主会话的新任务（抛 `SESSION_MUST_RECONCILE` 并携带 `jobId`），独立工作会话仍可正常派单；同时 `store.ts#prune()` 明确跳过所有未核实的 `uncertain` 记录，防止定期清理静默解除安全闸门。
- **不篡改历史终态的人工核对解除**：人工核对由本机所有者在 DSH 面板执行 `reconcile` / `reconcile-batch`（携带防竞态的 `reviewBatch` 令牌，拒绝陈旧面板提交 `STALE_REVIEW`）。解除前必须同步校验目标会话空闲且 `task-tree.ts#reviewActivity()` 不处于 `working`（防止后台子智能体仍在交接回传结果时过早解锁）；通过后向独立表 `reviewed_jobs` 插入确认记录，原任务的 `uncertain` 终态与原始错误码永久冻结不可变。
- **防槽位泄漏与防卡死**：在真实订阅模式下（`releaseSlotOnUnconfirmed: true`），`runner.ts#watchHolding()` 持续监测未确认停止的会话，一旦下游会话连续空闲超过 `HOLD_IDLE_MS`（3 秒）即归还并发槽位与内存会话锁，避免单次未确认取消永久耗尽并行名额，但任务本身与 `pendingReview` 仍保持待核实状态直到人工确认。

### 3.3 为什么坚持纯本机 IPC（Named Pipe / POSIX `0600` Socket 含 103B 回退）+ 人工 6 位确认码？

**问题背景**：许多本地工具习惯起一个 `127.0.0.1` HTTP 服务 + Bearer Token，但在桌面多进程环境中，本地 TCP 端口容易面临浏览器跨站请求（DNS Rebinding）、本机端口冲突与探测、同机其他用户抓包或环境变量密钥泄露风险。

**工程方案与代码锚点**：
- **纯操作系统本机通道（`src/local-link.ts`）**：
  - Windows 使用绑定当前用户哈希标签的命名管道 `\\.\pipe\harness-bridge-link-v1-<userTag>-<alias>`；
  - POSIX 使用 `0700` 私有目录 + `0600` Unix Domain Socket，并内置 `lstat` 校验拒绝符号链接、校验目录 UID 属主与权限位；
  - **103 字节 `sun_path` 确定性四级回退（`resolveUnixTarget`）**：针对 macOS/Linux 上 `sockaddr_un.sun_path` 的严格长度限制及中文/长用户名主目录，监听端与客户端无需探测磁盘即可按完全一致的纯函数顺序回退：`~/.harness-bridge/link-v1/<alias>.sock` → `$XDG_RUNTIME_DIR/hb/` → `~/.hb/` → `$TMPDIR/hb-<userTag>/<shortAlias>.sock`，确保两端必然收敛到同一安全路径。
- **密码学抗中间人握手与宿主身份绑定**：
  - 每次连接执行 `commit → hello → reveal` 三步承诺-揭示握手：监听端先提交 `SHA256(pubL | nonceL)`，防止中间人在看到客户端参数后操控短验证码；随后双方基于临时 X25519 密钥协商与完整握手抄本（transcript）通过 HKDF-SHA256 派生双向独立 AES-256-GCM 密钥（隐式单调递增计数器作为 Nonce，防重放、篡改与乱序）和 6 位数字确认码；
  - 配对确认只能由本机所有者在 DSH 面板手动输入 6 位码（面板永不主动显示该码），且权限默认只读，发送权限须显式勾选；
  - 配对完成后客户端还会通过 `src/identity.ts` 发起 Ed25519 随机挑战签名核验，确保连接名后缀的公钥指纹与监听端私钥匹配，杜绝进程退出后管道被恶意抢注。
- **双车道流控隔离（`defaultLocalLinkLane` + `desktop-client.ts#Lanes`）**：将 `kind: 'wait'`（非零超时长轮询）与控制命令（`status`、`cancel`、`health`）分离到独立车道（默认 `maxInFlight = 16`、`maxWaits = 8`），并由连接器对相同参数的 `wait` 去重复用，彻底避免并发长等待打满通道导致 `bridge_cancel` 或 `bridge_health` 被饿死。
- **“记住本机”严格收敛（`src/remembered-device.ts` / `remembered-host.ts` / `device-maintenance.ts`）**：仅在本机 loopback 宿主且当前会话至少完成过一笔真实任务（`CONFIRMED_LIVE_JOB_REQUIRED`）后才允许开启；凭据落盘于 DSH 用户私有目录 `paired-device.v1.json`（临时文件 `fsync` + `linkSync`/`renameSync` 原子替换 + `0600` 权限 + `lstat` 防硬链接/软链接），32 字节 `deviceKey` 混入独立协议域 `hb-local-link/1+device`；宿主同时通过 `fs.watch` + 500 ms 轮询双保险监听撤销文件变更，撤销后 1 秒内阻断一切在途任务与后台子智能体。

### 3.4 为什么严守核心逻辑与纯 UI 状态零 `@deepseek-ai/*` 运行时依赖？

**问题背景**：Bridge 同时包含三类运行形态——嵌入 DSH Electron 宿主的服务端插件、运行在浏览器渲染层的 React 面板，以及由 T3 独立拉起的单文件 Node 连接器 `dsh-bridge.mjs`。若核心业务或纯 UI 状态模块在运行时强依赖 `@deepseek-ai/*` 内部包，一方面会导致独立连接器无法脱离 DSH 宿主独立分发，另一方面会使所有单测被迫拉起沉重的宿主框架与 DOM 环境。

**工程方案与代码锚点**：
- **核心模块类型与运行时彻底剥离**：
  - `src/desktop.ts` 与 `src/workers.ts` 仅允许 `import type` 引用 `@deepseek-ai/*` 类型，运行时零值导入（由自动化测试静态扫描守卫）；
  - 新增零依赖的 `src/dsh-home.ts`，精确复刻 DSH 的 `$DSH_HOME` / `~/.dsh` 解析规则（包含 `~` 展开与非 trim 行为一致性），使 `remembered-device.ts`、`health-report.ts` 与 `dsh-bridge.mjs` 连接器完全脱离 `@deepseek-ai/dsh-home-paths`，却始终与插件收敛到同一个状态目录；
  - `scripts/build-connector.mjs` 在打包单文件 `dsh-bridge.mjs` 时通过 esbuild `metafile` 强制校验：严禁混入模拟入口、独立 ACP 通道或 `vendor/` 测试替身，确保交付给用户的连接器体积极简且无测试代码污染。
- **纯 UI 状态层 4 个零依赖模块**：
  - `src/client/panel-errors.ts`（错误码归一化、中文词典与敏感信息脱敏正则 `HIDDEN`）；
  - `src/client/panel-meters.ts`（额度新鲜度 `METER_FRESH`、剩余比例地板取整、保护线/限流/故障/硬错误分级、`endpointIds` 友好名称映射）；
  - `src/client/panel-jobs.ts`（连接态 Chip、并发负载聚合 `taskLoad`、任务置顶/搜索/折叠投影 `projectJobs`、批量核对回执验证 `batchOutcome`）；
  - `src/client/trace-model.ts`（白名单阶段时间线模型构建、公共错误目录 `ERROR_CATALOG`、超时永不误判为成功、缺口标注 `gap`）。
  - 这 4 个模块零 `@deepseek-ai/*`、零 React、零 DOM、零 CSS 依赖，使复杂的状态展示、文案一致性和安全脱敏逻辑都能以毫秒级纯 Node 单测穷举覆盖，并被 `BridgePanel.tsx`、`TraceView.tsx` 与设置页共享同一套口径。

### 3.5 如何在 DSH 0.3 / 0.4 双代宿主下实现前后端平滑兼容与无侵入测试？

**问题背景**：DSH 从 `0.3.0-rc.2` 演进到 `0.4.0-rc.1` 期间，在事件监听优先级参数、客户端远程服务命名键、新增系统被动消息源、持久环境修改工具、前端窄窗布局变量及模态层全局快捷键拦截机制上均发生了行为变化。Bridge 必须用同一份代码和构建产物同时稳定服务两代宿主。

**工程方案与代码锚点**：
- **后端事件拦截与 RPC 键双兼容**：
  - `src/desktop-agent.ts` 统一使用 `const FIRST = { prepend: true }` 注册 `agent/pre-step`、`llm/stream` 与 `tools/pre-execute` 守卫——因为 DSH 0.4 起忽略旧版布尔参数 `true`，使用对象写法可确保 Bridge 安全门禁在 0.3 / 0.4 中始终排在最外层；
  - `src/client/remote.ts` 的 `mountedRemote(ctx)` 优先读取 0.3 点号键 `remote.harnessBridge`，缺失时无缝回退读取 0.4 冒号键 `remote:harnessBridge`，配合 `Symbol.for('cordis.original')` 去重并发挂载。
- **被动消息源、工具门禁与忙态感知演进**：
  - `src/task-tree.ts` 维护统一来源真理表：`SYSTEM_PASSIVE_SOURCES` 纳入 0.4 新增的纯被动源（`session-reference`、`plugin-reference`、`timeline-priority`、`cua-*`），严禁误收 `schedule` / `action-cards` / `skill-invocation`；`IDLE_SETTING_NOTICES` 纳入 `plan-mode`，做到“主会话空闲切计划模式不假忙、回合中途切计划模式与工作会话仍严格拦截 `OWNER_JOINED`”；
  - `src/desktop-agent.ts` 的 `LASTING` 工具集合同时覆盖 0.3/0.4 持久副作用工具（`enter_worktree`、`exit_worktree`、`terminal_open`、`schedule_*`、`create_goal`、`ralph`、`session_send_message`、背景 `workflow`），放行只读工具（`terminal_read`、`terminal_list`、`plugin_manager(list_*)`）且绝不干扰用户自己的对话回合；
  - `working()` 除扫描 `agents.list()` 外，还兼容查询 `typertGateway.getPendingRemoteEvents()`，消除 0.4 审批/提问弹窗悬停时的 `dshBusy` 盲区。
- **前端样式隔离与模态快捷键防穿透**：
  - `src/client/bridge.css` 同时保留 0.3 的 `--dsh-composer-model-*` / `@container style(...)` 规则与 0.4 的祖先属性 `[data-model-compact]` 折叠规则，且全部选择器强制以 `.hb-` 隔离，绝不污染宿主全局样式；
  - `src/client/index.tsx` 仅在 `<dialog className="hb-modal">` 打开态动态挂载 `role="dialog"` 与 `aria-modal="true"`（关闭态立即移除，避免触发 DSH 0.4 `dsh-client-shortcuts` 误判模态层存在而锁死全局快捷键），并在 `Escape`（含长按 `repeat`）调用 `stopPropagation()` 阻断事件冒泡到 `document`。
- **无侵入测试架构**：
  - 所有宿主交互边界均抽象为可替换接口：`DesktopPort`（`desktop.ts`）、`WorkerHost`（`workers.ts`）、`TreeHost`（`task-tree.ts`）、`HostProbes`（`health-report.ts`）与 `listenDevice` 注入点；
  - 模拟测试插件入口（`src/index.ts`）采用独立的 `desktop:` 作用域与 `desktop-jobs.sqlite`，与真实订阅版（`live:` + `live-desktop-jobs.sqlite`）物理隔离，确保全套单测与双代宿主兼容回归可在无真实凭据、零外网请求、不触碰用户日常数据的前提下快速验证。

---

## 4. 核心源码目录地图（`src/`）

下表列出 `src/` 下全部真实模块与对应层级职责：

| 模块路径 | 所属层级 | 核心职责 |
| :--- | :--- | :--- |
| `src/live-index.ts` | DSH Host 插件入口 | 真实订阅版插件入口：挂载原生能力、创建 `live-desktop-jobs.sqlite`、动态绑定 Smart Flash 子 Fiber、原子维护 `activation.json` |
| `src/index.ts` | 模拟插件入口 | 隔离模拟版插件入口（仅用于本地隔离测试，使用独立 `desktop:` 作用域与模拟路由，不与真实版同载） |
| `src/desktop.ts` | 控制面主控 | 会话绑定、手动配对（6 位码 + 空闲/绝对/12h 延长过期）、记住本机生命周期、权限降级监控、工作会话清理、面板控制分发 |
| `src/live-desktop.ts` | 真实数据面端口 | 构建 `LiveDesktopPort`：整合 `live-agent`、5 秒无状态投影缓存（`lineCache`）、`onCapacity` 合并通知、`refresh()` 与路由切换校验 |
| `src/desktop-remote.ts` | 本机面板 RPC 门禁 | 注册 `BridgeRemote`（Typert RPC），强校验 `principal.kind === 'owner'`、非远程授权与本机 loopback，且仅操作活跃会话 |
| `src/desktop-agent.ts` | Agent 执行守卫基座 | 普通根会话准入、最外层 `FIRST` 事件守卫、`AsyncLocalStorage` 内部转发追踪、`LASTING` 工具拦截、子智能体后续轮次跟踪与 `working()` 忙态探测 |
| `src/live-agent.ts` | 真实订阅执行策略 | 绑定 `smart-flash-live/flash-1214`、推理强度与沙箱模式校验（禁 `danger-full-access`）、额度预检、`officialBalanceServesT3` 与物理租约门禁 |
| `src/live-service.ts` | 数据面契约与能力注册 | `subscriptionsOf` 实例绑定代理、`liveRoute` 白名单投影与只读脱敏、`officialBalanceSignal` 解析、`CapabilityRegistry` 与 `inspectHost` |
| `src/native-inspection.ts` | 宿主原生只读探测 | 不依赖 Smart Flash 的 DSH 原生服务/插件版本探针，仅输出白名单能力 ID 与合法语义版本 |
| `src/runner.ts` | 异步任务调度引擎 | 内存排队与多连接轮询公平调度、并发槽位与会话互斥锁、文本进度节流、`wait`/`waitAny` 订阅、冷启动 `recoverAsync` 与 `uncertain` 闸门流转 |
| `src/store.ts` | SQLite 任务账本 | 基于 `node:sqlite` 的单文件持久化：WAL + `BEGIN IMMEDIATE` CAS、跨进程作用域锁 `claimScope`、隐私脱敏入库、事件环形淘汰与 `reviewed_jobs` 确认表 |
| `src/job-api.ts` | 业务命令适配器 | 将协议命令映射到 `Runner`：所有权校验、只读掩码（隐去 `result`/`requestId`/标题）、批量查询/取消（512 KiB 字节预算截断）与 `readTrace` 重建 |
| `src/workers.ts` | 工作会话管理器 | `sessionId:"new"` 工作会话创建、权限继承/回读验证/联动降级、基于消息 ID+内容指纹的 `OWNER_JOINED` 接管判定、30 分钟闲置自动归档 |
| `src/task-tree.ts` | 任务与子智能体树 | 跨嵌套层级的子智能体归属追踪、后续唤醒轮次窗口、`dsh-tool-jobs` 后台命令回收、`stopTree`/`stopWider` 级联停止与 `reviewActivity` 核对门禁 |
| `src/folders.ts` | 目录安全围栏 | `workFolder()`：拦截 UNC 网络路径与相对路径，经 `realpath` 解析后屏蔽根目录、用户主目录、系统目录、`DSH_HOME` 与点号配置目录 |
| `src/local-link.ts` | 本机加密 IPC 层 | Windows Named Pipe / POSIX `0600` Socket（含 103B `sun_path` 4 级回退）、抗 MITM 承诺握手、X25519+HKDF+AES-256-GCM 双向加密、双车道流控 |
| `src/identity.ts` | 宿主临时身份证明 | Ed25519 密钥指纹绑定连接名与随机挑战签名验证，防止管道名被其他进程抢注冒充 |
| `src/remembered-device.ts` | 记住本机持久化核心 | `paired-device.v1.json` 原子 `fsync` + `linkSync`/`renameSync` 写入、`0600`/`0700` 权限与 `lstat` 链接安全检查、常量时间密钥比对 |
| `src/remembered-host.ts` | 记住本机宿主绑定 | `DeviceBinding` 监听权限实时校验、本机 loopback 环境判定（`canUseRememberedHost`）与冷会话按需激活（`activate`） |
| `src/device-maintenance.ts` | 本机授权共享维护层 | 面板与离线维护脚本共用的资格校验（须有已完成真实任务）、两阶段内存准备与原子提交、T3 `--remembered` 配置片段生成 |
| `src/subscription-cli.ts` | 连接器 CLI 入口 | 打包为独立单文件 `dsh-bridge.mjs`：解析 `--remembered` / `--workspace`，组装 MCP Server、连接客户端与健康诊断 |
| `src/desktop-client.ts` | 手动配对客户端 | 进程内连接复用、宿主身份挑战核验、双车道门控 `Lanes`、只读兼容掩码与断连原因归类（`LinkEnd`） |
| `src/remembered-client.ts` | 记住本机客户端 | 读取本地授权记录并按需建立 `hb-device-*` 加密管道，校验 `deviceKey` 与模式一致性，绝不在传输错误后自动重发任务 |
| `src/mcp.ts` | MCP 工具注册层 | 基于 MCP SDK + Zod 注册 11 个 `bridge_*` 工具、长等待分段切片与 `until:"all"` 编排、进度通知推送及中文恢复建议映射 |
| `src/health-report.ts` | 健康探测与单步建议 | 结合实时 RPC 回执与本机 `activation.json`（含开机时间与 PID 存活校验），输出结构化 `diagnostics`、版本偏移提示与唯一 `next` 指引 |
| `src/diagnostics.ts` | 只读结构化诊断投影 | 纯函数 `diagnosticReport()`：将 health/job/trace/route 投影为无敏感信息的 JSON 诊断报告与故障断点定位 |
| `src/liveness.ts` | 任务活性纯分类器 | 纯函数 `classifyActivity()`：按 `terminal > overdue > disconnected > waiting > stalled > running > quiet` 判定活性，严格禁止引导自动重发 |
| `src/safe-event.ts` | 事件与回答安全脱敏 | 剥离 `<think>` 等推理块、线性时间遮蔽私钥/JWT/API Key/凭据参数、32,000 字安全截断（保护代码块闭合）与截断提示解析 |
| `src/protocol.ts` | 公共协议与常量定义 | 任务状态枚举、命令联合类型、`NON_SUBSCRIPTION_ROUTES`、`PARALLEL_MAX`、`MAX_BATCH`、端点安全校验 |
| `src/commands.ts` | 严格命令校验器 | 拒绝未知字段、空字符与超长输入，为批量寻址、`trace`、`cwd` 等规则提供细粒度 `CommandRule` 错误码 |
| `src/dsh-home.ts` | 零依赖目录解析 | 独立实现 `$DSH_HOME` / `~/.dsh` 解析规则，确保连接器与插件零 DSH 包依赖却定位同一目录 |
| `src/client/index.tsx` | DSH 客户端插件入口 | 注入输入栏右侧 `SessionDock` 按钮、设置页卡片、`<dialog>` 焦点/IME/Esc 管控、DSH 0.4 动态 `aria-modal` 与轮询调度 |
| `src/client/remote.ts` | 客户端 RPC 编解码 | 面板 `PanelAction` / `BridgeView` 严格编解码校验、0.3/0.4 双命名键挂载（`remote.harnessBridge` / `remote:harnessBridge`）与并发去重 |
| `src/client/BridgePanel.tsx` | 本地所有者控制面板 | 纯展示组件：配对输码、记住本机、权限/并行/目录开关、任务列表、批量核对、工作会话清理与线路额度总览 |
| `src/client/TraceView.tsx` | 任务时间线视图 | 紧凑行内摘要与可展开阶段时间线纯展示组件，消费 `trace-model.ts` 输出 |
| `src/client/panel-errors.ts` | 纯 UI 错误与脱敏模型 | 零宿主/React 依赖：错误码转中文词典、会话不可用原因映射、敏感正则脱敏 |
| `src/client/panel-meters.ts` | 纯 UI 额度与线路模型 | 零宿主/React 依赖：额度新鲜度门禁、保护线/耗尽/限流/故障分级、恢复时间格式化、多账号折叠汇总 |
| `src/client/panel-jobs.ts` | 纯 UI 任务与状态模型 | 零宿主/React 依赖：连接态徽章、负载统计、任务排序/搜索/队列折叠、批量核对结果验证 |
| `src/client/trace-model.ts` | 纯 UI 时间线与错误目录 | 零宿主/React 依赖：白名单阶段归类、耗时分段计算、`ERROR_CATALOG` 公共错误目录与下一步建议 |
| `src/client/bridge.css`、`src/client/trace.css` | 隔离样式表 | 构建期注入 `__BRIDGE_CSS__`；全选择器 `.hb-` 隔离，双兼容 DSH 0.3 变量折叠与 0.4 `[data-model-compact]` 窄窗折叠 |
| `src/cli.ts`、`src/broker.ts`、`src/independent.ts`、`src/acp-client.ts`、`src/acp-host.ts`、`src/acp-runtime.ts`、`src/route-sidecar.ts` | 本地隔离模拟与 ACP 测试通道 | 离线自检 Demo 与独立 ACP 沙箱通道（禁外网 `fetch`、洗脱环境密钥），**不打包进正式订阅连接器 `dsh-bridge.mjs`** |


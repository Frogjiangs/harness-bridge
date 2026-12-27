[English](DEPLOY.md) · **简体中文**

# 部署、升级、回退与卸载手册

**适用范围**：使用发行目录中的 `deploy-desktop.mjs`，在 **Windows、macOS 与 Linux** 上离线安装、升级、回退 **Smart Flash** 与 **Harness Bridge** 插件，并同步 T3 连接器。

- **支持的 DSH 版本**：Windows / macOS / Linux 版 **DeepSeek Harness Desktop `0.3.0-rc.2` 及以上（0.3 系列）或 `0.4.0-rc.1` 及以上（0.4 系列）**。工具直接使用 DSH 自带的 Node 24 与本地已有的 pnpm 离线缓存，不需要项目源码、联网或系统 PATH 里的 `node`。
- **macOS / Linux 说明**：`deploy-desktop.mjs` 已原生支持 macOS（`DeepSeek Harness.app` 或 `DeepSeek Harness.app/Contents`）与 Linux（含 `deepseek-harness` 或 `DeepSeek Harness` 的解压/安装目录），默认 `DSH_HOME` 为 `~/.dsh`，推荐默认固定连接器目录为 `~/.local/share/dsh-bridge/connector/current`；简要命令见[macOS 与 Linux 快速部署](#macos-与-linux-快速部署)。
- **常用入口**：
  - Windows 从未装过这两款插件：做完[准备](#准备退出-dsh-并定位目录) → 看[首次安装](#首次安装)。
  - Windows 已经装着旧版：做完[准备](#准备退出-dsh-并定位目录) → 看[升级已有版本](#升级已有版本)；出问题看[回退到上一版](#回退到上一版)。
  - macOS / Linux 用户：看[macOS 与 Linux 快速部署](#macos-与-linux-快速部署)。
  - 不再使用：看[卸载](#卸载)。

## 准备：退出 DSH 并定位目录

每次安装、升级、回退前都先做好下面三步（后续命令均在**同一个 PowerShell 窗口**里运行）：

### 1. 彻底退出 DSH

等所有会话空闲并处理完「待核实」，从 DSH 左上角 **「应用 → 退出」** 退出。**只点窗口右上角 × 只是缩到托盘**——缩到托盘后要从 Windows 系统托盘右键选 **「退出 DeepSeek Harness」**，等十几秒确认进程完全结束。维护期间不要打开 DSH。

### 2. 找到 DSH 程序目录与 `DSH_HOME`

在发行目录（含 `deploy-desktop.mjs` 与 `.tgz` 的文件夹）打开 PowerShell，运行：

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

两行都输出 `True` 再继续：
- 第一行 `False`：右键桌面 DeepSeek Harness 快捷方式 →「属性」，把「目标」里 `DeepSeek Harness.exe` 所在的文件夹赋给 `$AppDir = '该文件夹'`，重跑上面最后两行。
- 第二行 `False`：把你实际使用的目录赋给 `$DshHome = '该目录'`（它下面应有 `profiles\desktop`，不要填到 `profiles\desktop` 里面），重跑最后一行。

### 3. 确认本地 pnpm 离线缓存

离线安装和回退依赖本机已有的 pnpm 离线存储与元数据缓存，不要改为联网安装。先确认 Desktop profile 的离线存储路径有效（若全新 DSH 尚未生成 `.modules.yaml`，请先打开一次 DSH 初始化插件环境后再彻底退出）：

```powershell
$Modules = Get-Content -LiteralPath (Join-Path $DshHome 'profiles\desktop\node_modules\.modules.yaml') -Raw -Encoding utf8 | ConvertFrom-Json
$Modules.storeDir
Test-Path -LiteralPath $Modules.storeDir
```

最后一行输出 `True` 后，把本机 `pnpm-cache` 复制到一个独立目录（避开 `DSH_HOME`、备份目录和发行目录）：

```powershell
$PnpmCache = Join-Path $env:LOCALAPPDATA 'pnpm-cache'
if (-not (Test-Path -LiteralPath $PnpmCache)) { $PnpmCache = Join-Path $env:USERPROFILE '.pnpm-cache' }
Test-Path -LiteralPath $PnpmCache
$OfflineData = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\offline-data'   # 可改为任意盘符下的独立目录
New-Item -ItemType Directory -Path (Join-Path $OfflineData 'pnpm-cache') -Force | Out-Null
Copy-Item -Path (Join-Path $PnpmCache '*') -Destination (Join-Path $OfflineData 'pnpm-cache') -Recurse -Force
```

如果第三行输出 `False`，运行 `Get-ChildItem -LiteralPath $env:LOCALAPPDATA, $env:USERPROFILE -Directory -Filter '*pnpm-cache'` 找到实际缓存目录赋给 `$PnpmCache` 后再复制。升级和回退可共用这一份 `$OfflineData`。

## 首次安装

适用前提：Desktop profile 中这两款插件都未声明、未启用、未安装。请把发行目录放在本机固定位置，不要删移里面的两个 `.tgz` 和 `connector\`。

### 固定连接器目录与自定义目录说明

- **默认推荐路径**：Windows 为 `%LOCALAPPDATA%\DSH-Bridge\connector\current`（PowerShell 中写作 `Join-Path $env:LOCALAPPDATA 'DSH-Bridge\connector\current'`）；macOS / Linux 为 `~/.local/share/dsh-bridge/connector/current`。
- **为什么推荐传入 `--connector-dir`**：安装、升级或回退成功时，工具会自动原子替换其中的 4 个同版连接器文件（`dsh-bridge.mjs`、`doctor.mjs`、`owner-device.mjs`、`desktop-session.mjs`）、写入 `<DSH_HOME>/state/harness-bridge/connector-dir.json` 并打印可直接粘贴的 T3 MCP 配置，以后换版不用再改 T3 路径。
- **`--backup-dir` 自动创建**：只要备份目录通过独立位置与非符号链接校验，在 `--apply` 时目录尚不存在也会自动创建，不再需要先手动新建空目录。
- **如何配置自定义连接器目录**：可以把 `$ConnectorDir` 改成任意独立于 `DSH_HOME`、发行目录和备份目录的本机盘符目录（例如 `C:\Tools\dsh-bridge-connector`；其上级目录须存在）。如果面板在「记住这台电脑」时未自动探测到你的自定义目录，只需在 T3 MCP 设置里直接填写自定义目录中的 `dsh-bridge.mjs`，或在启动 DSH 前设置环境变量 `DSH_BRIDGE_CONNECTOR_DIR` 指向该目录即可。

### 执行预检与安装

1. 设置路径与参数：

```powershell
$Target = (Get-Location).Path
$Backup = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\backup'                # 须独立于 DSH_HOME 和发行目录
$ConnectorDir = Join-Path $env:LOCALAPPDATA 'DSH-Bridge\connector\current' # 推荐默认路径，也可改为自定义独立目录
$Deploy = Join-Path $Target 'deploy-desktop.mjs'
New-Item -ItemType Directory -Path $Backup -Force | Out-Null
$DeployArgs = @('--app-dir', $AppDir, '--dsh-home', $DshHome,
    '--backup-dir', $Backup, '--connector-dir', $ConnectorDir,
    '--offline-local-data', $OfflineData)
```

2. 先做只读预检，再执行安装：

```powershell
& $DshNode $Deploy preflight @DeployArgs
```

看到 `preflight-ok`、确认 `current` 中两款插件都是 `null` 且 `version` 为目标版本后，执行：

```powershell
& $DshNode $Deploy install @DeployArgs --apply
```

3. 记下终端打印的 `backup` 路径。看到 `installed` 且两款均为目标版本后：
   - 把工具打印的 T3 MCP JSON 配置粘贴到 T3 的 MCP 设置（详细配置示例见 [LIVE-BRIDGE.zh-CN.md](LIVE-BRIDGE.zh-CN.md)）。
   - 打开 DSH，在左侧 **「插件」** 确认 Smart Flash 与 Harness Bridge 已载入，并在 Smart Flash 中配置好至少一个订阅账号。

### 首次安装一键撤回

保持 DSH 彻底退出，运行只读预检后再应用撤回（若备份目录里有多份备份，额外加上 `--upgrade-backup '<原安装输出的 backup 路径>'`）：

```powershell
& $DshNode $Deploy rollback @DeployArgs
# 确认 preflight-ok 且 version 为 null 后执行：
& $DshNode $Deploy rollback @DeployArgs --apply
```

撤回后会移除这两款插件并恢复安装前的包清单（其他插件不受影响）；如已在 T3 配置了 `dsh-bridge`，请顺手删除该条目并清理 `$ConnectorDir`。

## 升级已有版本

### 1. 升级前核对与留住退路

- **先查费用开关与在途任务**：确认 Smart Flash 的「官方余额」开关处于预期状态（默认关闭；升级、回退和断电都不会自动开启它；搭配 Smart Flash 0.6.13 及以上时 T3 任务只走订阅、不走官方余额）；等待所有在途任务结束、处理完「待核实」并保存需要的答案。
- **保留新旧发行目录**：新旧两个版本的发行目录（含各自两个 `.tgz` 与 `connector\`）都不要删移；记下 T3 里原 `dsh-bridge` 配置和一个**主会话里已完成的原任务号**。
- **备份本地状态（可选但推荐）**：顺手把 `DSH_HOME\state\harness-bridge`（任务与授权）和 `DSH_HOME\state\smart-flash-subscriptions`（线路配置）复制一份留作本机私有备份，**切勿对外分享含授权文件的备份**。

### 2. 准备参数并执行升级

将 `$PreviousVersion` 设为当前实际已装的旧版本号，并让 `$Recovery` 指向对应旧版的发行目录：

```powershell
$Target = (Get-Location).Path
$Manifest = Get-Content -LiteralPath .\release-manifest.json -Raw -Encoding utf8 | ConvertFrom-Json
$PreviousVersion = '<当前已装的上一版本号>'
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

先跑只读预检：

```powershell
& $DshNode $Deploy preflight @DeployArgs
```

看到 `preflight-ok` 并核对 `current` 和 `version` 无误后执行：

```powershell
& $DshNode $Deploy install @DeployArgs --apply
```

记下输出的 `backup`（升级前基线备份）。看到 `installed` 且两款插件均为目标版本即可继续。若中途报错：报 `CLI_FAILED` 时补齐离线缓存后可直接重跑同一条安装命令；其他错误请保持 DSH 退出并转到[回退到上一版](#回退到上一版)，不要重复安装覆盖基线。

### 3. 同步 T3、重开并按原任务号复核

1. **已用 `--connector-dir`**：工具已自动原子替换 `$ConnectorDir` 里的 4 个连接器文件，无需改 T3 路径；**已打开的 T3 会话必须重开**才会载入新连接器和新工具表（若已启用「记住本机」，保留 `args` 末尾原有的 `"--remembered"` 与 `"--workspace"`）。
   - 未用 `--connector-dir` 时，把 T3 MCP 设置里 `dsh-bridge` 的首个参数手动改为新版 `connector\dsh-bridge.mjs`（回退时改回旧版），其余参数和 `DSH_HOME` 不变。
2. 打开同一个 DSH 桌面，在左侧 **「插件」** 确认两款插件版本与载入状态，打开原会话确认授权与订阅配置均正常。
3. 重开新 T3 会话，用 `doctor.mjs` 只读复核原任务号（`--remembered` 仅用于已记住的会话）：

```powershell
$ActiveConnector = $ConnectorDir   # 未用 --connector-dir 时改为 Join-Path $Target 'connector'（回退改为 $Recovery 下的 connector）
$OriginalTask = '<刚才记下的原任务号>'
$env:DSH_HOME = $DshHome
& $DshNode (Join-Path $ActiveConnector 'doctor.mjs') --remembered --status $OriginalTask
```

> `doctor.mjs` 只查不发、不耗额度。同目录的 `desktop-session.mjs --send-once` 会**真的向模型发测试任务并消耗额度**，不要拿它做常规核对。

4. 在 T3 中确认 `bridge_connection({})`、`bridge_health({})` 显示真实订阅模式，并用 `bridge_status({id, trace:true})` 核对原任务号；查不到先回 DSH 原会话对账，不要重发。

## 回退到上一版

### 回退前注意事项

- **先关官方余额并正常退出**：如当前开启了 Smart Flash 的「官方余额」，回退前先在界面中显式关闭并确认保存（搭配 0.6.13 及以上时 T3 任务本就不走官方余额；若回退目标是更旧的 Smart Flash 或桥版本，务必先关闭）；在 DSH 停止活跃任务并彻底退出，**绝不强杀进程**。
- **先处理在途任务与待核实**：回退前等待并行任务结束、处理完「待核实」并保存需要的答案。如果退回到不支持某项新功能的旧版，任务库数据会原样保留、不会重发，但旧版可能暂时看不到部分新记录（如报 `UNKNOWN_JOB`），升回新版即恢复，**切勿重发旧任务**。
- **DSH 宿主版本兼容**：回退目标版本必须支持当前运行的 DSH Desktop 版本（例如 DSH 从 0.3 升到 0.4 后无法退回 DSH 0.3，也不能把插件退回不支持当前 DSH 版本的更旧包）。
- **状态目录保留无损**：`deploy-desktop.mjs rollback` 仅恢复插件版本、T3 连接器与升级前备份记录的其他插件包清单，不会删除会话记录、`state/harness-bridge` 或 `state/smart-flash-subscriptions`。

### 执行回退

保持 DSH 彻底退出，用**新版发行目录**的 `deploy-desktop.mjs` 先做只读预检，再执行回退：

```powershell
$RollbackArgs = $DeployArgs
# 若安装曾报错，或备份目录里有多份备份，取消下行注释并填入原安装输出的 backup 路径：
# $RollbackArgs += @('--upgrade-backup', (Join-Path $Backup 'dsh-desktop-upgrade-<编号>'))
& $DshNode $Deploy rollback @RollbackArgs
```

看到 `preflight-ok`、确认 `version` 为要退回的上一版且 `upgradeBackup` 是本轮安装前那份备份后，执行：

```powershell
& $DshNode $Deploy rollback @RollbackArgs --apply
```

看到 `rolled-back` 即完成，按「升级已有版本 → 第 3 步」重开 DSH 与 T3 会话并按原任务号复核。

### 常见报错怎么处理

| 报错 | 原因与处理 |
|---|---|
| `DESKTOP_RUNNING` | DSH 仍在运行（可能缩在托盘）。从「应用 → 退出」或托盘菜单彻底退出，等十几秒再重跑 |
| `PROFILE_LOCK` | DSH 刚退出或原生插件操作未结束。等几秒确认进程全停后再试；若上次崩溃残留锁文件，打开再正常退出一次 DSH |
| `BASELINE` | 实际已装版本与 `--previous-version` 对不上。按报错提示的实际版本改对 `$PreviousVersion` 与 `$Recovery` 再预检 |
| `DSH_HOME` | 目录下找不到 `profiles\desktop`。核对 `$DshHome`（不要填到 `profiles\desktop` 里面） |
| `HOST_VERSION` / `PACKAGE_INVALID` | DSH 版本不在支持范围，或目标包不兼容当前 DSH 版本 |
| `PLUGIN_CONFLICT` | profile 中依赖、bundle 或已装插件记录不一致。先恢复一致状态或核对当前版本 |
| `CONNECTOR_LOCATION` / `BACKUP_LOCATION` | 固定连接器目录或备份目录落进了 `DSH_HOME`、应用目录或包目录内部，或备份目录指向符号链接。改成完全独立的真实目录后重跑 |
| `PLATFORM` | 当前操作系统不在 Windows / macOS / Linux 支持范围内 |
| `CONNECTOR_BUSY` | 固定连接器目录中的文件正被已打开的 T3 会话占用。关闭相关 T3 会话后用同一命令重跑即可 |
| 安装报 `CLI_FAILED` | 多为缺少离线存储或 `pnpm-cache`（如 `ERR_PNPM_NO_OFFLINE_META`）。补齐离线缓存后用同一条命令重跑，无需手删备份 |
| 回退报 `CLI_FAILED`（提示已记录状态） | 保持 DSH 退出，补齐缓存或确认 `$Recovery` 中旧包齐全；用同一份 `--upgrade-backup` 重跑只读 `rollback`（看到 `resumeRollback: true`）再跑 `rollback --apply` |
| `UPGRADE_BACKUP_AMBIGUOUS` / `UPGRADE_BACKUP_REQUIRED` | 备份目录中存在多份或找不到唯一基线。用 `--upgrade-backup` 显式指向原安装报告中的备份路径再预检 |
| `ROLLBACK_CONFLICT` / `PRESERVATION` | 失败后 profile 里有额外改动。停止操作并保留报错原文与备份，勿手动删除失败回执绕过核对 |
| 备份目录残留 `.dsh-desktop-staging-*` | 中断留下的临时半成品，工具会自动忽略；确认无部署命令在跑后可直接删除 |

## macOS 与 Linux 快速部署

在 macOS（`darwin`）与 Linux（`linux`）上，先彻底退出 DSH Desktop（macOS 按 `Cmd+Q` 或从「应用 → 退出」；Linux 从「应用 → 退出」或托盘菜单退出并确认无残留进程），再在发行目录打开终端运行以下命令。

### 默认路径速查

| 项目 | macOS | Linux |
|---|---|---|
| `--app-dir` | `/Applications/DeepSeek Harness.app`（也支持传入 `DeepSeek Harness.app/Contents`） | `<DSH 解压或安装目录>`（含 `deepseek-harness` 或 `DeepSeek Harness`） |
| DSH 自带 Node 24 | `"$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"` | `"$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"` |
| `--dsh-home` | `~/.dsh` | `~/.dsh` |
| 推荐默认 `--connector-dir` | `~/.local/share/dsh-bridge/connector/current` | `~/.local/share/dsh-bridge/connector/current` |
| 推荐 `--backup-dir`（`--apply` 自动创建） | `~/.local/share/dsh-bridge/backup` | `~/.local/share/dsh-bridge/backup` |

### 首次安装 / 升级 / 回退简要命令（bash / zsh）

```bash
# macOS 示例（Linux 将 APP_DIR 改为解压目录，DSH_NODE 改为 "$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"）
APP_DIR="/Applications/DeepSeek Harness.app"
DSH_NODE="$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
DSH_HOME="$HOME/.dsh"
BACKUP_DIR="$HOME/.local/share/dsh-bridge/backup"
CONNECTOR_DIR="$HOME/.local/share/dsh-bridge/connector/current"

# 1. 首次安装：先只读预检，再 --apply（BACKUP_DIR 不存在会自动创建）
"$DSH_NODE" ./deploy-desktop.mjs preflight \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"

"$DSH_NODE" ./deploy-desktop.mjs install --apply \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"

# 2. 升级已有版本时额外加上 --previous-version <旧版> --recovery-dir <旧版发行目录>
#    如需指定离线 pnpm-cache 目录，可额外传入 --offline-local-data <含 pnpm-cache 的独立目录>
# 3. 回退到上一版（或撤回首次安装）：先跑只读 rollback 预检，再加 --apply
"$DSH_NODE" ./deploy-desktop.mjs rollback \
  --app-dir "$APP_DIR" --dsh-home "$DSH_HOME" \
  --backup-dir "$BACKUP_DIR" --connector-dir "$CONNECTOR_DIR"
```

安装完成后，把终端打印的 T3 MCP 配置粘贴到 T3 设置中（详细说明见 [使用说明（LIVE-BRIDGE.zh-CN.md）](LIVE-BRIDGE.zh-CN.md)），再重新打开 DSH 与 T3 会话即可。

## 卸载

直接卸载插件**不会**删掉历史任务、订阅接入配置、记住本机的授权（以后重装 T3 不用配对就能连），也不会删并行新建的「T3 · …」工作会话。要彻底清掉，按顺序做：

1. 等会话空闲，在桥接面板底部 **「管理连接」** 点 **「撤销记住本机」**，然后彻底退出 DSH。
2. 确认 DSH 已完全退出后，使用 DSH 自带的 Node 24 清除本机授权（`$DshNode`、`$DshHome`、`$ConnectorDir` 见[准备](#准备退出-dsh-并定位目录)）：

```powershell
$env:DSH_HOME = $DshHome
& $DshNode (Join-Path $ConnectorDir 'owner-device.mjs') forget
```

看到 `{"remembered":false}` 即已清除（未用固定连接器目录时，将上行路径改为发行目录下的 `.\connector\owner-device.mjs`）。
3. 在 T3 项目 MCP 设置里删掉 `dsh-bridge`；如使用过固定连接器目录（默认 `%LOCALAPPDATA%\DSH-Bridge\connector\current`），一并删除该目录。
4. 打开 DSH，把还在用 **「Flash 1214 · 智能订阅」** 的会话（包括并行新建的「T3 · …」工作会话）换回原生模型，不需要的工作会话归档或删除。接着到 DSH 左侧 **「插件」** 停用并卸载 Harness Bridge 和 Smart Flash。
5. 如果连旧任务记录和接入配置也不要了：再次彻底退出 DSH，把下面两个目录移走备份或删除（删后无法再按原号查旧任务）：
   - `DSH_HOME\state\harness-bridge`
   - `DSH_HOME\state\smart-flash-subscriptions`（含 `logs/` 本地运行日志，可整个删除）

相关文档：[使用说明（LIVE-BRIDGE.zh-CN.md）](LIVE-BRIDGE.zh-CN.md) · [项目首页（README.zh-CN.md）](../README.zh-CN.md)


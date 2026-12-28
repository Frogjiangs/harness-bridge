# 安装、升级与卸载 Harness Bridge

[English](DEPLOY.md) · **简体中文** · [概览](../README.zh-CN.md) · [操作指南](LIVE-BRIDGE.zh-CN.md) · [客户端接入](MULTI-HARNESS-GUIDE.zh-CN.md)

| 你手头有什么 | 从哪里开始 |
| --- | --- |
| 插件安装包 `personal-harness-bridge-<版本>.tgz` | [安装桌面插件](#安装桌面插件) |
| 含两个插件包、连接器目录和部署脚本的完整离线包 | [离线维护](#离线维护) |
| 只有源码 | [从源码预览](#从源码预览) |

本文对应 **0.6.6**。0.6.4 以前的[已发布安装包](https://github.com/Frogjiangs/harness-bridge/releases)安装方法不同，请先核对手头的版本。

## 安装桌面插件

[插件清单](../package.json)声明的 DSH 版本范围是 `^0.3.0-rc.2 || ^0.4.0-rc.1`，对应的两个参考版本为 `0.3.0-rc.2` 和 `0.4.0-rc.1`。DSH 0.4 会迁移工作区记录，回退桥接器无法撤销这次迁移。桥接器还没有在真的 Mac 上运行过。

1. **准备 DSH。** 安装 [DeepSeek Harness 桌面端](https://www.deepseek.com/en/harness/)。启用 [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) **0.6.13 或更新版本**，并添加一个它支持的付费订阅账号，例如 OpenCode Go 或 Ollama Cloud（[完整名单](https://github.com/Frogjiangs/dsh-smart-flash#readme)）。版本更旧时桥接器不派单，面板会提示升级。0.6.14 及以上版本还会报告空闲名额和线路限制。
2. **准备插件安装包。** 把 `personal-harness-bridge-<版本>.tgz` 放在一个不会删掉的文件夹里。附有校验值时请核对。升级的话，先看[切换版本前](#切换版本前)。
3. **安装。** 在 DSH 选择「插件 → 添加插件 → 安装第三方插件」，选中 `.tgz` 并启用 Harness Bridge。
4. **接上一个工具。** 打开一个项目对话，按[快速开始](../README.zh-CN.md#怎么装)操作，或查看[在 DSH 面板添加工具](PROFILE-REMEMBER-GUIDE.zh-CN.md#在-dsh-面板添加工具)。

**连接器不用自己装。** 连接器是你的工具用来连接 DSH 的小程序。它随插件一起提供，首次启动时，插件会把四个脚本放进 `DSH_HOME/connector/current`。`DSH_HOME` 指 DSH 的数据目录，默认是 `~/.dsh`。

```text
~/.dsh/connector/current/
  dsh-bridge.mjs
  doctor.mjs
  owner-device.mjs
  peer-bridge.mjs
```

- 如果已有同版或更新的连接器，插件会直接用它。依次检查离线安装时记录的目录、你用 `DSH_BRIDGE_CONNECTOR_DIR` 指定的目录、`DSH_HOME/connector`、已安装 `.tgz` 旁边的 `connector` 目录，以及 Windows 上的 `%LOCALAPPDATA%\DSH-Bridge\connector\current`。`DSH_BRIDGE_CONNECTOR_DIR` 要写绝对路径，在启动 DSH 前设好。
- 放在别处的旧版连接器会原样保留，已经用它配置好的工具照常工作。面板会把这些工具标为「要更新」，点「更新配置」即可换到新位置。
- 面板提示找不到连接器时，先确认 `DSH_HOME/connector/current` 可以写入，再重启 DSH。如果那个目录里有插件没见过的文件，插件不会去动它。

## 找到 Node 和连接器

从面板复制的命令已经带好两个完整路径，只有自己敲命令时才需要看这一节。DSH 自带 Node 24。终端里没有 `node` 或版本太旧时，请换成下表对应的完整路径。PowerShell 中，带引号的程序路径前要加 `&`。

| 系统 | 相对 DSH 应用目录的 Node 路径 |
| --- | --- |
| Windows | `resources/runtime/primary-runtime/dependencies/node/bin/node.exe` |
| macOS，从 `.app` 开始 | `Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node` |
| Linux，从应用目录开始 | `resources/runtime/primary-runtime/dependencies/node/bin/node` |

进入连接器目录试一条命令。面板命令里 `dsh-bridge.mjs` 所在的文件夹就是连接器目录，通常是 `~/.dsh/connector/current`。

DSH 用了自定义数据目录时，连接器在那个目录的 `connector/current` 里。先把 `DSH_HOME` 设为数据目录，也就是包含 `profiles/desktop` 的那一层，再把下面第一行换成 `cd "$DSH_HOME/connector/current"`，PowerShell 用 `cd "$env:DSH_HOME\connector\current"`。

```sh
cd ~/.dsh/connector/current
node dsh-bridge.mjs --version
node dsh-bridge.mjs init --detect
```

`init --detect` 列出这台电脑上找到的工具，不改任何东西。已配置的显示配置文件在哪里，其余的附一条可以直接复制的命令。命令行跟随系统语言，也可以加 `--lang zh` 或 `--lang en`，或设置 `HB_LANG`。工具里的 AI 读到的文字也一样。Mac 或 Linux 上某个工具的语言不对时，在它的桥接配置里设 `HB_LANG=zh`。

要检查配置文件，请在项目根目录运行下面这条，这样也能查到项目里的配置。

```sh
node "<CONNECTOR_DIR>/doctor.mjs" --clients
```

这条会列出全部 55 项，只查一款就加 `--client cursor`。这项只读检查会查找 49 项的配置文件，另外 6 项（含 T3）提示手动核对。想手动配置，请看[客户端指南](MULTI-HARNESS-GUIDE.zh-CN.md#选择客户端)和[手动配对](LIVE-BRIDGE.zh-CN.md#手动配对)。

## 从源码预览

适合在安装之前先看看会生成什么配置。需要 Node.js `^24.22.3 || >=26.13.1` 和 `pnpm@11.21.0`。依赖包都在公共 npm 上，包括 `@deepseek-ai/*`。没装 `pnpm` 时，把下面的 `pnpm install` 换成 `npx pnpm@11.21.0 install`。Node 24 也可以先运行一次 `corepack enable`。在仓库根目录运行：

```sh
pnpm install
node scripts/build-connector.mjs
cd dist/subscription
node dsh-bridge.mjs --version
node dsh-bridge.mjs init --client hermes
```

构建会把四个脚本写入 `dist/subscription/`。版本号显示 `0.0.0-dev`，源码构建就是这样。这里的 `init` 只打印配置，不需要 DSH 会话或订阅。没有自定义过 `DSH_HOME` 时，Hermes 的配置里不会写这一项。

**`pnpm run build` 生成的是模拟插件，请勿装进日用 DSH。** 它不会执行真实任务，版本号显示 `0.1.0-sim.2`。私有包清单标识的是源码版本 0.6.6。桌面端请使用正式发布的插件安装包。

## 切换版本前

- 保存结果和任务编号。等待运行中的任务结束，到原 DSH 会话处理「待核实」。
- 妥善保管客户端配置和 `.bak` 备份。如果某个客户端用的连接器在你打算删除的目录里，先把原命令里的 `--write` 换成 `--remove`，其他参数不变，运行一次移除旧条目，安装后再重新添加。也可以在面板点「更新配置」来换。
- 保留旧版插件安装包。离线升级还应保留旧版完整目录和安装报告。
- 退出客户端，在 DSH 选择「应用 → 退出」。关闭窗口可能只是缩到托盘。macOS 和 Linux 上，共用同一账本的所有宿主都要正常退出。保留锁文件。
- 手动升级或回退时，按上文步骤安装另一个版本的插件安装包，再重启 DSH。先确认它支持当前的 DSH。重启各个工具后，用原编号查询旧任务。
- **从 0.6.4 以前的版本升级？** Smart Flash 须为 0.6.13 或更新版本。连接器现在是四个文件，目录里若还留着 `desktop-session.mjs`，可以删掉。见[升级须知](../CHANGELOG.zh-CN.md#升级前先看)。

## 离线维护

仅在拿到**完整离线包**时使用。进入含同版双插件压缩包、`connector/` 和 `deploy-desktop.mjs` 的目录。单独下载的桥接器和另一个版本的 Smart Flash 无法直接拼成这种离线包。若使用仓库中的[源码脚本](../scripts/deploy-desktop.mjs)，还要传 `--version <TARGET_VERSION>`，安装预检和安装时另传 `--package-dir <BUNDLE_DIR>`。

维护期间保持 DSH 退出。桌面配置、离线 pnpm 存储和元数据缓存应已就绪。需要另选缓存时，加 `--offline-local-data <DIR>`，指向 `pnpm-cache` 的父目录。备份和连接器各用一个独立目录，都放在安装包目录和 DSH 数据目录之外。备份目录不存在时，`--apply` 会自动创建。连接器目录建议用 Windows 的 `%LOCALAPPDATA%\DSH-Bridge\connector\current`，或 macOS 和 Linux 的 `~/.local/share/dsh-bridge/connector/current`。每次安装或回退都会替换其中的四个脚本，客户端配置不用改。把下方占位符换成本机绝对路径或相应版本号。

### Windows PowerShell

在新版离线包目录准备参数。若自定义过 DSH 数据目录，请改成实际位置。两项检查都应返回 `True`。

```powershell
$AppDir = '<DSH_APP_DIR>'
$DshHome = Join-Path $HOME '.dsh'
$DshNode = Join-Path $AppDir 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
$Common = @('--app-dir', $AppDir, '--dsh-home', $DshHome,
  '--backup-dir', '<BACKUP_DIR>', '--connector-dir', '<CONNECTOR_DIR>', '--lang', 'zh')
Test-Path -LiteralPath $DshNode, (Join-Path $DshHome 'profiles/desktop')
```

**仅升级时执行下一行。** 填入已安装的桥接器版本及其原离线包目录。首次安装和撤销首次安装时都不加这行。

```powershell
$Common += @('--previous-version', '<OLD_BRIDGE_VERSION>', '--recovery-dir', '<OLD_BUNDLE_DIR>')
```

### macOS 或 Linux 的 Bash

macOS 的 `APP_DIR` 填 `.app` 目录，Linux 填包含可执行文件和 `resources/` 的应用目录。使用 AppImage 时，先解压到固定目录。

```bash
APP_DIR="<DSH_APP_DIR>"
DSH_HOME="$HOME/.dsh"
DSH_NODE="$APP_DIR/resources/runtime/primary-runtime/dependencies/node/bin/node"
if [[ "$APP_DIR" == *.app ]]; then
  DSH_NODE="$APP_DIR/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
fi
common=(--app-dir "$APP_DIR" --dsh-home "$DSH_HOME"
  --backup-dir "<BACKUP_DIR>" --connector-dir "<CONNECTOR_DIR>" --lang zh)
```

**仅升级时执行下一行。** 填入已安装的桥接器版本及其原离线包目录。

```bash
common+=(--previous-version "<OLD_BRIDGE_VERSION>" --recovery-dir "<OLD_BUNDLE_DIR>")
```

### 先预检再执行

每一步只运行自己所用终端对应的命令。首次安装要求两款插件都不存在。若只有 Smart Flash，请按[安装桌面插件](#安装桌面插件)单独安装桥接器。

**第一步，只预检。**

```powershell
& $DshNode ./deploy-desktop.mjs preflight @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs preflight "${common[@]}"
```

确认 `status` 为 `preflight-ok`，核对 `current` 和 `version`。若 `updateScope.mode` 为 `bridge-only`，检查 `preservedFlash` 是否为要保留的独立 Smart Flash 版本。`--previous-version` 始终填已安装的**桥接器**版本。

**第二步，核对报告后再安装。**

```powershell
& $DshNode ./deploy-desktop.mjs install --apply @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs install --apply "${common[@]}"
```

保存状态为 `installed` 的报告和其中的 `backup` 路径。核对连接器版本，重开 DSH 和客户端，用原编号查询已有任务。

### 回退离线安装

再次正常退出相关进程。使用**新版离线包**的脚本，沿用原参数和备份目录。若存在多份备份，下面的回退预检和实际回退都要加 `--upgrade-backup <ORIGINAL_BACKUP_PATH>` 指定原备份。

```powershell
& $DshNode ./deploy-desktop.mjs rollback @Common
```

```bash
"$DSH_NODE" ./deploy-desktop.mjs rollback "${common[@]}"
```

确认 `preflight-ok`、`upgradeBackup` 和目标 `version`。目标为 `null` 表示撤销首次安装，会移除两款插件。确认后在同一条 `rollback` 命令末尾加 `--apply` 执行，等待 `rolled-back`。升级回退恢复受管插件的包状态和指定的连接器，不还原会话、任务数据库或设备授权。

若看到 `RECEIPT_UNVERIFIED`、`PACKAGE_MISMATCH` 或离线缺包，保持 DSH 退出，找回原安装包、回执或缓存后，沿用原备份重新预检。重新安装会另建备份基准。

## 卸载桥接器

1. 在「桥接 → 管理连接」点「停用桥接」。如果有其他工具保存过授权，按钮会显示「停用并撤销全部授权」或「停用并撤销其他工具的授权」，确认框会列出这些工具。这一步会关闭本会话的桥接，并撤销这台电脑上所有单独授权的工具，包括连到其他会话的。T3 正用记住的授权连着本会话时，也会一起撤销。请到 DSH 核对运行中的任务是否已停止。然后运行 `node owner-device.mjs status --all-profiles`，仍列出的名称用 `node owner-device.mjs forget --profile <名称>` 逐个撤销，再运行 `node owner-device.mjs forget` 撤销 T3。[核对已保存的授权](PROFILE-REMEMBER-GUIDE.zh-CN.md#卸载之前)，另行撤回[互桥方向](MULTI-HARNESS-GUIDE.zh-CN.md#可选的本机互桥)。
2. 趁连接器还在，逐个移除客户端条目。在面板写入或用 `--write` 加入的条目，把原命令里的 `--write` 换成 `--remove` 来移除，`--config`、`--remembered`、`--profile`、`--project` 等其他参数都照旧。要用条目里 `command` 写的那个 Node 来运行，面板写入的条目用的是 [DSH 自带的 Node](#找到-node-和连接器)。手动改过的条目，按 `init --client <ID>` 输出的移除说明处理。重启客户端，停止互桥接收端。
3. 在 DSH 停用并卸载 Harness Bridge。仍在使用 Smart Flash 时可保留它。确认没有客户端再用连接器后，就可以删掉它的目录。
4. 卸载会保留会话和本地历史。请妥善保管 `DSH_HOME/state/harness-bridge`，删除后将无法按原编号查询历史任务。

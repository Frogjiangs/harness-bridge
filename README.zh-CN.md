<div align="center">

<a href="docs/assets/logo-dark.svg#gh-dark-mode-only"><img src="docs/assets/logo-dark.svg#gh-dark-mode-only" width="68" alt=""></a>
<a href="docs/assets/logo-light.svg#gh-light-mode-only"><img src="docs/assets/logo-light.svg#gh-light-mode-only" width="68" alt=""></a>

<h1>Harness Bridge</h1>

**让 T3 在本机 DeepSeek Harness Desktop（DSH）里同时查报错、补测试，每件事跑在独立工作会话里。**<br>
搭配 Smart Flash 0.6.13+，T3 任务只用订阅额度，桥接器只在本机通信，不开放 TCP 端口。

[![Release v0.4.102](https://img.shields.io/badge/Release-v0.4.102-2563EB?style=flat-square)](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102)
[![DSH 0.3 & 0.4](https://img.shields.io/badge/DSH-0.3%20%26%200.4-435571?style=flat-square)](#快速上手)
[![MIT License](https://img.shields.io/badge/MIT-License-0F766E?style=flat-square)](LICENSE)

[English](README.md) · **简体中文** · [快速上手](#快速上手) · [在线交互展示页](https://frogjiangs.github.io/harness-bridge/) · [更新日志](CHANGELOG.zh-CN.md)

</div>

<a href="docs/assets/hero-overview-zh-dark.png#gh-dark-mode-only"><img src="docs/assets/hero-overview-zh-dark.png#gh-dark-mode-only" width="100%" alt="中文桥接面板显示各账号的订阅余量和任务进度，右侧是并行上限、目录权限和输入栏中的桥接入口"></a>
<a href="docs/assets/hero-overview-zh-light.png#gh-light-mode-only"><img src="docs/assets/hero-overview-zh-light.png#gh-light-mode-only" width="100%" alt="中文桥接面板显示各账号的订阅余量和任务进度，右侧是并行上限、目录权限和输入栏中的桥接入口"></a>

<p align="center"><em>从 DSH 输入栏点「桥接」，就能查任务进度和订阅余量。图中的任务和用量均为示例。</em></p>

## 为什么用 Harness Bridge

- ⚡ **几件事一起做。** 记住本机并允许发单后，默认最多同时开 4 个工作会话，实际数量取决于可用的订阅名额。

- 🛡️ **随时接手。** 在工作会话里发条消息，T3 就会交还这个会话，后续回复也不再转给它。

- 🔒 **默认留在当前项目。** 新工作会话沿用主会话的目录。要让 T3 自选文件夹，得先在面板里授权。

- 🌐 **多个订阅，一眼看清。** 每个账号还剩多少额度、哪条线路在限流，打开面板就知道。

## 快速上手

**Windows · macOS · Linux**<br>
DSH 0.3 系列从 `0.3.0-rc.2` 起支持，0.4 系列从 `0.4.0-rc.1` 起支持。

### 1. 下载并安装

先在 DSH 安装并启用 [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) 0.6.13 或更新版，添加至少一个可用的订阅账号。即使开了官方余额，T3 任务和子任务也只用订阅额度。

从 [v0.4.102 发布页](https://github.com/Frogjiangs/harness-bridge/releases/tag/v0.4.102) 下载以下两个文件，用 `SHA256SUMS.txt` 校验。

| 文件 | 怎么用 |
| --- | --- |
| `personal-harness-bridge-0.4.102.tgz` | 在 DSH 选「插件 → 添加插件 → 安装第三方插件」，选中此文件并启用。 |
| `connector-v0.4.102.zip` | 解压到 `DSH_HOME` 以外的固定目录，找到 `dsh-bridge.mjs`。 |

彻底退出 DSH（包括系统托盘）再打开。看到输入栏里的 **「桥接」** 就可以继续了。

### 2. 配置 T3 MCP

在 T3 项目的 MCP 设置中添加 `dsh-bridge`。替换下面两处路径，保存后重开 T3 会话。

- `<DSH_NODE_24>` 填 DSH 自带的 Node 24 可执行文件的绝对路径。[怎么找 Node 24](docs/LIVE-BRIDGE.zh-CN.md#本机命令怎么跑与排错)
- `<CONNECTOR_DIR>` 填 `dsh-bridge.mjs` 所在目录的绝对路径。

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

1. 在 DSH 新开一个会话，选 **「Flash 1214 · 智能订阅」**，权限选「只能查看」或「工作区内修改」。
2. 点 **「桥接」**，填入会话别名，点 **「启用桥接」**，复制完整连接名。
3. 把连接名发给 T3，让它调用 `bridge_pair`。在 10 分钟内把 T3 给出的 6 位码填回 DSH。
4. 首次配对默认只读。要让 T3 派任务，勾选 **「允许 T3 发送和取消任务」**，再点 **「确认配对」**。

**检查连接。** 把下面这句话发给 T3。检查本身不消耗 DSH 订阅额度。

> 用 `dsh-bridge` 调用 `bridge_connection` 和 `bridge_health`，告诉我现在能不能发任务。先别提交任务。

**试发第一笔任务。** 面板显示 **「已连接 T3 · 可发单」** 后，把下面这句话发给 T3。这一步会用到订阅额度。

> 用 `dsh-bridge` 读一下这个项目的 README，列出在本机启动项目的步骤，不改文件。

### 可选 · 自动重连与并行

在刚配对的主会话完成一笔任务后，打开 **「管理连接 → 记住这台电脑」**，选 **「可发单」** 并确认。
打开「T3 可以同时派多笔」。用下面任一配置替换首次配对的配置，填好路径后重开 T3 会话。

**每次自动重连**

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

现在可以让 T3 同时做两件事。每个新会话都需要单独说明任务。

> 用 `dsh-bridge` 新开两个工作会话。一个审查当前代码改动，另一个列出这些改动需要补的测试。都不要改文件。

## 断线后怎么查，怎么停

<a href="docs/assets/safety-gates-zh-dark.png#gh-dark-mode-only"><img src="docs/assets/safety-gates-zh-dark.png#gh-dark-mode-only" width="100%" alt="中文面板提示先核实任务是否已停止，管理连接菜单可撤销记住本机或停用桥接"></a>
<a href="docs/assets/safety-gates-zh-light.png#gh-light-mode-only"><img src="docs/assets/safety-gates-zh-light.png#gh-light-mode-only" width="100%" alt="中文面板提示先核实任务是否已停止，管理连接菜单可撤销记住本机或停用桥接"></a>

- **断线后先查原任务。** 让 T3 用 `bridge_list` 和原来的 `requestId` 查结果。桥接器不会自动重发任务。
- **待核实。** 只有相关会话会暂停。先点「去对话查看」，确认任务已停再解除暂停。[查看中断处理步骤](docs/LIVE-BRIDGE.zh-CN.md#中断以后怎么收拾)
- **随时收回权限。** 在「管理连接」里点「停用桥接」，桥接器会拒绝新连接，并请求停止正在运行的任务和子任务。

## 深入了解

其他支持通过标准输入输出（stdio）连接 MCP 的编程助手也能用这个连接器。上面的配置步骤以 T3 为例。

[日常使用与排障](docs/LIVE-BRIDGE.zh-CN.md) · [部署、升级与回退](docs/DEPLOY.zh-CN.md) · [架构设计](docs/ARCHITECTURE.zh-CN.md) · [完整更新日志](CHANGELOG.zh-CN.md)

## 卸载

等任务结束并处理完「待核实」，再打开「管理连接」。若已记住本机，先点「撤销记住本机」。最后点「停用桥接」。

[删除 T3 配置、连接器并卸载插件](docs/LIVE-BRIDGE.zh-CN.md#彻底撤回与卸载)。已有会话和任务记录默认保留。

[贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [MIT 许可](LICENSE)

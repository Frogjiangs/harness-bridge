<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" alt="" width="56">
</picture>

# Harness Bridge

[English](README.md) · **简体中文** · [网页版](https://frogjiangs.github.io/harness-bridge/?lang=zh) · [更新日志](CHANGELOG.zh-CN.md)

在 Cursor、Codex、Claude Code 这类编程工具里说一句话，就能让 [DeepSeek Harness 桌面版](https://www.deepseek.com/en/harness/)（DSH）去干活。DSH 在自己的对话里做，你看得到全过程，做完的回答会交回派任务的那个工具。

例如在 Cursor 里说：“用 dsh-bridge 让 DSH 看看登录测试为什么失败，不要改文件。”DSH 里就多了一笔任务：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dsh040-0604-tasks-zh-dark.png">
  <img src="docs/assets/dsh040-0604-tasks-zh.png" alt="DSH 里的桥接面板。来自 cursor 的任务正在运行，旁边有「取消」。来自 codex 的已完成。" width="720">
</picture>

主力工具额度不够、想换个模型再查一遍、有活可以丢出去慢慢跑，这几种时候最用得上。重活花的是你接在 DSH 里的订阅。

## 要先有什么

| | |
| --- | --- |
| DSH 桌面版 | `0.3.0-rc.2` 或 `0.4.0-rc.1`，Windows 或 Linux |
| [Smart Flash](https://github.com/Frogjiangs/dsh-smart-flash) | 另一个免费的 DSH 插件，0.6.13 或更新版本。DSH 靠它使用你的订阅 |
| 一份付费订阅 | OpenCode Go、Ollama Cloud、Qwen Token Plan，或 [Smart Flash 支持的其他几家](https://github.com/Frogjiangs/dsh-smart-flash#readme)。Claude、ChatGPT、Cursor 的订阅不能用来跑 DSH 的任务 |
| 一款编程工具 | 要和 DSH 在同一台电脑上。[查你的工具](https://frogjiangs.github.io/harness-bridge/?lang=zh#tools) |

不用另外装 Node。

## 怎么装

1. **装插件。** 从[发布页](https://github.com/Frogjiangs/harness-bridge/releases/latest)下载 `personal-harness-bridge-0.6.6.tgz`。在 DSH 里点「插件 → 添加插件 → 安装第三方插件」，选中它，再启用。Smart Flash 也这样装，装好后[给它加上你的订阅账号](https://github.com/Frogjiangs/dsh-smart-flash/blob/main/docs/INSTALL.md)。
2. **给工具授权。** 在 DSH 给你的项目新开一个对话，专门用来接任务。模型选「Flash 1214 · 智能订阅」。权限选「仅可查看」，想让 DSH 改文件就选「工作区内修改」。开了完全访问，桥接器不接任务。点输入栏的「桥接」，选你的工具，选「可发单」，再点「授权给当前会话」。
3. **写好配置。** 点「写入配置」，看清要改哪个文件、加什么，再点「确认写入」。原文件会先备份。DSH 重启之前可以在面板里撤回，但写完以后你又改过这个文件的话，要自己改回去。没有这个按钮的工具，运行 DSH 给的命令，照它打印的说明添加。Windows 用 PowerShell。
4. **重启你的工具，试一句：** “用 dsh-bridge 让 DSH 总结一下 README，不要改文件。”

T3 Code 第一次要用六位数字连接：让它调用 `bridge_pair`，把数字填进 DSH 的桥接面板，再让它调用 `bridge_connection` 核对。[步骤在这里](docs/LIVE-BRIDGE.zh-CN.md#手动配对)。用 Claude Code 的话，运行面板给的命令后，终端会打印一条 `claude mcp add`。到项目文件夹里运行它，只对那个项目生效。想对所有项目生效，把 `--scope local` 换成 `--scope user`。

## 任务派出去以后

| 你想 | 怎么做 |
| --- | --- |
| 看进度 | 打开那个 DSH 对话。桥接面板里也列着没做完的和最近的任务 |
| 停掉 | 点任务旁边的「取消」，或者让派它的工具取消 |
| 自己接手 | 直接在那个 DSH 对话里打字。之后的回答只留在 DSH，不再传给工具 |
| 找回没等到的回答 | 先别重发。让工具用 `bridge_list` 找到这笔任务，再用 `bridge_wait` 等结果 |
| 处理「待核实」 | 桥接器说不清这笔怎么结束的，例如 DSH 中途关了。点「去对话查看」，确认已经停了，再解除暂停。不会重做一遍 |
| 不让某个工具用了 | 点它名字旁边的「撤销」，T3 Code 用「撤销记住本机」。只删配置不算撤销 |
| 全都停掉 | 点「停用桥接」。它会关掉这个对话的桥接，并撤销这台电脑上其他已保存的工具，确认前会逐个列出 |

工具说找不到 `bridge_health`，或者面板一直没显示连上，先完全退出工具再打开。还不行就[检查配置文件](docs/LIVE-BRIDGE.zh-CN.md#客户端里找不到桥接工具)。

## 会花什么钱

每次派任务之前，Harness Bridge 都会先确认只走订阅，不动按量计费的 DeepSeek 官方余额。确认不了就不派。

订阅商自己的超额扣费它管不到。不想在 OpenCode Go 套餐外花钱，要自己关掉 [Use balance](https://opencode.ai/docs/go/)。Go Teams 里它一开始就是开的。

## 数据去哪

工具和 DSH 只在这台电脑上通信，不开网络端口。任务内容会发给你在 DSH 里用的模型服务商，回答会交回派任务的工具。你授权之前，工具什么也派不了。

## 现在还不行的

- 没有在 Mac 上测过，也没测过比 `0.4.0-rc.1` 更新的 DSH。
- 名单里有 55 款工具，我们测过其中 29 款的官方 Linux 版，DSH 由测试程序代替。22 款自己派出了任务，5 款由测试程序代派，2 款只看了能不能连上、看不看得到桥接工具。0.6.6 重测了其中 16 款。其余工具只核对过配置写法。
- 能一次派几笔任务的只有 [T3 Code](docs/LIVE-BRIDGE.zh-CN.md#记住本机并开启并行)，要先记住这台电脑，默认最多 4 笔。其他工具一次一笔。
- DSH 模型菜单里的名字只有中文。

[每一项测试和结果（英文）](docs/VERIFICATION.md)

## 出了问题

在你的项目文件夹里打开终端，运行：

```sh
node "$HOME/.dsh/connector/current/doctor.mjs" --report
```

没装 Node，或者 DSH 的数据目录不在 `~/.dsh`，看[这里](docs/DEPLOY.zh-CN.md#找到-node-和连接器)怎么改这条命令。它会打印一份排障报告，不含密钥和聊天内容。自己看一遍，再贴到 [Issues](https://github.com/Frogjiangs/harness-bridge/issues)。

只想看看某个工具的配置长什么样，不改文件，就在同一个连接器目录里运行 `node dsh-bridge.mjs init --client hermes --remembered`，把 `hermes` 换成你的工具。

## 更多

[升级和卸载](docs/DEPLOY.zh-CN.md) · [各款工具的接法](docs/MULTI-HARNESS-GUIDE.zh-CN.md) · [操作和排障](docs/LIVE-BRIDGE.zh-CN.md) · [保存和撤销授权](docs/PROFILE-REMEMBER-GUIDE.zh-CN.md) · [内部怎么工作](docs/ARCHITECTURE.zh-CN.md) · [安全说明](SECURITY.md) · [参与开发](CONTRIBUTING.md)

## 许可

免费，仅限非商业使用。可以自己用、改、分享，不能拿去卖，也不能做进收费的东西里。不允许 AI 爬虫（包括 Claude 的）采集代码、文档和网页。它是在 MIT 许可上加了这两条限制，[全文在这里](LICENSE)。0.6.4 及更早的版本当时按 MIT 发布。

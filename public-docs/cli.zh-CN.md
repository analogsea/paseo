---
title: CLI 参考
description: "Paseo CLI 参考：在终端中管理项目、工作区、Agent、插件、脚本、定时任务、daemon 和权限。"
nav: CLI 参考
---

# CLI 参考 {#cli-reference}

Paseo CLI 让你在终端中管理 Agent。它与 daemon 的 API 提供的接口相同，因此能在应用中做的事，都可以在命令行中完成。

> **Agent 编排**：你可以让编程 Agent 使用 Paseo CLI 启动和管理其他 Agent。Paseo 会识别发起调用的 Agent，因此通过 CLI 创建的执行者会继承调用方的工作区和父级默认值。参阅[调用方上下文与原生工具策略](/docs/mcp)。

运行 `paseo prime` 可查看与已安装 CLI 版本匹配的简明约定。它可离线使用，始终输出纯文本，即使传入 `--json` 也是如此。在受管会话中，请使用 `"$PASEO_CLI" prime`。

## 速查 {#quick-reference}

```bash
paseo run --provider codex "fix the tests"  # Start an agent
paseo ls                             # List running agents
paseo attach <id>                    # Stream agent output
paseo send <id> "also fix linting"   # Send follow-up task
paseo logs <id>                      # View agent timeline
paseo stop <id>                      # Stop an agent
paseo usage                          # Show account quotas and balances
```

## 账号用量 {#account-usage}

显示主机用量来源中的账号配额和余额：

```bash
paseo usage
paseo usage ls --refresh
paseo usage ls --agent <agent-id>
paseo usage inspect <report-id>
paseo usage inspect <report-id> --refresh
```

`paseo usage` 等同于 `paseo usage ls`。摘要按账号对时间窗口和余额分组，并显示报告 ID、来源和账号标签、状态以及获取时间戳。缺失的值显示为 `-`；不可用和失败的报告会附带原因。

把列表中的完整报告 ID 复制到 `inspect` 中，可以查看重置时间、余额和单位、套餐详情、提供的预测，以及附带恢复说明的登录失败信息。报告 ID 需要完全匹配。

`--agent` 选择与某个 Agent 关联的账号配额。它不会统计该 Agent 的 token 消耗或费用。请使用完整的 Agent ID 或该 Agent 的完整会话 ID，并且不要把 `--agent` 与 `inspect` 一起使用。

查询会在可用时使用主机的五分钟缓存。添加 `--refresh` 可以绕过缓存。使用 `--host` 或 `--home` [选择一个 daemon](#select-one-daemon)。不支持用量来源的主机会返回一条更新提示。

### 在脚本中使用用量 {#usage-in-scripts}

```bash
paseo usage ls --json
paseo usage inspect <report-id> --json
paseo usage ls --quiet
```

列表的 JSON 始终是一个数组，没有返回报告时为 `[]`。inspect 的 JSON 是一个报告条目。每个条目包含 `id`、`sourceId`、`sourceLabel`、`account`、`fetchedAt` 和一个嵌套的 `report`。访问其数据之前，请先读取 `report.status`：

| 状态          | 字段                                                       |
| ------------- | ---------------------------------------------------------- |
| `available`   | `windows`，以及可选的 `planLabel`、`balances` 和 `details` |
| `unavailable` | `problem`，说明凭据过期、被拒绝或缺少配额                  |
| `error`       | `error`，失败信息                                          |

条目还可能包含 `loginErrors`。结构化输出会保留数值和可选字段。支持标准的 `--format yaml`、`--no-headers` 和 `--no-color` 选项；`--quiet` 输出完整的报告 ID。

查询完成时以状态 `0` 退出，即使个别报告不可用或失败也是如此。连接或请求失败、不支持的主机、未知的报告 ID 以及相互冲突的选择器会以状态 `1` 退出，并把错误写到 stderr。结果为空时，人类可读的输出会显示 **No usage reports returned**；这并不能说明每个来源的账号发现是否都成功了。

## 已连接的主机 {#connected-hosts}

`--host` 选择要管理其已保存连接的 daemon。请用注册项的 `registrationId`，不要用标签。

```sh
paseo --host localhost:6767 host add 'ssh://deploy@build-box' --label build-box --meta team=infra
paseo --host localhost:6767 host ls --json
paseo --host localhost:6767 host inspect hst_123
paseo --host localhost:6767 host update hst_123 --meta team=tools --remove-meta obsolete
paseo --host localhost:6767 host update hst_123 --connection 'ssh://deploy@new-address'
paseo --host localhost:6767 host disable hst_123
paseo --host localhost:6767 host enable hst_123
paseo --host localhost:6767 host rm hst_123
```

`add` 接受 TCP/主机和端口、`ws://`/`wss://`、本地 socket/管道、SSH，以及 relay/配对 URL。
SSH 连接到已经运行的 daemon。如果该 daemon 需要密码，在 SSH URI 中添加 `?password=...`（已有 `daemonPort` 时使用 `&password=...`）。无法访问的目标仍会保存，并自动重试。
`ls` 包括已禁用和连接失败的主机。`inspect` 包括不含凭据的连接详情和恢复说明。
JSON 输出不会包含连接凭据。

`update --meta` 替换指定的键；`--remove-meta` 删除键。替换连接会保留已固定的 daemon 身份。
只有确认目标已改变后，才应同时使用 `--replace-identity` 和 `--connection`。
`rm` 删除已保存的连接；该主机上的 Agent 和工作区会继续运行。

## Provider 诊断 {#provider-diagnostics}

让 daemon 检查它实际使用的 Provider 环境：

```bash
paseo provider diagnostic claude
paseo provider diagnostic codex --json
paseo --host devbox:6767 provider diagnostic opencode
```

诊断信息包括配置的命令、daemon 的 `PATH` 和 shell、匹配到的二进制文件、解析出的路径、版本、模型数量和 Provider 状态。对于远程 daemon，请使用全局的 `--host` 选项。这与 **设置 → 你的主机 → Providers → 对应 Provider → 诊断报告** 下显示的诊断相同。

## 运行 Agent {#running-agents}

使用 `paseo run` 启动一个带任务的新 Agent。`--provider` 是必需的；可通过 `provider ls` 和 `provider models` 查找 Provider 和模型：

```bash
paseo run --provider codex "implement user authentication"
paseo run --provider codex "refactor the API layer"
paseo run --provider codex --no-wait "run the focused test suite"
paseo run --provider codex --output-schema schema.json "name this branch"
paseo run --provider codex --new-workspace worktree --worktree-mode branch-off --new-branch feature/x --base origin/main "implement feature X"
paseo run --provider codex --workspace <workspace-id> "review the current diff"
paseo run --provider codex --output-schema schema.json "extract release notes"
paseo run --provider codex --output-schema '{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"]}' "summarize release notes"
```

在人工操作的 shell 中，未显式指定工作区位置的运行会为当前目录创建一个新的本地工作区。使用 `--workspace <id>` 把 Agent 加入一个已有的工作区，或者使用 `--new-workspace local|worktree` 为这次运行显式创建一个单独的工作区。

创建 worktree 时接受 `--worktree-mode branch-off|checkout-branch|checkout-pr`，以及相应的 `--new-branch`/`--base`、`--branch` 或 `--pr-number`/`--forge` 选项。使用 `--worktree-slug` 选择托管目录的 slug。

[异步委派](#asynchronous-delegation)介绍了工作区位置如何影响 Agent 发起运行时的父子关系。

使用 `--new-workspace` 时，可以通过 `--project <id>` 选择项目，并用 `--no-background` 让新工作区可见。

使用 `--output-schema` 只返回符合 schema 的 JSON 输出。你可以传入 schema 文件路径，或内联的 JSON schema 对象。此模式不能与 `--no-wait` 一起使用。

`run` 和 `send` 都接受一个提示词来源：位置参数文本、`--prompt <text>` 或 `--prompt-file <path>`。使用 `--prompt-file -` 显式读取 UTF-8 stdin；不会自动读取 stdin。例如：`paseo run --provider codex --prompt-file task.md --no-wait --json`。

参阅[异步委派](#asynchronous-delegation)，了解 `paseo run` 和 `paseo send` 何时等待，以及如何改变默认行为。

旧的 `run --background` 和 `-d` 别名仍然表示 `--no-wait`。它们已被弃用，不会出现在帮助中，并会向 stderr 输出警告。请在脚本中使用 `--no-wait`。工作区的可见性通过 `workspace create --background` 单独选择；本版本不会改变 `run --background` 的含义。

## 项目 {#projects}

把当前目录注册为项目，然后列出 daemon 知道的项目：

```bash
cd ~/dev/my-app
paseo project create
paseo project ls
```

使用 `paseo project ls` 中的项目 ID 重命名、重置或删除项目：

```bash
paseo project rename <project-id> "My app"
paseo project rename <project-id> --reset
paseo project delete <project-id>
```

`--reset` 恢复由项目目录推导出的名称。删除项目会归档它的活动工作区，并把项目从 Paseo 中移除。它不会删除项目目录。

从运行 CLI 的机器上传图片、从 URL 导入图标，或恢复自动图标。项目名称保持不变。`--url` 在 CLI 所在机器上下载，接受图片或网站地址；对于网站，会使用它声明的图标。

```bash
paseo project icon <project-id> --file ./logo.png
paseo project icon <project-id> --url https://example.com
paseo project icon <project-id> --reset
```

对于本地 daemon，`paseo project create [path]` 默认使用当前目录，并在 CLI 所在机器上解析相对路径。当你使用全局的 `--host` 选项或 `PASEO_HOST` 时，请提供目标 daemon 能访问的路径：

```bash
paseo --host devbox:6767 project create /srv/repos/api
```

远程 daemon 会在它自己的机器上解释这个路径。项目如何对工作目录和会话分组，见[工作区](/docs/workspaces)。

## 工作区 {#workspaces}

如果你想在启动 Agent 之前先准备好文件，可以单独创建工作区：

```bash
paseo workspace create --isolation local --path ~/dev/my-app --title main

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode branch-off \
  --new-branch feature/auth \
  --worktree-slug feature-auth \
  --base origin/main

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode checkout-branch \
  --branch feature/existing \
  --worktree-slug existing-copy

paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode checkout-pr \
  --pr-number 2186
```

添加 `--background` 可以把工作区从默认的发现结果中隐藏。它的 Agent 和终端保留普通的历史记录、持久化、钩子和重启恢复。`--no-background` 显式覆盖从调用方工作区继承的设置；省略时，由 Paseo Agent 运行则继承，在人工操作的 shell 中默认为 false。使用 `workspace update --background` 或 `workspace update --no-background` 可以更改现有工作区的可见性。

```bash
paseo workspace create --isolation local --background --path /path/to/repo
paseo run --provider codex --workspace <workspace-id> --no-wait "review the checkout flow"
```

无论在列表中是否可见，都可以通过确切的工作区 ID 和 Agent ID 访问它们。

然后列出、使用、重命名或归档它：

```bash
paseo workspace ls
paseo workspace ls --background               # Also include background workspaces
paseo run --provider codex --workspace <workspace-id> "implement authentication"
paseo workspace rename <workspace-id> "Auth rework"
paseo workspace rename <workspace-id> --reset   # back to the branch or directory name
paseo workspace archive <workspace-id>
```

在 Agent 会话中，`PASEO_WORKSPACE_ID` 保存该 Agent 自己的工作区 ID。即使其他工作区共享同一个目录，Agent 也可以运行 `paseo workspace rename "$PASEO_WORKSPACE_ID" "Auth rework"` 或 `paseo workspace archive "$PASEO_WORKSPACE_ID"`。

CLI 在归档 Paseo 自有的 worktree 之前，会检查本地改动、未被忽略的未跟踪文件、远程跟踪引用中不存在的提交，以及其他正在运行的 Agent。使用 `--force` 可跳过这些检查。如果工作区记录已归档后出现新改动，Paseo 会保留目录并报告路径。外部目录会保留。

当 Paseo 无法从源检出推断代码托管平台时，为 PR 检出添加 `--forge <name>`。setup 钩子和服务见 [Git worktree](/docs/worktrees)。

### 更新工作区设置 {#update-workspace-settings}

```bash
paseo workspace update <workspace-id> --no-background --title "Review" --pin
paseo workspace update <workspace-id> --reset-title --unpin
paseo workspace update <workspace-id> --add-label "Review" --remove-label "Done"
```

可以组合多个选项，以原子方式更新。省略的设置保持不变。标签选项可以重复使用，名称取自现有标签目录，忽略大小写和多余空白；添加未知标签会失败，移除未分配的标签则成功。互相冲突的选项会在更新前被拒绝。标签名称和颜色的编辑是单独的目录操作。

这些更新需要支持工作区设置的主机。下面仅更新通知策略的现有命令仍适用于支持通知的旧主机。`workspace rename` 仍可用于更改或重置标题。

### 工作区通知策略 {#workspace-notification-policy}

```bash
paseo workspace create --isolation local --path /absolute/repo --notifications off
paseo workspace update <workspace-id> --notifications on
paseo workspace ls --json
paseo daemon notifications rules get --json
paseo daemon notifications rules set '<reply-rules-json-array>'
paseo daemon notifications rules clear
paseo daemon notifications test
```

`notifications test` 向在主机上注册的每台设备发送一条推送，并为每台设备输出一条结果。`accepted` 表示推送服务已接收，不代表手机已显示。`disabled` 表示该设备关闭了通知。只要有推送失败，命令就以 1 退出。

请在 `run --workspace` 之前用所需的策略创建工作区；`run` 没有通知策略参数。列表会报告工作区的策略。读取和修改主机的回复规则分别需要 daemon 的读取和管理权限；调用方身份不会授予主机权限。

## 终端 {#terminals}

当多个工作区共享同一个目录时，请使用工作区 ID：

```bash
paseo terminal create --workspace <workspace-id> --name Development
paseo terminal ls --workspace <workspace-id> --json
paseo terminal send-keys <terminal-id> -l "echo ready"
paseo terminal send-keys <terminal-id> Enter
paseo terminal capture <terminal-id>
paseo terminal kill <terminal-id>
```

创建时默认使用工作区目录。添加 `--cwd <absolute-path>` 可以修改进程目录，同时仍由该工作区拥有。未知或已归档的工作区 ID 会失败。

在受管的 Agent 会话中，即使 shell 已切换目录，创建仍默认使用调用方的作用域目录和工作区。要请求 shell 的当前目录，请显式使用 `"$PASEO_CLI" terminal create --cwd "$PWD" --json`；调用方的目录限制仍然适用。

在受管会话之外，不带 `--workspace` 时，创建会打开 `--cwd` 或当前目录对应的项目，并复用其中最早的活动工作区。不带 `--workspace` 的列表会按 `--cwd` 或当前目录过滤，可能包含多个工作区。`ls --all` 列出主机上的所有终端，不能与目录或工作区过滤条件一起使用。

创建和列表的结果包含 `id`、`name`、`cwd` 和 `workspaceId`。使用 `--json` 获得结构化输出，使用全局的 `--host` 选项指定另一个 daemon。这些命令需要一个支持[工作区终端 API](/docs/sdk/reference#clientterminals) 的主机；较旧的主机会返回一条更新提示。

## 工作区脚本 {#workspace-scripts}

列出、启动和停止在工作区的 `paseo.json` 中配置的脚本：

```bash
paseo script ls
paseo script start web
paseo script stop web
```

Paseo 默认选择目录为当前目录的工作区。传入 `--cwd <path>` 选择另一个目录，当一个目录有多个工作区时传入 `--workspace <workspace-id>`。使用全局的 `--host` 选项指定另一个 daemon。这些命令也接受 `--json` 等标准输出选项。

输出包含每个脚本的生命周期和受监管的终端 ID。服务还包含它们分配到的端口、代理 URL 和健康状态。`paseo.json` 的配置见 [Git worktree](/docs/worktrees#scripts-and-services)。

## 插件 {#plugins}

> **信任你添加的每一个插件**。`paseo plugin add` 和 `paseo plugin install` 的含义是“我信任这个代码库”。插件的服务端代码和 Git 准备命令在 daemon 主机上以 daemon 用户的权限运行，没有沙盒；客户端贡献在 Paseo 内部运行。依赖和将来的更新也是这个决定的一部分。使用全局的 `--host` 选项时，命令在远程 daemon 主机上运行。

在 daemon 上创建和管理受信任的插件：

```bash
paseo plugin init ./plugin
paseo plugin init ./plugin --server-only
paseo plugin install ./plugin
paseo plugin add owner/slug
paseo plugin add git:owner/repository
paseo plugin add https://gitlab.com/group/repository.git --ref main
paseo plugin add git:owner/monorepo:plugins/review
# 浏览插件库
paseo plugin search usage
paseo plugin info <plugin-id>

paseo plugin ls [id]
paseo plugin update my-plugin
paseo plugin update --all
paseo plugin reload my-plugin
paseo plugin logs my-plugin
paseo plugin disable my-plugin
paseo plugin enable my-plugin
paseo plugin remove my-plugin
```

`paseo plugin reload <id>` 报告重新加载本身的结果：在 daemon 停止并启动插件期间，无论耗时多久，它都会等待，并且会排在 daemon 的其他插件工作之后。取消命令或丢失连接不会停止 daemon 的工作，也没有任何列表或日志条目能确定被取消的重新加载做了什么——这些中间状态见[插件参考](/docs/plugins/reference)。再次运行重新加载才能得到结果：它会等待尚未完成的那一次，然后再停止并启动插件一次。

不带前缀的 `owner/slug` 会安装经过审查的注册表展示项。GitHub 源码使用 `git:owner/repository`，本地目录使用 `./plugin`。对于 monorepo 中的插件，追加 `:<directory>`。

`paseo plugin ls [id]` 不会联系远程。`paseo plugin logs <id>` 返回插件最近的 daemon 端 stdout 和 stderr。添加 `--json` 获得结构化条目，或运行 `paseo --host <target> plugin logs <id>` 查看另一个 daemon。安装、信任、生命周期和日志保留行为见[插件参考](/docs/plugins/reference)。

## 列出 Agent {#listing-agents}

```bash
paseo ls                    # Non-archived agents in active workspaces
paseo ls -a                 # Also include archived and background agents, with a BACKGROUND column
paseo ls -g                 # Non-archived agents across all workspaces
paseo ls -a -g --json       # All agents, including archived, as JSON
paseo ls --background       # Also include background agents and agents in background workspaces
```

使用 `agent query` 可按目录后代、状态集合、数量上限和已归档活动的时间范围查询，归档和后台的包含与否相互独立：

```bash
paseo agent query --cwd /absolute/repo --status running --status idle --limit 20 --json
paseo agent query --include-archived --include-background --since-hours 48 --json
paseo agent status <exact-agent-id> --json
paseo agent activity <exact-agent-id> --limit 20 --json
```

查询默认返回 50 条结果，已归档活动的时间窗口为 48 小时；可用时它会使用调用方所在的目录。`agent status` 返回完整快照，包括对已存储 Agent 的回退，而 `inspect` 是面向展示的投影。`agent activity` 返回整理过的活动；`logs` 提供时间线过滤和跟随。请不要把它们的 JSON 结构当作可互换的。参阅[各命令的 JSON 字段与解析示例](#output-formats)。

## 流式输出 {#streaming-output}

使用 `paseo attach` 实时查看 Agent 的输出流：

```bash
paseo attach abc123   # Attach to agent (Ctrl+C to detach)
```

Agent ID 可以缩写，只要 `abc` 没有歧义就可以使用。

凡是命令接受 Agent 的地方，也可以传入该 Agent 的完整会话 ID，即应用中 **Copy session ID** 复制的 Claude Code 会话 ID、Codex 线程 ID 或其他提供方 ID。完全匹配的 Agent ID 优先于会话 ID。会话 ID 必须完整，不会按前缀匹配。如果多个 Agent 持有同一个会话 ID，命令会失败并列出它们的 Agent ID 供你选择。未知的会话 ID 不会导入或恢复会话；需要时请使用 `paseo import`。较旧的 daemon 可能无法为 `send`、`wait` 等由 daemon 解析的命令识别会话 ID。

## 发送消息 {#sending-messages}

向正在运行或空闲的 Agent 发送后续任务：

使用 `paseo ls` 中接收方的 Agent ID，或者[从 Agent 的标签页复制](/docs/orchestration-workflows#send-a-prompt-to-another-agent)。

```bash
paseo send <id> "now run the tests"
paseo send <id> --image screenshot.png "what's wrong here?"
paseo send <id> --no-wait "run this task"
paseo send <id> --behavior interrupt "stop and do this instead"
```

除非消息不能等待，否则不要设置 `--behavior`。默认行为取决于发送方：

- 由 Agent 发送（设置了 `PASEO_AGENT_ID`）时，默认是 `queue`。消息会等到接收方正在进行的轮次结束。`--behavior steer` 把消息加入正在进行的轮次，`--behavior interrupt` 停止该轮次，并用这条消息开始新的一轮。steer 或 interrupt 也会按顺序送达你在它之前排队的消息。
- 由人发送时，默认是 `interrupt`。`--behavior steer` 则把消息加入正在进行的轮次。

如果接收方的 Provider 无法引导，`steer` 会改为中断正在进行的轮次。使用 `--no-wait` 时，输出会说明 Agent 发送的消息发生了什么，以及如何立即送达排队中的消息。

一步完成切换现有聊天的 Provider 并发送第一条消息。附件选项与 `send` 相同：

```bash
paseo agent switch-provider <id> codex "Review this mockup" --image mockup.png --attach file:notes.txt
```

## 查看日志 {#viewing-logs}

```bash
paseo logs <id>                  # Full timeline
paseo logs <id> -f               # Follow (streaming)
paseo logs <id> --tail 10        # Last 10 entries
paseo logs <id> --filter tools   # Only tool calls
```

## 等待 Agent {#waiting-for-agents}

阻塞直到 Agent 完成当前任务：

```bash
paseo wait <id>
paseo wait <id> --timeout 60   # 60 second timeout
```

适用于脚本中，或一个 Agent 需要等待另一个 Agent 的情况。

## 定时任务 {#schedules}

按 cron 定时任务运行 Agent。CLI 也接受简单的节奏预设，并把它们编译为 cron。完整参考见[在 CLI 中使用定时任务](/docs/schedules-cli)。

```bash
paseo schedule create --every 30m --cwd ~/dev/my-app "Continue the refactor and leave a note."
paseo schedule ls --all
paseo schedule pause <id>
```

## 权限 {#permissions}

Agent 在执行某些操作时可能会请求权限。在 CLI 中管理这些请求：

```bash
paseo permit ls                # List pending requests
paseo permit allow <id> --all  # Allow all pending for agent
paseo permit deny <id> --all   # Deny all pending
```

对于单个请求，请传入 `permit ls --json` 中的请求 ID：

```bash
paseo permit allow <agent-id> <request-id> --selected-action-id <action-id>
paseo permit allow <agent-id> <request-id> --updated-permissions '<permissions-json-array>'
paseo permit deny <agent-id> <request-id> --selected-action-id <action-id> --message "Declined"
```

请使用 Provider 提供的操作 ID 和权限数据。选择操作以及更新权限数组不能与批量批准一起使用。

## Agent 模式 {#agent-modes}

修改 Agent 的运行模式（因 Provider 而异）：

```bash
paseo agent mode <id> --list   # Show available modes
paseo agent mode <id> bypass   # Set bypass mode
paseo agent mode <id> plan     # Set plan mode
paseo agent detach <id>        # Make a subagent top-level
```

解除已有 Agent 的父子关系是一个显式的生命周期操作。Agent 会继续运行；只有它与父 Agent 的关系发生变化。要新建独立的 Agent，请使用 `run --relationship detached`。

## 配置与 Provider 发现 {#profiles-and-provider-discovery}

```bash
paseo profile ls --json
paseo provider ls --full --json
paseo provider models <provider> --full --json
paseo provider inspect <provider> --cwd /absolute/repo --json
paseo provider inspect <provider> --model <model> --mode <mode> --thinking <thinking> --json
```

`provider modes <provider>` 是 `provider inspect <provider>` 的别名，返回相同的模式和能力。

委派之前请先阅读配置的备注。没有 `run --profile` 参数：请把 `provider`、`model`、`modeId`、`thinkingOptionId` 和 `featureValues` 复制到 `--provider`、`--model`、`--mode`、`--thinking` 和 `--features-json` 中，缺失的值直接省略。`provider inspect` 接受草稿设置并报告能力和功能；`provider diagnostic` 检查安装情况。在 Provider 和模型发现中使用 `--full --json` 会保留规范记录，而不是展示用的投影。

### 更新 Provider {#update-a-provider}

```bash
paseo provider update <provider> --check   # Installed version and available update
paseo provider update <provider>           # Run the provider's own updater on the host
```

命令会跟随更新直到结束，并输出更新程序的内容。正在运行的 Agent 在重启之前继续使用旧版本。

### Cursor SDK 账号 {#cursor-sdk-account}

```bash
paseo provider cursor-account status
paseo provider cursor-account sign-in            # Print a link and wait until it is used
paseo provider cursor-account sign-in --no-wait  # Return the link immediately
paseo provider cursor-account cancel
paseo provider cursor-account sign-out
```

可以在任意浏览器中打开该链接。账号保存在主机上；未使用的登录会在五分钟后结束。

## Agent 运行时设置 {#agent-runtime-settings}

```bash
paseo run --provider codex --feature fast_mode=true --no-wait "Review this branch"
paseo agent update <id> --model <model> --thinking <thinking> --name "Review"
paseo agent update <id> --clear-model --clear-thinking
paseo send <id> --mode <mode> --no-wait "Continue in this mode"
```

只使用 `provider inspect` 报告的功能 ID 和值。`run`、`agent update` 和 `provider inspect` 接受可重复的 `--feature` 赋值、逗号分隔的赋值以及 `--features-json`。以下示例使用示意性的功能 ID 展示语法：

```bash
paseo agent update <id> --feature enabled=true --feature choice=fast
paseo agent update <id> --feature 'enabled=true,choice="a,b"'
paseo agent update <id> --features-json '{"choice":"a,b","count":2,"custom":{"level":2},"empty":""}'
```

`'choice="a,b"'` 内部的双引号必须传到解析器；仅用 shell 引号包住 `'choice=a,b'` 并不能保护其中的逗号。裸的 `true`、`false` 和 `null` 会按类型解析；其他值（包括数字）都是字符串。JSON 接受任意值。重复的功能 ID（包括跨参数和 JSON 输入的重复）会失败。

组合更新依次应用模式、模型、思考级别、每个功能，最后是元数据。这不是原子操作：出错时会报告已完成、失败和未尝试的步骤。较早的更改可能保留，响应丢失也可能让失败步骤的结果未知。重试之前请先检查。`send --mode` 在分发提示词之前设置模式；如果分发失败，模式更改可能保留。

## 异步委派 {#asynchronous-delegation}

如果 Paseo 会通知调用方，`run` 和 `send` 在启动或接受消息后返回。其他调用默认等待。使用 `--wait` 等待完成，或用 `--no-wait` 立即返回。Paseo Agent 调用 `run` 时，默认在自己的工作区中创建子 Agent。通过 `--workspace` 选择其他工作区，或通过 `--new-workspace` 创建新工作区时，默认创建独立的 Agent。可以用 `--relationship detached` 或 `--relationship subagent` 覆盖默认关系。指定子 Agent 时，调用方必须是 Agent。

确定调用方后，`run` 默认会发送完成、错误和权限通知。`send` 默认仅在接收方是调用方的直接子 Agent 时发送这些通知。使用 `--notify-on-finish` 订阅任意接收方的通知，或用 `--no-notify-on-finish` 关闭通知。人工操作的 shell 没有父级回调。没有回调可用时，请使用 `wait`、`agent status` 或 `agent activity`；启用通知时请避免反复轮询。

在受管会话中，即使 `paseo` 不在 `PATH` 中，也应使用 daemon 提供的 `"$PASEO_CLI"`，并保留调用方和主目录的环境变量值。保留可执行文件路径两侧的引号。Detached 启动已经具有独立的父子关系；不要在启动后清除父级标签。参阅[调用方上下文与策略](/docs/mcp#caller-context-and-daemon-selection)。

替换之前的消息，或沿用相同设置重新开始：

```bash
paseo agent rewind <id> --to <message-id> --prompt "Use SQLite instead"
paseo agent clear <id> "Start with the failing test"
```

`rewind` 搭配 `--prompt` 或 `--prompt-file` 时，会先回退对话，再发送新消息，并支持 `--image` 和 `--attach`。如果发送失败，回退仍然有效，错误信息会说明这一点。`clear` 使用相同的 Provider、模型、模式和工作区创建新 Agent，然后归档旧的 Agent。应用中的 `/exit` 对应 `paseo archive`。

## 关闭、停止、归档与删除 {#close-stop-archive-and-delete}

| 命令                     | 效果                                                                     |
| ------------------------ | ------------------------------------------------------------------------ |
| `paseo stop <id>`        | 取消当前运行，Agent 保持可用。                                           |
| `paseo agent close <id>` | 关闭运行时并保存其已关闭的快照，保留历史。取代之前的 `kill_agent` 操作。 |
| `paseo archive <id>`     | 从活跃使用中移除。中断运行中的 Agent；历史保留。                         |
| `paseo delete <id>`      | 硬删除已存储的状态，必要时先中断。                                       |

归档自身 Agent 或工作区可能会终止 Provider 进程和调用它的 shell，导致 CLI 来不及输出结果。响应丢失或 shell 被中断并不能证明归档失败。请先发送最终交接，再由父 Agent 或另一个外部会话执行清理，并通过 `agent status` 或 `workspace ls` 验证结果。工作区归档会关闭其 Agent 和终端；Agent 归档会中断运行中的 Agent；已归档的 Agent 再次归档会成功返回，不产生更改。

## 浏览器命令 {#browser-commands}

所有浏览器操作都在 `paseo browser` 下提供。标签页选择、过期引用、上传和截图路径见[22 条命令的浏览器参考](/docs/browser-tools)。

## 语音 {#speech}

```bash
paseo speech speak "The review is complete"
paseo speech speak --agent <agent-id> "The review is complete" --json
```

语音使用已解析调用方当前由 daemon 管理的语音会话，或显式指定的 `--agent`。文本必须包含 1–4000 个非空白字符。播放完成后才算成功；中断 CLI 会取消请求。缺少语音会话或播放失败会返回错误。这不是生成音频文件的命令。

## 管理 daemon {#daemon-management}

定义一次实例，然后启动它保存的配置：

```bash
paseo daemon config set daemon.listen 127.0.0.1:6799 --home ~/paseo-test
paseo daemon config set daemon.relay.enabled false --home ~/paseo-test
paseo daemon start --home ~/paseo-test
paseo project ls --home ~/paseo-test
paseo daemon restart --home ~/paseo-test
paseo daemon stop --home ~/paseo-test
```

`start` 在后台运行，并报告实际的监听地址和进程管理器的 PID。它只接受主目录选择和 `--timeout <seconds>`（默认 600）。如果等待超时，进程管理器仍会继续运行：请使用输出的状态、日志和停止说明。worker 在就绪之前退出会导致启动失败。

`restart` 请求现有的进程管理器替换 worker。它会重新读取文件，并保留进程管理器原始的环境变量和参数。成功表示已有另一个 worker 就绪，对于主目录目标还会跟随已变更的地址。它从不启动已停止的 daemon，也不会刷新进程管理器的二进制文件。超时时会报告请求是否已被确认；它无法证明重连失败的原因。

`stop --home` 会等待该本地进程管理器退出。在 POSIX 上，它向进程管理器发送信号，不联系任何 TCP 端点。在 Windows 上，它使用已就绪 daemon 的关闭 RPC；未绑定的实例需要显式的 `--force`。`--force` 允许在正常关闭超时（默认 15 秒）后强制清理进程树。`stop --host` 只报告 **shutdown requested**；不会验证远程进程是否退出。在捕获的进程管理器退出后，服务管理器可能会启动另一个实例。

`status` 分别显示本地进程管理器的状态、它发布的端点、配置的地址和 RPC 可达性。已停止的主目录从不会在其配置的地址上被探测。未绑定但仍在运行的进程管理器显示为 **not ready**。如果经过身份验证的本地连接仍然打开，但状态详情超时，结果仍为 `reachable`，并附带一条说明详情不可用的备注。worker 和 Provider 字段会被省略。显式的 `--host` 查询在其状态请求失败时仍然会失败。

`reload` 校验文件、应用运行时安全的更改，并报告 `appliedPaths`、`restartRequiredPaths` 和 `overrideControlledPaths`。它从不会隐式重启。使用 `--json` 或 `--format yaml` 获得结构化结果。缺少这项能力的较旧主机会报告需要更新。

`update` 在所选主机上用 npm 安装最新版本，重启它的 worker，并确认新版本正在运行。终端保持打开。由 Paseo Desktop 管理的主机请通过桌面应用更新。

```bash
paseo daemon update --host devbox:6767
```

`clients` 列出当前已连接的设备和会话。`tailscale` 显示或更改 daemon 是否同时接受 Tailscale 连接。通过 Tailscale 关闭它会断开 CLI 的连接，因此需要 `--yes`。

```bash
paseo daemon clients
paseo daemon tailscale status
paseo daemon tailscale on
paseo daemon tailscale off
```

`config` 加上 `--host` 可编辑运行中 daemon 的设置，包括 Agent 工具开关，以及让 Mac 为中继保持唤醒的开关：

```bash
paseo daemon config get tools --host devbox:6767
paseo daemon config set tools.groups.browser true --host devbox:6767
paseo daemon config set relay.keepAwake true --host macbook:6767
```

这些路径不带 `--home` 所用的 `daemon.` 前缀。工具组有 `orchestration`、`schedules`、`changeRequests` 和 `browser`；`tools.enabled` 是总开关：关闭后所有工具组都不可用，重新开启后各组保留自己的设置。`unset` 会恢复开关的默认值。

根级别名 `start`、`status`、`restart`、`reload` 和 `pair` 与 `daemon` 下的命令相同。根级的 `run` 和 `stop` 仍然是 Agent 操作。

### 前台部署与迁移 {#foreground-deployments-and-migration}

在前台部署命令中使用环境变量覆盖：

```bash
PASEO_LISTEN=127.0.0.1:6799 PASEO_RELAY_ENABLED=false paseo daemon run --home ~/paseo-test
```

它会一直保持附着，直到进程管理器退出或你取消，没有就绪超时。worker 重启会保留这些启动输入。要修改它们，请停止并重新启动部署。如果主目录中已经有一个运行中的进程管理器，`run` 会返回 `already_running`，而不会接管或启动前台进程。

托管的 `start` 会忽略继承来的 daemon 设置覆盖项，包括 `PORT`、`PASEO_LISTEN`、中继、语音和 Web UI 设置。它会保留 Provider 凭据以及可执行文件/运行时控制项。`start --foreground` 已被移除；请使用 `daemon run`。以前的 start/restart 配置参数，例如 `--port`、`--no-relay` 和 `--web-ui`，会在产生任何副作用之前失败，并给出相应的 `config set` 迁移方式。见[配置编辑](/docs/configuration#apply-changes)。

### 选择一个 daemon {#select-one-daemon}

每个连接 daemon 的 CLI 命令都接受全局的 `--home` 或 `--host`，放在命令之前或之后均可。主目录选择本地进程管理器发布的端点；主机选择一个显式的端点。不存在退回到配置地址或默认端口的行为。

| 选择器                                   | 结果                                 |
| ---------------------------------------- | ------------------------------------ |
| `--home`                                 | 该本地主目录，覆盖两个环境变量选择器 |
| `--host`                                 | 该端点，覆盖两个环境变量选择器       |
| 同时提供两个参数，或重复且相互冲突的参数 | `TARGET_AMBIGUOUS`                   |
| 只有 `PASEO_HOME` 或只有 `PASEO_HOST`    | 对应的目标                           |
| 两个环境变量选择器都存在，且没有参数     | `TARGET_AMBIGUOUS`                   |
| 都没有                                   | 默认的本地主目录 `~/.paseo`          |

仅限本地的 `start`、`daemon run` 和 `onboard` 会拒绝显式的 `--host`，并忽略 `PASEO_HOST`。`daemon config` 使用 `--home` 编辑本地保存的配置文件，使用 `--host` 编辑运行中 daemon 的设置。`set-password` 同样忽略 `PASEO_HOST`，但可以用 `--host` 修改该 daemon 的密码。如果它已有密码，请在 `PASEO_PASSWORD` 中提供当前密码。与所有命令一样，端点 URL 中的密码优先。端点操作保留 TCP、Unix 套接字、Windows 管道、SSH 和配对信息等传输方式。在宿主机上控制容器的 CLI 需要 `--host` 或 `PASEO_HOST`。

通过中继配对时，CLI 最多等待 90 秒建立连接。

## Hub {#hub}

```bash
paseo hub login [url]          # Approve and store organization-scoped CLI access
paseo hub init                 # Create and optionally deploy a starter trigger here
paseo hub connect [url]        # Enroll this daemon using CLI access
paseo hub projects             # List legacy projects in the authenticated organization
paseo hub status               # Show the current Hub relationship
paseo hub permissions list     # Show what this Hub may do on this daemon
paseo hub permissions grant hub.execute    # Let Hub automations run agents here
paseo hub permissions revoke hub.execute   # Take it back
paseo hub disconnect           # End it
paseo hub deploy               # Validate and install .paseo/triggers/*.yml
paseo hub deploy --dry-run     # Validate without installing
paseo hub deploy -p <project>   # Deploy an existing legacy project bundle
paseo hub run <trigger> [prompt]  # Start a manual.run trigger
paseo hub logout               # Remove the active stored CLI login
```

请在仓库根目录运行 `paseo hub deploy`。它默认按确定的路径顺序读取所有直接位于 `.paseo/triggers/*.yml` 下的文件，并在逐个安装前先校验全部触发器。

如果在前面的安装成功之后某个安装失败，错误信息会列出已安装的文件。`--dry-run` 只做校验，不会创建或激活版本。对于已有的旧版项目文件包，请传入 `-p, --project <slug>`。

`paseo hub login` 会打开 Hub 批准页面，并在 `PASEO_HOME` 下保存组织级 CLI 凭据。在交互式终端中，它会询问是否连接此 daemon（默认为是），并单独询问是否授予 `hub.execute`（默认为否）。

`--json` 和非 TTY 登录不会提示。保存的 CLI 登录与 `connect` 创建的 daemon 关系相互独立。

`paseo hub init` 需要 TTY，按需登录并连接 daemon，并选择就绪的集成（若无可用集成则引导至 **Hub → Apps**）。随后它会提示你选择 daemon 上已启用、且同时提供可选模型和至少一个执行模式的 Provider。

不提供执行模式的 Provider（例如 Pi）会被 `paseo hub init` 过滤掉，但仍可在 Hub 控制台或 `.paseo/triggers/*.yml` 中配置并通过 `paseo hub deploy` 部署。

接着设置会询问允许的发送者身份（GitHub 用户名、Slack 成员 ID 或 Discord 用户 ID），对照已连接的 daemon 校验触发器，写入 `.paseo/triggers/<provider>-help.yml` 并询问是否部署。替换已有入门文件需要确认，同时保留其他触发器文件。见[生成的入门触发器](/docs/hub/configuration#generated-starter-trigger)。

`paseo hub run` 启动带有 `manual.run` 事件的触发器：

```bash
paseo hub run triage
paseo hub run deploy -i environment=staging "ship the hotfix"
RUN_ID=$(paseo hub run triage --prompt-file report.md --quiet)
```

用 `-i name=value` 设置声明的输入，每个输入写一次。值不能包含空格；自由文本请放在提示词或 `--prompt-file` 中。Hub 以单个字符串接收输入和提示词，因此 `${{ paseo.prompt }}` 以这些 `name=value` 对开头；提示词或提示词文件开头的 `name=value` 对同样会设置输入。如果这段文本不可信，请用 `-i` 设置每个声明的输入；Hub 会拒绝同一输入的第二个值。在终端中省略触发器名称即可从列表中选择，缺少的必填输入会逐一询问。非 TTY、`--json` 和 `--quiet` 运行不会提示。

Hub 接受运行后命令即以 `0` 退出，不会等待运行结束；请在 Hub 的 **Activity** 中查看进展。在 CI 中设置 `PASEO_HUB_URL` 和 `PASEO_HUB_API_KEY`。密钥需要 `runs:dispatch`；再加上 `configuration:validate`，即可在运行开始前检查 `-i` 名称。发送者名称为 `paseo-cli`；当触发器的 `filters.from_users` 限制发送者时，请传入 `--actor <name>`。如果不确定 Hub 是否收到了请求，请用错误信息中的 `--delivery-key` 重试，这样运行只会启动一次。Hub 保留使用某个键发送的第一个请求，因此修改任何内容时请换用新的键。

交互式 `paseo hub logout` 会检查连接到同一 Hub 的 daemon，并在删除登录前询问是否断开。JSON 和非交互式退出不会提示或断开，除非传入 `--disconnect-daemon`（可配合 `--force`）。如果断开失败，登录凭据会保留。

每个 Hub 命令都按顺序解析目标和凭据：

- 地址优先级：显式 `[url]` 或 `--hub`、`PASEO_HUB_URL`、当前已保存的登录，最后是 `https://hub.paseo.sh`。
- 凭据优先级：`--api-key <secret>`、`PASEO_HUB_API_KEY`，然后是与精确解析地址匹配的已保存登录。
- 通过参数或环境变量传入的 API 密钥永远不会写入磁盘，已保存的凭据也不会发送到其他地址。

人类可读输出会在每个操作前打印解析出的目标，而 `--json` 会输出包含规范化 Hub 地址的机器可读结果。诊断信息仅指出文件路径，不输出文件内容或凭据。

见 [Hub 中的 daemon](/docs/hub/daemons)、[Hub 配置](/docs/hub/configuration)和 [Hub 公开 API](/docs/hub/api)。

## 连接远程 daemon {#connecting-to-a-remote-daemon}

全局的 `--host` 选项接受本地目标（`host:port`、Unix 套接字或 Windows 管道），也接受配对信息 URL，即移动应用在扫码配对时使用的同一个 `https://app.paseo.sh/#offer=...` 链接。使用配对信息 URL 时，CLI 会通过 Paseo 中继以端到端加密的方式连接，因此你可以驱动另一台机器上的 daemon，而不必把它暴露在网络上。

从你要控制的 daemon 获取配对信息 URL：

```bash
paseo daemon pair          # prints the QR and link when relay is enabled
paseo daemon pair --relay  # enables relay without prompting
paseo daemon pair --json   # structured output; never prompts
```

新安装默认关闭中继。中继被禁用时会返回 `RELAY_DISABLED` 错误；传入 `--relay` 表示明确同意。对于已停止的主目录，配对会被标记为离线；`--relay` 会保存中继启用设置，配对信息中会包含一条启动说明。运行中但不可达的主目录从不会退回到离线身份。中继配对是端到端加密的。见[安全](/docs/security)。

在任何地方使用它：

```bash
paseo --host 'https://app.paseo.sh/#offer=eyJ2IjoyLC...' ls
paseo --host "$OFFER_URL" run --provider codex "fix the failing tests"
```

你也可以通过 `PASEO_HOST` 设置一次，而不必在每条命令中传入 `--host`。显式的参数会覆盖环境变量。

## 多 Agent 工作流 {#multi-agent-workflows}

CLI 的设计初衷之一就是供 Agent 自己使用。你可以让一个 Agent 启动子 Agent 来并行工作：

```bash
# Agent A spawns Agent B and waits for it
agent_id=$("$PASEO_CLI" run --provider codex --no-wait --quiet --title api-agent "implement the API")
"$PASEO_CLI" wait "$agent_id"
"$PASEO_CLI" logs "$agent_id" --tail 5
```

Agent B 默认使用 Agent A 的工作区。参阅[异步委派](#asynchronous-delegation)，了解如何选择其他工作区或父子关系。

简单的实现加验证循环：

```bash
# Requires jq
while true; do
  "$PASEO_CLI" run --provider codex "make the tests pass" >/dev/null

  verdict=$("$PASEO_CLI" run --provider claude --output-schema '{"type":"object","properties":{"criteria_met":{"type":"boolean"}},"required":["criteria_met"],"additionalProperties":false}' "ensure tests all pass")
  if echo "$verdict" | jq -e '.criteria_met == true' >/dev/null; then
    echo "criteria met"
    break
  fi
done
```

这种模式支持分层的任务分解：一个主导 Agent 可以拆分工作、委派给专门的 Agent，并汇总结果。

## 输出格式 {#output-formats}

大多数命令都支持多种输出格式，便于编写脚本：

```bash
paseo ls --json                # JSON output
paseo ls --format yaml         # YAML output
paseo ls -q                    # IDs only (quiet)
```

JSON 结构由命令决定，而不是由输出格式决定。以下现有字段属于不同的契约；脚本应选择能提供所需数据的命令：

| 命令                                            | JSON 结构与字段                                                                                                                                                                                |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent run --no-wait --json`                    | 对象：`agentId`、`title`（可为 null）、`provider`、`cwd`、`status`。启用完成通知并提前返回时还包含 `guidance`。                                                                                |
| `agent ls --json`                               | 展示摘要数组：`id`、`shortId`、`name`、`provider`、`thinking`、`status`、`cwd`、`created`。`provider` 可能包含模型，`cwd` 可能以 `~` 开头，`created` 是相对时间文本。                          |
| `agent query --json`                            | 详细目录条目数组：`id`、`title`（可为 null）、独立的 `provider` 和 `model`、绝对路径 `cwd`、`createdAt`、`updatedAt`、`labels`，以及 `requiresAttention` 和 `attentionReason` 等可选关注字段。 |
| `agent status <id> --json`                      | 对象：`status` 和 `snapshot`。从 `snapshot.id`、`snapshot.title`、`snapshot.provider`、`snapshot.model` 和 `snapshot.cwd` 读取身份及运行时设置。                                               |
| `agent inspect <id> --json`                     | 展示投影，使用 `Id`、`Name`、`Provider`、`Model` 和 `Cwd` 等首字母大写字段。需要完整快照时优先使用 `status`。                                                                                  |
| `workspace ls --json`                           | 数组，包含 `workspaceId`、`name`、`project`、`cwd` 和嵌套的 `workspace`；ID 字段不是 `id`。                                                                                                    |
| `terminal create --json` / `terminal ls --json` | 单个对象 / 数组，包含 `id`、`name`、`cwd` 和 `workspaceId`。                                                                                                                                   |

检查模型、绝对路径、时间戳或关注状态时，请使用 `agent query`，不要解析展示字符串。可选字段可能不存在；允许 null 的字段可能为 `null`。例如：

```bash
paseo agent query --cwd "$PWD" --include-background --json \
  | jq '.[] | {id, title, provider, model, cwd, createdAt, requiresAttention}'
paseo agent status "$agent_id" --json | jq '.snapshot | {id, title, model, cwd}'
paseo workspace ls --json | jq '.[] | {workspaceId, name, cwd}'
```

启动脚本应只解析 stdout。工作区提示和诊断信息输出到 stderr；用 `2>&1` 合并后会导致 JSON 无法解析。在受管会话中：

```bash
"$PASEO_CLI" agent run --provider codex --no-wait --title api-agent \
  --label task=api-agent --json "implement the API" >agent-run.json 2>agent-run.stderr
agent_id=$(jq -er '.agentId' agent-run.json)
```

使用 ID 前，请检查启动命令和解析器的退出状态。即使解析或后续命令失败，启动操作也可能已经创建了 Agent。为每次逻辑启动选择唯一的任务标签，并在重试创建前用 `agent ls -a -g --label task=api-agent --json` 和 `agent status <id> --json` 核对已有状态。在启动加 heartbeat 的复合脚本中，若 heartbeat 失败，应先确认 Agent 已存在，再仅重试 heartbeat。

## 全局选项 {#global-options}

- `--host <target>`，连接另一个 daemon（`host:port`、Unix 套接字，或用于中继的 `https://app.paseo.sh/#offer=...`）。见[连接远程 daemon](#connecting-to-a-remote-daemon)。
- `--json`，JSON 输出
- `-q, --quiet`，最少的输出
- `--no-color`，禁用颜色

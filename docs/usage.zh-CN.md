# 使用 Sig

[English README](../README.md) · [中文 README](../README.zh-CN.md)

## Owner API

此 API 需要显式配置的 `SERVER_KEY`，仅对既有部署和程序化客户端保留。新部署可以直接使用网页工作台和机器配对，无需配置这个 API 凭据。内部生成的签名密钥绝不会作为 bearer token 暴露。

目前没有聊天渠道（[ADR-0003](adr/0003-owner-api-replaces-chat-channel.md)）。浏览器权限来自部署密码或已注册的 passkey（[ADR-0010](adr/0010-browser-password-authentication.md)）；持有 `SERVER_KEY` 即可使用可选的 owner API。自然语言进、自然语言出——模型通过它的 `start_worker` 工具派发（机器选择、分支接力、三段式完成报告保持确定性），并且只会通过 `notify_user`/`ask_user` 主动打扰你。在事件触发的运行中，它的纯文本输出会被结构化地丢弃——「默认安静」由代码保证，而不是靠提示词。

```sh
KEY="Authorization: Bearer $SERVER_KEY"

# 说点什么（回复会出现在下面的消息列表里）：
curl -X POST https://sig.example.com/api/messages -H "$KEY" -H 'content-type: application/json' \
  -d '{"text": "把 repo-a 里的登录 bug 修了"}'

# 读取返回内容 —— 回复、完成报告、提问、摘要（用 ?after=<cursor> 轮询）：
curl "https://sig.example.com/api/messages?limit=20" -H "$KEY"

# 引用一条消息来继续该 Thread / 回答它的问题：
curl -X POST https://sig.example.com/api/messages -H "$KEY" -H 'content-type: application/json' \
  -d '{"text": "改用 pnpm", "replyTo": "<message id from the list>"}'

# 按下消息携带的按钮（询问选项、PR 确认 [同意/先不要]、离线询问）：
curl -X POST https://sig.example.com/api/actions -H "$KEY" -H 'content-type: application/json' \
  -d '{"cardMsgId": "<message id>", "action": "pr_approve"}'

# 添加机器 / 打开网页工作台：
curl -X POST https://sig.example.com/api/pairing     -H "$KEY"   # → 在新机器上执行返回的命令
curl -X POST https://sig.example.com/api/login-link  -H "$KEY"   # → 一次性网页登录 URL
```

后续工作以接力式继续（spec §5.3）：同一台机器上的同一个 agent 会**恢复原会话**；而切换机器/agent、上下文膨胀（≥ 80%）、或你明确要求换一个全新视角时，会在上一个 worker 的分支上**开启新会话**，并附上确定性的交接简报。你也可以在运行中插话——「改用 pnpm」作为转向指令发出，「停下那个」中止，且停止永远只遵循你的明确指令。

有两个固定短语保持确定性且永不触达模型——它们会签发凭据，所以必须在没有模型的情况下也能工作：`/加机器`（亦作 `/添加机器`、`/add-machine`）回复连接命令，`/网页`（亦作 `/web`、`/login`）回复一次性登录链接。同样的能力也存在于上面的 `/api/pairing` 和 `/api/login-link` 路由。

## 本地 coding agent

新事项（或没有历史 worker 的事项）默认使用 Codex。另行安装官方 CLI：`npm install --global @openai/codex`，检查 `codex --version`（**稳定版 0.124.0 或更新版本**），并在终端完成 `codex login` 或本机服务商配置。不要把认证文件或 key 粘贴到聊天中。connector 在启动时检测已安装的 agent；安装或修复后运行 `sig restart`，检查机器上报的 agent。缺失、损坏或版本过旧的 Codex 不会被上报为可用。

显式选择 agent 优先；否则已有事项沿用最新 worker 的 agent。旧 worker 缺失 agent 值时仍按 pi 处理。机器必须支持所选 agent：Codex 不可用时，安装/修复它，或显式选择 pi、Claude Code；Sig 不会静默回退。Codex 使用本机默认模型、服务商和 profile；显式任务模型只覆盖模型。Sig 的云端模型配置独立。

Codex 写任务使用 `danger-full-access` 和 `never` 审批策略；worktree 隔离用于分离 Git 改动，不是安全沙箱。只读任务在 thread 和 turn 上均强制 `read-only` 沙箱，同时关闭有效配置中的 MCP server、Apps、插件、外部执行功能、网页搜索和 notify hook（包括所选 profile 的工具开关），保留本机模型/服务商。`approveProject` 仅用于 pi，不限制 Codex 写权限。Codex 支持运行中改向、中断、会话续接及结构化最终报告；暂不支持图片输入或原生排队 follow-up。不支持的能力会明确拒绝或使用 connector 已声明的延后投递行为。

Codex 原生会话记录留在本机。summary/full 历史经认证中继按需读取，agent 进程退出后仍可读取，但机器必须在线。未知记录保留原文；不建立云端档案或浏览器持久缓存。记录缺失和无效游标明确报错。恢复沿用同一官方 Codex thread，检查原生投递 marker 和记录完整性，不自动重放不确定的投递。这不保证 shell/tool 副作用严格 exactly-once，也不是防止其他 Codex 应用访问会话的 OS 级锁。恢复观察上限 64 MiB；full 历史对超过约 256 MiB 的单条记录明确拒绝而非截断。

已安装的 Claude Code 会被自动发现，以无头 `claude -p`、stream-json 和 Sig 的 `report` MCP 工具运行。它不支持只读模式、图片或运行中改向；只读工作请显式选择 Codex 或 pi。


## 网页工作台

`/app` 是 owner 的日常入口（[ADR-0004](adr/0004-web-workspace.md)）：一段连续的对话——与 owner API 服务的是同一个本地渠道——其后是 Threads、「需要你」视图（待决事项：提问、PR 确认、离线询问、例程与记忆建议）、机器与配对，以及当日模型开销对预算上限的进度。页面是纯 HTML/CJS/ES modules，无前端构建，CSP 禁止内联脚本和任何其他来源；它通过浏览器 WebSocket 推送保持最新，可以在回复写作过程中实时显示。界面默认英文，页内提供 EN/中文 切换。

打开部署 URL，用部署密码或已注册的 passkey 登录。任一方式都会创建七天浏览器会话。既有的显式密钥部署仍可使用 `POST /api/login-link` 获取一次性登录链接。参见[浏览器访问与恢复](deploy.md#opening-the-web-workspace)。

每个 Thread 都会展示其 worker 的**会话记录**（[ADR-0005](adr/0005-web-entry-and-local-sessions.md)）：完整录制的会话——消息、工具调用与结果、图片、压缩说明——从机器经 Durable Object 通过浏览器 socket 流式传输，从不在服务端存储或记录（协议文档 §6.6）。connector 从活跃的 agent 进程提供记录，进程结束后则从磁盘上的会话文件提供，支持游标续传并按页限制；机器离线时页面会说明记录为何不可用，而不是显示空白。机器也在工作台中列出和撤销（撤销会使设备 epoch 递增并以 4403 关闭连接，被盗 token 立即失效）。

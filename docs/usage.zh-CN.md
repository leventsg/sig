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

**pi** 是默认的 worker agent。当机器上装有 `claude` CLI（Claude Code）时，connector 会自动发现它并在 `hello.agents` 中声明——对 steward 说「用 Claude Code 跑这个」，它就会派发给一个 Claude Code worker：无头模式 `claude -p` 配 stream-json 输出、Sig 的 `report` MCP 工具，以及与 pi 相同的结果裁定和分支接力。差异被诚实声明并做降级而非假装一致：Claude Code 无法在运行中转向、无法执行只读任务，这两类工作仍交给 pi。

## 网页工作台

`/app` 是 owner 的日常入口（[ADR-0004](adr/0004-web-workspace.md)）：一段连续的对话——与 owner API 服务的是同一个本地渠道——其后是 Threads、「需要你」视图（待决事项：提问、PR 确认、离线询问、例程与记忆建议）、机器与配对，以及当日模型开销对预算上限的进度。页面是纯 HTML/CJS/ES modules，无前端构建，CSP 禁止内联脚本和任何其他来源；它通过浏览器 WebSocket 推送保持最新，可以在回复写作过程中实时显示。界面默认英文，页内提供 EN/中文 切换。

打开部署 URL，用部署密码或已注册的 passkey 登录。任一方式都会创建七天浏览器会话。既有的显式密钥部署仍可使用 `POST /api/login-link` 获取一次性登录链接。参见[浏览器访问与恢复](deploy.md#opening-the-web-workspace)。

每个 Thread 都会展示其 worker 的**会话记录**（[ADR-0005](adr/0005-web-entry-and-local-sessions.md)）：完整录制的会话——消息、工具调用与结果、图片、压缩说明——从机器经 Durable Object 通过浏览器 socket 流式传输，从不在服务端存储或记录（协议文档 §6.6）。connector 从活跃的 agent 进程提供记录，进程结束后则从磁盘上的会话文件提供，支持游标续传并按页限制；机器离线时页面会说明记录为何不可用，而不是显示空白。机器也在工作台中列出和撤销（撤销会使设备 epoch 递增并以 4403 关闭连接，被盗 token 立即失效）。

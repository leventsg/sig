# Sig

一个记住进行中工作、跨 owner 各台机器协调 coding agent 的个人智能体 steward。owner 通过一段连续的对话与它交流：上层是网页工作台，底层是 owner API。

## 语言

**Sig**：
产品名，取自 Sigma 与求和符号 ∑。曾用名 Shepherd。
_避免_：用 Shepherd 或 Pip 指代当前产品名。

**Steward**：
Sig 的协调角色：拥有对话、记忆和 Threads 并指挥 worker 会话的 agent。界面中称它为 Sig。
_避免_：界面文案中使用「总管」。

**Owner**：
一次部署的唯一用户。浏览器访问使用部署登录密码或已注册的 passkey。既有部署还可以使用其显式 SERVER_KEY 访问 owner API。初始化、恢复与密钥归属见 ADR-0010。
_避免_："绑定 owner"、open_id。

**Owner API**：
面向程序化访问的可选 SERVER_KEY 门控 HTTP 面：消息进、外发消息与按钮操作出、配对、登录链接。新部署使用浏览器时无需此 API 凭据。
_避免_：称之为"bot"或"webhook"。

**Message（消息）**：
owner 读到的一条渲染结果（文本加可选的不透明操作按钮）——一条在本地落定的外发行；静默合并的一组共享同一个 id，读起来是一条消息。
_避免_：把任何与聊天渠道强相关的东西叫"卡片"。

**Thread (事项)**：
一个有目标和历史、进行中的事项，可能由多个 worker 会话承载。空闲时仍可继续跟进。
_避免_：单独的聊天、已完成的任务。

**Worker session（worker 会话）**：
Sig 在某台机器上启动、挂属于某个 Thread 的一个 coding agent 的执行会话。
_避免_：另一个 steward。

**Session record（会话记录）**：
agent 在机器上自己写下的、记录某个 worker 会话的文件。Sig 按需读取，从不留存副本。
_避免_：Transcript、raw process、log。

**Machine (机器)**：
owner 的一台电脑，拥有可用 agent、仓库和执行能力。

**Needs you (待处理)**：
等待 owner 的决定，例如提问、PR 批准、离线安排、例程提议或记忆建议。多个决定可以属于同一个 Thread；有些不属于任何 Thread。
_避免_：单独的收件箱。

**Workspace (工作台)**：
Sig 的对话、Threads、worker 会话、决定与机器的网页视图——owner 的日常入口。它是 owner API 所服务的那同一个对话的一个视图，而不是第二个对话。
_避免_：每个渠道或每个界面各有一套对话。

**Channel（渠道）**：
owner 与 Sig 交流的地方。目前一切都是同一个本地渠道；工作台和 owner API 是它的两个面孔。
_避免_：每个渠道或每个界面一套独立对话。

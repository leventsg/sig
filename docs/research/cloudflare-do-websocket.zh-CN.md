# Cloudflare：Durable Object WebSocket 调研

日期：2026-10-14。目的：确立 connector 与 steward（一个 Durable Object）之间协议背后的事实。

来源（官方仓库的源文件，非实测）：

- `cloudflare/cloudflare-docs`，commit `eeca142b`：`durable-objects/best-practices/websockets.mdx`、`platform/limits.mdx`、`platform/pricing.mdx`
- `cloudflare/agents`，commit `b1e3614b`：`docs/agents/http-websockets.md`、`docs/agents/routing.md` 等

未在真实 Worker 上实测。休眠、唤醒、关闭码与计费行为需要原型验证（见最后一节）。

## 1. 休眠

- 作为 WebSocket **服务端**的 DO 可以休眠；**DO 作为客户端发起的出站连接不能**。
- 一段时间无事件（消息、alarm）后 DO 被逐出内存，而客户端连接仍挂在 Cloudflare 网络上；下一条消息重新初始化它（构造器重跑）并调用消息处理器。
- 休眠期间不产生时长（GB-s）成本。
- 休眠清空全部内存状态。`setTimeout`、`setInterval`、alarm 与在途 I/O 会阻止休眠。
- Agents SDK 的 WebSocket **永远用休眠 API；没有不休眠模式**；文档说约 10 个空闲秒后进入休眠。
- 休眠后存活：`this.state`、`connection.state`、SQLite 数据、连接元数据。不存活：类的内存字段、定时器、在途 Promise、本地缓存。
- `serializeAttachment` 载荷上限 **16,384 字节**；任一侧关闭连接后附件丢失。
- 运行时自动以 pong 应答客户端的 WebSocket **ping 帧**——既不唤醒休眠的 DO 也不调用消息处理器。

## 2. 限额

| 项 | 值 |
|---|---|
| WebSocket 接收消息大小 | 32 MiB（仅接收） |
| SQLite 单行 / 字符串 / BLOB | 2 MB |
| 每 DO 的 SQLite 存储 | 10 GB |
| 单条 SQL 语句长度 | 100 KB |
| 每语句绑定参数 | 100 |
| 每请求或每 WebSocket 消息的 CPU 时间 | 默认 30 s（每条新消息重置） |
| 连接标签（Agents SDK） | 至多 9 个，每个最长 256 字符 |

## 3. 计费

- WebSocket 消息按 **20:1** 计为请求；每条新连接算一次请求。
- 请求：每月含 100 万次，超出 $0.15/百万。
- 时长：每月含 400,000 GB-s，超出 $12.50/百万 GB-s，按 128 MB 计量。
- 付费计划有 $5/月的最低消费。
- 文档例子：整月不休眠的 DO（每秒一条消息）约 330k GB-s，仍在配额内。同算术，单个 DO 全月醒着约 2,592,000 s × 0.128 GB ≈ 331,776 GB-s，**低于 400,000 的配额**。所以单租户部署的时长成本不是硬约束——但仍应避免频繁唤醒（浪费，且逼近配额）。
- 在途 I/O 可让对象在内存里滞留至多 15 分钟，按时长计费。

## 4. Agents SDK（`agents` 包）

- 钩子：`onStart`、`onRequest`、`onConnect(connection, ctx)`、`onMessage(connection, message)`、`onClose`、`onError`。`ctx.request` 是原始 HTTP 请求——**头可读**，适合做认证；失败时 `connection.close(4001, ...)` 可用。
- `routeAgentRequest(request, env, { onBeforeConnect })`：在 **Agent 被唤醒之前**运行；返回 `Response` 即拒绝，返回 `Request` 即改写。`getAgentByName` 不跑这个钩子——调用方必须自查。
- 每条新连接默认收到协议帧（`CF_AGENT_IDENTITY`、`CF_AGENT_STATE`、`CF_AGENT_MCP_SERVERS`）。`shouldSendProtocolMessages(connection, ctx)` 返回 `false` 关闭它们——适合非浏览器客户端；该选择在休眠后保留。
- `getConnectionTags(connection, ctx)` 给连接打标签，`getConnections(tag)` 按标签取——适合区分「connector 连接」与「浏览器连接」。
- 路由形态是 `/agents/<类名 kebab>/<实例名>`；单租户部署用固定实例名（如 `owner`）。
- `agents` 仓库有 `docs/agents/harnesses/pi.md` 讲 PiHarness 如何与 Agent 结合，另有 `push-notifications.md`、`webhooks.md`、`scheduling.md`、`tasks.md`；本轮未读。

## 5. 对协议设计的约束

1. 休眠清空内存：**一切待确认状态、超时、重试必须住在 SQLite 里**、由 `this.schedule`（alarm）驱动——绝不用内存 Promise 或定时器。
2. 保活用 WebSocket 协议层 ping（由 connector 发）；运行时自动回 pong 不唤醒 DO，近乎零成本；只在需要时才发应用层心跳。（spike 阶段注记，2026-10-15：「只在需要时」来得比预期快——e2e spike 撞上半死 TCP，不得不加双向应用层心跳；见 [spike-conclusions.md](../spike-conclusions.md) §2。）
3. 两层认证：Worker 层在 `onBeforeConnect` 做无状态预检（不唤醒 DO）；DO 层在 `onConnect` 做有状态检查（撤销、设备记录）。
4. connector 连接应关闭协议帧并用标签与浏览器连接区分。
5. 消息远低于 32 MiB 上限，但 SQLite 行只有 2 MB：事件与历史必须分片到远低于此。
6. 每连接 16 KB 附件上限：连接上只放身份与小标志；其余一切走 SQLite。

## 6. 验证状态

以下已在真实 Cloudflare 上用原型验证，见 [do-protocol-spike.md](do-protocol-spike.md)：休眠后首条消息的额外时延（约 35–50 ms）；协议层 ping 既不唤醒 DO 也不阻止休眠；自定义关闭码 4403 与 4409 逐字到达 Node 的 `ws` 客户端；`onBeforeConnect` 里用 Worker secret 做 HMAC 预检使坏 token 永不唤醒 DO；`ws` 接受自定义头。

仍未验证：

- 笔记本休眠或网络切换后，半开连接多久不被察觉。
- 确切的休眠阈值（只确认：40 秒内），以及频繁小消息的真实时长成本影响。
- 计费对账（控制台里的请求计数与 GB-s）。

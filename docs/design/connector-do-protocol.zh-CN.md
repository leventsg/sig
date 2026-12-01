# 设计：connector 与 steward（Durable Object）之间的协议

状态：草稿 v0.1。基于：[产品 spec](../spec.md)、[connector–pi 集成设计](connector-pi.md)、[Cloudflare DO WebSocket 调研](../research/cloudflare-do-websocket.md)。

本文定义 connector（用户机器上的守护进程）与 steward（Cloudflare Durable Object）之间的**传输、认证、配对、可靠投递与消息格式**。命令与事件的语义来自 [connector-pi.md](connector-pi.md)；本文只规定它们如何上线传输。steward 侧如何处理事件、更新记忆、通知用户，由另一份文档设计。

## Codex 与 Agent 兼容补充

[ADR-0013](../adr/0013-codex-app-server-workers.zh-CN.md) 接入 Codex App Server，沿用本协议现有 agent、sessionId、sessionFile 和不透明游标字段，无新增数据库结构或云端消息。connector 检测稳定版 Codex ≥0.124.0 后才在 `hello.agents` 声明能力。新事项默认 Codex；已有事项沿用最新 worker 的 agent，显式选择优先。旧 worker.agent 缺失、旧机器 agents 为空、旧 `start_worker` 消息缺 agent 时继续按 pi 解释，不能把兼容值改成新默认。Codex 等非 pi 派发明确携带所选 agent；pi 可省略该字段以兼容旧 connector，候选机器严格匹配能力；离线队列/换机/重试不降级 agent。

Codex sessionId 是官方 thread ID，sessionFile 是本机 thread/start/resume 返回并持久化的路径，不接受云端提供任意文件路径。历史沿用受认证、仅内存中继与分片背压，raw 不进入云端表、普通日志或浏览器持久缓存。原生 marker 提供命令投递证据；不确定则 ambiguous、不自动重发，不承诺任意 tool 副作用严格恰好一次。权限和能力限制见 [使用说明](../usage.zh-CN.md#本地-coding-agent)。

## 1. 目标与非目标

目标：

1. connector 只需要**出站**连接——无需公网地址、端口转发或隧道。
2. 命令与事件都是**至少送达一次、幂等处理**；断连、休眠、重启之间不丢也不重。
3. steward DO 可以休眠：保活几乎零成本，机器安静时不唤醒 DO。
4. 配对简单，凭据可按机器撤销，被盗凭据的影响有界。
5. 协议可演进：版本协商，以及对未知消息的明确处理规则。
6. 同一传输还承载按需读取原始过程的流式中继。

非目标（MVP）：多租户；端到端加密（connector 与浏览器之间）；connector 之间的通信；二进制编码（使用 JSON）。

## 2. 总体形态

```
 飞书 / 网页 ─────────────┐
                           ▼
Connector A ──wss──▶  Worker（入口、预检）──▶  Sig DO（单例 "owner"）
Connector B ──wss──▶                                     ├─ 连接管理（标签：connector / web）
                                                         ├─ outbox：待投递命令
                                                         ├─ event_inbox：已收事件
                                                         └─ 记忆模块、steward 的 pi-durable 任务
```

- 每台机器一个 connector，**每个 connector 一条 WebSocket**，由 connector 发起。
- DO 是单例（固定实例名，如 `owner`）；所有 connector 和所有浏览器连接都落在这一实例上。
- 一个 Agent 类同时服务 connector 连接与浏览器连接，用**连接标签**区分角色，并限制每种角色可发送的消息类型（§5.1）。

## 3. 传输

### 3.1 连接

```
wss://<worker-host>/agents/sig/owner?role=connector&proto=1
Authorization: Bearer <device token>
```

- token 放请求头而非 URL，因此永不落入访问日志。connector 是 Node 客户端，能设请求头。
- 角色用查询参数声明，仅用于路由和打标签；**角色是否合法由 token 决定**——参数不被信任。
- connector 连接上，SDK 默认的协议帧被关闭（`shouldSendProtocolMessages` 返回 `false`）；否则每条连接都会收到与本协议无关的帧。
- 一台机器同时至多一条活跃连接（§3.4）。

### 3.2 保活与休眠

- connector 每 **25 秒**发一个 WebSocket 协议层 `ping` 帧；60 秒内无 `pong` 即视链路死亡并重连。运行时自动回 `pong` 且**不唤醒休眠中的 DO**——近乎零成本。
- （已被 [ADR-0001](../adr/0001-mvp-implementation-baseline.md) 取代：端到端 spike 遇到半死 TCP，真实实现改为双向应用层心跳——上行 ping、下行 pong、帧间超时强制重连——且 `hello` 也会补投 `failed(timeout)` 的命令，按 `cmdId` 去重。）原文：没有周期性的应用层心跳。DO 判断「机器是否在线」纯粹看连接是否存在；对半开连接只在需要时探测：给机器发命令后设 ack 截止（§4.2），超时则把机器标为可疑。
- DO 无事件约 10 秒后休眠。**休眠清空内存**，因此所有协议状态（未确认命令、超时、重试）都住在 SQLite 里、由 `this.schedule`（alarm）驱动，不依赖内存里的 Promise 或定时器。
- 实测（[spike 结果](../research/do-protocol-spike.md)）：每 5 秒一个协议层 ping，DO 照常休眠、连接保持、唤醒次数不涨；休眠后第一条消息只多花约 35–50 ms。connector 无需为「保持 DO 在线」做任何事。

### 3.3 重连

带抖动的指数退避：1 s、2 s、4 s … 封顶 60 s；连接成功且握手完成后重置。是否重连由关闭码决定（§3.5）：与授权相关的关闭码不重连。

### 3.4 单连接约束

每条连接携带一个 `connEpoch`（connector 在建立每条连接前自增并持久化的计数器）。每个 `deviceId` 的 DO 只保留 `connEpoch` 最大的连接：新连接建立后，旧连接以 `4409 superseded` 关闭。这解决了网络切换期间新旧连接交叠的竞态。

### 3.5 关闭码

| 码 | 含义 | connector 行为 |
|---|---|---|
| 1000 / 1001 | 正常关闭、服务重启 | 重连 |
| 4401 | token 无效或缺失 | 不重连；提示重新配对 |
| 4403 | 设备已被撤销 | 不重连；清除本地凭据并通知用户 |
| 4409 | 被同设备的新连接取代 | 不重连（新连接已在） |
| 4426 | 协议版本不被接受 | 不重连；提示升级 connector |
| 4429 | 被限流 | 按 `retryAfterMs` 退避后重连 |
| 4500 | 服务器内部错误 | 重连 |

### 3.6 消息大小与批量

- 单条 JSON 消息上限 **256 KiB**。服务端接收上限是 32 MiB，但 SQLite 行只有 2 MB，大消息还拖慢 JSON 解析；每个分片都远低于此。
- 事件按批发送：connector 攒够 **250 ms** 或 **50 条** 或 **64 KiB**，先到先发。WebSocket 消息按 20:1 计为请求，所以批量主要是少唤醒 DO，不是省钱。
- 可再生的 `progress` 事件在 connector 侧合并（见 connector-pi.md §11.2），不会被批量放大。

## 4. 信封与可靠性

### 4.1 信封

所有消息都是 JSON 对象：

```json
{ "t": "cmd", "id": "01J…", "re": null, "ts": 1791965696285, "...": "payload" }
```

| 字段 | 含义 |
|---|---|
| `t` | 消息类型，见 §6 |
| `id` | 消息 ID（ULID）。凡需 ack 或回复的消息必带 |
| `re` | 所回复消息的 ID；仅回复类消息携带 |
| `ts` | 发送方时钟，毫秒；**仅用于诊断——不用于排序或去重** |

未知 `t`：消息带 `"opt": true` 则忽略；否则回复 `error{code:"unsupported"}`。未知字段一律忽略。

### 4.2 命令流（DO → connector）：至少一次，connector 去重

DO 的 `outbox` 表：

```
outbox(cmdId PK, deviceId, workerId?, cseq, kind, payload, notAfter?,
       state: queued|sent|accepted|done|failed|expired|ambiguous,
       attempts, sentAt, ackDeadline, result?)
```

- `cseq` 是设备上单调递增的序号；**同一 `workerId` 的命令按 `cseq` 顺序处理**，不同 worker 可并行。
- 命令先写 `outbox`（状态 `queued`），再发送（标记 `sent`），`ackDeadline` 15 秒。
- connector 收到后先持久化（`command` 表，connector-pi.md §6.3），再回 `cmd_ack`。`cmd_ack` 只表示**已收到并持久化**：
  - `status: "accepted"`：新命令，排队待处理。
  - `status: "duplicate"`：已见过，附上原结果（若已完成）。
  - `status: "rejected"`：被拒绝，附 `code`（如 `not_registered_repo`、`lock_held`、`capacity`）；DO 标记 `failed`。
- 命令完成时 connector 发 `cmd_result{ok, data | error}`，DO 标记 `done` 或 `failed`。`cmd_result` 同样可能重复；DO 按 `cmdId` 幂等处理。
- **重发**：重连后（`welcome` 一完成），DO 重发每条 `sent` 但未 `accepted` 的命令；连接还在而 `ackDeadline` 到期，再重发一次——两次失败后把机器标为可疑并通知 steward。
- **alarm 处理器必须自续。**`schedule()` 只有整秒粒度，alarm 可能比毫秒精度的 `ackDeadline` 早几百毫秒触发；处理器醒来发现无到期行便返回的话，就不会再有下一个 alarm，命令永远停在 `sent`。规则：处理器结束前，只要还有行处于 `sent`，就再排一个 alarm（约 1 秒后）。这是 spike 测试中发现的缺陷。
- **过期**：命令可带 `notAfter`。connector 收到时已过期则回 `rejected{code:"expired"}`。默认 `notAfter = 下发时刻 + 10 分钟`，因此离线一天的机器不会突然执行陈旧指令；用户明确选择「等它上线」的命令置 `null`（不过期）。
- **模糊状态**：`sending` 阶段 connector 崩溃的命令，由 connector 在对账时上报 `ambiguous`（connector-pi.md §6.3）；DO 把 `outbox` 行标记 `ambiguous` 并交给 steward——**不自动重发**。（#15 实现：「交给 steward」是一条高优先级 ⟦event⟧ 唤醒，指示 LLM `ask_user`——该行永不重投，connector 对后来的重投回答 `ambiguous`，唤醒按 `cmdId` 只落一次。`hello.pendingAcks` 同样可以携带 connector 在首次 hello 之前就从会话尾部证据*落定*了的命令的 `done`/`failed`——DO 从快照同样落定这些行，`failed` 条目携带恢复出的错误 `code`（如 `not_delivered`），因此 steward 无需 `cmd_result` 即可将其呈现。）*

### 4.3 事件流（connector → DO）：至少一次，DO 去重

- 每个 worker 的事件带单调递增的 `seq`（connector-pi.md §11.3）。
- connector 发 `events` 批；DO **先写入 `event_inbox`（`(workerId, seq)` 唯一）再 ack**。`events_ack{workerId, upTo}` 是累计确认，意为 `≤ upTo` 的事件都已持久化。DO 按 500 ms 合并 ack。
- connector 只有收到 ack 后才能截断本地日志。**`welcome.acks` 等价于 `events_ack`**：重连后由它决定回放起点，被确认部分同时截断——否则日志只增不减。
- **缺口检测**：DO 收到大于 `已收最大值 + 1` 的 `seq` 时，发 `resync{workerId, from}`；connector 从 `from` 回放。本地日志已因容量上限丢弃则回 `events_gap{workerId, from, to}`，DO 把缺口标上时间线并触发 `reconcile`。
- **处理与持久化解耦**：`event_inbox` 记录「已收到」；steward 处理事件（更新 threads、通知用户）以 `processed_upto(workerId)` 为界。DO 处理中途被驱逐，下次从 `processed_upto` 继续，处理本身按 `(workerId, seq)` 幂等。

### 4.4 为什么不是恰好一次

两端随时可能崩溃；恰好一次不可达。取舍：**命令至少送达一次、connector 按 `cmdId` 去重、无法判定时 connector 上报 `ambiguous` 而不是重发**；事件至少一次、按 `(workerId, seq)` 去重。这会在投递不确定时防止自动重放命令；不保证 shell/tool 副作用严格恰好一次。

## 5. 认证与配对

### 5.1 设备 token

token 由 DO 在配对时签发，格式：

```
st1.<keyId>.<deviceId>.<epoch>.<issuedAt>.<mac>
mac   = HMAC-SHA256(key.secret, "st1." + keyId + "." + deviceId + "." + epoch + "." + issuedAt)
keyId = SHA-256("sig:keyid:v1:" + key.secret) 的前 8 个十六进制字符
```

- 新部署在 owner Durable Object 里生成随机签名密钥；既有显式密钥部署用 `SERVER_KEY` Worker secret 和可选的 `SERVER_KEY_PREVIOUS` 轮换窗口。验证器接受任一所配显式密钥签名的 token。`keyId` 段出现之前铸造的 token（`st1.<deviceId>.<epoch>.<issuedAt>.<mac>`）对照每把所配密钥尝试。
- **Worker 层预检**（仅显式密钥部署；不唤醒 DO）：校验格式与 `mac`，失败直接 401。生成密钥的部署无法把密钥暴露给 Worker，因此由其 DO 做唯一的 token 校验。
- **DO 层校验**（始终）：对照部署密钥集校验 token，再查 `device` 表确认设备存在、`epoch` 与当前一致、未被撤销；否则以 `4401` / `4403` 关闭。
- 撤销 = 递增设备 `epoch` 并关闭其连接；此前签发的所有 token 立即失效，因此无需维护黑名单。
- token 是 **bearer token**：谁偷到谁就能冒充设备。缓解：传输只用 TLS；本地以 `0600` 权限存储；撤销廉价；以后可升级为设备密钥对加签名挑战——协议已为其留位（`hello.auth` 扩展字段）。

#### SERVER_KEY 轮换流程（无需重新配对）

`keyId` 段加上 `SERVER_KEY_PREVIOUS` 窗口使密钥可轮换而不作废已配对机器：

1. `wrangler secret put SERVER_KEY_PREVIOUS` —— 粘贴**旧** `SERVER_KEY`。
2. `wrangler secret put SERVER_KEY` —— 粘贴**新**密钥（例如 `openssl rand -hex 32` 生成）。
3. `wrangler deploy` —— 常驻 isolate 钉着它启动时的 secret（spike-conclusions §3），重部署以驱逐它。
4. 等每台机器重连一次。用旧密钥认证的连接上，每个 `welcome` 都携带按新密钥铸造的换新 `token`（§6.1）；connector 持久化它并用于此后每次重连。密封的 secret（飞书/模型凭据）在下次读取时按新密钥重新密封。
5. `wrangler secret delete SERVER_KEY_PREVIOUS` + `wrangler deploy` —— 关闭窗口。窗口期内未重连的机器（或仍持有 pre-`keyId` token 的机器）认证失败 `4401`，必须重新配对；从未再读取的密封 secret 重新打开为未配置状态，经由设置流程接受新凭据。

第 1 步不设 `SERVER_KEY_PREVIOUS`（「冷」轮换）等于直接跳到第 5 步：所有既有 token 与密封 secret 全部失效。

### 5.2 配对流程

```
用户（飞书/网页）                                DO                                          Connector（用户机器）
   │ 「添加机器」                                │                                           │
   │──────────────────────────────────────────────▶│ create pairing{code, 10min}               │
   │◀── 命令提示 ──────────────────────────────│                                           │
   │  npx @alexlikevibe/sig connect <url> <code>                                                          │
   │ ………… 在目标机器终端粘贴运行 ……………………………………………………………▶│
   │                                               │◀── POST /pair {code, machine}─────────────│
   │                                               │ 校验 code：存在、未过期、未使用            │
   │                                               │ 创建 device、签发 token                    │
   │                                               │─── {deviceId, token, wsUrl} ─────────────▶│ 保存凭据 0600
   │                                               │◀──────── wss 连接 + hello ─────────────│
   │◀「mac-studio 已连接」────────────────────────│                                           │
```

- 配对码：8 个 Crockford Base32 字符（40 位），**仅在用户发起「添加机器」后的 10 分钟内有效、一次性**。
- `/pair` 是 Worker 的公开入口之一（其余是登录页、认证端点、登录静态资产）。限流：按源 IP 和全局都有失败上限（如 5 次失败锁 15 分钟）；code 的熵加上短时效窗口使暴力枚举不可行。
- 配对只发生一次；此后 connector 只用 token。connector 存储 `{serverUrl, deviceId, token}`，服务器地址一旦写入，**不允许降级为非 TLS**（本地开发除外）。
- 命令提示由 steward 在聊天里发给用户，用户在被登记的电脑上运行，因为配对必须由该机器的主人在这台机器上完成。

### 5.3 角色与权限

| 角色 | 如何识别 | 可发送 | 可接收 |
|---|---|---|---|
| `connector` | 有效 token | `hello`、`cmd_ack`、`cmd_result`、`events`、`history_chunk`、`error` | `welcome`、`cmd`、`events_ack`、`resync`、`history_req` 等 |
| `web` | 密码/passkey 浏览器会话（或显式密钥部署上的旧式一次性链接） | `subscribe`、`history_open`、`worker_cmd`（§6.8，仅对当前订阅的 `workerId`）及其他浏览器类消息 | 状态推送、历史分片 |

connector 连接发浏览器类消息，或浏览器连接发 connector 类消息，一律收到 `error{code:"forbidden"}` 并计违规；反复违规可能被断开。对未订阅的 `workerId` 发 `worker_cmd` 同样 `forbidden`——见 §6.8。

### 5.4 对命令的信任

- connector 只接受**自己已认证连接上**的命令。
- worker 命令仍要求本地已登记仓库。owner 只通过已认证网页机器页上的**添加目录**发起登记，它发送 `register_repo{path}`。connector 持久化目录的规范标识，并机会式地探测它是否是 Git 仓库（issue #88）——Git 是能力而非登记条件。模型没有登记工具。
- 网页登记信任 steward 转达 owner 的授权，因此取代了此前「防止被攻破的 steward 扩大白名单」的保证。`approveProject` 与写入策略仍只能在机器上设置（connector-pi.md §8.1、§8.2、§13）。

## 6. 消息目录

### 6.1 握手

**`hello`**（connector → DO，连接后的第一条消息）

```json
{
  "t": "hello", "id": "...",
  "protocol": { "min": 1, "max": 1 },
  "deviceId": "dev_…", "bootId": "…", "connEpoch": 42,
  "connector": { "version": "0.1.0", "os": "darwin", "arch": "arm64", "node": "22.13.0" },
  "machine": { "name": "mac-studio", "memTotalMB": 65536, "memFreeMB": 31000 },
  "agents": [ { "kind": "pi", "version": "1.2.0", "capabilities": { "steer": true, "followUp": true, "interrupt": true, "resume": true, "history": true, "images": true, "structuredReport": true, "readonly": true } } ],
  "repos": [ { "repoId": "…", "name": "sig", "path": "/Users/x/code/sig", "defaultBranch": "main", "remote": "git@github.com:…", "capability": { "kind": "git", "gitRoot": "/Users/x/code/sig", "defaultBranch": "main", "remote": "git@github.com:…" } } ],
  "limits": { "maxWorkers": 4, "running": 1 },
  "workers": [ { "workerId": "w…", "agent": "pi", "state": "idle", "lastSeq": 128, "sessionId": "…", "lastOutcome": "reported:done" } ],
  "pendingAcks": [ { "cmdId": "…", "state": "done" } ]
}
```

- `bootId`：connector 进程每次启动随机生成。DO 用它区分「网络抖动后的重连」（同 `bootId`）与「connector 重启」（新 `bootId`；期间所有 pi 进程已退出）。
- `workers` 是 connector 视角的完整快照，用于对账。
- `repos[].capability`（issue #88）：`{kind:"git", gitRoot, defaultBranch, remote}` 或 `{kind:"plain"}`。线上可选——早于该特性的 connector 构建不带它，此时仓库是 Git 仓库（更早的 connector 登记不了别的），`defaultBranch`/`remote` 携带与已废弃平铺字段相同的事实。

**`welcome`**（DO → connector）

```json
{
  "t": "welcome", "re": "<hello.id>",
  "protocol": 1, "serverTime": 1791965696285, "sessionId": "…",
  "acks": { "w…": 126 },
  "limits": { "maxMessageBytes": 262144, "batchMs": 250, "batchEvents": 50 },
  "token": "st1.<keyId>.<deviceId>.<epoch>.<issuedAt>.<mac>"
}
```

- `acks`：DO 已持久化的每个 worker 的最高 `seq`。connector 从其后开始回放。
- `token`：仅在 `SERVER_KEY` 轮换窗口期（§5.1）、连接以非主密钥认证时出现。connector 持久化它用于后续重连；正常 welcome 不带。
- 协商失败：`4426`，关闭原因给出支持的版本范围。

随后 DO 重发 `outbox` 中未确认的命令（§4.2）。

### 6.2 命令（DO → connector）

公共信封：

```json
{ "t": "cmd", "id": "<cmdId>", "cseq": 118, "kind": "start_worker",
  "workerId": "w…", "notAfter": 1791966296285, "args": { … } }
```

| `kind` | `args` | 说明 |
|---|---|---|
| `register_repo` | `path` | 已认证的 owner 网页动作。登记任意已有目录，返回其规范标识与探测到的 Git 能力。不改项目批准或写入策略。 |
| `start_worker` | `threadId, repoId, mode, agent?, base?, prompt, images?, model?` | 对应 connector-pi.md §6.1；`repoId` 必须在 connector 的白名单里 |
| `send` | `text, images?, intent` | `intent: now \| after \| auto` |
| `interrupt` | `then?: { text }` | 中止，可选随后一条新指令 |
| `resume` | `reason` | |
| `stop_process` | 无 | |
| `cleanup_worktree` | `force?` | |
| `reconcile` | 无 | 请求一份新的 `hello.workers` 快照 |
| `pr_worker` | `workerId, title?, body?` | PR 确认闸门（issue #21）：在 worktree 里推分支 + `gh pr create`；结果以 `pr_created`/`pr_failed` 事件到达 |
| `diag` | 无 | 请求诊断信息 |

图片以 base64 编码放在 `images` 里，必须与整条命令一起塞进 256 KiB（约 190 KB 图片字节）。更大的图在 steward 侧派发前压缩（缩放或转 JPEG）；仍塞不下则拒绝命令并告知用户。传递更大图片的方式：§8 开放问题 3；MVP 未实现。

### 6.3 命令确认与结果（connector → DO）

```json
{ "t": "cmd_ack", "re": "<cmdId>", "status": "accepted" }
{ "t": "cmd_ack", "re": "<cmdId>", "status": "duplicate", "result": { "ok": true, "data": { } } }
{ "t": "cmd_ack", "re": "<cmdId>", "status": "rejected", "code": "not_registered_repo" }
{ "t": "cmd_result", "re": "<cmdId>", "ok": true, "data": { "sessionId": "…", "branch": "sig/login-1", "effect": "after_current_tools" } }
{ "t": "cmd_result", "re": "<cmdId>", "ok": false, "error": { "code": "lock_held", "message": "…", "retriable": false } }
```

`start_worker` 的 `cmd_result` 在 worker 进入 `running` 时即发送（不等任务完成）；任务进展与完成走事件流。

成功的 `register_repo` 在本地持久化后返回 `{ repo: { repoId, name, path, defaultBranch, remote } }`。DO 只接受来自目标机器的该结果，并先记录这一个仓库再向网页报成功。重复的终态结果不会把更新的 `hello` 已移除的目录加回来。完整的 `hello` 仍是所有机器仓库的对账路径。

网页把 `{ id, deviceId, path }` 提交到 `POST /app/api/machines/directories`。重复同一请求读取其持久状态。同 id 换机器或换路径返回冲突。新请求要求机器在线，两分钟后过期。截止已过而无确认结果属于结局未知，因此 owner 可以安全地查目录列表或重复登记。旧 connector 返回 `unsupported_command`，网页把它呈现为升级指引。

### 6.4 事件（connector → DO）

```json
{ "t": "events", "id": "…", "batch": [
  { "workerId": "w…", "seq": 129, "ts": 1791965700000, "type": "progress", "phase": "tool", "tool": "edit", "target": "auth/session.ts", "turn": 3 },
  { "workerId": "w…", "seq": 130, "ts": 1791965712000, "type": "report", "status": "done", "summary": "…", "changes": ["…"], "git": { "branch": "sig/login-1", "ahead": 2, "dirty": 0, "pushed": false } },
  { "workerId": "w…", "seq": 131, "ts": 1791965712500, "type": "settled", "outcome": "reported", "usage": { "tokens": { "input": 2317, "output": 101 }, "cost": 0.004 } }
] }
```

事件类型与载荷见 connector-pi.md §11.1，此处不重复。`events_ack{workerId, upTo}` 是反方向的确认。`resync` 与 `events_gap` 见 §4.3。

### 6.5 机器状态

每次连接时 `hello` 提供完整的机器与仓库快照。连接期间，仓库登记只来自 owner 网页的**添加目录**动作。成功的 `register_repo` 结果在网页报成功前更新 DO 的仓库清单（§6.3），无需重连。

`hello` 保持为完整的对账路径，包括仓库移除。没有单独的实时机器状态更新消息。实时资源遥测不在当前协议内。

### 6.6 历史（原始过程）中继

网页想看某 worker 的原始过程时，DO 充当**中继**，不存内容。

1. 浏览器连接发 `history_open{workerId, since?, maxBytes}`。
2. DO 写 `relay(reqId, webConnId, workerId, expiresAt)` 并向 connector 发 `history_req`（信封同 `cmd`，`kind:"history"`，但不进 `outbox`、不重发）。
3. connector 返回若干 `history_chunk` 消息：

```json
{ "t": "history_chunk", "re": "<reqId>", "n": 0, "entries": [ { "role": "assistant", "text": "…", "tools": [ ] } ], "cursor": "e91…", "done": false }
```

4. DO 查 `relay` 找到对应浏览器连接并转发；只有浏览器确认（`history_ack{reqId, n}`）后才让 connector 发下一分片（简单窗口控制，窗口 2）。
5. 终止：`done: true`、浏览器关闭连接、超时（60 秒）、或累计超过 `maxBytes`（默认 2 MB）。

约束：

- 每分片 ≤ 256 KiB。
- `relay` 住在 SQLite 里，因为分片之间 DO 可能休眠。
- 内容**过 DO 内存但绝不落盘**。日志不记内容。
- 机器离线时，DO 直接向浏览器返回 `machine_offline`。

### 6.7 错误

```json
{ "t": "error", "re": "<msgId>", "code": "forbidden", "message": "…", "retriable": false }
```

`code` 取值：`bad_request`、`unauthorized`、`forbidden`、`not_found`、`conflict`、`busy`、`expired`、`unsupported`、`too_large`、`rate_limited`、`internal`。

### 6.8 直接 worker 命令（网页 → DO → connector，不经 steward）

[ADR-0011](../adr/0011-direct-worker-chat-from-session-view.md)：已打开某 worker 会话视图的浏览器可以直接对其操作，不必绕经 Sig 的对话。v1 范围是 `send` 与 `interrupt`——两类已有确定性、无 LLM 派发路径的操作（`Dispatcher.sendToWorker`/`interruptWorker`）。`resume` 和 `stop_process` 尚不能走这条路；见 ADR-0011 决策 1。

**`subscribe`**（网页 → DO）：声明当前打开着哪个 worker 的会话视图。`worker_cmd` 的前置；记录在连接自身上（断开或休眠即失，绝不由其他状态推断）。

```json
{ "t": "subscribe", "workerId": "w…" }
```

**`unsubscribe`**（网页 → DO）：结束订阅（关闭会话视图，或先退订再切换到另一 worker）。

```json
{ "t": "unsubscribe" }
```

**`worker_cmd`**（网页 → DO → connector）：

```json
{ "t": "worker_cmd", "id": "<sh_web_request>", "workerId": "w…", "kind": "send", "args": { "text": "也把 lint 跑一下" } }
```

- `kind ∈ {send, interrupt}`。`args` 与对应 `cmd.args`（§6.2）同形。凡需要项目/账号级信任的操作（`start_worker`、`register_repo`、`pr_worker`……）不可达——它们仍只能由 steward 或 owner 网页发起。
- **以订阅为闸，不以客户端自称为准。**DO 只在连接自身的 `subscribe` 状态恰好点名该 `workerId` 时接受 `worker_cmd`。无订阅、订阅不符、或订阅已丢（关标签页、已退订、DO 重启后尚未重订）：`error{code:"forbidden"}`。这让「UI 已经选好目标」成为被强制的属性而非约定。
- **派发**：DO 调 `Dispatcher.sendToWorker`/`interruptWorker`，带 `provenance: "web_direct"` 和 `cmdId: id`——与 steward 工具调用产生的方法与 `outbox` 写入（§4.2）相同，因此 connector 收到的 `cmd` 与 steward 下发的无从区分。
- **幂等**：`id` 是调用方的 `sh_web_request`（ADR-0004 决策 3），直接复用作 `cmdId`；同 id 重试即一次效果，与其他所有 owner 网页变更一致。这是唯一一条 `cmdId` 不源自 steward 工具调用 id 的路径（§7.1）。
- **记录而不唤醒**：`sendToWorker`/`interruptWorker` 本就作为正常派发的一部分写入 Thread 时间线条目；`web_direct` 出处让 Sig 下次推理该 Thread 时知道这条不是它自己的工具调用。Sig 不会被同步唤醒。Sig 以寻常方式得知结局——worker 的 `progress`/`report`/`settled` 事件经 §4.3 流回，并按既有规则唤醒 Sig，无论命令是谁发的。
- `Dispatcher` 的 `refused` 结局（未知/损坏 worker、空文本）永不进 `outbox`，因此 DO 直接回 `error`，而不是等一个永远不会来的 `cmd_ack`。
- 其余情况下，`cmd_ack`/`cmd_result` 严格按 §6.3 进行，connector 应答后逐字中继给已订阅的浏览器连接——DO 不伪造乐观确认。

## 7. 关键流程

### 7.1 派发任务

```
Steward 任务（pi-durable）      DO outbox/协议层        Connector                     pi
   │ dispatch(start)           │                               │                             │
   │──────────────────────────▶│ 写 outbox(queued)              │                             │
   │                           │ cmd{start_worker}────────────▶│ 持久化到 command 表          │
   │                           │◀──── cmd_ack(accepted) ───────│ 建 worktree、启动 pi ───────▶│
   │                           │◀──── cmd_result(ok) ──────────│ 发 prompt                   │
   │◀─ 唤醒 steward（结果）────│ 标记 outbox done               │                             │
   │                           │◀── events(progress…) ─────────│◀──── 事件流 ────────────────│
   │                           │ 写 event_inbox、events_ack     │                             │
   │                           │◀── events(report, settled)                                  │
   │◀─ 唤醒 steward（报告）────│                               │                             │
```

幂等键：steward 的工具调用从工具调用 ID（或 `requestId`）取 `cmdId`；崩溃后重放同一调用得到同一 `cmdId`，`outbox` 主键保证不会创建第二条命令（与 pi-durable 的 `requestId` 幂等机制协同）。从已打开的会话视图直接发送的 `worker_cmd`（§6.8）改从浏览器的 `sh_web_request` 取 `cmdId`——同样保证，来源不同。

### 7.2 断连、重连与回放

```
连接断开 ─▶ connector 带退避重连 ─▶ wss + token ─▶ hello(workers, 各 lastSeq, pendingAcks)
                                                                        │
                    DO：校验、取代旧连接 ◀────────────┘
                    DO ─▶ welcome(acks) ─▶ connector 从 acks 之后回放事件
                    DO ─▶ 重发 outbox 中 sent 但未 accepted 的命令
                    Connector：对已处理过的命令回 cmd_ack(duplicate)
```

### 7.3 机器离线时派发命令

> **按实现（issue #14、PR #51）。**离线询问把整个派发挂起：worker 行（普通
> `starting`——#13 的 sweepWorkers 负责其收口）、outbox 命令（`held`——投递拒绝
> 它，其入队布防失效 alarm）、以及卡片（`offline:<cmdId>` 外发 id，因此点击恰好解析
> 到那条命令，而不是 Thread 的最新 worker）。[等待] 解除挂起（`notAfter = null`，
> 下次 hello 投递并给确定性的「已启动」通知）；[换机器] 使挂起命令过期并按同一确定性
> 规则重新派发——唯一备选机器直发，多个则弹机器选择器；无备选时原命令保持挂起。
> 未应答的询问随其 `notAfter`（默认 10 分钟）失效：sweepIdle 把命令标为
> `failed/not_after`（用户撤回状态 `expired` 按保留给取消/切换，见 #13），sweepWorkers
> 以一条失败推送关闭 worker——没有卡死。被等待的命令保有队列的 30 分钟空闲上限，
> 同样方式关闭并附「排队超时」推送。对 Thread 记忆中机器的续派现在同样先问，而不是
> 静默排队（spec §9「绝不静默决定」压过 spike 的 bug-4 行为）。

- DO 发现机器无活跃连接：命令写入 `outbox`（`queued`）并立即向 steward 返回「机器离线」；steward 问用户「等它上线，还是换一台机器」（spec §9）。
- 用户选「等」：命令 `notAfter` 置 `null`；机器上线后在 `welcome` 之后自动投递。
- 用户选「换」：命令标记 `expired`，并为另一台机器创建新命令。

### 7.4 中断

`interrupt` 命令与其他命令一样经 `outbox`，无优先通道。`abort` 本身是毫秒级操作；网络往返才是主要延迟。若 connector 排着多条命令，`interrupt` 仍按其 worker 队列的 `cseq` 顺序执行，但**收到 `interrupt` 时 connector 应立即对该 worker 执行 `abort`**，把排在它前面、投递尚未开始的 `send` 命令视为被取代（返回 `result{ok:false, code:"superseded"}`）。

## 8. 开放问题

1. ~~**唤醒 steward 的机制。**~~**已解决（spike 验证）。**事件提交进存储后，对每个需要 steward 的事件调用 `harness.submit(text, { operationId: "evt:<workerId>:<seq>", whenBusy: "followUp" })`。`operationId` 使回放与重传幂等（同一批事件发 3 次，steward 仍只有 1 次输入）；`PiHarness` 为每个会话维护 alarm 心跳任务，DO 被强制重置后无需请求——alarm 自行重启并继续。`cmd_result` 同理。剩下的问题只是「哪些事件值得唤醒」（第 2 条）。注：`submit` 必须在事件提交并 ack 之后调用；中间崩溃则 `processed_upto` 触发重处理，`operationId` 保证不重复。
2. **事件处理节流。**每批 `events` 都唤醒 steward 会让 DO 永远醒着。倾向：`progress` 只提交不唤醒；只有 `report/settled/lost/error/external_activity` 唤醒处理。
3. **传大图**：connector-pi.md 允许单图最大 4 MB base64，超出本协议单消息 256 KiB 上限。选项：steward 侧压缩到上限内（MVP 做法）；先放 R2、命令只带引用、connector 经签名 URL 下载（Cloudflare 内，可随一键部署）；或 connector 另走 HTTP 分块上传。以后倾向 R2 暂存。
4. **按兴趣调整 progress 级别。**默认安静（`coarse`）；用户在网页 UI 打开某 worker 时经 `set_progress{workerId, level:"live"}` 提频，离开时恢复。无人观看时减少唤醒。该命令需加入命令集。
5. **设备密钥对**（Ed25519 签名挑战）：何时取代 bearer token；`hello.auth` 已留位。
6. ~~**`web` 角色的会话。**~~**已解决：**密码/passkey 登录创建与旧式一次性链接路径相同的数据库会话；见 [ADR-0010](../adr/0010-browser-password-authentication.md)。
7. **一个 DO 内浏览器与 connector 连接间的负载隔离**：消息类型增多后是否拆成两个 Agent 类共享一个 SQLite（不可行——不同 DO 不共享存储）；因此倾向保持一个类、按角色分派。
8. **时钟**：`ts` 仅诊断。`notAfter` 依赖 connector 时钟与 DO 时钟的偏移；`welcome.serverTime` 可让 connector 算出偏移并在本地校正。

## 9. 需要 spike 验证的点

已验证（[spike 结果](../research/do-protocol-spike.md)）：

- 协议层 `ping` 既不唤醒 DO 也不阻止休眠；唤醒后首条消息只多花约 35–50 ms。
- 休眠期间 alarm 驱动的重发可靠（含 alarm 早于截止触发时的自续排程）。
- `onBeforeConnect` 里用 Worker secret 做 HMAC 预检：坏 token 不唤醒 DO。
- 自定义关闭码 4403 与 4409 原样到达 Node 的 `ws` 客户端。
- 命令重发加 connector 去重：恰好执行一次。
- 事件回放：断连后 120 条事件，各存一次；`welcome.acks` 触发截断。
- 离线排队的命令在 `hello` 之后投递。
- 事件经 `harness.submit` 幂等唤醒 steward；DO 被强制重置后 alarm 自行继续。

尚未验证：

1. 笔记本休眠或网络切换后，半开连接多快被察觉（本机在代理后，无法代表真实链路）。
2. `sending` 阶段杀掉 connector 的端到端行为（spike 的 mock connector 未实现该阶段）。
3. 事件批量的真实唤醒频次与时长成本；账单需在控制台核对。
4. 跨 DO 休眠间隙的历史中继行为（由 `relay` 表驱动）；spike 未实现。
5. 接近 256 KiB 的消息、多个 connector 并行、多小时长连接下的稳定性。
6. 真实模型调用进行中，在途 I/O 对 DO 常驻时长的影响。
7. `ctx.abort()` 之外的真实驱逐（平台迁移、内存回收）下的恢复行为。

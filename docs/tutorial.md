# Sig 技术设计与实现逻辑 —— 教学文档

> 本文面向想深入理解 Sig 项目的工程师。它把散落在 `docs/design/`、`docs/adr/` 和三个代码库中的设计决策与实现逻辑串成一条学习路径。读完本文，你应该能回答："这个系统为什么长这样，以及每一块代码为什么在那里"。
>
> 阅读前提：了解 TypeScript、Cloudflare Workers/Durable Objects 的基本概念、以及"LLM Agent"是什么。

---

## 目录

1. [Sig 是什么](#1-sig-是什么)
2. [五条核心设计哲学](#2-五条核心设计哲学)
3. [顶层架构：一张地图](#3-顶层架构一张地图)
4. [仓库与代码地图](#4-仓库与代码地图)
5. [线缆协议（packages/protocol）](#5-线缆协议packagesprotocol)
6. [云端管家 Steward（apps/steward）](#6-云端管家-stewardapps-steward)
7. [本地连接器 Connector（apps/connector）](#7-本地连接器-connectorapps-connector)
8. [Web 工作区与鉴权](#8-web-工作区与鉴权)
9. [可靠性与一致性：幂等键总表](#9-可靠性与一致性幂等键总表)
10. [成本与降级设计](#10-成本与降级设计)
11. [工程实践：测试、评测与文档体系](#11-工程实践测试评测与文档体系)
12. [推荐学习路径](#12-推荐学习路径)

---

## 1. Sig 是什么

**Sig**（名字来自 Σ 求和符号）是一个**自托管的个人 AI 管家**，部署在你的 Cloudflare 账号里，运行在一个 Durable Object（DO）上。它 24 小时在线，做三件事：

1. **记住**：你的对话、进行中的事项（Thread）、偏好与项目约定，全部持久化在 DO 的 SQLite 里；
2. **调度**：把你交代的工作派发给**你自己电脑上**的编码智能体（pi / Claude Code）执行；
3. **汇报**：只在任务完成、卡住、需要你决策时才打扰你。

一句话的数据流：

```
你（浏览器） → Sig（Cloudflare DO，管家 LLM） → connector（你机器上的守护进程） → pi / Claude Code
```

**关键的产品立场**（`docs/spec.md`）：
- 管家自己**从不写代码**，只调度和记忆；
- 能力（代码、仓库、智能体）都在**你自己的机器上**，云端只有记忆和协调——这是与"云端 Agent"产品的本质区别；
- 完整的智能体会话记录（transcript）**留在机器上**，云端按需中继查看、从不落盘。

---

## 2. 五条核心设计哲学

这五条贯穿全部代码，理解它们比理解任何单个模块都重要（源自 `docs/design/steward.md` §0）：

| # | 哲学 | 落地方式 |
|---|---|---|
| 1 | **对话只是工作缓冲区，账本（ledger）才是记忆** | LLM 的会话会被压缩、会变长，但每个"事项"的事实（Thread、worker、报告、笔记）住在 Sig 自己的 SQLite 表里。管家每轮从账本读最新状态，而不是翻聊天历史 |
| 2 | **确定性的事情不交给 LLM** | 事件到达后的状态推导（running / waiting_you / idle）、`done` 报告的发送，都是确定性 reducer + 模板完成——**不依赖 LLM 在线或预算未超**。LLM 只负责判断：路由、回答问题、更新摘要 |
| 3 | **"默认安静"靠结构保证，不靠提示词** | 事件触发的运行中，LLM 的普通文本输出**一律丢弃**；只有显式调用 `notify_user` / `ask_user` 才会到达用户 |
| 4 | **主动行为必须有出处（provenance）** | 任何能启动工作的工具都必须携带 provenance（某条用户消息/routine/follow-up 的 ID），否则被 beforeTool 钩子拒绝——LLM 无法"凭空行动" |
| 5 | **记忆模块接口狭窄、整体可替换** | 管家、Web、协议层都只通过 `Memory` 接口读写；分层、容量、检索、遗忘的实现在外面不可见 |

另一条同样重要的产品原则：**"宁可多问一次，不要路由错一次"**——它解释了后文路由系统里大量的防御性设计。

---

## 3. 顶层架构：一张地图

```
 浏览器 (web workspace)                    你机器上的编码智能体
      │  wss (role=web)                          ▲
      ▼                                           │ 子进程
┌─────────────────────────────────────────────────────────┐
│ Cloudflare Worker (入口, apps/steward/src/index.ts)      │
│   路由: /pair /auth /app /api/* /agents/steward/owner   │
└──────────────┬──────────────────────────────────────────┘
               ▼
┌─────────────────────────────────────────────────────────┐
│ Sig DO — 单例 "owner" (class Steward extends Agent)      │
│                                                          │
│  ┌────────────┐  ┌──────────────┐  ┌─────────────────┐  │
│  │ Web 读模型  │  │ 协议网关      │  │ PiHarness        │  │
│  │ workspace  │  │ outbox/inbox │  │ (管家 LLM 会话)   │  │
│  └─────┬──────┘  └──────┬───────┘  └───────┬─────────┘  │
│        ▼                ▼                  ▼ 工具/唤醒    │
│  ┌────────────────────────────────────────────────────┐ │
│  │ 确定性内核: 事件 reducer → 通知策略 → 出站队列        │ │
│  │           → 告警调度 (alarm scheduler)              │ │
│  └───────────────────────┬────────────────────────────┘ │
│                          ▼ 窄接口                         │
│  ┌────────────────────────────────────────────────────┐ │
│  │ 记忆模块: Ledger (事实) + Notes (知识) + 生命周期     │ │
│  └────────────────────────────────────────────────────┘ │
│        一个共享 SQLite（sh_* 表 + pi-durable 自己的表）     │
└─────────────────────────────────────────────────────────┘
               ▲ wss (role=connector, Bearer 设备令牌)
               │
┌─────────────────────────────────────────────────────────┐
│ Connector (Node 守护进程, apps/connector)                │
│  ConnectorClient ←→ WorkerManager ←→ AgentAdapter       │
│                    (pi / Claude Code 适配器)             │
│  本地 SQLite: ~/.sig/connector.sqlite (0600)            │
└─────────────────────────────────────────────────────────┘
```

要点：

- **一个 connector 对应一台机器，一条出站 WebSocket**——你不需要在机器上开任何入站端口；DO 空闲时可以休眠（协议层心跳不唤醒它，成本趋近于零）。
- DO 是**单例**（固定实例名 `owner`），所有 connector 和所有浏览器连接都落在同一个实例上，靠**连接角色标记**（connector / web）区分权限。
- DO 与 Worker 分层：Worker（`src/index.ts`）只做路由、登录限速和 WebSocket 升级；一切有状态逻辑都在 DO 内。

---

## 4. 仓库与代码地图

pnpm monorepo，Node ≥ 22.18，TypeScript，vitest。三个应用 + 根级配置：

```
sig/
├── wrangler.jsonc            # 部署配置（main 指向 apps/steward/src/index.ts，DO 绑定）
├── packages/protocol/        # @alexlikevibe/protocol — 线缆协议契约（纯 zod schema 包）
├── apps/steward/             # 云端：Worker 入口 + Durable Object + Web UI
├── apps/connector/           # 本地：npm 包 @alexlikevibe/sig（bin: sig 命令）
├── apps/preview-machine/     # 浏览器↔预览机协议（旁支，不在主线）
└── docs/                     # spec / design / adr / research / runbooks
```

### apps/steward/src 关键文件（职责一行）

| 文件 | 职责 |
|---|---|
| `index.ts` | Worker fetch 路由 + `export { Steward }`（DO 类导出点） |
| `steward.ts`（~4500 行） | DO 本体：握手、outbox/inbox、WebSocket、出站投递、run 轮询、wake 队列、routine 调度回调 |
| `ledger.ts`（~2700 行） | 记忆模块核心：全部 `sh_*` 表 + 确定性事件 reducer（`applyEvent`）+ 读视图 |
| `schema.ts` | 迁移清单 `MIGRATIONS`（每条迁移与 ledger 行同事务原子提交） |
| `dispatch.ts` | 确定性派发：机器选择规则、`start_worker` 命令、离线询问卡 |
| `llm/extension.ts`（~1300 行） | `sig-steward` Pi 扩展：全部工具 + `beforeTool` 守卫 + `beforeRequest` 简报钩子 + 角色提示词 |
| `llm/brief.ts` | `buildSituationBrief`：1200 字符预算的局面简报 |
| `notes.ts`（~1100 行） | 笔记三层：两阶段写入、信任层级、容量、FTS、每日 maintenance |
| `routines.ts` | RoutineService：routine/follow-up 的创建、调度、去重、对账 |
| `report-template.ts` | 确定性卡片模板（done 报告、问题卡、PR 同意卡…） |
| `budget.ts` | 每日预算门 |
| `web.ts` / `webauthn.ts` / `deployment-auth.ts` | Web 会话/CSRF/passkey/密码登录 |
| `workspace.ts` / `workspace-stream.ts` | Web 只读快照 + 实时推送 |
| `handoff.ts` | 会话续接决策 `decideContinuation` + 移交简报渲染 |

### apps/connector/src 关键文件

| 文件 | 职责 |
|---|---|
| `cli.ts` / `daemon.ts` / `service.ts` | `sig` 命令行（connect/doctor/status/…）、守护进程入口、launchd/systemd 服务 |
| `client.ts` | WebSocket 客户端：握手、心跳、重连、命令/事件可靠交换 |
| `worker-manager.ts`（~2300 行） | 核心：worker 生命周期、命令执行、并发槽、恢复、PR |
| `pi-adapter.ts` / `claude-adapter.ts` / `agent.ts` | AgentAdapter 抽象 + pi/Claude 两个实现 |
| `pi-process.ts` | 精简的 `pi --mode rpc` 客户端 |
| `adjudication.ts` | 结果裁决：aborted → error(分类) → reported → unreported |
| `watchdog.ts` | 停滞检测（stdout 静默 + 进程树 CPU 为零） |
| `events.ts` / `commands.ts` | 持久事件日志（先写盘后上网）/ 命令去重日志 |
| `git-facts.ts` | connector 自己跑 git 收集分支/提交/推送状态 |
| `locks.ts` / `worktree.ts` / `write-policy.ts` | 会话锁 / git worktree 隔离 / 写策略 |
| `redact.ts` / `logger.ts` | 日志脱敏与密钥擦洗 |

---

## 5. 线缆协议（packages/protocol）

> 设计文档：`docs/design/connector-do-protocol.md`。这是一个**纯 zod 契约包**——schema、ULID、令牌、限额常量、关闭码全在一处；steward 用它做入站 `.safeParse` 校验，connector 用它做出站构造。

### 5.1 消息信封

所有消息都是 **JSON 文本帧**（不是二进制）：

```json
{ "t": "cmd", "id": "01J…", "re": null, "ts": 1791965696285, "...": "payload" }
```

- `t`：消息类型（`hello` / `welcome` / `cmd` / `events` / `cmd_ack` / `history_chunk` …），每个 schema 用字面量判别字段；
- `id`：ULID（Crockford base32，10 位时间 + 16 位随机，`src/envelope.ts`）；
- `re`：回指被回复消息的 id（ack/error/pong/chunk 全用它）；
- `ts`：**仅诊断用，不参与排序或去重**——两端时钟不可信是显式假设。

未知 `t` 携带 `"opt": true` 则忽略，否则回 `error{code:"unsupported"}`；未知字段一律忽略。版本协商只发生在握手：hello 带 `{protocol:{min,max}}`，welcome 回单个版本号，不匹配以关闭码 4426 结束。

### 5.2 可靠性模型：为什么"至少一次 + 幂等"而不是"恰好一次"

两端随时可能崩溃（DO 被驱逐、笔记本合盖、进程被杀），**恰好一次在分布式中不可达**。Sig 的取舍（§4.4）：

- **命令（DO → connector）**：至少一次投递，connector 按 `cmdId` 去重；不可判定时 connector 报 `ambiguous` 而不是重发；
- **事件（connector → DO）**：至少一次投递，DO 按 `(workerId, seq)` 去重；
- 结果**语义上等于恰好一次**，且每个崩溃场景都有定义良好的结局。

**命令流**：

```
DO outbox 表 (cmdId PK, state: queued→sent→accepted→done/failed/ambiguous)
  1. 先写 outbox(queued)，再发送，15s ackDeadline
  2. connector 收到 → 先持久化 → 回 cmd_ack
     accepted  = 新命令，已排队
     duplicate = 见过，附原结果
     rejected  = 拒绝（code: not_registered_repo / lock_held / capacity…）
  3. 执行完 → cmd_result{ok, data|error}
  4. 重发：welcome 后重发 sent 未 accepted 的；两轮失败标记机器可疑
  5. 过期：默认 notAfter = 下发 + 10 分钟（离线一天的机器不会突然执行旧指令）
```

注意一个 spike 里踩出来的坑（现已成规则）：**告警处理器必须自续**——`schedule()` 只有整秒粒度，可能比毫秒级 deadline 早几百毫秒醒来；若处理器醒来发现无事可做就直接返回，就再也不会有下一次告警，命令永远停在 `sent`。

**事件流**：

```
connector: 事件先落本地 SQLite（per-worker seq 跨重启单调）→ 批量发送
           （250ms / 50 条 / 64KB 先到为准）
DO:       先写 event_inbox (unique on (workerId, seq)) → 再回 events_ack{upTo}
           收到 seq > 最大+1 → 发 resync{from}，connector 从 from 重放
           本地日志已被上限逐出 → 回 events_gap{from,to}
处理与持久化解耦: event_inbox 记"收到"；reducer 消费进度由 processed_upto 推进，
           DO 中途被驱逐 → 下次从 processed_upto 续，处理本身按 (workerId,seq) 幂等
```

### 5.3 连接管理与心跳

- **半死 TCP 是常态**（spike 用真实事故换来的结论）：两端的 `send()` 都不会抛错。解法是**双向应用层心跳**——上行 `ping`、下行 `pong`、帧间超时强制重连；
- 重连：指数退避 + 抖动（1s→60s 封顶），welcome 成功即复位；
- **单连接约束**：每条连接带 `connEpoch`（连接前持久化递增的计数器），DO 对每个 `deviceId` 只保留 connEpoch 最大的连接，旧连接以 `4409 superseded` 关闭——解决网络切换时新旧连接重叠的竞态；
- `bootId`（进程每次启动随机生成）让 DO 区分"网络闪断重连"（同 bootId）与"connector 重启"（新 bootId，期间所有 pi 进程已退出）；
- 关闭码语义表（`src/closeCodes.ts`）：4401 令牌无效 / 4403 设备被吊销 / 4409 被抢占 / 4426 版本不匹配——**这些永不重连**；1000/1001/4500 重连。

### 5.4 认证与配对

**设备令牌**（`src/token.ts`）：

```
st1.<keyId>.<deviceId>.<epoch>.<issuedAt>.<mac>
mac = HMAC-SHA256(key.secret, 前缀串)
```

- 令牌放在 `Authorization: Bearer` 头而非 URL（不进访问日志）；
- **吊销 = 递增设备的 epoch** 并关闭其连接——所有历史令牌立刻失效，无需维护黑名单；
- 密钥可轮换：`SERVER_KEY_PREVIOUS` 窗口期内，旧钥认证的连接在 welcome 里收到新钥签发的 token，无感换钥、无需重新配对。

**配对流程**（一次性，之后全靠令牌）：

```
用户网页点"添加机器" → DO 生成配对码（8 字符 Crockford base32，40 位熵，10 分钟有效，一次性）
→ 用户在目标机器终端运行 npx @alexlikevibe/sig connect <url> <code>
→ connector POST /pair 兑换码 → DO 建设备行、签发令牌
→ connector 存 {serverUrl, deviceId, token}（0600）→ wss + hello
```

配对必须由机器主人在那台机器上完成（所以提示是终端命令而不是远程注册）——这是信任链的根。

### 5.5 历史中继（transcript 按需查看）

云端**不存储任何 transcript**。浏览器要看时：

```
history_open{workerId} → DO 写 relay 表（SQLite，因为 DO 会在 chunk 之间休眠）
→ history_req 给 connector → history_chunk 流式回传
   （每块 ≤256KiB，窗口 2，浏览器 history_ack 驱动下一块，60s TTL，总量 2MB 上限）
→ DO 仅在内存中转发，内容从不落盘、日志不记内容
```

### 5.6 浏览器直发指令（ADR-0011）

已打开某 worker 会话视图的浏览器连接可以**不经 LLM** 直接 `send`/`interrupt`：`subscribe{workerId}` 声明在连接上，`worker_cmd` 只对已订阅的 worker 放行（服务端校验，不信任客户端断言）；其 `cmdId` 复用 `sh_web_request`，走与管家工具调用完全相同的 `outbox` 写入——connector 收到的命令与管家发的**不可区分**。

---

## 6. 云端管家 Steward（apps/steward）

> 设计文档：`docs/design/steward.md`。DO 内部按"确定性内核 / LLM / 记忆模块"三层组织，共享一个 SQLite。

### 6.1 DO 的骨架

`src/steward.ts` 中 `export class Steward extends Agent<Env>`（Cloudflare Agents SDK）：

- 构造函数把 `PiHarness` 挂进 `this.lifecycle.use(this.piHarness)`——LLM 会话与 DO 生命周期绑定；
- `onStart()` 做迁移、密钥建立、以及**全部告警/队列的自愈重挂**——DO 随时可能被驱逐重启，所以一切未完成的工作都必须能从存储中的行恢复，绝不依赖内存里的 Promise 或定时器。

### 6.2 事件处理管线（本系统的心脏）

```
事件批次（协议层）
  1. 去重、落 sh_inbox、推进 watermark、回 events_ack          ← 协议层，已验证
     ▼
reducer（确定性，单个 transactionSync）
  2. 更新 worker / thread / question / timeline / report 行
  3. 重算 Thread 派生态、unread
  4. 写 notification_intent 和 wake_request（持久队列）
     ▼
调度器（alarm，3 秒合并窗口）
  ├─▶ 通知意图 → 出站队列（确定性模板渲染）
  └─▶ wake_request → harness.submit(operationId 幂等)
```

第 4 步"先写持久队列、由告警稍后执行"是崩溃安全的关键：任何一步崩溃，重启后队列行还在，执行幂等。

**Thread 派生态**是纯函数，每件事后重算，**LLM 和用户都不能直接设置**：

```
if any worker ∈ {starting, running, recovering}   → running
elif 存在 status=open 的 sh_question               → waiting_you
else                                               → idle
```

刻意**没有"完成"状态**——done 是 worker 汇报的事件，不是 Thread 的状态；idle 的 Thread 仍可路由续接。`broken`/`lost` 的 worker 不算 running；`broken` 会生成一个"怎么处理"的问题，从而把 Thread 翻到 waiting_you。

**事件规则表**（节选，设计文档 §5.3 有全表）：

| 事件 | reducer 动作 | 通知 | 唤醒管家？ |
|---|---|---|---|
| `progress` | 更新 lastEventAt | 无 | **否**（省钱的关键） |
| `report` done | 记 sh_report + timeline | done 模板（确定性） | 是（记账：摘要、笔记） |
| `report` blocked / needs_decision | 记报告、建 sh_question | 先扣住——进入 **90 秒窗口** | 是（高优先级） |
| `settled` error:auth | 建问题 | 立即推送 | 是 |
| `settled` error:transient | timeline | 无（connector 自动恢复） | 否 |
| 机器掉线 | 标记 in-flight worker `unreachable` | 2 分钟去抖后 | 否 |

**90 秒窗口**（设计上最精彩的兜底之一）：`needs_decision`/`blocked` 报告**先给管家**，让它在第一自治层级内尝试自己回答事实性问题（`answer_worker`，需证据）。若 90 秒内管家调用了 `ask_user`/`answer_worker`/`notify_user`，视为已处理；**窗口超时（LLM 挂了/预算尽了/模型错了），内核回退为确定性推送**，把 worker 的问题原文转给用户。**用户的待决问题永远不会因为 LLM 不可用而丢失**。实现上是 sh_question 行上的持久 deadline（`fallbackDueAt`），由告警驱动的 sweep 扫描。

### 6.3 唤醒文本：LLM 的输入如何构造

多事件 3 秒内合并为一次唤醒。文本由**内核生成**（不是 LLM），内容来自 sh_report 和 git facts：

```
⟦event⟧ thread=t_8f2 「登录 bug」
- worker w_a1 (pi@mac-studio, 写任务) 报告 done：修复 token 过期后未刷新的问题
  改动：auth/session.ts 等 2 个文件；测试已通过；分支 sig/login-1，未推送
已发送给用户的通知：是（done 汇报，模板）
请做记账：更新摘要；如有值得记住的约定，走 notes_propose。无需再通知用户。
```

系统提示词里有一条规则：以 `⟦` 开头的输入**不是用户说的话**，是系统事件；事件触发的运行中**不要输出面向用户的文本**。用户消息里的 `⟦`/`⟧` 会被转义（防注入）。四类输入用标记区分：

```
用户消息:  原文                  operationId = user:<msgId>
系统事件:  ⟦event⟧ …            operationId = evt:<batchId>
例行触发:  ⟦routine R⟧ 指令      operationId = routine:<id>:<fireTime>
跟进到期:  ⟦followup F⟧ 原因     operationId = followup:<id>
```

### 6.4 局面简报的注入（beforeRequest 钩子）

管家每轮需要最新状态（各 Thread 状态、机器在线情况、未答问题），但**不能写进会话历史**（会膨胀）。解法是 pi-durable 的 `beforeRequest` 钩子（`llm/extension.ts` 的 `briefHook`）：只替换**当次外发请求**的消息列表，pi 持久化的是会话的*视图*而非钩子的副本——注入的 `sig-situation` 区段永不落库。已由测试验证（`llm-reply.test.ts`）：外发请求每轮带最新简报，存储的任何条目都不含它，状态变化后两轮看到不同简报。

实现细节值得学：钩子改写的是**首条系统消息的 sections 记录**（按名添加 `sig-situation`），而不是在会话中间插系统消息——因为所用模型目录未声明支持会话中系统消息。简报由 `llm/brief.ts` 渲染，1200 字符预算，open question 优先、超限丢弃但绝不静默。

### 6.5 出站队列与通知

一切发往用户的消息都过 `sh_outbound`，三种来源：

1. **内核模板**：done 报告、90 秒回退推送、停滞提醒、机器状态、笔记维护报告——内容来自数据，确定性生成，**无 LLM 依赖**；
2. **`notify_user` / `ask_user`**：管家的显式调用；
3. **用户消息的回复**：用户触发的运行，最终文本自动发送。

事件/例行/跟进触发的运行中，管家的普通文本**被丢弃**（留在会话里但不发送）——这是"默认安静"的结构性保证。

投递由告警驱动（`deliverOutbound`）：push 行单独发；`quiet` 行按 channel+接收者在 60 秒窗口内**合并为一条消息**（共享一个 id，引用回复任一条即整组已读）。`claimForDelivery` 的条件 UPDATE 是双结算守卫；30 秒未完成的投递声明会被回收。

报告格式三段式（参数结构本身强制）：

```
conclusion  ≤80 字符，一句话：成没成
did[]       ≤4 项，每项 ≤100 字符
needsYou?   ≤120 字符
```

**PR 同意门**：写任务的 done 报告，若 git facts 显示 `ahead>0 && !pushed`，卡片多两个按钮 [同意]/[先不要]。**没有那一拍，系统里没有任何东西能 push**。[同意] 发 `pr_worker` 命令；PR URL（或分类后的失败）异步以确定性卡片回到会话。按钮解析靠卡片的 providerMsgId → 出站行 id，**绝不在按钮数据里塞 id**。

### 6.6 记忆模块：账本与笔记

**账本（ledger）**：`sh_` 前缀的一组表（machine / repo / thread / worker / report / timeline / question / outbound / routine / …）。`sh_thread` 有 FTS5 全文索引（trigram 分词器——因为默认 unicode61 会把中文整句折叠成单 token，CJK 子串检索就废了），由触发器保持同步。检索靠"个人规模下候选列表就是几十行文本，LLM 在上下文里直接挑"——**不需要向量检索**；Thread 数量涨了再在 `findCandidates` 内部加召回，接口不变。

**笔记（notes）三层**：

| 层 | 内容 | 容量 | 装载方式 |
|---|---|---|---|
| resident | 用户偏好、全局约定 | **2400 字符硬上限** | 每轮渲染进系统提示词的一个区段 |
| project | 仓库约定、机器注意事项 | 每仓库 1500 字符 | 涉及该仓库的 Thread 被取出时随工具结果注入 |
| archive | 降级的旧条目 | 无限、永不删除 | 仅 `notes.search` 按需检索 |

**信任层级（防记忆投毒）**：

| source | 信任 | 可进 resident？ |
|---|---|---|
| `user_said`（用户亲口，evidence=消息 id） | 高 | 是 |
| `connector`（环境事实，如仓库路径） | 高 | 否，仅 project 层 |
| `worker_reported`（worker 汇报的 decisions 等） | 低 | **否**，用户确认后才可晋升 |
| `inferred`（管家推断） | 低 | **否** |

**两阶段写入**：`notes.propose(draft)` 只做规范化 + FTS 找相近条目并返回候选（`duplicate/similar/needsEviction`），**语义判断留给管家**；管家决定后 `commit(draft, {replaces})`——同义则旧条目降级存档（保留历史版本），不同则共存。容量不够时 propose 返回按保留分排序的驱逐候选（置顶条目**永不**可被花掉换空间）：

```
score = recency(lastUsedAt) × (1+log(1+useCount)) × sourceWeight × (confirmed ? 1 : 0.5)
sourceWeight: user_said 1.0 | connector 0.9 | worker_reported 0.4 | inferred 0.3
```

**遗忘的三种触发**：容量压力（写入时驱逐=降级不删除）、冲突覆盖（replaces）、长期不用（每日 02:00 UTC 幂等 cron 的 `maintenance`：project 层 60 天未用→自动降级；resident 层 90 天未用→**只建议、从不自动降级**，发归档或保留的卡片，未答 30 天内不再重问）。

**遗忘必须可见**：每次变更写 `sh_note_log`；会话期间的变更搭用户的下一条回复（"记账"转达）；每日维护自己的变更获得**独立的持久投递**——一条合并的记账消息 + 每个待决建议一张推送卡，稳定的 id（`notechg:<logId>` 等）。三层守卫保证类型不串：行只在**自己的投递类**里标记已报；未决建议绝不搭回复（纯文本会"报告"一张从未存在过的卡）；每次投递最多一批（同批次笔记一起变陈旧，无界冲刷会爆炸）。

一个精妙的细节：resident 区段**每轮都被渲染**，但这**不算"使用"**——否则每条 resident 笔记每轮都"被用"，90 天规则就成了死代码。`lastUsedAt` 只在笔记被装配进上下文（`notes.context`、`get_thread` 的 project 笔记）时更新。

### 6.7 路由：把用户的话接对 Thread

**信号从强到弱**：

1. **显式引用**：用户回复/引用了某条报告或问题（出站行 providerMsgId → threadId；卡片按钮同路径）——**不过 LLM 判断**，置信度最高；
2. **显式提及**：消息含 Thread 标题、短 ID、注册的仓库名/机器名；
3. **语义匹配**：描述与候选 Thread 的 title/goal/summary 匹配；
4. **近期与状态**：活跃的、"等你"状态的优先。

`findCandidates`：先跑信号 1/2，命中直接返回 `confidence: "explicit"` 的唯一 Thread；否则组装候选（全部 running/waiting_you + FTS 召回 top8 + 最近活跃 5 个，去重封顶 12）。管家从中选择 attach / create / ask，之后**确定性策略钩子把关**：

- explicit 信号 → 允许直接 attach；
- 否则管家要给 `confidence ∈ {high, medium, low}` + 理由：`high` 且唯一候选才放行；**其他一律阻断并要求 ask_user**（最多列 3 个候选 + "新开事项"）；
- 纯聊天**永不**建 Thread。

路由质量是产品的核心价值，所以有**量化门槛**并被固化为可执行评测集（106 例，`apps/steward/eval/`，`pnpm --filter @alexlikevibe/steward eval:routing`）：错派 <2%、漏问 <3%、不必要追问 <15%，**作为合并门禁**——提示词/工具/模型变更都必须重跑。

### 6.8 管家的工具与策略门

工具五组（完整表在设计文档 §4.3）：记忆查询（`find_threads`/`get_thread`/`notes_*`…）、派发控制（`start_worker`/`send_to_worker`/`interrupt_worker`…，replay=unsafe）、用户沟通（`notify_user`/`ask_user`/`no_action`）、主动行为（`create_routine` 等）、回答 worker 问题（`answer_worker`，必须带 evidence）。

**每个有副作用的工具都带 `basis`**（凭什么行动）：

| basis | 含义 |
|---|---|
| `user_explicit` | 用户明确要求 |
| `user_reply_to` | 用户回复/点击了具体消息 |
| `memory` | 基于笔记里的偏好（evidence=笔记 id） |
| `routine`/`followup`/`watch` | 用户早前创建的主动任务（provenance=其 id） |
| `inferred` | 管家自己推断的 |

`beforeTool` 钩子（`llm/extension.ts` 的 `guard`）按策略表把关：事件触发的运行里 `start_worker`/`send_to_worker`/`interrupt_worker` 都要求被验证的 `provenanceRef`（`user:<msgId>` 查 sh_inbound、`routine:<id>` 查行**且活性**——暂停/取消的 routine 就是用户撤回授权）；`interrupt_worker` 只允许 `user_explicit`/`user_reply_to`（中止至少和转向一样具破坏性，须跟随明确指令）；`answer_worker` 的 evidence 门在钩子里实查（笔记必须存在、用户消息必须是本部署真收到的）——**basis 标签是模型自述的，钩子只信可验证的引用**。

`unsafe` 工具的幂等键：`cmdId = "tool:" + api.taskId`——pi-durable 的 taskId 跨重放稳定，崩溃后重放同一调用只会收敛到 outbox 里**同一行**命令。

### 6.9 主动行为

```
sh_routine(routineId, createdFromMsg NOT NULL, schedule(cron|once), instruction, …)
sh_followup(followupId, threadId, dueAt, reason, createdBy: user|steward, sourceRef, status)
```

`createdFromMsg` 非空是数据层对"每个主动行为都有出处"的保证。例行触发经 SDK 的 `this.schedule(cron, ...)`（按表达式+负载幂等），fire 时 operationId 含计划秒，重复派发天然去重。**digest 类 routine 根本不经过 LLM**——内核把 running/waiting/unread 渲染成一张卡，无事可说就沉默；只有 instruction 类才排队唤醒。管家只能**建议**建 routine（带按钮的卡），确认点击后才确定创建。

跟进（followup）是管家给自己上的闹钟（"两小时后再看看这个任务"），管家创建时 `sourceRef` 必须指向触发它的用户消息或 routine。

**停滞检测**：每个 running worker 在 `lastEventAt + 20 分钟` 有一个告警；progress 在 connector 侧已限流，20 分钟全静默意味着卡死或进程死亡，值得提醒一次。一次停滞只通知一次。

### 6.10 会话续接：decideContinuation

续接还是新会话的判定是**派发器里的确定性规则**（`handoff.ts`）：

```
同 agent + 同机器（会话健康、同仓库、同模式、上下文占用 < 80%）
  → 续接：把任务送进现有会话（connector 的闲置冷启动即续接机制）
否则（agent/机器/仓库/模式切换、上下文 ≥ 80%、明确要求新视角、会话损坏）
  → 新会话：带移交简报前缀，记录 parentWorker（接力关系）
```

移交简报由 `handoff.build` 确定性组装：goal ← thread.goal；现状 ← summary；关键决策 ← 全部报告的 decisions 去重（首个报告者署名）；遗留 ← 最新报告的 leftovers；指针 ← 分支/提交(≤20)/变更文件(≤100) + 未提交警告；当前任务 ← 管家手写。**简报只带指针不带内容**；worker 汇报的文本渲染为单行 bullet，**不可能伪造简报小节**。摘要防漂移：保留最近 5 版，每累计 10 次更新强制**从时间线和报告重写**而非编辑旧文。

### 6.11 每日预算

`DAILY_BUDGET_USD`（默认 $1，0 = 仅用户消息）。日计数器 `sh_usage_day` 从 pi.usage 的**累计总量差分**而来（单一高水位游标 `sh_usage_cursor`；没见过的游标先基线化而不是计费——升级的历史绝不记到"今天"）。预算门在 wake 排放口（所有事件/例行/跟进输入的单一咽喉）：超支时这些唤醒被跳过（可审计），**done 报告与回退推送继续、用户消息照常处理**。

---

## 7. 本地连接器 Connector（apps/connector）

> 设计文档：`docs/design/connector-pi.md`。npm 包 `@alexlikevibe/sig`，`sig` 命令；Node ≥ 22.18（用 `node:sqlite`）；macOS launchd / Linux systemd --user 服务（标签 `dev.sig.connector`，凭证绝不写进 unit 文件）。

### 7.1 分层

```
ConnectorClient (WebSocket 传输)
   → CommandLog (cmdId 去重)          → EventLog (先写盘后上网, per-worker seq)
   → WorkerManager (生命周期/并发/恢复/对账)   ← ~2300 行的核心
        → AgentAdapter 抽象 (agent.ts)
             ├─ PiAdapter     (pi --mode rpc 子进程 + 事件规范化 + 裁决)
             │    └─ PiProcess (精简 RPC 客户端：LF 帧、请求关联、退出检测)
             └─ ClaudeAdapter (headless claude -p stream-json + MCP report 工具)
```

AgentAdapter 是**可插拔边界**——pi 和 Claude Code 是 MVP 的两个实现，Codex 预留。

### 7.2 worker 会话生命周期

- `start_worker` → 校验 → 排队（串行槽，默认并发上限 `clamp(floor(0.5×总内存/250MB), 1, 8)`）→ 取锁 → 建 worktree → 适配器 `start()` → 存 worker 行；
- **一 worker 一进程**；run 结束后进程**闲置保温 10 分钟**再关闭（会话以 JSONL 留在磁盘；冷启动 `--session-id` 只要 ~350ms）；
- 会话锁 `~/.sig/locks/<workerId>.lock`（pid+startTime）：陈锁（死 pid）自动清，活锁回 `lock_held`；孤儿清理每 5 秒快照进程树，pid 活着**且** startTime 匹配才杀；
- 会话文件放在 pi 的**默认**会话目录（不是 `~/.sig`）——用户可以用 pi 自己的 `--resume` 随时接管；
- Claude Code：每次 run 一个进程，run 结束即退；下一 prompt 用 `--resume <uuid>` 复活（sessionId 由 workerId 确定性生成）；
- `send` 的投递矩阵：idle(热/冷)=prompt；running+`auto|now`=steer（当前工具后生效，回执带 `effect:"after_current_tools"`）；running+`after`=follow_up；starting/lost/recovering=排队。控制类 RPC 15 秒超时（卡死的进程要响亮地失败）。

### 7.3 结果裁决（adjudication）——为什么这段代码最难写对

只在 `agent_settled`（绝不在 `agent_end`）上裁决。运行窗口 = 命令后的首个 `agent_start` 到下一个 `agent_settled`。**严格顺序**：

```
aborted → error(分类) → report(窗口内被调用过，取最后一次) → unreported
```

**失败必须排在报告存在性之前检查**——一个报了 done 的 run 实际上崩了，是 error 而不是 done。error 分类：`auth`（401/403，绝不自动重试）/ `transient`（429/5xx/网络，自动恢复一次）/ `context`（上下文满，建议新会话交接）/ `unknown`。`unreported` 时强制补报已跑过（在 `agent_before_settle` 注入一条提醒 custom_message，每窗口最多一条），仍未报则把最后一条助手文本交给管家分类。

**强制补报的实测效果**：报告率 5/6 → 6/6。

### 7.4 命令的至多一次执行

pi 的 `prompt` 没有 requestId，所以 connector 的 `command` 表（received→sending→sent→done/failed/ambiguous）按 commandId 去重。核心是**写前期望（write-ahead）**：

```
expectMarker(): 在把 prompt 写入 pi 之前，预置"commandId marker 必须出现在会话里"的期望
（prompt 包一层 /sig wrapper；steer 加 [sig:command <id>] 前缀——裁决看 marker，绝不看文本相等）
崩溃后 reconcileCrashed(): 读会话尾部证据 → delivered / not_delivered / ambiguous
绝不管道式重发；无会话足迹的操作（interrupt 的 abort 等）诚实保持 ambiguous，交给管家 ask_user
```

`hello.pendingAcks` 把未终态命令随握手上报，DO 侧从快照结算，兜住"connector 在首个 hello 前就已裁决"的窗口。

### 7.5 watchdog 与恢复

**停滞检测的教训**（spike 用两次真实 worker 卡死换来的）：`stdout 静默 && 进程树 CPU 增量为零` 才是卡死——**quiet-but-hot 是编译，不是停滞**。两次 strike：第一次同 worktree 同会话自动重生（带"从断点继续"说明，**不消耗崩溃预算**）；第二次判 `error:stall`。

重启恢复流程（`reconcileStartup`，发首个 hello 之前）：清孤儿 → 删陈锁 → 逐 worker 读会话尾部（尾部完整→补发 report/settled；空会话→broken `startup_interrupted`；其余→lost + 自动恢复计划）。自动恢复预算：**每 worker 每小时 ≤2 次**，固定恢复提示词（先查文件和 git 状态——被打断的工具调用可能只执行了一半）。

**外部变更检测**：每次重生前比较会话尾部与 lastKnownEntryId，不匹配 → `external_activity` 事件（条数、时间戳、脱敏摘要，无文件内容）——你手动用 pi `--resume` 干预过，管家会知道。

### 7.6 git facts：事实来自 git，不来自模型

`git-facts.ts` 由 connector **自己跑 git** 收集 branch/commits/变更统计/推送状态，随 settled 事件附上。模型的自我报告永不可信，**分支和提交状态只能来自 git**。PR 同意门（云端 [同意] 拍）→ `pr_worker` 命令 → connector 执行 `gh pr create`。

### 7.7 本地安全

- 唯一长期密钥是设备令牌，`~/.sig/connector.sqlite` 整库 `chmod 0600`；
- 子进程环境隔离：`childEnv()` 剥掉**全部** `SIG_*` 变量——设备令牌从不进 env、不下传给 git/pi/Claude；
- 日志脱敏：`redactText()` 擦洗 OpenAI/GitHub/Slack/AWS key 形态 + Bearer 头 + 已知密钥值（token 本身也在 `Logger({secrets:[token]})` 里）；
- **本地专属开关不可远程设置**：repo 的 isolation/concurrency/approve 只能本机 CLI `repo-config` 设置，远端命令携带这些参数直接拒绝（`rejectLocalOnlyArgs`）；
- 仓库注册只能由**认证过的 owner 网页动作**发起（"添加目录"→ `register_repo`），模型没有注册工具——这是命令信任的根基。

### 7.8 事件流与进度压缩

事件先落盘再上网；per-worker seq 跨重启单调（**重启从 1 重新计数会静默丢掉所有事件**——spike 的血的教训）；`events_ack`/`welcome.acks` 累计确认后截断本地日志；每 worker 上限 5000 行，逐出时优先丢 `progress`。progress 限流：工具类型变了立即发，否则同类 ≤1 条/15 秒且绝不 >1 条/5 秒；`target` 截断 80 字符。批量发送（250ms/50 条/64KB）不是为了省钱（WebSocket 按 20:1 计费请求），是为了**少唤醒 DO**。

### 7.9 历史查看的两条路径

- 摘要视图：进程活着走 live `get_entries{since}`，否则直接读会话 JSONL 沿分支回溯（`session-history.ts` 规范化为 HistoryPage，游标分页）；
- **全保真视图**（ADR-0003）：原始 JSONL 逐条分片（24KB/条、256KiB/chunk、字节偏移+记录哈希游标）——未知的条目原样渲染，无损。

---

## 8. Web 工作区与鉴权

> ADR-0004 / 0005 / 0010。无前端构建链：静态 ES 模块文件，严格 CSP，DOM 从文本节点构建——**智能体产出的任何内容都不会被当作 HTML 解析**（XSS 的结构性防御）。

- **同一个会话**：workspace 与 `GET /api/messages` 是同一条本地会话的两个视图，不是第二个通道；"待处理"是卡片的视图，不是收件箱；
- 实时性：每次账本写入都通知已连接的工作区重新拉取（nudge）；正在写的那句话经 pi 的事件流跟过去（`workspace-stream.ts`，唯一触碰该实验 API 的地方）；
- 变更幂等且防 CSRF：会话 cookie + CSRF token + 同源 + JSON；每个动作带客户端请求 id（`sh_web_request`），同 id 同负载 = 同效果，同 id 不同负载 = 409；
- 密码登录（ADR-0010）：`LOGIN_PASSWORD` ≥15 字符 + 泄露筛查（有界哈希前缀查询）；Worker 层限速（边缘 10 req/60s/IP+路由；密码失败 5 次/30 秒翻倍至 15 分钟封顶）；会话 cookie 是 `ws1.<sid>.<mac>` 形态的 HMAC 签名；
- Passkey：WebAuthn，challenge 为 HMAC 一次性 token，密码学验证全在 `webauthn.ts` 对 `@simplewebauthn/server` 的薄适配里；
- 信任隔离：设备凭证**绝不**能授权 owner 请求，反之亦然（`/pair` 和机器 socket 与 owner 鉴权完全分开）。

---

## 9. 可靠性与一致性：幂等键总表

我们的表与 pi-durable 的表之间**没有跨库事务**，一致性全靠幂等键 + 持久队列（设计文档 §11，值得整表背下来）：

| 场景 | 幂等键 | 崩溃后行为 |
|---|---|---|
| 用户消息重试 | `sh_inbound.msgId` / `operationId=user:<msgId>` | 重复事件丢弃 |
| connector 事件重传 | `(workerId, seq)` / `operationId=evt:<batch>` | 3 次重传仍只产生 1 次管家输入 |
| 管家工具重放 | `cmdId = tool:<taskId>` | unsafe 工具不再跑，重放收敛到同一命令 |
| reducer 与唤醒之间崩溃 | `wake_request` 已持久 + operationId 幂等 | 重启后从队列续 |
| 出站重试 | `sh_outbound.id` | 每条只发一次；成功记 providerMsgId |
| 工作区消息/按钮重试 | `sh_web_request.id` | 同负载=同效果；不同负载 409 |
| 重复例行触发 | `routine:<id>:<fireTime>` | 去重 |
| connector 发送期崩溃 | commandId marker（会话尾部证据） | delivered/not_delivered/ambiguous，绝不重发 |

注意 `PiHarness.submit` 在提交成功后才返回：若"队列行已写、submit 未调"之间崩溃，行仍在 pending，重启后重新提交，operationId 保证不重复。

---

## 10. 成本与降级设计

| 杠杆 | 做法 |
|---|---|
| 少叫 LLM | 只为用户消息、需判断的事件、例行、跟进唤醒；`progress` 永不唤醒；3 秒合并窗口；external_activity 10 分钟窗口 |
| 少花 token | 简报 1200 字符预算；resident 2400 / project 1500 / 摘要 600 字符硬上限 |
| 每日预算门 | wake 排放口单一咽喉跳过；done 报告/回退推送/用户消息不受影响 |
| 没有 LLM 也能工作 | 内核模板保证 done 报告、needs_decision 回退、停滞提醒、机器状态照发 |
| DO 休眠 | 协议层心跳不唤醒 DO；空闲 ~10 秒休眠；唤醒后首消息只多 ~35-50ms |

---

## 11. 工程实践：测试、评测与文档体系

- **测试**（vitest + `@cloudflare/vitest-plugin`，steward 侧 60+ 文件）：按行为组织——崩溃窗口自愈（`crash-window.test.ts`）、合并投递（`outbox.test.ts`）、停滞与收割（`stall-reap.test.ts`）、worker 问题与 90 秒回退（`worker-questions.test.ts` 40KB）、笔记全生命周期（`notes.test.ts` 79KB，最大）、Web 鉴权、路由（29KB）。LLM 回环用 `faux` 脚本化假模型（`test/helpers.ts` 30KB 脚手架 + steward.ts 尾部大量 `*ForTest` 方法）——**不靠真模型也能全链路回归**；
- **评测即门禁**：106 例路由评测集（从 spike 原样继承），跑在**真实扩展**上（每例全新内存世界、node:sqlite、置信度门全开），阈值即退出码——模型/提示词/召回规则变更必须重跑（ADR-0001 决策 14）；
- **ADR 体系**（`docs/adr/`，13 篇）：每个不可逆决策一篇——0003（砍掉 Feishu 换 SERVER_KEY）、0004（Web 工作台）、0009（一次性弃用 Shepherd 兼容）、0010（浏览器密码认证）、0011（直发 worker 指令）……包括**被否决的 0006 也保留**（记录为什么否决）；
- **spike 先行**：`docs/spike-conclusions.md` 把原型阶段用真实事故换来的结论（半死 TCP、事件 seq 持久化、pi/Claude 的坑、Cloudflare 平台怪癖）固化成规则，"真实实现可以开始"的依据是每个关键假设都被线上验证过——包括扛过一次 4 小时的 Cloudflare 平台事故零数据丢失；
- **领域文档**：`CONTEXT.md`（术语表：Steward/Owner/Thread/Needs you…，每个词条带 _Avoid_ 反例）保证全仓库用一个词汇说话。

---

## 12. 推荐学习路径

按依赖顺序，每步先读文档再对照代码：

1. **产品与术语**：`README.md` → `CONTEXT.md` → `docs/spec.md`（产品立场：管家不写代码、能力在机器上、宁可多问）
2. **协议**：`docs/design/connector-do-protocol.md` → `packages/protocol/src/`（信封 → commands → events → token，都很短）
3. **云端内核**：`docs/design/steward.md` §1-§5 → `apps/steward/src/steward.ts`（握手/outbox/deliverOutbound）→ `ledger.ts`（applyEvent reducer）
4. **LLM 侧**：steward.md §4 → `apps/steward/src/llm/extension.ts`（工具定义 + guard + briefHook 三件事）
5. **记忆**：steward.md §2 → `notes.ts`（两阶段写入、信任、驱逐）
6. **本地端**：`docs/design/connector-pi.md` → `apps/connector/src/worker-manager.ts` + `adjudication.ts` + `watchdog.ts`
7. **可靠性收尾**：steward.md §11（幂等键总表）→ `docs/spike-conclusions.md`（每条规则背后的故事）
8. **演进史**：`docs/adr/` 通读——看一个系统如何通过"砍掉最大的复杂块"（0003）、"换发布渠道"（0012）等决策演化

**动手验证**：`pnpm -r test` 跑全量测试；`pnpm --filter @alexlikevibe/steward eval:routing` 跑路由评测；`wrangler dev`（根目录 `pnpm dev:steward`）本地起整个云端。

---

## 附：一图总结

```
确定性优先：reducer/模板/派生态/续接决策 —— 全是可测试的纯逻辑，LLM 挂了系统照样活
LLM 只做判断：路由、回答、摘要、记账 —— 且每个动作都要 basis/provenance/evidence 过钩子
记忆分层：账本(事实) + 笔记(知识，三层+信任+两阶段写) —— 遗忘可见、投毒被挡
可靠性：至少一次投递 × 幂等键（cmdId / (workerId,seq) / operationId）+ 持久队列 + 告警自续
安全：出站连接、配对一次性、令牌 HMAC+epoch 吊销、密钥永不进 env/日志/按钮数据
```

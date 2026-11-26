# 设计：steward（Durable Object 内部）

> **状态说明（ADR-0003/0010）：**本设计描述的飞书渠道——扫码上手、webhook 入站、卡片——目前移除。owner 使用密码/passkey 网页工作台；可选的 `/api/*` 面仍由 SERVER_KEY 把守。外发行在本地渲染为文本 + 按钮。本文其余部分（台账、路由、例程、提问）仍描述现系统。


状态：草稿 v0.1。基于：[产品 spec](../spec.md)、[connector–DO 协议](connector-do-protocol.md)、[协议 spike 实测](../research/do-protocol-spike.md)。

本文设计住在 Durable Object 里的那一半：**记忆模块、路由、Thread 管理、事件处理、通知策略、主动行为，以及 steward（LLM）如何使用它们**。connector 侧见 [connector-pi.md](connector-pi.md)；传输协议见 [connector-do-protocol.md](connector-do-protocol.md)。

## 0. 结论先行

1. **对话只是工作缓冲；台账才是记忆。**steward 的 pi-durable 对话会被压缩且越滚越长，所以每件「事」的事实（Threads、workers、报告、笔记）存放在我们自己的 SQLite 表里，由独立的记忆模块管理。每一轮，steward 从台账读取最新状态，而不是翻对话历史。
2. **凡是确定性的都不交给 LLM。**事件到达后派生状态（进行中 / 等你 / 空闲、未读、待决问题）是确定性 reducer；`done` 类报告由核心直接按模板发给用户，**不依赖 LLM 在线或在预算内**。LLM 负责判断：路由、回答 worker 的提问、更新摘要、记笔记。
3. **「默认安静」由结构保证，不靠提示词。**事件触发的运行中，steward 的普通文本输出一律丢弃；只有显式调用 `notify_user` / `ask_user` 才会打扰用户。
4. **「主动行为必有出处」由工具参数强制。**每个能启动工作的工具必须携带 `provenance`（用户消息、例程、追问或巡查的 ID）；没有就拒绝。
5. **记忆模块接口窄、可整体替换。**steward、网页应用和飞书适配器都只通过它读写；分层、容量、检索和遗忘如何实现对外不可见。

## 1. 在 DO 中的位置

```
 飞书 / 网页 / connectors              （其余层：见协议与 connector 设计）
        │
 ┌──────▼───────────────────────────────────────────────────────────────────────────────┐
 │ Sig DO（单例 "owner"，一个 Agents SDK Agent）                                           │
 │                                                                                        │
 │  渠道适配器               协议网关                      网页读模型                       │
 │  （入站去重，外发）       （connector/浏览器, outbox）   （时间线、记忆页）                │
 │       │                       │                             ▲                          │
 │       ▼                       ▼                             │                          │
 │  ┌──────────────────────────────────────────────────────────────────────────────────┐  │
 │  │ 核心（确定性）                                                                     │  │
 │  │  事件 reducer ─ 通知策略 ─ 外发队列 ─ alarm 调度器                                  │  │
 │  └───────┬───────────────────────────────────────────┬──────────────────────────────┘  │
 │          │ 窄接口                                      │ 唤醒 / 工具                     │
 │  ┌───────▼──────────────────────────────┐       ┌────▼───────────────────────────────┐ │
 │  │ 记忆模块                              │◀──────│ Steward（PiHarness 对话）           │ │
 │  │   台账                                │ 工具  │  工具、系统提示、策略钩子           │ │
 │  │   笔记                                │       └────────────────────────────────────┘ │
 │  │   检索 / 遗忘 / 摘要                  │                                              │
 │  └──────────────────────────────────────┘                                              │
 │          共享一个 SQLite（Sig 的表 + pi-durable 自己的表）                                │
 └────────────────────────────────────────────────────────────────────────────────────────┘
```

- **核心**是无 LLM 的确定性代码，可单元测试。
- **steward** 是一个 `PiHarness` 的根会话，持有一组工具；它从不直接写 SQL——只通过工具调用触达记忆模块和协议网关。
- 两者共享一个 SQLite 数据库。核心用 `ctx.storage.transactionSync` 做原子更新；这些更新与 pi-durable 的提交之间**没有跨库事务**——一致性靠幂等键（§11）。

## 2. 记忆模块

### 2.1 职责与边界

记忆模块 = 台账（事实）+ 笔记（知识）+ 检索 + 生命周期（遗忘、摘要）。它回答三类问题：

- **这句话属于哪件事？**（路由）
- **现在各处是什么局面？**（态势简报）
- **我该知道些什么上下文？**（偏好、项目约定）

它只暴露下面的接口，**调用方不得绕过它读写表**：

```ts
interface Memory {
  // ---- 台账 ----
  threads: {
    create(input: NewThread): Thread;
    get(id: ThreadId): ThreadView;                        // 含摘要、workers、待决问题、相关项目笔记
    list(filter: { state?: ThreadState[]; repoId?: RepoId; limit: number }): ThreadSummary[];
    findCandidates(q: RouteQuery): RouteCandidates;        // §3
    update(id: ThreadId, patch: { title?: string; goal?: string; summary?: string }): void;
    archive(id: ThreadId): void;
  };
  workers: { register(w: NewWorker): Worker; get(id: WorkerId): Worker; listByThread(id: ThreadId): Worker[] };
  machines: { upsertFromHello(h: Hello): void; setOnline(deviceId: DeviceId, online: boolean): void; list(): MachineView[] };
  events: { apply(batch: WorkerEvent[]): ReduceResult };   // §5：写入台账 + reducer，一个事务
  handoff: { build(threadId: ThreadId, fromWorker?: WorkerId): HandoffBrief };   // §2.6

  // ---- 笔记 ----
  notes: {
    context(scope: { repoIds: RepoId[] }): NotesContext;   // 常驻层 + 相关项目层，带字符预算
    propose(n: NoteDraft): ProposeResult;                  // 返回相似/冲突候选；不直接写入
    commit(n: NoteDraft, opts: { replaces?: NoteId[] }): { note: Note; changes: ChangeReport[] };
    pin(id: NoteId, pinned: boolean): void;
    remove(id: NoteId): void;
    search(q: string, opts?: { scope?: NoteScope[] }): Note[];
  };

  // ---- 生命周期 ----
  maintenance(now: number): ChangeReport[];                // 衰减、降级、容量检查；由 alarm 调用

  // ---- 视图 ----
  views: { situation(): SituationBrief; timeline(id: ThreadId, since?: Cursor): TimelinePage; memoryPage(): MemoryPage };
}
```

`ChangeReport` 是记忆模块**主动汇报**的变更（记住了、淘汰了、降级了、被取代了、被用户置顶了）。steward 必须转达用户（§9）——「遗忘对用户可见」就落在这里。

> **可靠性，按实现（issue #14）。**`sh_machine.reliability` 是只记录的 JSON 计数
> （`observedSince / since / onlineMs / offlineMs / transitions`），与每次真实的连接状态
> 变更写在同一事务里；尚无任何逻辑基于它做选择。

### 2.2 台账的数据模型

表名全部带 `sh_` 前缀。下面只列语义，不列每一列。

| 表 | 关键字段 | 说明 |
|---|---|---|
| `sh_machine` | `deviceId, name, online, lastSeen, capabilities, reliability` | 机器。`reliability` 记录在线习惯；MVP 只记录 |
| `sh_repo` | `repoId, deviceId, path, name, defaultBranch, remote` | connector 汇报的仓库 |
| `sh_thread` | `threadId, title, goal, summary, summaryAt, state, unread, lastActivityAt, archived, createdFromMsg` | `state` 是**派生**值（§5），LLM 和用户都不直接设置 |
| `sh_thread_repo` | `threadId, repoId` | 一件事涉及哪些仓库；强路由线索 |
| `sh_worker` | `workerId, threadId, deviceId, repoId, agent, mode, state, sessionId, branch, parentWorker, lastOutcome, lastEventAt` | 一个 worker 一行。`parentWorker` 记录接力关系 |
| `sh_report` | `workerId, seq, status, summary, changes, decisions, leftovers, tests, question, next, git` | worker 的结构化收尾报告（协议里的 `report` 事件）；交接简报的原料 |
| `sh_timeline` | `id, threadId, ts, kind, text, refs` | L2 查看的摘要级时间线：用户指令、派发、报告、提问、系统备注。不含原始过程 |
| `sh_question` | `qid, threadId, workerId, text, options, status, askedAt, answeredAt` | 待决问题；「等你」状态的依据 |
| `sh_event` / `sh_worker_ack` | 协议层事件收件箱与水位 | 见协议文档；我们加了 `processedUpTo` |
| `sh_inbound` | `channel, msgId, receivedAt` | 入站消息去重 |
| `sh_outbound` | `id, channel, kind, threadId, payload, urgency, status, attempts, providerMsgId` | 外发消息队列；兼作「回复这条消息 → 哪个 Thread」的映射 |
| `sh_routine` / `sh_watch` / `sh_followup` | 见 §8 | 主动行为 |
| `sh_command` | 协议层 `outbox` | 加了 `provenance` 列用于审计 |

Threads 的全文索引：`sh_thread_fts`（FTS5，覆盖 `title + goal + summary + 最新 report.summary`），靠触发器保持同步。DO 的 SQLite 支持 FTS5（官方文档；#7 已验证——含 trigram 分词器，见 §13）。

### 2.3 笔记：数据模型与分层

```
sh_note(noteId, layer, scope_repoId?, kind, text, bytes,
        source, evidence, confirmed, pinned,
        createdAt, lastUsedAt, useCount, status, supersededBy)
sh_note_fts(text)                     -- FTS5
sh_note_log(id, ts, op, noteId, text, reason, delivery, decision, reportedAt)
                                       -- 全部变更（text = 供转达的快照）；
                                       -- reportedAt 标记「已随回复转达」（issue #18）；
                                       -- delivery = 'reply' | 'maintenance' 与 decision 落定
                                       --   90 天询问卡（issue #19）
sh_note_pressure(layer, scope_repoId, text, chars, kind, evidence)
                                       -- 被拒绝的写入留下的、每个位置最新的用户腾地请求
                                       --   （issue #19）；PRIMARY KEY (layer, scope_repoId)
                                       --   —— 由每日巡检处理
```

| 层 | `layer` | 内容 | 容量 | 加载方式 |
|---|---|---|---|---|
| 常驻层 | `resident` | 用户偏好、全局约定 | 硬上限 **2400 字** | 每轮对话渲染进系统提示的一个小节 |
| 项目层 | `project` | 某仓库的约定、机器特有注意事项 | 每仓库 **1500 字** | 取用涉及该仓库的 Thread 时随工具结果注入 |
| 归档层 | `archive` | 降级的旧条目、被淘汰的历史版本 | 无限，永不删除 | 仅按需经 `notes.search` 取用 |

`kind`：`preference`（偏好）、`convention`（项目约定）、`environment`（环境事实）、`fact`（其他影响调度的事实）。纯闲聊永远不成为笔记（spec §10.1）。

`source` 与信任级（spec §10.3，防记忆投毒）：

| `source` | 含义 | 信任 | 允许进常驻层？ |
|---|---|---|---|
| `user_said` | 用户亲口所说；`evidence` 是消息 ID | 高 | 是 |
| `connector` | connector 汇报的环境事实（仓库路径、已装 agent） | 高 | 否——只进项目层；实时汇报是事实源，不依赖笔记 |
| `worker_reported` | 来自 worker 的 `report.decisions` 等 | 低 | **否**——用户确认后才可晋升 |
| `inferred` | steward 推断 | 低 | **否**——用户确认后才可晋升 |

`confirmed=false` 的低信任条目只住在项目层（标「待确认」），永不进入常驻层；只有用户说「对」——或 steward 求证得到肯定答复——才置 `confirmed=true` 并允许晋升。

### 2.4 记笔记、冲突与取代：两段式写入

模块是确定性的，**语义判断留给 steward**，所以写入分两步：

1. `notes.propose(draft)`：模块归一化并去重（完全相同的只抬 `useCount`），用 FTS 找最接近的几条现有条目，返回 `ProposeResult { duplicate?: NoteId, similar: Note[], needsEviction?: Note[] }`。
2. steward 审阅候选，决定 `commit(draft, { replaces })`：同义的条目取代旧的（旧条目移入归档，保留历史版本）；不同的共存。

容量处理：若一次写入会把常驻层推过 2400 字，`propose` 返回 `needsEviction`（按 §2.5 评分升序，**置顶条目除外**）；steward 挑选淘汰对象并放进 `commit.replaces`。模块强制上限，超限一律拒绝。**置顶条目永远不能被当作腾地的空间**：`replaces` 目标是置顶条目会被直接拒绝——解除置顶只有 owner 亲手操作这一条路（spec §10.2 的豁免覆盖一切形式的淘汰，不管怎么包装）。

steward 不处理时（issue #19）：**user_said** 的拒绝把请求记进 `sh_note_pressure`——每个**独立请求**一行（最新覆盖绝不能在没有汇报的情况下抹掉一个更早的承诺），携带草稿的 `kind`/`evidence` 及其 `replaces` 意图；低信任来源永远不值得占地，保持普通拒绝。拒绝消息会说明这一点。下一次每日 `maintenance` 确定性地兑现每个挂起的请求：先取代它点名的 `replaces` 目标（一个挂起的更正不得绕开它的前驱按评分淘汰；期间被置顶的目标跳过——置顶获胜），再按同一评分淘汰最低分的未置顶条目，然后写入所请求的内容，并通过每日投递同时汇报两半（「为腾空间我忘了 xx；记住了 yy」）。若连这样都腾不出足够空间，该请求作为未满足（`room_refused`）上报，而不是默默烂掉。一个挂起的行只在同主张的写入落定时清除（一次**无关的**成功写入永不清除它——写入消耗空间，不生产空间）。

### 2.5 遗忘

三种触发（spec §10.2）：

1. **容量压力**：写入时淘汰（上文）。淘汰 = 降级到 `archive`，不是删除。
2. **冲突取代**：`replaces`。旧条目的 `supersededBy` 指向新条目。
3. **长期不用**：`maintenance` 经 02:00 UTC 的 cron 每天跑一次（按表达式幂等——重启去重到同一行而不是推迟），规则：
   - 项目层条目 `lastUsedAt` 超 60 天且未置顶 → 降级归档。
   - 常驻层条目超 90 天未用且未置顶 → **向 owner 提议，绝不自动降级**（常驻层条目影响面大）：每日巡检发送归档或保留卡片（「已经 90 天没有被用过…要归档吗？」）；归档让笔记下沉（仍可搜索），保留刷新 `lastUsedAt`——是续期不是置顶；置顶豁免仍是 owner 的显式决定。未应答的询问至多每 30 天重发一次。

保留评分（用于挑选淘汰对象；分越低越先被淘汰）：

```
score = recency(lastUsedAt) × (1 + log(1 + useCount)) × sourceWeight × (confirmed ? 1 : 0.5)
sourceWeight: user_said 1.0 | connector 0.9 | worker_reported 0.4 | inferred 0.3
置顶条目不参与
```

条目被组装进 steward 上下文时更新 `lastUsedAt`（`notes.context`，以及 `get_thread` 经 `forRepos` 取项目笔记）；这近似「被使用」，对 MVP 足够。常驻小节每轮都渲染，**刻意不计为使用**（PR #44 评审发现 2）——否则每个常驻条目每轮都「被用」，90 天规则就成了死代码。

每次变更写入 `sh_note_log`，`ChangeReport` 由此生成。用户在网页记忆页上的编辑、删除、置顶走同一接口，同样记录。

**变更的投递（issue #19）**——任何东西不会默默下沉或被遗忘（spec §10.3）：对话期间的变更搭乘 owner 的下一次回复（「记账」转达）。每日巡检自身的变更（降级、淘汰、从挂起压力中救回的笔记、未满足的压力、90 天建议）在巡检后获得**自己的持久投递**：一条静默合并的「记账」消息给记账内容，每个开放建议一张推送卡片，都经 `sh_outbound` 并带稳定 id（`notechg:<logId>`、`noteask:<noteId>:<logId>`——卡片的点击经其 `providerMsgId` 解析，§3.1 规则，`decision`/`reportedAt` 落定询问）。三道守卫维持类别秩序：行只在自己的投递类别里标记已汇报（待定 `reply` 行仍搭乘下一次回复）；**未决建议绝不搭乘回复**——纯文本会把它汇报出去而它的卡片从未存在过，30 天静默窗口随后会挡住重问；一次巡检至多投递**一批有界的**（其余留待下次——同批次的笔记一起变旧，无界清空会造成爆发）。建议在巡检中**最后**记录并在投递时重新校验，因此被本次巡检（或两次巡检之间）下沉的笔记永不获得卡片——其询问以消失落定。没有待定 owner 时，这些行就安静等第一次回复。

### 2.6 摘要与交接简报

**Thread 摘要**是路由和态势简报的主要原料，必须防失真：

- 处理 `report` / `settled` / `external_activity` 等唤醒时，steward 调用 `threads.update(summary)`。摘要上限 600 字。
- 模块保留最近 5 个摘要版本。每累计 10 次更新，提示 steward **从零重写**而非编辑旧摘要（从时间线和报告重建），以抑制漂移。
- 原始来源保持可追溯：`sh_timeline`、`sh_report`、connector 上的原始会话。

**交接简报**由 `handoff.build` 确定性组装；steward 再补上当前任务：

```
Goal（目标）        ← thread.goal
Current state（现状）← thread.summary
Key decisions（关键决定）← Thread 下全部 sh_report.decisions，去重，附来源 worker
Leftovers（遗留）    ← 最新的 sh_report.leftovers
Pointers（指针）     ← 分支、commit、改动文件（来自 connector 的 git 事实，不是模型自述）
Task at hand（当前任务）← steward 书写
```

简报携带**指针而非内容**（connector-pi.md §5.3 / spec §5.3）。

> **已实现（issue #8）。**摘要版本存在 `sh_thread_summary`（`(threadId, version)` 主键）；
> 版本号兼作累计更新数，空白或无变化的重复保存不移动任何东西。早于该表的 thread 以
> 当时摘要作为版本 1 进入历史，因此计数器对有历史的 thread 永不读零。从零重写的提示
> 在可操作处触发：⟦event⟧ 唤醒文本和 `update_thread` 工具结果都会在下一次更新落在
> 每 10 次边界时标记（第 10、20、… 次更新是重写）；`get_thread` 始终暴露
> `summaryUpdates` / `summaryRewriteDue`。`handoff.build`（ledger.ts）汇集行——目标、
> 摘要、该 thread 全部报告（旧→新）、来源 worker（默认该 thread 最新 worker）、以及
> 该 thread 最新汇报的 git 事实——`handoff.ts` 确定性组装/渲染：决定按归一化措辞去重
> 并署名**第一**报告者，遗留取最新报告所列，指针携带 connector 收集的分支/commit(≤
> 20)/改动文件(≤100) 加未提交警告，每项渲染为单行要点，因此 worker 汇报的文本永远
> 伪造不出一个简报小节。续用-vs-新会话的规则（spec §5.3）在派发器里是确定性的
> （`decideContinuation`）：同机同 agent（会话健康、同仓库、同模式、上下文占用
> < 80%）向既有会话发送任务续用——connector 的 idle-cold 重启就是续用机制；其他一切
> （换 agent/机器/仓库/模式、上下文 ≥ 80%、显式要求全新视角、会话损坏）在 thread
> 最新 worker 分支上开新会话，前缀简报并记录 `parentWorker`。80% 阈值在有真实数据前
> 维持不变（connector-pi.md §15.5）。

## 3. 路由

目标（spec §0 与原则）：宁可多问一次，不可路由错。

### 3.1 信号，从强到弱

1. **显式引用**：用户在飞书里**回复/引用**了某条具体报告或提问（飞书消息带父消息 ID）；经 `sh_outbound.providerMsgId → threadId` 直接解析出 Thread。卡片按钮同理——按钮的回调数据携带 `threadId`。这些信号**绝不经过 LLM 判断**，置信度最高。
2. **显式提及**：消息包含某 Thread 的标题、短 ID，或已登记的仓库名、机器名。
3. **语义匹配**：用户的描述与候选 Thread 的标题、目标或摘要匹配。
4. **近因与状态**：最近活跃的 Thread、「等你」状态的 Thread 排前。

### 3.2 候选集

`threads.findCandidates({ text, hints })`：

1. 先应用 §3.1 的 1、2 类信号；命中则只返回该 Thread，`confidence: "explicit"`。
2. 否则组装候选：全部「进行中」和「等你」的 Thread（通常不多）+ FTS 按 `text` 召回的前 8 个其余 Thread + 最近活跃的 5 个；去重后至多 **12** 个。`hints` 含仓库或机器时先据此过滤。
3. 每个候选返回 `threadId, title, 一行摘要, repos, state, 最近活动时间, 匹配原因`。

个人规模下整张候选列表就几十行文本，steward（LLM）直接在上下文里挑选——**无需向量检索**。以后 Thread 数量增长，在 `findCandidates` 内加向量召回；接口不变。

### 3.3 决策规则

steward 调用 `find_threads` 拿到候选，然后选择 `attach`（并入某 Thread）、`create`（新开）或 `ask`。一个**确定性策略钩子**随后把关（§7.2）：

- 候选中存在 `explicit` 信号 → 允许直接 `attach`。
- 否则 steward 还必须给出 `confidence ∈ {high, medium, low}` 和理由。
  - `high` 且唯一候选 → 允许；报告里带一句「我把它挂到了 xx」。
  - 其他一律 → 钩子拦截执行，要求改为 `ask_user`（列出至多 3 个候选 + 「新开一件事」）。
- **何时创建 Thread**：只有派发 agent 的事才建；纯闲聊永不（spec §13）。

并入已空闲多时的旧 Thread 时，报告必须说明（spec §5.2）：「我把它挂到了之前那件 xx」。

### 3.4 路由评测

路由是产品价值的核心，需要一条可度量的线。构建固定评测集：20–30 个模拟 Thread（含相似标题、同仓库多事件、闲置多天）和 100 句话，每句标注真实目标或「应当反问」。指标：

| 指标 | 目标 |
|---|---|
| 误路由率（自动挂错 Thread） | < 2% |
| 该反问而未反问 | < 3% |
| 不必要的反问率 | < 15% |

模型、提示词或候选组装规则变更时重跑此评测集。

> **已实现（issue #7）。**106 条用例从 `spike-final`（ADR-0001 决策 1）逐字迁移进
> `apps/steward/eval/`，runner 跑真实扩展（每用例全新内存世界，node:sqlite + trigram
> FTS 索引，置信度闸门在线）。`pnpm --filter @alexlikevibe/steward eval:routing` 以退出
> 码强制阈值——ADR-0001 决策 14 规定的路由变更必备合并检查。已记录的运行、密钥处理
> 与 OpenAI 兼容 `--endpoint` 覆盖见 [routing-eval.md](../routing-eval.md)。

## 4. steward（LLM）

### 4.1 形态

- 一个 `PiHarness` 的**根会话**；永不结束，pi-durable 自动压缩上下文。
- 一个 pi-durable 扩展（`sig-steward`）提供系统提示小节、工具和钩子。
- 每轮看到的东西：

| 内容 | 位置 | 原因 |
|---|---|---|
| 角色、规则、自治度、报告格式 | 系统提示（静态小节） | 少变；对提示缓存友好 |
| 常驻层笔记 | 系统提示的一个小节 | 少变；变化时只追加增量 |
| **态势简报**（各 Thread 状态、机器在线状态、待决问题） | 由 `beforeRequest` 钩子注入**单次请求**，不写入对话 | 每轮最新又不让对话膨胀（**已验证**：见本节末尾注记） |
| 涉及仓库的项目层笔记 | `get_thread` 等工具的返回值 | 只在相关时出现 |
| 本轮输入 | 一条用户消息或一个系统事件 | |

`beforeRequest` 钩子可以替换单次请求的消息列表（pi-durable README，Generation hooks）；它是否满足「只追加一块简报、什么都不持久化」需要原型验证。回退方案：把态势简报放进输入文本前缀。

> **已验证（issue #6，2026-10-16）。**pi-durable 1.3.0 的 `beforeRequest` 钩子只替换
> 外发请求的消息：pi 提交的是转录*视图*而非钩子那份拷贝，因此注入的 `sig-situation`
> 小节永不落入任何存储条目。经测试验证（`llm-reply.test.ts`，"the situation brief"）：
> 外发请求每轮携带新简报，没有任何存储的 `pi.system`/`pi.user` 条目含该小节或其正文，
> 状态变化后两轮看到的简报不同。输入前缀回退方案保持未用。实现注记：钩子改写的是
> **开头的系统消息的 `sections` 记录**（按名添加 `sig-situation`）而不是在对话中段
> 追加系统消息——deepseek-flash 的目录条目未声明
> `supportsMidConvoSystemMessages`，因此开头的消息才是安全位置。

### 4.2 两类输入源

PiHarness 的 `submit` 只接受 content，不支持自定义条目类型（`pi-durable@1.1.0` 的 `input` 不允许 `entry`；更新版仓库 README 说可以——待验证）。MVP 用**内容标记**区分：

```
用户消息：  <raw text>                                  operationId = user:<channel message id>
系统事件：  ⟦event⟧ thread=<id> ... (compact text)      operationId = evt:<batch id>
例程触发：  ⟦routine R⟧ <instruction>                   operationId = routine:<id>:<fireTime>
追问到期：  ⟦followup F⟧ <reason>                       operationId = followup:<id>
```

核心在 submit 时就知道输入类型，并记入 `sh_run(operationId, kind, replyTo)` 供外发决策（§6）。系统提示解释标记含义：凡以 `⟦` 开头的都不是用户说的。

### 4.3 工具

五组。每个工具返回紧凑文本加少量结构化字段。「重放」列是 pi-durable 的 `replay` 属性：`safe` 表示崩溃后可以重跑；`unsafe` 表示不可重跑，模型会看到"interrupted"。

**记忆与查询**

| 工具 | 用途 | 重放 |
|---|---|---|
| `situation()` | 返回当前态势简报（兜底；通常已由钩子注入） | safe |
| `find_threads(text, hints?)` | §3 的候选 | safe |
| `get_thread(threadId)` | 摘要、workers、待决问题、项目层笔记、近期时间线 | safe |
| `update_thread(threadId, {title?, goal?, summary?})` | 更新摘要 | safe（幂等覆盖） |
| `notes_propose(draft)` / `notes_commit(draft, replaces?, confirmEvidence?)` / `notes_confirm(id, evidenceRef)` / `notes_pin(id, pinned)` / `notes_remove(id)` / `notes_list` | §2.4 的两段式写入；confirm/list 补齐对话面（issue #18）。常驻写入要求 `evidence=user:<msgId>`（用户运行中从触发消息自动附带）；低信任晋升要求已确认的前驱或本次运行的确认消息 | propose：safe；commit：safe（完全相同的文本会吸收重放） |
| `notes_search(q)` | 搜索归档层 | safe |

**派发与控制（经协议网关）**

| 工具 | 用途 | 重放 |
|---|---|---|
| `start_worker(threadId, repoId, mode, prompt, base?, provenance, basis)` | 创建 worker 命令（connector-pi `start_worker`） | **unsafe** |
| `send_to_worker(workerId, text, intent, provenance, basis)` | 追加指令 | unsafe |
| `interrupt_worker(workerId, then?, basis)` | 中断，可选随后恢复 | unsafe |
| `resume_worker(workerId, reason)` | 手动恢复 | unsafe |
| `worker_status(workerId?)` / `machine_status()` | 只读状态 | safe |

`unsafe` 工具的命令 ID 取自工具任务 ID：`cmdId = "tool:" + api.taskId`，因此崩溃后同一调用的重放也只会产生同一条命令（协议文档 §7.1）。

**与用户沟通**

| 工具 | 用途 |
|---|---|
| `notify_user({ threadId?, conclusion, did[], needsYou?, urgency })` | 按固定三段式发送；`urgency: push \| quiet`；链接由系统追加 |
| `ask_user({ threadId?, question, options?[≤3] })` | 创建 `sh_question`，状态翻为「等你」，推送；**终结本轮**（`control.terminate`） |
| `no_action(reason)` | 显式记录「醒了，无事可做」并终结本轮 |

**主动行为**（§8）：`create_routine`、`create_watch`、`set_followup`、`list_schedules`、`cancel_schedule`。创建例程和巡查要求 `basis = user_explicit`。

**回答 worker 的提问**

| 工具 | 用途 |
|---|---|
| `answer_worker(workerId, text, evidence)` | steward 自答 worker 的事实性问题。`evidence` 必须是笔记 ID 或用户消息 ID；没有则钩子拒绝，只剩 `ask_user` |

### 4.4 系统提示要点

（实际文本在实现时书写；这些是必须包含的规则。）

1. 你是 Sig 的 steward：自己不写代码；只派发和记忆。
2. 以 `⟦` 开头的输入不是用户说的——是系统事件。事件触发的运行里，**不要输出面向用户的文本**：必须通知用户时调 `notify_user`，无事可做时 `no_action`。
3. 每次行动前读态势简报；路由不确定时必须 `ask_user`——绝不猜。
4. 报告恰好三段，固定格式，保持简短。
5. 三档自治度（spec §6），以及哪些事必须交给用户。
6. 记笔记的门槛：「steward 不知道这件事会派错、多问或说错吗？」会才记；记了就要在报告里告知用户；`worker_reported` 和 `inferred` 来源永不进常驻层。
7. 绝不代用户宣布「这件事完结了」。

## 5. 事件处理管线

### 5.1 管线

```
events batch（协议层）
   │ 1. 去重并持久化到台账，推进水位，回复 events_ack   —— 协议层已验证
   ▼
reducer（确定性，一个 transactionSync）
   │ 2. 更新 worker / thread / question / timeline / report
   │ 3. 重算 thread 派生状态、未读
   │ 4. 写 notification_intent 与 wake_request（持久队列）
   ▼
调度器（alarm，3 秒合并窗口）
   ├─▶ 通知意图 → 外发（确定性模板，§6）
   └─▶ wake_request → harness.submit(...)（operationId 幂等）
```

第 4 步把「要做什么」写进队列，alarm 稍后取出执行。任何一步崩溃，重启后队列行还在，执行是幂等的。

### 5.2 Thread 派生状态

纯函数，**每次状态变更后重算，LLM 和用户都不设置**（spec §5.2）：

```
if any worker.state ∈ {starting, running, recovering}       → running
elif 存在 status=open 的 sh_question                         → waiting_you
else                                                        → idle
unread = 存在用户尚未查看的报告 / 提问 / 错误
```

`lost` / `broken` 状态的 worker 不算运行中；`broken` 产生一个提问（「如何处理」），把 Thread 翻成 `waiting_you`。

### 5.3 事件规则表

| 事件 | reducer 动作 | 通知意图 | 唤醒 steward？ |
|---|---|---|---|
| `started` | worker→running | 无 | 否 |
| `progress` | 更新 `lastEventAt` 与最新进展 | 无 | 否 |
| `report` done | 记 `sh_report`、时间线 | **`done` 报告（确定性）**，3 秒合并窗口 | 是（普通优先级；记账：摘要、笔记） |
| `report` blocked / needs_decision | 记报告、建 `sh_question` | 先按住——进入 **90 秒窗口**交给 steward 处理 | **是（高优先级）** |
| `settled` error:auth | 建提问 | 立即推送（用户必须去机器上修凭据） | 是 |
| `settled` error:transient | 时间线 | 无（connector 自动恢复） | 否 |
| `settled` error:context | 建提问，建议新会话 | 推送 | 是 |
| `settled` error:stall | 建提问（connector 已自动重启一次） | 推送 | 是 |
| `settled` unreported | 建提问 | 无 | 是（steward 读最后的话并归类） |
| `lost` / `resumed` | 时间线 | 无 | 否 |
| `broken` | 建提问 | 推送 | 是 |
| `external_activity` | 时间线 | 无 | 是（低优先级；更新摘要；10 分钟合并窗口） |
| 命令 `ambiguous`（§4.2/#15） | 时间线备注 | 无 | 是（高优先级；`ask_user` 是否重发；绝不自动重发） |
| `cmd_result` failed `session_in_use` / `not_delivered`（#15） | 时间线备注 | 无 | 是（高优先级；告知用户；仅在用户确认后重发） |
| 机器离线/上线 | 标该机在跑的 workers `unreachable` | 仅当影响在跑任务；2 分钟去抖 | 否 |
| 停滞（§8.4） | 时间线 | 报告一次：「X 已 N 分钟无活动」 | 否 |

> **机器状态，按实现（issue #14）。**真实断连把该机器在跑的 workers 标为
> `unreachable`——一个与执行状态并立的标志，因此没有任何逻辑会虚构一个
> `failed`/`lost` 任务，也不会丢弃 connector 可能仍在兑现的 `running` 状态；下一次
> `hello.workers` 快照（加任何重放的事件）会重述事实。通知是一条 `sh_notify` 意图，
> 其 `dueAt` 带着两分钟去抖：只有窗口关闭时 worker *仍然* unreachable 才渲染（一次
> 自愈的抖动完全不产生通知，恢复也一样），「X 回来了」只在此前确实投递过离线通知时
> 才随后发出。不唤醒：这些是核心模板，永不经 LLM。

**90 秒窗口**：`needs_decision` / `blocked` 报告先交给 steward，让它按第一档自治度自答事实性问题（`answer_worker`，须有证据）。窗口内 steward 调用了 `ask_user`、`answer_worker` 或 `notify_user`，报告即算已处理；窗口到期仍无动作（LLM 不可用、预算耗尽、模型报错），核心**兜底为确定性推送**，把 worker 的提问原文转给用户。因此待定的用户决定绝不会因 LLM 而丢失。

> **已实现（issue #10）。**窗口是 `sh_question` 行上的持久截止（`fallbackDueAt`，
> alarm 驱动的 `sweepQuestionFallback`——先取消再排定，因此新的更早截止总能把 alarm
> 拉前；DO 重置后该巡检只会晚跑不会早跑，重放收敛为一条 `sh_notify` 意图，巡检无条件
> 排干它，因此排队到投递之间崩溃不会搁浅）。处理记为 `handledAt`：`answer_worker`
> （转发已落定）或携带唤醒 `questionId` 的 `ask_user`/`notify_user`——转发的询问
> **绑定** worker 的提问（不建第二行；其按钮与引用路由都解析到该 worker）；
> notify_user 对 `resolution: done` / 已解释的失败是终结性的（它关闭提问——一个被
> steward 归类为 done 的未报告运行能解开 thread 的卡死），但对 `resolution: question`
> （散文式提问）保持开放，过期的 `questionId` 会让调用可见地失败。兜底卡片**逐字**
> 转发提问（不限长、保留换行）并携带绑定，因此 owner 的引用回复或选项点击确定性地
> 把答案中继给 worker（`send`，after_current_tools 语义）——应答完全不跑 LLM；中继
> 失败则保持提问开放并告知 owner。确定性中继**只**适用于被引用卡片自己绑定的提问、
> 且仅当提问是 WORKER 提的（kind `report`）：对失败/未报告卡片的回复——或对提问已
> 获答复的卡片的回复——由 steward 处理（路由回复的关闭逻辑照旧），绝不中继进一个
> 坏掉的 worker 或溢出的会话。`answer_worker` 的证据闸门在 `beforeTool` 钩子里
> （§7.2）：`note:<id>` 必须存在于台账，`user:<msgId>` 必须是绑定的 owner 真发过的
> 消息（卡片点击算 owner 动作）；无证据则只剩 `ask_user`。失败类提问
> （error/unreported/broken）拒绝交给 `answer_worker`——它们是用户的，不是 worker 的。
> 对 M1 文本的一处有意偏离：失败推送与 broken/启动失败路径现在也开 `sh_question`
> （规则表的「建提问」），因此这些 thread 读作 `waiting_you` 而非 `idle`，重连时
> hello/reap 的对账路径立刻排干它们的推送；`unreported` 仍绝不自行推送（归类是
> steward 的活），其提问不带兜底截止——推送会断言一个最后的话可能反驳的失败。

### 5.4 唤醒文本

3 秒内的多个事件合并为一次唤醒。文本形如（保持中文——它是真实输入数据；英文释义见下）：

```
⟦event⟧ thread=t_8f2 「登录 bug」
- worker w_a1 (pi@mac-studio, 写任务) 报告 done：修复 token 过期后未刷新的问题
  改动：auth/session.ts 等 2 个文件；测试已通过；分支 sig/login-1，未推送
  决定：沿用 session 方案，因为……
  遗留：无
已发送给用户的通知：是（done 汇报，模板）
请做记账：更新摘要；如有值得记住的约定，走 notes_propose。无需再通知用户，除非有新的信息要补充。
```

这段文本由核心而非 LLM 生成；内容来自 `sh_report` 与 git 事实。（示例释义：thread t_8f2「登录 bug」上，worker w_a1（pi@mac-studio，写任务）报告 done——修复了 token 过期未刷新的问题；改动：含 auth/session.ts 的 2 个文件，测试通过，分支 sig/login-1，未推送；决定：沿用 session 方案，因为……；遗留：无。用户已通过 done 汇报模板收到通知；steward 被要求更新摘要，若有值得记住的约定走 notes_propose，除非有新信息否则不必再通知用户。）

## 6. 通知与外发

### 6.1 外发队列

发给用户的一切都过 `sh_outbound`；一个投递任务（alarm 驱动，指数退避重试）调用渠道适配器。每条外发消息有稳定 ID，重试不会重发；成功后记录 `providerMsgId`，用于「回复这条消息 → Thread」的路由（§3.1）。

### 6.2 谁能产出外发消息

只有三种来源：

1. **核心模板**：`done` 报告、兜底推送、停滞提醒、机器状态、笔记巡检报告（issue #19——没有 LLM、没有待回复对话时遗忘也照报）。内容来自数据、确定性生成，不依赖 LLM。
2. **`notify_user` / `ask_user`**：steward 的显式调用。
3. **对用户消息的回复**：用户消息触发的运行，最终文本回复自动发出（`sh_run.kind = user`）。

事件、例程、追问触发的运行中，**steward 的普通文本输出被丢弃**（留在对话里，不发给用户）。这就是「默认安静」的结构性保证。

### 6.3 拿到回复

回复用户消息需要运行的最终文本。`harness.wait(operationId)` 返回 `PiOperationResult { status, reason, text }`。做法：提交用户消息时写 `sh_run(operationId, kind=user, replyTo=<渠道消息 ID>, status=open)`；存在未落定 `sh_run` 行时，一个 alarm 驱动的任务每 2 秒检查一次，落定时写 `sh_outbound` 并标记完成。这依赖已验证的 `submit` 和 `PiHarness` 的 alarm 心跳；`wait` 本身只在类型声明里见过，需要原型验证。

> **已验证（issue #6）。**`pending()`（列出未落定操作）与 `wait()`（已落定者立即返回；
> 从未提交者返回 `not_found`——恰是崩溃恢复后重提交的路径）行为与声明一致。2 秒轮询
> 以 `pollRuns` alarm 运行；用户运行以最终文本回复，其他类型一律丢弃。

### 6.4 报告格式与合并

`notify_user` 的参数结构本身就是三段（spec §7.5），外加 `tone`（success / attention / failure）：**语气由消息性质决定，与是否附带 needsYou 无关**——带小瑕疵的完成仍是 success 语气，用户扫一眼颜色就知道有没有出事（M1 原型实测后修正）。

```
conclusion   ≤ 80 字，一句话：成没成
did[]        ≤ 4 条，每条 ≤ 100 字
needsYou?    ≤ 120 字
```

超长输入由工具拒绝并要求重写。链接（Thread 时间线）由系统追加，指向一次性签名的网页 URL。

合并规则：同一渠道内，多条 `urgency: quiet` 通知在 60 秒窗口内合并为一条；`urgency: push` 立即发送；凡与 `waiting_you` 相关一律 `push`。

**PR 确认闸门（issue #21，spike-conclusions §2）：**写任务的 done 报告，其 git 事实为 `ahead > 0 && !pushed` 时渲染两个额外按钮——[同意] / [先不要]。没有这次点击就不推送（connector-pi.md §7.3 规则 4）。[同意] 向 worker 所在机器发送 `pr_worker` 命令；PR URL（或归类后的失败：无 gh / 未授权 / 推送被拒）异步回到聊天成为确定性卡片，失败会重新武装同一按钮供重试。[先不要] 把决定记在 `sh_pr_consent` 上，别无动作。点击经卡片 providerMsgId → 外发行 id（`notify:report:<workerId>:<seq>`）解析——绝不把数据塞进按钮（§3.1）。

### 6.5 用户视图与未读

在网页上打开一个 Thread，或回复其报告，清除 `unread`。卡片按钮点击同时算已读和一次回复。

## 7. 让自治落地

### 7.1 工具参数里的依据

每个有副作用的工具都携带 `basis`，描述什么授权了 steward 的行动：

| `basis` | 含义 |
|---|---|
| `user_explicit` | 用户明确要求 |
| `user_reply_to` | 用户回复/点击了某条具体消息或按钮 |
| `memory` | 基于笔记中的偏好或约定（`evidence` 是笔记 ID） |
| `routine` / `followup` / `watch` | 来自用户此前创建的主动任务（`provenance` 是其 ID） |
| `inferred` | steward 自行推断 |

### 7.2 策略钩子

`beforeTool` 钩子（pi-durable 的 `hook(ToolTask, { beforeTool })`）在工具运行前查下表；返回 `{ block: "reason" }` 让模型看到拒绝原因：

| 动作 | 允许的 `basis` | 附加条件 |
|---|---|---|
| `start_worker` | 全部 | 必须有 `provenance`；仓库或机器有歧义（多候选）时不允许 `inferred` |
| `send_to_worker` | 全部 | 路由置信度低时不允许 |
| `interrupt_worker` | `user_explicit`、`user_reply_to` | spec §6：中断必须先问用户或遵循显式指令 |
| `answer_worker` | `memory`、`user_explicit` | 必须有 `evidence` |
| `create_routine` / `create_watch` | `user_explicit` | 必须引用创建它的用户消息 |
| `resume_worker` | 全部 | 同一 worker 每小时自动恢复 ≤ 2 次（与 connector 一致） |
| 扩大范围（派发超出用户原话） | 无 | 一律改走 `ask_user` |

provenance 规则（spec §8.3）：事件触发的运行中，调 `start_worker`/`send_to_worker` 需要一个 `provenance`——既存的例程、追问或巡查 ID，或用户消息 ID；空值一律拒绝。steward 因此不可能「凭空」决定行动。

> **已实现的边界（issue #9）：**`send_to_worker` 与 `interrupt_worker` 共用
> `start_worker` 的 provenance 规则：事件触发的运行需要一个验证过的 `user:<msgId>`
> 引用（PR #45 评审第一轮：`basis` 标签是模型自称的，而中止至少和转向一样有破坏性
> ——停止须遵循显式指令或对指令的可验证引用；routine/follow-up 引用随 #20 落地，
> 见下。）`beforeTool` 钩子另把 `interrupt_worker` 限制在
> `basis ∈ {user_explicit, user_reply_to}`——其余（如 `memory`）带原因拦截，模型可见。
> 工具的应答陈述入队时按台账算出的投递状态；connector 的 `cmd_result`——工具并不
> 等待它，投递延迟因此不在模型关键路径上——落定 outbox 行，失败确定性地落上时间线。
> `broken` 的 worker 在入队前即被拒绝，因此模型无法宣称一个 connector 必然拒绝的
> 投递；残余缺口（诚实的入队时应答之后 cmd_result 失败）被接受：失败已记录，重发
> 由用户决定。

> **已实现的边界（issue #6，PR #40 评审 #4；由 #20 扩展）：**事件/例程/追问触发的
> 运行中 `start_worker` 工具要求显式 `provenanceRef`；`user:<msgId>` 对照
> `sh_inbound` 验证（本部署真实收到过的消息），`routine:<id>` / `followup:<id>`
> 对照台账行**及其存活状态**（启用中；一个已完成的单次例程或刚触发的追问只在其触发
> 新鲜期内授权——暂停/取消就是 owner 的撤回），其余——包括唤醒自身的 `evt:` id
> ——在工具处一律拒绝。

自治开关（谨慎 / 均衡 / 放手）= 这张策略表的三档设置；MVP 只实现「均衡」，表结构为换档留了余地。

## 8. 主动行为

### 8.1 数据

```
sh_routine(routineId, createdFromMsg NOT NULL, schedule(cron|once), instruction,
           repoId?, threadId?, enabled, lastRunAt, lastResult)
sh_watch(watchId, createdFromMsg NOT NULL, kind, spec, actionPolicy, enabled)   -- MVP：仅定义；事件源以后接线
sh_followup(followupId, threadId, dueAt, reason, createdBy: user|steward, sourceRef, status)
```

`createdFromMsg` 非空是 spec「每个主动行为必有出处」规则在数据层的保证。

### 8.2 例程

- 创建：用户说「每个工作日早上 9 点……」；steward 复述、确认，然后调 `create_routine`。
- 触发：经 Agents SDK 的 `this.schedule(cron, "fireRoutine", { routineId })`（cron 调度幂等）。触发时核心提交 `⟦routine R⟧ <instruction>`，`operationId = routine:<id>:<fireTime>`，因此重复触发不会被处理两次。

> **已实现（issue #20）。**`fireTime` 是该次触发的计划秒（SDK 交给回调的是到期时间
> 而非下次出现时间），`sh_routine.lastFireKey` 把守整个触发——handler 出错后 SDK 的
> 再派发对摘要和指令唤醒都是无操作。摘要例程完全不触达 LLM（spike-conclusions §2
> 压过设计稿一刀切的「提交 ⟦routine⟧」）：核心把运行中/等你/未读渲染成一张卡片，
> 无话可说时保持沉默，只有 `instruction` 例程才排队唤醒。建议发送带按钮的卡片，点击
> 确定性地创建例程（`sh_routine_offer`，经卡片 providerMsgId 解析）；`create_routine`
> 拒绝在用户消息之外运行。每次触发留下 `lastResult` 和一条时间线（例程无 Thread 时
> 不带 thread——`sh_timeline.threadId` 自 #20 起可空）。
- steward 按指令执行，`provenance = routine:<id>`；无事可做则 `no_action`。

### 8.3 追问（给自己上闹钟）

`set_followup(threadId, after, reason)`：写 `sh_followup` 并调 `schedule`。到期时提交 `⟦followup F⟧`。steward 可以用它「两小时后再看看那个任务」。创建者是 steward 时，`sourceRef` 必须指向触发它的用户消息或例程。

### 8.4 停滞检测

每个运行中的 worker 都有一个 `lastEventAt + 20 分钟`（可配）的 alarm。每个到达的事件都重写该时间。alarm 触发而 worker 仍无事件 → 核心发一条停滞通知（模板）并写时间线；一次停滞只通知一次，worker 再出事件即重置计时。`progress` 事件在 connector 侧已限流，因此整整 20 分钟无声意味着 agent 卡在超长工具调用里或进程已死——值得提醒。

### 8.5 建议新例程

steward 察觉重复模式（例如每周都被要求检查某事）时可以**建议**创建例程：只发送带按钮的建议；用户确认（`user_reply_to`）后才调 `create_routine`。

### 8.6 默认不做事

唤醒后的默认结论是 `no_action`。每次主动唤醒都应留下可审计的结果：`sh_routine.lastResult`、一条时间线。

## 9. 渠道：飞书

### 9.0 上手与事件传输（基于[飞书调研](../research/feishu-channel.md)；按 2026-10-14 实测修正）

- **创建**：部署完成后，DO 调飞书的 app 注册设备流程（`POST accounts.feishu.cn/oauth/v1/app/registration`，`action=begin`，`archetype=PersonalAgent`），把返回的二维码链接显示在设置页；DO 用 alarm 按 `interval` 轮询 `action=poll`，成功后获得 `client_id`、`client_secret` 和扫码用户的 `open_id`（`tenant_brand=lark` 时切换国际域名继续）。凭据加密存储，`open_id` 直接充当 owner。实测链接 1 小时有效且一次性。手工填 App ID 与 App Secret 是回退路径。
- **入站传输有两种实现**，由适配器配置选择：
  1. `Webhook`（**MVP 默认**，实测可用）：飞书把事件 POST 到 `https://<自定义域名>/channels/feishu/events`；DO 完全休眠，事件到达才唤醒；实现就是一个 HTTP 端点加签名校验。切换需要：扫码授予 `application:application:patch` scope → 配置 PATCH（飞书自动做 URL 验证）→ **在控制台重新发布版本**（实测 API `publish` 无法替代）。大陆用户必须用自定义域名（实测飞书服务器也够不到 `*.workers.dev`）。
  2. `LongConnection`（备选）：DO 作为客户端连飞书长连接（protobuf 帧、分片重组、ping、ack 帧）；无需控制台操作和公网地址，但出站 WebSocket 无法休眠（DO 永久醒着），实现量也大。
- 大陆网络下 `*.workers.dev` 不可用；用户访问网页、connector 连 steward 都需要自定义域名（或代理）；见 spec §12。

### 9.1 入站

- 路径：`POST /channels/feishu/events`（由 Agent 的 `onRequest` 处理）。校验事件 `token` 字段与存储的验证 token 一致（webhook 模式事件体带 `token`；卡片回调另有 `token`），处理 URL 验证握手（`url_verification` 回显 `challenge`），并——参考 OpenClaw 的做法——拒绝时间戳偏差过大的请求。**先持久化，再返回 200。**
- 去重：`sh_inbound(msgId)` 做主键；重复事件直接返回 200。飞书会重试事件，必须幂等。
- 身份：只处理 owner 的**私聊**。owner 的 `open_id` 在首次扫码绑定时记录；其他来源一律忽略并记录日志。
- 内容：文本、引用（父消息 ID，用于 §3.1 路由）、图片。适配器经飞书 API 下载图片，缩放到协议的单消息上限内（协议文档 §6.2），以 `images` 提交。
- 提交：`harness.submit(text, { operationId: "user:" + msgId })`，加一行 `sh_run`。
- 卡片按钮回调：转换为携带 `threadId` 的结构化输入，`basis = user_reply_to`。

### 9.2 外发

- access token（`tenant_access_token`）缓存并由 alarm 刷新。
- 发送文本或卡片；遵守长度与频率限制；失败按 §6.1 重试。
- `notify_user` 渲染为卡片：结论加粗、要点列表、需要用户决定时带按钮（选项来自 `ask_user.options`）。

### 9.3 适配器接口

渠道可替换：

```ts
interface ChannelAdapter {
  verifyAndParse(req: Request): Promise<InboundEvent | Response>;   // 校验、握手、去重键
  send(out: OutboundMessage): Promise<{ providerMsgId: string }>;
  fetchAttachment(ref: AttachmentRef): Promise<Uint8Array>;
}
```

飞书是第一个实现。「扫码创建」「长连接 vs webhook」「卡片、回调、限流与消息长度」已由[调研](../research/feishu-channel.md)覆盖；其中每用户 5 QPS 与序列化消息 30 KB 上限折入 §6。仍未验证的点（扫码创建的 app 能否切 webhook、是否需要发布审核、DO 内长连接稳定性、飞书到 Worker 可达性）列在调研文档第 6 节。

## 10. 网页读模型

网页应用即工作台（spec §7.3，[ADR-0004](../adr/0004-web-workspace.md)）：owner 的对话、Threads 与等待他们的决定，取自一份快照（`workspace.ts`，在记忆模块的 `views.workspace` 上组装），并靠推送保持最新——每次台账写入都通知已连接的工作台重新拉取，写作中的回复字句跟随 pi 的事件流（`workspace-stream.ts`，唯一触碰该实验 API 的地方）：

| 界面 | 来源 |
|---|---|
| 对话 | 同一本地渠道的 `sh_inbound`（owner 的话）+ `sh_outbound`（steward 的）；凭据是 `private` 的、永不列出 |
| 需要你 | 开放卡片：`questions` / `offers` / `offlineDispatches` / `notes.askOpen` / `prConsent`，按 `cardOpen` 依卡片类型判定 |
| Thread 详情 | `views.workspace`：workers（git 事实、PR 确认）、最近 40 条时间线 |
| 机器 | 协议层设备 + `sh_machine`（槽位、agent、仓库） |
| 原始过程 | 经协议的 `history` 中继；DO 不存储 |
| 机器对话框 | `/app/api/machines/revoke`（工作台 API） |
| 记忆页、例程列表 | 后续阶段 |

owner 动作经 `/app/api` 进入（会话 cookie + CSRF token + 同源 + JSON）：一条消息、一个卡片按钮、「已读」、登出。每个动作带客户端请求 id（`sh_web_request`；运行为 `user:web:<id>`），因此重试就是一次效果。按钮对照卡片自身的按钮校验且其决定必须仍开放；然后进入与 owner API 动作相同的处理——工作台与 `GET /api/messages` 是同一本地渠道的两个视图（ADR-0003）。

密码或 passkey 登录打开浏览器会话；显式密钥部署仍可换旧式一次性链接。见 [ADR-0010](../adr/0010-browser-password-authentication.md) 与 [web-entry.md](web-entry.md)。网页发起的写操作同样记入 `sh_note_log` / 审计，保持「遗忘与变更对用户可见」。

## 11. 一致性与幂等

两个存储（我们的表和 pi-durable 的表）之间没有跨库事务，所以靠**幂等键**和**持久队列**：

| 场景 | 幂等键 | 崩溃后的行为 |
|---|---|---|
| 飞书事件重试 | `sh_inbound.msgId`、`operationId=user:<msgId>` | 重复事件丢弃 |
| connector 事件重传 | `(workerId, seq)`、`operationId=evt:<batch>` | 已验证：重传 3 次仍只产生 1 次 steward 输入 |
| steward 工具重放 | `cmdId = tool:<taskId>` | `unsafe` 工具不重跑；重放收敛到同一命令 ID |
| reducer 与唤醒之间崩溃 | `wake_request` 已持久化、`operationId` 幂等 | 重启后从队列恢复 |
| 外发重试 | `sh_outbound.id` | 每条只发一次；成功记录 `providerMsgId` |
| 工作台消息/卡片点击重试 | `sh_web_request.id`（客户端请求 id）、`operationId=user:web:<id>` | 相同载荷 = 相同效果；同 id 不同载荷被拒（409） |
| 例程重复触发 | `routine:<id>:<fireTime>` | 去重 |

注意 pi-durable 的 `submit` 在提交成功后才返回。若「队列行已写入」与「`submit` 已调用」之间崩溃，行仍在待定，会被再次提交；`operationId` 保证不重复。

## 12. 成本与降级

| 手段 | 做法 |
|---|---|
| 少调 LLM | 只为用户消息、需判断的事件、例程、追问唤醒；`progress` 永不唤醒；3 秒合并窗口；`external_activity` 10 分钟窗口 |
| 少用 token | 态势简报有字符预算；常驻层 2400 字、项目层 1500 字硬上限；Thread 摘要 600 字 |
| 常规事件用便宜模型 | 以后按输入类型选模型（用户消息强模型，事件记账便宜模型）。MVP 单模型 |
| 预算上限 | 每日软预算：超过后事件不再唤醒 steward，`done` 报告和兜底推送继续；用户消息仍处理，附预算状态说明 |

> **已实现（issue #28）。**`vars.DAILY_BUDGET_USD`（根 wrangler.jsonc，默认 $1，`0` =
> 仅 owner 消息）是上限；天是 UTC 日历日，计数器是 `sh_usage_day`，由 pi.usage 增量
> 供给（`sh_usage_cursor` 是会话累计总量的单一高水位；从未见过的 cursor 做基线而不是
> 计费，因此升级的历史永不记到「今天」）。刻意没有后台计量——pi 的提交监听器只能从
> `conversationCreated` 挂载，重启 isolate 的根会话永不触发它，而巡检旁的监听器会重复
> 计费——因此计数器恰在决策读取处被拉平：唤醒排干（闸门前）、运行落定（超预算备注
> 前）、花费读数，全部经一次串行化的同步。闸门位于唤醒排干——每个事件/例程/追问输入
> 的必经窄口——跳过可审计（`sh_channel_log`，例程/追问触发另有 `lastResult` + 时间线，
> §8.6）。「说明一次」每个受限天恰随一条 owner 回复（仅在回复行持久入队后标记，与
> 笔记转达同一纪律），花费问题由计数器确定性回答（`/花费` 及 budget.ts 里的整句自然
> 语形）——无工具、无提示改动、无模型调用，因此路由评测守卫的面（§3.4，ADR-0001
> 决策 14）原封不动。匹配器漏掉的措辞落入模型，而模型看不到计数器——`/花费` 是保证
> 的路径；扩大面（`budget_status` 工具 + 提示行）被有意推迟，直到评测有了可重跑的
> 有效树内基线。
| 无 LLM 也能工作 | 核心模板保证 `done` 报告、`needs_decision` 兜底、停滞提醒、机器状态永远可发 |

## 13. 依赖的 API 与验证状态

图例：✓ 协议 spike 已验证；◦ 只在文档或类型声明见过；? 未验证。

| 依赖 | 状态 |
|---|---|
| `PiHarness.submit(text, { operationId, whenBusy })` 幂等 | ✓ |
| 事件触发的 `submit` 在 DO 重置后经 alarm 恢复 | ✓ |
| `PiHarness.pending()`, `messages()` | ✓ |
| `PiHarness.wait(operationId)` 返回最终文本 | ✓（issue #6：pending/wait/not_found 均经测试演练） |
| 扩展里的 `defineTool`, `section`, `hook(ToolTask, beforeTool)` | ✓（issue #6：sig-steward 扩展建于其上） |
| 工具内的 `api.taskId` 在重放间稳定、可作幂等键 | ✓（issue #6：`cmdId = "tool:" + api.taskId`；重放收敛于既有 outbox 行） |
| `beforeRequest` 钩子只替换单次请求、不持久化 | ✓（issue #6：经测试验证——见 §4.1） |
| 工具结果的 `control.terminate` 终结本轮 | ✓（issue #6：ask_user / no_action 终结） |
| 带自定义 `entry` 的 `input`（区分用户与事件） | ? `pi-durable@1.1.0` 类型不允许，仓库 README 允许；`PiHarness.submit` 未暴露。MVP 用内容标记（§4.2） |
| DO SQLite 支持 FTS5 与 JSON 函数 | ✓（issue #7）：trigram 分词器在 workerd 与 node:sqlite 可用；sh_thread_fts 触发器（insert / title-goal-summary 更新 / delete / report insert）保持索引同步——经探针与 `test/schema.test.ts`（迁移 010）验证。✓（issue #18）：external-content FTS5 + `trigram` 分词器经 workerd 测试验证——insert/update/delete 触发器保持同步，CJK 子串 `MATCH` 可用；默认 unicode61 分词器会把中文句子塌成单 token |
| `ctx.storage.transactionSync` | ◦（DO 存储 API） |
| `this.schedule(cron, ...)` 幂等 | ✓（issue #20：cron 按表达式+载荷去重，单次任务以 `idempotent: true` 选择加入；经测试验证，含丢失调度的对账）。✓（issue #19）：每日笔记巡检 cron 复用它——每次 `onStart` 的布防去重到同一行（重启既不推迟也不叠加），取代 #18 的 24h 单发链 |
| 飞书：扫码创建（`registerApp` 设备流程） | ◦ 官方 SDK 源码；未实扫码 |
| 飞书：长连接协议、消息发送/回复/卡片更新、限流与长度 | ◦ 官方 SDK 源码与注释；未实操 |
| 飞书：扫码创建的 app 切换 webhook、发布审核、个人账号限制、DO 内长连接稳定性 | ? 未验证；见 [feishu-channel.md](../research/feishu-channel.md) §6 |

## 14. MVP 范围与里程碑

| 里程碑 | 内容 | 如何验证 |
|---|---|---|
| M1 台账与核心 | 表结构、reducer、派生状态、外发队列、核心模板报告、飞书收发（无 LLM；派发由固定命令短语触发） | 单元测试 + 对照协议 spike 与 mock connector 联调 |
| M2 steward 与路由 | `PiHarness` steward、工具、策略钩子、`find_threads`、态势简报注入、`ask_user`、回复获取 | 路由评测集（§3.4） |
| M3 笔记与遗忘 | 两段式笔记写入、分层、ChangeReport、巡检 | 笔记容量、冲突、降级的单元测试；人工审查 |
| M4 主动行为 | 例程、追问、停滞检测、90 秒窗口兜底 | 故障注入：LLM 失败、DO 重置 |
| M5 网页 | 时间线、记忆页、机器管理、密码/passkey 登录 | 人工 |

不包含：多租户、事件源（GitHub、CI 等）、语音、自治开关、便宜模型路由、向量检索。

## 15. 待定决策

1. **`beforeRequest` 能否只把态势简报附到单次请求。****已解决（issue #6）：可以，已验证——见 §4.1。输入前缀回退保持未用。**
2. **区分事件与用户消息。**内容标记可行但脆弱（用户消息里恰好出现 `⟦` 怎么办）：入站时对用户文本转义标记字符（`⟦`→`〔`、`⟧`→`〕`，issue #6 实现）。pi-durable 升级到支持 `input.entry` 的版本后换成结构化条目。
3. **90 秒窗口的时长**，以及其中 steward 自答提问的占比，需要真实使用数据。
4. **常驻层 2400 字、项目层 1500 字**是否合适，取决于笔记的真实长相。
5. **用「组装进上下文」近似笔记的「使用」**来记 `lastUsedAt` 可能多计；以后可让 steward 标注回复引用了哪些笔记。
6. **摘要重建频率**（每 10 次更新）是猜测。
7. **Thread 数量增长后**，`findCandidates` 的召回策略（加向量或加分层）。
8. **飞书集成**的未验证项（见调研 §6），加企业微信。DO 内养长连接意味着 DO 永久醒着：时长计费仍在配额内，但「休眠几乎不花钱」不再成立，成本说明里必须写明。
9. **多个 Thread 同时报告**：如何合并成一条不丢任何一件事三段式的短消息，需要在真实卡片上试。
10. **用户看过 Thread 的信号**：如何可靠捕捉（网页打开、回复、按钮）以清未读。
11. **预算与用量计量**：pi-durable 的 `pi.usage` 文档，以及 steward 每日用量如何汇总。**已解决（issue #28）：**`pi.usage` 按会话累计（失败尝试与压缩都算），因此每日计数器把该总量的增量对照存储的高水位 cursor 计费——在唤醒排干、运行落定、花费读数处由一次串行化同步拉平。

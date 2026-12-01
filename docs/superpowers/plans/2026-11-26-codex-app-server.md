# Sig Codex App Server 分阶段实施计划

> For agentic workers: 使用 `superpowers:executing-plans` 或 `superpowers:subagent-driven-development` 按阶段执行；用户要求的阶段暂停规则优先于技能中的自动推进规则。本文可作为新会话唯一的任务交接入口，不依赖原聊天记录。

**Goal:** 在 Sig 现有 connector 中接入 Codex 官方 App Server，形成可日常使用的 worker 闭环，并让新事项默认使用 Codex。

**Architecture:** 现有 `AgentAdapter` 边界下新增 `CodexAdapter`；每个 worker 使用一个 `codex app-server` 子进程，通过 stdio JSONL 通信。复用 WorkerManager、worktree、事件传输和网页历史中继，按 Codex 格式单独处理会话和恢复证据。

**Tech Stack:** TypeScript、Node.js >=22.18、node:sqlite、Vitest、pnpm（版本以根 package.json 的 packageManager 为准）、Codex App Server v2。

**计划日期:** 2026-11-26（Asia/Shanghai）。

**当前状态:** 阶段一至四已完成。阶段五已获用户明确批准并实施：新事项默认 Codex，旧事项沿用最新 worker，旧数据/消息仍按 pi 兼容；文档及 ADR-0013 已更新。完整真实 routing eval、确定性全量及独立审查已通过；真实 macOS 联调已通过下述范围，已部署网页/Linux 尚未验证，整体完成：否。

## 1. 新会话执行入口与强制暂停规则

### 1.1 开始前

1. 读取本文件、仓库 `AGENTS.md`、`CONTEXT.md`、`docs/agents/domain.md`。
2. 读取相关 ADR：`docs/adr/0001-mvp-implementation-baseline.md`、`0005-web-entry-and-local-sessions.md`、`0011-direct-worker-chat-from-session-view.md`。以当前仓库实际文件为准核对名字。
3. 检查 `git status --short` 和现有实现，保留用户及其他任务的改动；不要假定新会话仍处于原分支或原提交。
4. 读取下面的进度表及阶段记录，选择第一个未完成阶段。已通过的阶段无需重复实现；代码或依赖发生变化时，只补必要的验证。
5. 用户要求执行计划时，执行当前获准的一个阶段。只要求读取或解释文档时，不开始实施。初次执行计划只授权阶段一，不代表授权连续执行全部阶段。

### 1.2 每个阶段的固定工作流

1. 宣告当前阶段、目标和验收范围。
2. 先写有意义的协议/行为回归测试并确认失败，再实现到通过；避免仅镜像实现的测试。
3. 完成当前阶段适用的类型检查、测试和构建。
4. **停止增加功能，审查本阶段 diff**：逐项核对需求、协议定义、异常路径、竞争条件、凭据边界及旧 Agent 兼容性。
5. 发现问题就在本阶段修复并重新验证；有阻塞或必需验证未完成时，不把阶段标成通过。
6. 将实际结果写回本文件的阶段记录：改动、验证命令和结果、审查发现及修复、剩余限制、下一阶段。
7. 向用户报告结果，明确询问：**“阶段 N 已完成并通过审查，是否继续阶段 N+1？”** 然后结束本轮执行。
8. 只有用户明确同意，才可进入下一阶段。不得后台启动下一阶段、以子代理提前实现下一阶段，或将本次同意解释为以后所有阶段的授权。

独立代码审查可以使用子代理；主代理仍须核对 diff 与验证证据。禁止把“代理说通过”当成阶段验收。

最后一个阶段完成后报告最终结果，不再询问不存在的下一阶段。不自动 commit、push、创建 PR、发布 npm 包或部署；这些不属于本计划授权范围。

### 1.3 进度与批准记录

| 阶段 | 内容 | 实施状态 | 审查状态 | 下一阶段批准 |
| --- | --- | --- | --- | --- |
| 1 | 安装检测与协议客户端 | 已完成 | 已审查并修复 | 已获得（2026-11-26） |
| 2 | 任务执行与结构化报告 | 已完成 | 已审查并修复 | 已获得（2026-11-27） |
| 3 | 崩溃恢复与命令去重 | 已完成 | 已审查并修复 | 已获得（2026-11-30） |
| 4 | 网页会话历史 | 已完成 | 已审查并修复 | 未获得 |
| 5 | 默认派发、文档与整体联调 | 实施/确定性验证完成，真实验收尚有限制 | 独立规范/质量审查通过 | 已获用户批准 |

每次用户同意下一阶段时，在当前阶段记录中注明批准日期及原意，再执行下一阶段。若新会话没有记录或当前用户消息证明下一阶段已获准，先报告状态并请求该阶段授权。

## 2. 已确认的产品决定

这些决定已与用户确认，不需要重新询问。

- **首版完整日常使用：**派发任务、进度回传、运行中改向、中断、正常续接、异常恢复、结构化报告和网页会话历史。
- **新事项默认 Codex：**无明确 agent 的新事项使用 Codex；已有事项沿用最近 worker 的 Agent，显式指定 agent 时才按既有接力规则切换。
- **不自动回退：**目标机器或仓库没有可用 Codex 时，明确提示修复/安装或让用户指定 pi/Claude。不得静默改派。
- **完全信任本机的写任务：**使用完整机器权限，`approvalPolicy: "never"`，不新增网页逐次审批。
- **只读任务：**显式使用只读沙箱，禁止通过外部工具绕过限制；绝不因只读失败退回完整权限。
- **已有本机配置：**沿用 Codex 本机认证、provider 和默认模型；Sig 命令带 model 时才覆盖。不修改 Codex 的全局配置文件。
- **数据边界：**原始会话记录留在机器上，通过现有受认证中继按需读取，不建立云端会话档案。
- **首版不做：**图片输入、网页登录 Codex、导入/发现用户自行启动的会话、远程 App Server 连接、多 worker 共享一个 App Server、通用审批交互系统。

“默认 Codex”指 worker 的默认执行 Agent，不改变 Sig steward 自身的模型/provider。

## 3. 协议基线与仓库落点

### 3.1 官方依据

- [官方 App Server 文档](https://developers.openai.com/codex/app-server)
- [0.124.0 的 v2 协议源码](https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/app-server-protocol/src/protocol/v2.rs)
- [0.124.0 的原生会话事件定义](https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/protocol/src/protocol.rs)
- [0.124.0 的 Responses 记录定义](https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/protocol/src/models.rs)

以官方 **0.124.0** 定义建立最小支持与测试基线，拒绝更旧版本；更新版本使用同一接口集，通过实际握手与调用检测不兼容。在线文档可能比基线更新，不直接引入文档中新增的分页 API 或实验字段。协议 fixture 应注明来源和版本。

只使用标准 stdio 传输，stdout 为协议通道、stderr 为有界诊断通道。通信不添加非官方 JSON-RPC 字段。新会话使用持久化 thread，续接使用官方返回的 thread ID，不按 Sig worker ID 伪造 Codex ID。

### 3.2 当前代码事实与计划修改位置

| 子系统 | 现有入口 | 计划工作 |
| --- | --- | --- |
| Agent 契约 | `apps/connector/src/agent.ts` | AgentKind 已包含 codex；向会话建立回调兼容添加可选 sessionId 元数据 |
| 默认注册 | `apps/connector/src/connector-app.ts` | 仿照 detectClaude 增加 detectCodex 和 CodexAdapter；安装失败不注册 |
| 生命周期与持久化 | `apps/connector/src/worker-manager.ts`、`store.ts`、`commands.ts` | 保存 thread 映射、区分会话格式、恢复与去重，复用已有字段 |
| 报告与裁定 | `adjudication.ts`、`pi-adapter.ts` 中 normalizeReport | 复用 ReportPayload、错误优先级和 Git 事实，必要时提取共享纯函数 |
| 原始历史 | `full-session-history.ts`、`session-history.ts`、`session-observation.ts`、`session-tail.ts` | 按 Agent 区分，不将 Codex JSONL 送进 pi 解析器 |
| 网页记录展示 | `apps/steward/ui/session-model.js`、`session.js` | 新增 Codex 识别与展示，保留未知记录 |
| 默认派发 | `apps/steward/src/dispatch.ts`、`src/llm/extension.ts` | 区分新事项默认、旧事项续接及旧协议兼容 |

建议新增 `apps/connector/src/codex-process.ts`（仅进程与协议）、`codex-adapter.ts`（Agent 行为）、`codex-session.ts`（本地记录与恢复证据）。不要在协议客户端里加入调度、worktree 或数据库业务，也不进行无关重构。

既有资料：`docs/design/connector-pi.md`、`connector-do-protocol.md`、`docs/routing-eval.md`。ADR-0001 decision 3 明确排除 Codex，阶段五新增 ADR 修改该决定；本计划不是声称旧 ADR 原本就允许 Codex。

## 4. 阶段一：安装检测与协议客户端

### 实施清单

- [x] 新建 `test/fake-codex.mjs`、`test/codex-process.test.ts`，使用子进程 fixture 模拟官方报文与故障，不依赖真实认证。
- [x] 实现 `detectCodex`：运行 `codex --version`，使用 5 秒超时；命令不存在、退出失败、版本无法识别或低于基线均不得上报可用。
- [x] 实现 `CodexProcess`：允许注入 argv 前缀以测试 fake；生产命令为 `codex app-server`。初始化顺序为 initialize 请求成功后发送 initialized 通知。
- [x] 使用递增请求 ID 匹配响应；分别分发通知和带 ID 的服务端请求。未知通知忽略，未知服务端请求返回协议定义的错误，不静默等待。
- [x] 处理跨 chunk UTF-8、LF 分帧、连续多条消息、响应乱序；畸形协议行终止连接并报告协议错误，不继续以不可信状态执行。
- [x] 初始化和普通 RPC 默认 30 秒超时，可在测试中缩短；超时不是任务运行总时限。无法确认是否投递的超时不得自动重发写操作。
- [x] 进程错误/EOF/退出时清理所有 pending 请求和计时器；停止时先关闭输入并给 3 秒退出窗口，超时清理进程树，衔接现有 descendant 管理。
- [x] 复用 childEnv 和日志脱敏机制，剥离 SIG_*，继承代理；stdout 不写入普通日志，stderr 有界且脱敏。

### 验证与审查

从仓库根目录执行（下同）：

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts
pnpm --filter @alexlikevibe/sig typecheck
pnpm --filter @alexlikevibe/sig build
```

测试必须涵盖成功握手、握手拒绝、分包、多条消息、乱序响应、未知通知/请求、畸形输出、超时、退出和停止。验证 timeout 后的迟到响应不会复活请求，停止不会留下待处理 promise 或进程。当前阶段不注册可派发 Agent，也不改变默认 Agent。

**出口：**记录测试与 diff 审查结果，暂停并询问是否进入阶段二。

## 5. 阶段二：任务执行与结构化报告

### 实施清单

- [x] 新建 `test/codex-adapter.test.ts`、`test/codex-manager.test.ts`；扩展 fake 模拟完整 thread/turn 生命周期。
- [x] 实现 CodexAdapter 并在 connector 默认适配器集合中按安装检测注册；支持显式 `agent: "codex"`，保持新事项默认仍为 pi，直到阶段五。
- [x] start 路径：初始化进程 → thread/start 或 thread/resume → 持久化 sessionId 与返回的本地会话路径 → turn/start。会话信息持久化必须早于首次发送任务。
- [x] 将 StartSpec.onSession 兼容扩展为第三个可选参数 `{ sessionId?: string }`；由 WorkerManager 原子更新现有 worker 行的会话字段。已有 pi/Claude 两参数调用继续有效。
- [x] 每个 worker 保留当前 thread ID、活动 turn ID 和结算窗口；turn/steer 携带 expectedTurnId；无活动 turn 或活动 turn 已结束时，返回准确状态，不把同一输入重发到未知的新 turn。
- [x] prompt 使用 turn/start；中断使用 turn/interrupt，以后续最终通知确认中断结果；正常结束与中断竞争时，不把已完成任务重标为 aborted。
- [x] 把推理/工具事件归一化为现有 progress；只以 turn/completed 的 completed/interrupted/failed 状态结算。早到的事件在 started 前缓冲，重复最终通知不重复结算。
- [x] 每次 turn/start 设置 outputSchema；Codex 专用 developerInstructions 要求最终输出 Sig 报告 JSON，不复用要求调用 report 工具的 pi/Claude 提示。
- [x] JSON schema 覆盖现有 ReportPayload 字段，使用符合官方结构化输出要求的封闭对象；可选字段以 nullable 表达，接收后去除 null 并用 normalizeReport 校验。只有最终答案参与报告解析，commentary JSON 不算报告。
- [x] 维持 aborted → error → reported → unreported 的优先级；无有效报告交给既有 unreported 兜底，不为补报自动启动可能重复操作的任务。Git 事实来自现有采集器。
- [x] 写任务在 thread 创建、恢复和 turn 覆盖中保持完整访问与 never 审批；只读任务始终设置只读沙箱。只读 worker 禁用 MCP、Apps 和可绕过沙箱的外部执行入口，不能仅依赖提示词只读。
- [x] 沿用本机认证和 provider；显式 model 才覆盖。权限被本机管理策略拒绝时明确失败，不尝试绕过管理策略。
- [x] 不新增网页审批；意外的审批/交互请求依协议明确拒绝或取消，必要时结算为需要用户处理，不无限等待或伪造用户回答。
- [x] 跟随指令复用 WorkerManager 排队降级；followUp=false，images=false。阶段四前 history=false；其余能力仅在实际功能完成后开启。
- [x] 注册可派发前，为 Codex 会话建立格式分支，避免进入 pi 的 tail/relaunch/history 解析。阶段三完成前，崩溃对账明确报告恢复尚不支持，不自动重放或以错误解析结果新建会话。

### 验证与审查

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts test/codex-adapter.test.ts test/codex-manager.test.ts test/claude-manager.test.ts test/adjudication.test.ts test/worker-manager.test.ts
pnpm --filter @alexlikevibe/sig typecheck
pnpm --filter @alexlikevibe/sig build
```

断言显式派发、正常续接、运行中改向、中断、排队追加、错误分类、报告校验、重复通知、回调早于 prompt 持久化及只读权限参数。失败 turn 即使此前出现有效报告也必须判失败。只读外部工具限制必须有行为级测试，真实沙箱验证留到阶段五。

**出口：**说明阶段三前的恢复限制，记录审查结果，暂停并询问是否进入阶段三。

## 6. 阶段三：崩溃恢复与命令去重

### 实施清单

- [x] 在 codex-session.ts 实现 Codex 原生 JSONL 观察、当前运行窗口和最终状态识别；不修改 Codex 自己的记录格式或向其文件伪写 pi custom entry。
- [x] 在对外命令输入中加入可识别的 `[sig.command:<commandId>]` 文本标记；不暴露凭据。投递证据只认 user input 记录，忽略 assistant 引用、工具输出和以前运行窗口中的同名标记。
- [x] 沿用 CommandLog 的先持久化投递预期再发送不变式；根据 worker.agent 选择证据解析器。记录不完整、无法读取或证据范围不足时返回 ambiguous，不能由“未看到”推断未投递。
- [x] 使用现有 lastKnownEntryId 保存不透明 Codex 记录位置；位置必须绑定文件身份和内容证据，文件替换或截断不得复用为有效基线。
- [x] 已完成且有当前窗口有效报告的任务可补结算；活跃任务恢复为 lost 并按既有预算恢复。仅创建 thread、尚未投递任务的情况不可当成正在执行的工作。
- [x] 复用已有 sessionId 恢复 thread；缺失记录、会话找不到、provider 不匹配和认证问题明确失败，不静默 thread/start。
- [x] 覆盖 idle-cold、connector 重启、意外退出、watchdog 恢复与停止竞争，保持现有恢复预算和 worker 锁。
- [x] 扩展重新启动前的外部活动检测以识别 Codex 记录，保守拒绝近期外部写入。不得把现有只识别 pi 参数的 holder 检测当成完整的 Codex 会话锁保证。
- [x] 不确定的对外命令不自动重发。恢复动作使用评估当前状态的续接提示，不原样重派原命令；这不承诺任意 shell/tool 副作用严格 exactly-once。

### 验证与审查

新增 `test/codex-recovery.test.ts`，覆盖 thread 建立前、身份落盘后、发送前、发送后响应前、报告产生后和最终事件丢失等故障窗口。

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-recovery.test.ts test/codex-manager.test.ts test/commands.test.ts test/crash-recovery.test.ts test/reconcile.test.ts test/session-watch.test.ts test/e2e-restart.test.ts
pnpm --filter @alexlikevibe/sig typecheck
```

必须验证：重启仍映射原 thread；已投递命令不重复发送；不确定状态不伪装未投递；旧报告不结算新任务；文件半写入/替换、认证失败和会话缺失均有准确结果。若触及 steward sweep 或 ledger 生命周期方法，额外执行仓库 `verify-sweep-grid` 技能要求。

**出口：**记录故障注入及审查证据，暂停并询问是否进入阶段四。

## 7. 阶段四：网页会话历史

### 实施清单

- [x] 新增 `test/codex-history.test.ts`；从 thread/start、thread/resume 返回的可信本地记录路径读取历史，不接受云端命令传入任意路径。
- [x] full 模式复用 readFullSessionHistory 的分片和游标；summary 模式用 Codex 专用归一化，不进入 pi 历史解析。进程退出后仍能从本地记录读取。
- [x] 对缺失、不可读、被替换的文件及无效游标返回明确错误；半写入记录待下次补读，页面大小限制不截断原始记录。
- [x] 扩展 session-model.js 识别 session_meta、response_item、event_msg、turn_context 等 Codex 记录，展示用户/助手消息、工具参数与结果、压缩、用量和错误。未知记录保留 raw 展示。
- [x] 同一语义若同时出现在 response_item 和 event_msg 中，只展示一次主要消息，另一份原始记录仍可检查；不丢弃未知内容，也不将 Codex 记录误判为 pi 分支。
- [x] history=true 只在 summary/full 与网页消费链路完成后开启；保留现有受认证中继及离线不可读取的行为。

### 验证与审查

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-history.test.ts test/full-session-history.test.ts test/history-stream.test.ts test/session-history.test.ts
pnpm --filter @alexlikevibe/steward test test/ui-session.test.ts test/history-relay.test.ts
pnpm --filter @alexlikevibe/sig typecheck
```

验证：超大单条记录跨页重组、UTF-8/emoji、页间续读、半写入记录、无效游标、未知记录、工具调用/结果关联、重复语义处理、运行中追加与已结束进程读取。pi/Claude 展示不回归；离线或记录缺失不显示为成功的空历史。云端及普通日志不持久化原始记录。

**出口：**记录历史和网页审查结果，暂停并询问是否进入阶段五。

## 8. 阶段五：默认派发、文档与整体联调

### 实施清单

- [x] Dispatcher 的 Agent 选择顺序为：显式 input.agent → 已有事项最新 worker 的 agent → 新事项 codex。没有可沿用 worker 的事项按新事项默认处理。
- [x] 机器候选只来自实际上报支持所选 Agent 的机器；无可用 Codex 时明确拒绝并提示修复/安装或选择其他 Agent，不自动改派 pi。
- [x] 将“新事项默认值”与“旧数据/旧协议兼容值”分开。历史 worker.agent 缺失、旧机器 agents 为空、旧 start_worker 未带 agent 时继续按原 pi 语义；禁止全局替换所有 pi 字符串。
- [x] 更新 steward 工具说明和提示中的默认 Agent 表述，保留显式选择、同 Agent 续接及跨 Agent 接力规则，不修改 steward 模型。
- [x] 为 dispatch、continuation、离线排队/切换和重试增加回归用例。更新 eval fixture 的机器能力，使支持 Codex 的测试世界真实上报 Codex，不能为通过测试放宽运行时能力过滤。
- [x] 更新根 README、connector README 和连接/使用说明的中英文版本；说明所需安装与认证、最低版本、默认行为、权限、模型配置和限制。
- [x] 新增唯一编号的中英文 ADR，明确修订 ADR-0001 decision 3；更新相关设计文档中过时的 Codex 未接入描述，不改变其他 ADR 决定。
- [x] 运行确定性测试、类型检查、构建及完整 routing eval；对必要变更做独立审查或系统性的逐项 diff 审查。
- [ ] 完成真实 Codex 联调：写任务产出变更和报告；只读任务尝试写入被拒；运行中改向；中断后续接；空闲回收后续接；connector 重启恢复；网页可读取完整历史；缺少 Codex 的机器给出准确提示。

### 最终验证

```sh
pnpm --filter @alexlikevibe/steward test test/dispatch.test.ts test/offline-dispatch.test.ts test/ui-session.test.ts test/history-relay.test.ts
pnpm --filter @alexlikevibe/steward eval:routing:selftest
pnpm test
pnpm typecheck
pnpm --filter @alexlikevibe/sig build
pnpm --filter @alexlikevibe/steward eval:routing
git diff --check
```

完整 routing eval 的门槛沿用仓库规定：wrong-route <2%、missed-ask <3%、unnecessary-ask <15%。需要真实模型凭据，selftest 或子集结果不能替代完整评估。不得输出或提交凭据；缺凭据、真实二进制或平台条件时明确记录“未验证”，不声称全部通过。真实 macOS 联调不能替代 Linux 已验证的声明；没有 Linux 环境时在报告中标明限制。

**出口：**完成最终 diff 审查并汇报范围、验证、遗留限制及进度表。真实联调和必需评估未通过前不标记整体完成。不部署、不发布、不 push、不创建 PR。

## 9. 环境前提与已知风险

- 计划调研时，`/opt/homebrew/bin/codex` 指向 npm 安装的 @openai/codex 0.124.0，但原生可执行文件缺失，`codex --version` 和 `codex app-server --help` 均报 ENOENT。这是当时的环境观察。随后已于 2026-11-26 查明 macOS 将旧二进制移到废纸篓，并更新至官方 0.172.0，详见阶段一后的“本机 Codex 安装修复记录”；新会话仍须重新检测。
- fake app-server 可独立覆盖阶段一至四的自动化测试；真实联调前需要修复 Codex 安装并有可用认证。修复是实际安装完整的官方包并再次验证，不修改测试把损坏安装当成可用。
- 本计划不授权读取/打印认证文件内容。认证错误直接提示用户在本机修复；不通过云端转存 token。
- 首选复用现有数据库字段、云端消息和历史分片协议。若验证证明必须引入数据库迁移或扩展云端协议，先给出具体原因及最小修订，取得用户对计划变更的确认，不能静默扩围。
- 阶段内必要实现调整可自行处理；改变默认 Agent、权限、数据边界、功能范围或阶段批准规则必须先与用户确认。

## 10. 阶段执行记录

以下记录随实施追加。没有测试输出支持的项目不得记为通过。填写命令退出码、关键结果及当前分支/提交或工作区标识，不保存敏感输出。

### 阶段一记录

状态：已完成；已审查并修复。日期：2026-11-26（Asia/Shanghai）。进入阶段二批准：已获得（2026-11-26，用户原意：“执行阶段二”）；本次仅批准阶段二。

工作区：`feat/codex-app-server-phase1`，基线提交 `02d15f5`；改动未提交。保留了执行前已有的未跟踪计划文档。未 commit、push、创建 PR 或部署。

改动：
- 新增 `apps/connector/src/codex-process.ts`：最低稳定版本 0.124.0 的安装检测（默认 5 秒、失败不报可用）；stdio JSONL 客户端、initialize → initialized、必需握手字段检查、递增 ID、通知/服务端请求分派、未知请求 -32601、RPC 错误与超时、不自动重发。
- 严格 LF 分帧、跨 chunk UTF-8、乱序与迟到响应处理；畸形消息/截断 EOF 终止连接；所有 pending 及其计时器在连接失败/停止时清理。
- 默认关闭 stdin 后等待 3 秒；关闭前及强杀前捕获 descendant 身份快照，复用 listDescendants/killOrphans。环境复用 childEnv，合并 override 后过滤 SIG_*；继承代理。不记录 stdout；stderr 按完整行脱敏，超长诊断行丢弃，内存/文件有界。
- 新增 `test/fake-codex.mjs` 和 `test/codex-process.test.ts`。fixture 对照官方 `rust-v0.124.0` 的 `jsonrpc_lite.rs`、`protocol/v1.rs`，不依赖认证。

测试与验证（仓库根目录）：
- 基线 `pnpm --filter @alexlikevibe/sig exec vitest run test/pi-process.test.ts`：退出码 0，9 项通过。
- 测试先行：新增协议套件首次退出码 1（客户端模块尚不存在）；握手兼容性回归在修复前退出码 1（错误接受空响应）；停止期间创建子进程回归在修复前退出码 1（残留进程存活）。失败用例中产生的子进程已清理。
- `pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts`：退出码 0，30 项通过。包含检测、握手拒绝/超时/不兼容、UTF-8 分包、多条消息、乱序、未知请求/通知、畸形行、迟到响应、默认 RPC 超时、进程退出/EOF、重复停止、detached 子进程、宽限期新生子进程、环境过滤和日志脱敏。
- `pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts test/pi-process.test.ts test/claude-manager.test.ts test/worker-manager.test.ts`：退出码 0，4 个文件、66 项测试通过（其中 Codex 30 项）；无未处理 promise。仅有既有 Node SQLite experimental 警告。
- `pnpm --filter @alexlikevibe/sig typecheck`、`pnpm --filter @alexlikevibe/sig build`：均退出码 0；类型检查和现有 connector 构建通过。
- whitespace 检查：`git diff --check` 退出码 0；对 4 个新增/未跟踪文件另执行 `git diff --no-index --check /dev/null <file>`，均无空白诊断（no-index 的退出码 1 表示新文件差异），校验脚本退出码 0。

审查：主代理逐项核对阶段一需求、协议源码、异常路径和凭据边界，并使用独立审查子代理。发现并修复：握手缺少必需响应字段校验；停止窗口内新生子进程未进入最初快照（强杀前再次枚举）；exit/EOF 顺序不固定，测试接受两种连接终止原因。独立审查已复核修复并再次运行 30 项 Codex 测试，全部通过，无阶段一阻塞项。没有改动既有 Agent 的派发/默认值、worker 数据库或 steward 生命周期逻辑。

限制与下一步：
- 阶段一结束时本机 Homebrew 路径的 Codex 因原生二进制缺失报 ENOENT；随后按用户单独授权完成安装诊断和修复（见下方记录），并通过 macOS 上的真实握手验证。阶段五任务/权限/恢复/历史整体联调及 Linux 验证仍未执行。
- 意外退出后，已经被系统重新托管且未进入快照的 detached 子进程，无法靠退出后的枚举追溯。阶段二注册 Agent 时必须衔接 WorkerManager 现有 descendant 快照/孤儿清理；本阶段仅完成客户端显式停止清理，不新增调度/持久化职责。即使双快照也不承诺捕获最后一次快照与退出之间瞬时产生的 detached 进程，这与现有快照机制边界一致。
- 阶段一客户端尚未注册为可派发 Agent，构建通过验证现有 connector 打包；新增模块由类型检查和子进程测试直接验证。
- 下一阶段为“任务执行与结构化报告”，当前未开始；只有用户明确批准才执行。

### 本机 Codex 安装修复记录（阶段一后独立授权）

日期：2026-11-26（Asia/Shanghai）。用户要求查明并解决原生程序缺失，随后确认 macOS 显示 Codex 恶意软件提示；本次未授权或执行阶段二。

原因与证据：
- 本机有两套 npm 全局安装：`/opt/homebrew/bin/codex` 原为 0.124.0；nvm Node v22.23.3 下为可运行的 0.172.0。当前终端及已有 Sig launchd plist 的 PATH 均优先 nvm。
- 旧平台依赖 `@openai/codex-darwin-arm64` 已安装，package.json 与 rg 存在，但 `vendor/aarch64-apple-darwin/codex/codex` 缺失，JS 入口因此 spawn ENOENT。官方 npm 源的 0.124.0-darwin-arm64 tarball 实际包含 179944192 字节主程序，排除发布包漏打包。
- 首次按原版本重装（退出码 0）后，首次执行再次被终止且文件被移除。系统 `syspolicyd` 在 21:06:36 的日志明确记录 `Attempting to move malware to trash` 与 `Successfully moved malware to trash`，目标标识为 codex；与用户看到的系统提示及文件消失一致。根因为 macOS 恶意软件防护移除旧主程序。具体检测规则、是否误报尚无证据，不能断言。

修复：从官方 registry 将 Homebrew 前缀下的旧版更新至与可用 nvm 安装相同的 0.172.0：

```sh
npm install --global --prefix /opt/homebrew @openai/codex@0.172.0 --include=optional --registry=https://registry.npmjs.org/ --fetch-retries=1 --fetch-timeout=30000
```

命令退出码 0，更新两个包。未修改安全防护设置、隔离属性、认证文件、Codex 模型/provider 配置、shell PATH 或运行中的 Sig 服务。

验证：
- 新主程序存在（304630320 字节）；`codesign --verify --strict --verbose=2 <native-binary>` 退出码 0，签名有效。
- `spctl --assess --type execute` 退出码 3，提示代码有效但不是 app；该 CLI 检查不计为安全评估通过，也未用任何绕过措施。
- `/opt/homebrew/bin/codex --version` 和当前 PATH 的 `codex --version` 均退出码 0，均为 0.172.0；旧路径 `codex app-server --help` 退出码 0。
- 通过阶段一 `detectCodex` 对两个入口检查，均返回 installed=true、version=0.172.0。
- 用阶段一 CodexProcess 分别启动两个入口，真实 initialize → initialized 握手均通过，close 后 root 进程均已退出。未创建 thread、发送任务或执行模型调用，不代表阶段五整体联调通过。
- 修复后 `pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts` 退出码 0，30 项通过。两套安装的主程序 SHA-256 相同，执行后文件仍存在。

本条安装修复记录完成时阶段二尚未开始；后续批准和实施结果见下方阶段二记录。

### 阶段一真实 Codex 补验记录

日期：2026-11-26（Asia/Shanghai）。用户要求补验此前因原生文件缺失而未执行的步骤。范围为阶段一安装检测、实际 stdio 握手/RPC 与停止清理；本次未授权阶段二。

执行环境：`feat/codex-app-server-phase1`，基线 `02d15f5`；macOS arm64、Node v22.23.3、pnpm 10.33.0。实际验证版本为 Codex 0.172.0，分别使用当前 PATH 的 `codex`（nvm 安装）和 `/opt/homebrew/bin/codex`。没有再次运行被 macOS 拦截的 0.124.0；该版本仍仅作为 fake fixture 的协议定义基线，不把此次结果称为 0.124.0 真实执行验证。

真实程序验证：从仓库根目录以 `node --experimental-transform-types --input-type=module` 执行一次性断言脚本，直接导入阶段一 `CodexProcess`、`detectCodex`、`listDescendants` 和 `pidAlive`；退出码 0，共 **18/18** 项通过（两个入口各 9 项）。使用默认的初始化/RPC 超时和默认关闭窗口，只有第 9 项显式传入零宽限期。

| 补验项 | PATH/nvm 入口 | Homebrew 入口 |
| --- | --- | --- |
| 真实 detectCodex，installed=true、version=0.172.0 | 通过 | 通过 |
| initialize → initialized 成功握手 | 通过 | 通过 |
| 握手后调用基线只读 RPC `configRequirements/read`，校验返回对象形状 | 通过 | 通过 |
| 同时发出 4 个上述 RPC，全部完成 | 通过 | 通过 |
| 请求未知方法 `sig/phase1UnknownMethod`，收到真实服务端错误并转换为 CodexRpcError | 通过，错误码 -32600 | 通过，错误码 -32600 |
| 错误响应后再次调用只读 RPC，连接仍可用 | 通过 | 通过 |
| 重复 close；root 和关闭前快照中的原生子进程均退出；关闭后 RPC 拒绝 | 通过 | 通过 |
| 外部 SIGTERM 后 waitExit 完成、RPC 拒绝、root/原生子进程均退出 | 通过 | 通过 |
| close(0) 后 root 和快照中的原生子进程均退出 | 通过 | 通过 |

`configRequirements/read` 的无参数形式对照官方 `rust-v0.124.0` 的 `protocol/common.rs`。未打印其返回内容、原始会话或凭据，未创建 thread/turn、发送任务或调用模型；未改变默认 Agent 或注册可派发适配器。真实服务端的未知客户端方法错误码 -32600 与本客户端对未知服务端请求返回的 -32601 属于两个不同方向，均按各自协议处理。

本轮仓库验证（均从根目录执行）：
- `pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts`：退出码 0，30/30 项通过；继续覆盖真实程序不便确定性注入的握手拒绝、畸形报文、分包、乱序、超时/迟到响应、未知服务端请求及停止宽限期中新生子进程等故障场景。
- `pnpm --filter @alexlikevibe/sig typecheck`：退出码 0。
- `pnpm --filter @alexlikevibe/sig build`：退出码 0。
- 记录更新后运行 `git diff --check`，并显式检查此未跟踪计划文件的 whitespace：无空白错误。

审查与结论：核对阶段一实施清单和验证输出，未发现新的阻塞项；本次仅更新记录，没有修改生产实现。阶段一此前受安装损坏影响的真实程序验证已补齐。阶段五任务执行、权限、恢复、历史等整体联调及 Linux 验证仍未执行；阶段二继续暂停，等待明确批准。

### 阶段二记录

状态：已完成；独立规范/质量审查及修复复核通过。日期：2026-11-26（Asia/Shanghai）。阶段二批准：用户明确要求“执行阶段二”；进入阶段三批准：已获得（2026-11-27，用户原意：“执行阶段三”）；仅授权阶段三。

工作区：`feat/codex-app-server-phase1`，基线提交 `02d15f5`，阶段一和本阶段改动均未提交。保留既有计划及阶段一文件；没有 commit、push、PR、部署或发布。

实现：
- 新增 `codex-adapter.ts`、`test/codex-adapter.test.ts`、`test/codex-manager.test.ts`，扩展 `fake-codex.mjs`。安装检测通过后默认适配器集合增加 Codex，增加可注入 codexCommand 测试入口；pi 保持默认，已有 Claude 安装检测测试显式传入缺失的 Codex 路径以保持确定性。
- 每 worker 一个 CodexProcess。thread/start 或 thread/resume 返回官方 thread ID 和非空绝对记录路径后，通过 onSession 第三个可选 metadata 参数将 sessionId/path 原子更新到现有 worker 行，再发送首个 turn/start。没有数据库迁移或云端协议扩展。持久化失败或用户已停止时不发送任务。
- 支持正常热/冷续接、带 expectedTurnId 的 steer、等待最终 turn/completed 确认的 interrupt、默认 followUp=false 的管理层排队降级。每轮设置封闭 outputSchema，缺省可选字段使用 null 并在接收后移除；专用 developerInstructions 要求最终 JSON 报告。只接受 final_answer 或基线兼容的无 phase/null agentMessage；commentary/未知 phase 不作为报告。失败优先于先前有效报告，重复终态不重复结算，Git 事实沿用现有采集器。
- 提前到达的通知在 turn ID 确认前缓冲，manager 在 started/resumed 发布前缓冲 worker 事件；避免开始响应晚于结束事件时覆写结算。无法确认 turn/start 接受状态时关闭进程，返回 delivery_uncertain 并将 worker 标 broken，禁止下一条输入自动冷续接到未知 turn。
- 写任务在线程创建/恢复及每轮 turn 均使用完整访问和 never 审批；仅显式 model 才覆盖模型，不改本机 provider。只读任务检查对应 cwd 的配置，逐个关闭 MCP server（包括需引用的名称），关闭 Apps、插件、代理派生、浏览器/计算机、hooks、图片生成、技能 MCP 自动安装等外部入口，关闭 web_search 和 legacy notify。基线所选 profile 的 features/web_search 同样覆盖，保留其 model/provider。审批请求明确 decline，其他交互请求通过协议错误拒绝。不扩大本机策略允许的权限。
- history/images/followUp 能力关闭。Codex 不进入 pi 的历史、tail 或命令证据解析；崩溃命令保持 ambiguous。意外退出、重启对账、watchdog 恢复显式报告 recovery_not_supported，不自动重放。正常 idle-cold 会话按官方 ID 续接，缺会话不回退 thread/start。Codex worker 不允许复用为另一权限 mode，避免旧持久化 mode 在冷续接时恢复错误权限。

测试先行与审查修复：
- 首批 manager 回归 11 项失败，复现 thread ID 未提前落盘、早到结算顺序错误、历史误返回成功和原生记录被当 pi 恢复证据；适配器首批测试因模块尚未实现失败，之后实现到通过。
- 独立适配器审查发现并修复：正常完成后退出误报 crash；turn/start 响应丢失后仍能追加任务；interrupt ACK 先于最终正常完成的竞争；空/缺失 session path 和空 turn ID；未知 phase 被采纳；只读外部入口和 legacy notify 未完全关闭；所选 profile 重新启用被禁功能。对应失败回归已确认后再修复。
- 独立 manager 审查发现并修复：热 resume 与并发 send 覆盖缓冲；冷续接迟到 start 覆写用户 stop；watchdog 的停止竞争；热 prompt 的投递不确定处理覆写 stop；process_exit 孤儿清理的停止竞争。新增可控延迟回归均先失败、修复后通过。主代理另补权限 mode 复用保护及真实 adapter+fake 子进程的端到端 manager 派发/冷续接用例。
- 适配器独立复核 26/26 通过；随后又补充旧 turn 正常完成、新 turn 已开始而 interrupt ACK 迟到的回归，已复现并改为同步捕获目标 turn 的最终状态，27 项适配器测试通过，manager 最终独立复核 25/25 通过；规范和质量均无剩余阻塞项。主代理核对 diff、阶段边界、凭据处理和实际命令输出，没有用代理结论替代验收。

验证（仓库根目录，最终版本）：

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-process.test.ts test/codex-adapter.test.ts test/codex-manager.test.ts test/claude-manager.test.ts test/adjudication.test.ts test/worker-manager.test.ts
pnpm --filter @alexlikevibe/sig exec vitest run test/commands.test.ts test/crash-recovery.test.ts test/reconcile.test.ts test/session-watch.test.ts test/e2e-restart.test.ts test/claude-adapter.test.ts
pnpm --filter @alexlikevibe/sig typecheck
pnpm --filter @alexlikevibe/sig build
git diff --check
```

前两条均退出码 0，分别 6 文件/125 项、6 文件/60 项通过，共 **185 项**。typecheck、build 和 git diff --check 均退出码 0。显式对新增/未跟踪文件运行 no-index whitespace 检查，无空白错误。仅有 Node SQLite/Transform Types experimental 提示和既有构建体积提示，不影响退出码。

真实程序补充检查：以 Node 的 TypeScript transform 运行一次性脚本，Codex 0.172.0 使用临时 CODEX_HOME/cwd；临时配置包含会写检测文件的 MCP server、notify 及启用的外部 feature。真实 readonly thread/start 接受限制配置，获得官方 ID 和绝对记录路径；在 onSession 回调故意停止，确认没有 turn/start/模型调用、没有外部检测文件、没有残留 adapter 进程，最后清理临时目录。首次 probe 使用基线 legacy profile 语法，被新版 0.172.0 明确拒绝（已移除此语法）；改用新版可接受的基础临时配置后通过，未修改生产配置或绕过错误。基线 profile 覆盖由确定性行为 fixture 验证，不宣称旧 profile 已在新版真实运行。

限制与下一阶段：
- 阶段三前 Codex 的异常恢复、原生投递证据和外部会话活动检测尚未实现；未知投递不会自动重发。worker 异常状态需要人工检查；正常结束后的续接已实现。
- 阶段四前 summary/full 网页历史均明确不可用，不能当成功的空记录；不建立云端原始会话档案。
- 真实模型任务、只读沙箱中写入尝试被拒、运行中改向/中断、恢复和网页全链路，以及 Linux，仍留对应后续阶段/阶段五验证。上面的 thread/start smoke 不能替代这些验证。
- 下一阶段为“崩溃恢复与命令去重”，未开始，只有用户明确批准后才执行。

### 阶段三记录

状态：已完成；独立规范/质量审查及修复复核通过。日期：2026-11-27（Asia/Shanghai）。批准依据：用户明确要求“执行阶段三”；进入阶段四批准：已获得（2026-11-30，用户原意：“执行阶段四”）；仅批准阶段四。

工作区：`feat/codex-app-server-phase1`，基线 `02d15f5`，保留阶段一、二既有改动和未跟踪计划。全部阶段改动仍未提交；未 commit、push、PR、部署或发布。

实现：
- 新增 `src/codex-session.ts`、`test/codex-session.test.ts`、`test/codex-recovery.test.ts`；扩展 adapter、原生 fixture、WorkerManager 和 CommandLog。沿用现有 sessionId/sessionFile/lastKnownEntryId 字段，无数据库迁移、云端协议扩展或全局配置修改。
- 只读观察 Codex 原生 JSONL；记录位置绑定设备、inode、字节偏移及完整前缀 SHA-256。恢复期间同一不透明字段保存双锚点：任务前运行基线和已观察记录尾部；两个锚点均校验身份/内容/范围。反复构造不嵌套，二次重启不丢原运行窗口，也不将等待期间外部写入静默收为自身记录。
- 新 thread 尚未生成记录时保存绑定官方 thread ID 的 pending 游标；后续必须以匹配的 session_meta 验证。缺失、无法读取、半写入、未知证据不足、替换、截断或前缀改写均不证明未投递。
- 首次任务、prompt、steer 和 resume 的输入使用独立首行 `[sig.command:<commandId>]`。只以对应基线之后、当前窗口中的实际 user input 为证据；助手/工具引用、正文引用和以前窗口的同名标记均不作为投递证明。expectMarker 先持久化再发送；steer 只记录命令比较位置，不推进当前运行窗口起点。崩溃命令分别恢复为 delivered/not_delivered/ambiguous，不自动重发不确定命令。
- 根据当前原生窗口识别 thread-only 未开始、活跃任务和带有效最终报告的完成任务。补结算要求匹配 turn 的 task_complete，且 last_agent_message 与当前最终助手文本一致；error/abort 保持失败优先。最终答案之后若出现 hook 用户/开发者提示、非最终助手消息、工具或压缩活动，旧候选失效，直到出现新的最终答案。
- 重启、意外退出和 watchdog 按既有预算、worker 锁和 descendant 清理流程恢复官方 thread；仅使用先检查文件/Git 状态的评估式续接提示，不重派原任务文本。thread/记录缺失、身份或已知 provider 不匹配、认证失败明确失败，不静默新建 thread。新增本地可选 resumeSessionFile 参数用于恢复前校验；兼容旧 Agent 调用。
- 冷续接、恢复和 watchdog 持锁检查原生文件与外部活动。已有恢复 checkpoint 的外部追加不被再次启动吸收；近期判定同时检查 payload 时间与文件 mtime，旧/未来 payload 时间不能掩盖新写入。活跃热 turn 的手动 resume 在修改基线、状态和恢复预算之前拒绝。
- Codex 的实时结算和补结算均保留运行基线，直到报告/结束事件完成持久化，再同步更新 idle 和终态游标。事件落盘中断后重启仍可补齐，不重新执行任务。

测试与审查修复：
- 首批 recovery 测试先因原生模块缺失失败；随后 7 个行为回归复现阶段二的恢复禁用/原生证据隔离缺口，再实现到通过。
- 新增覆盖 thread 身份落盘前、已建立身份但发送前、投递后响应未持久化、报告已产生、最终通知丢失等窗口；包含真实 fake 子进程 SIGKILL、CommandLog 仍为 sending 的重启去重及同一官方 thread 上的评估式续接。原任务 user input 只出现一次。
- 独立审查发现并修复：lost、热 resume 和 watchdog 提前推进运行基线导致二次崩溃丢失工作；已 lost 的再次启动吞掉 backoff 期间外部写入；watchdog 绕过活动检查；活跃热 resume 改坏状态/基线和预算；补结算或实时结算提前关闭基线导致事件落盘中断后遗失结算。
- 原生解析审查发现并修复：错误/中断被后续 task_complete 覆盖；最终文本不一致仍补旧报告；复合游标只检查任务起点而遗漏已观察前缀的替换/截断；Limited 历史下最终答案后的 hook/工具续作可能复用旧候选。上述回归先复现失败，再修复到通过。
- 子进程故障集成还发现 fake 把 App Server 输入的 type=text 原样写成原生消息，已改为官方原生 type=input_text；没有放宽生产解析器掩盖 fixture 问题。临时调试输出已移除。
- 原生/适配器和 manager/commands 各自完成独立规范、质量审查与复核，无剩余已识别阻塞项。主代理核对 diff、边界和实际验证输出；最后补齐两种事件落盘中断回归后，独立 manager/recovery 复验 51/51 通过。

协议依据：`rust-v0.124.0` 的 `protocol.rs`、`models.rs` 和 [`codex-rs/rollout/src/policy.rs`](https://github.com/openai/codex/blob/rust-v0.124.0/codex-rs/rollout/src/policy.rs)。已核实默认 Limited 记录保留 TurnStarted/TurnComplete/UserMessage/AgentMessage/TurnAborted（wire 名 task_started/task_complete，并兼容 turn_started/turn_complete），无需实验性完整历史或分页 API。Error 在 Limited 中可能省略，因此完成文本一致性和最终答案后的活动失效规则必须保持保守。

最终验证（仓库根目录）：

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-recovery.test.ts test/codex-manager.test.ts test/commands.test.ts test/crash-recovery.test.ts test/reconcile.test.ts test/session-watch.test.ts test/e2e-restart.test.ts
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-session.test.ts test/codex-process.test.ts test/codex-adapter.test.ts test/claude-manager.test.ts test/adjudication.test.ts test/worker-manager.test.ts test/watchdog.test.ts test/claude-adapter.test.ts
pnpm --filter @alexlikevibe/sig typecheck
pnpm --filter @alexlikevibe/sig build
git diff --check
```

两组测试均退出码 0：分别 7 文件/97 项、8 文件/174 项，共 **271 项**。typecheck、build 和 git diff --check 均退出码 0；对未跟踪文件另执行 no-index whitespace 检查，无空白错误。仅有既有 Node SQLite/Transform Types experimental 及构建体积提示。

真实原生记录验证：使用真实 Codex 0.172.0、临时 CODEX_HOME/cwd 和 localhost 模拟 provider；本地接口返回固定 401，不访问外部模型或读取本机认证文件。实际生成的 session_meta/event_msg/response_item/world_state/turn_context 记录完整，原生解析确认 user marker 已投递，adapter 以 error 结算。最后关闭进程/本地服务并删除临时目录。此检查证明真实记录格式与投递证据兼容，不代表用户账号认证可用，也不替代阶段五完整联调。

边界与下一阶段：
- 恢复观察设置 64 MiB 上限；超过上限或证据不完整时保守 ambiguous/拒绝自动继续，不伪装未投递。只读读取原生记录，不修改 Codex 格式或追加 pi custom entry。
- 本机 worker 锁、已知 descendant 和原生文件比较提供现有范围内的保护；App Server 的 argv 不暴露 thread ID，不能把 pi 参数检查或上述活动观察当作跨应用完整会话锁。
- 沿用现有事件补写语义：进程若恰好在报告与结束事件的独立持久化之间崩溃，补写可能重复报告；不会因此重放用户任务。本方案不承诺任意 shell/tool 副作用严格 exactly-once。
- 未触及 steward sweep、ledger 生命周期方法或相关表结构。网页历史能力仍关闭，阶段四未实施；新事项默认仍为 pi。真实外部模型下的全链路任务/权限/恢复/网页及 Linux 验证仍留阶段五。
- 下一阶段为“网页会话历史”，必须获得用户明确批准后执行。

### 阶段四记录

状态：已完成；connector 和 UI 的独立规范/质量审查、修复复核通过。日期：2026-11-30（Asia/Shanghai）。批准依据：用户明确要求“执行阶段四”。进入阶段五批准：未获得，暂停等待用户批准。

工作区：`feat/codex-app-server-phase1`，基线 `02d15f5`；保留既有阶段一至三改动。全部改动仍未提交，未 commit、push、PR、部署或发布。

实现：
- 新增 `apps/connector/src/codex-history.ts`、`test/codex-history.test.ts`。WorkerManager 仅从已持久化的官方 sessionFile/sessionId 读取；不接受历史请求传入路径，agent 进程已结束时仍可读取。缺失、不可读或线程身份不符明确返回 history_unavailable，网页走错误展示路径，保留 pi/Claude 原有等待语义。
- full 模式复用 readFullSessionHistory 的完整行分片及游标；共享读取器只新增可选的完整行观察回调和位置读取辅助函数，旧 pi/Claude 默认输出不变。Codex 游标额外绑定格式、thread ID、设备/inode、完整行位置及前缀 SHA-256，每条 fragment 的 nextCursor 和页面 cursor 均可独立续读。
- summary 模式原生归一化用户/助手消息和工具摘要，保留未知记录预览，不进入 pi 解析器。摘要按 turn 和来源配对消息，保留不同轮次相同文本；大记录只缩短摘要显示，full 记录保持完整。每条摘要也带原生 nextCursor，支持中继分块中途重连；预算计入游标开销。
- 半写入行留在原位置待后续补读；UTF-8/emoji 分包与记录跨页重组不截断原始内容。检测被替换/截断/改写、无效或跨模式游标、full 内外位置不一致、非行边界伪造位置。读取的实际完整行快照以及初次验证的线程头均在返回前复核，拒绝“改写＋追加”竞争，正常追加仍可继续读取。
- session-model.js 识别原生 session_meta、response_item、event_msg、turn_context、压缩、推理、用量、错误、工具调用/参数/结果；未知字段和记录保留完整 raw。Codex 不参与 pi 树分支判断。原生图片只允许既有 raster data URL 白名单，其他内容保留 raw，不新增远程资源获取。
- 网页每个会话使用有状态描述器，跨页/增量读取配对 event/response 的同义表示，另一份记录仍可展开原文。不同 turn、重复文本、commentary/final 保留区别；多段文本按换行配对。后到的 shell/MCP 失败信息合并到唯一主结果并更新已有调用卡/独立结果卡；后到调用不重复绘制同一结果。
- 完整但损坏的 JSON 行也保留组装后的原文供检查，不只显示 parse 错误码。继续复用文本节点、安全 markup 和既有图片检查；没有新增 innerHTML 或持久缓存。
- summary/full、网页消费及受认证中继链路完成后启用 Codex history=true；images/followUp 不变。云端仅使用既有内存中继和背压/ACK，历史不进入命令表、普通日志或云端存储。新事项默认 Agent 未改变。

测试先行与审查修复：
- 首批 Codex history 测试因原生历史模块尚未实现失败，再实现到通过。测试覆盖超大单条 JSONL 跨页、UTF-8/emoji、页面大小、半写入续读、运行中追加、进程结束后读取、记录缺失/身份不符、未知记录和双份语义。
- connector 独立审查复现并修复：summary 中间传输块使用 L<byte> 而不能续读；full 内外 byte 不一致被接受；同次读取的“先读旧内容、后改写并追加”导致签发新内容游标。主代理另补非行边界摘要游标、线程头在身份校验后/原始读取前改变的回归。对应测试先失败后修复，保留纯追加的正向回归。
- UI 独立审查复现并修复：先到的原生工具输出被视为成功，后到执行失败事件却被去重，导致主卡误显成功。修复为错误状态合并与已绘制结果更新，原始记录不丢失。另补多段消息配对及畸形 JSON 原文保留，两项均先复现失败再修复。
- connector 最终独立审查复验 4 文件/51 项通过；UI 最终相关测试为 3 文件/82 项，另对损坏行原文修复独立复核 2 文件/72 项通过。规范/质量无剩余已识别阻塞项。主代理核对 diff 与输出，没有以代理口头结论替代验收。

最终验证（仓库根目录）：

```sh
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-history.test.ts test/full-session-history.test.ts test/history-stream.test.ts test/session-history.test.ts
pnpm --filter @alexlikevibe/steward test test/ui-session.test.ts test/history-relay.test.ts test/ui-modules.test.ts
pnpm --filter @alexlikevibe/sig exec vitest run test/codex-adapter.test.ts test/codex-manager.test.ts
pnpm --filter @alexlikevibe/sig typecheck
pnpm --filter @alexlikevibe/steward typecheck
pnpm --filter @alexlikevibe/sig build
git diff --check
```

前 3 条均退出码 0，分别 **51、82、56 项，共 189 项测试通过**；包含计划要求的 UI/history-relay 两套及额外 shipping/adapter/manager 回归。两个 package 的正式 typecheck、connector build 和 git diff --check 均退出码 0。对未跟踪文件另做 no-index whitespace 检查，无空白错误。

额外直接执行 steward 的 tsc 时曾因未生成 Wrangler runtime/binding 类型失败；按仓库正式 typecheck 脚本生成已忽略的 worker-configuration.d.ts 后通过，未修改业务代码消除该准备步骤问题。测试仍有第三方包 source map 缺源和 Node experimental 提示，不影响退出码。

真实记录链路检查：真实 Codex 0.172.0 使用临时 CODEX_HOME/cwd 和 localhost 固定 401 模拟 provider，未访问外部模型或读取本机认证文件。进程结束后以 4096 字节预算读 full，经过 **27 页、10 条原生记录**，同一网页 assembler/describer 完成重组，所有节点识别为 Codex、每条 raw 可检查，UTF-8 用户消息和 summary 均可读取。随后关闭进程/本地服务并清理临时目录；没有发布或部署。这验证真实本地记录到网页模型的消费链路，不代替真实已部署浏览器和外部模型的整体联调。

限制与下一阶段：
- full 读取沿用共享读取器的单条记录约 256 MiB 上限，超出显式拒绝，不截断成成功记录；页面预算限制分片大小，不限制整个会话。摘要文本使用既有协议的有界预览，完整内容通过 full/raw 查看。
- 会话很长时前缀完整性检查需要重读已消费前缀；内存按单条记录和页面有界，不建立本地/云端原始历史副本。网页沿用先读前向记录、自动加载 64 MiB 后由用户决定继续的行为。
- 离线错误与认证中继保持原链路；此阶段没有新增离线档案或浏览器持久缓存。只展示 Codex 实际写入的记录，未被原生 Limited 日志记录的事件不能凭空补造。
- 新事项默认仍为 pi。默认派发、ADR/安装文档、完整 routing eval、真实外部模型/权限/恢复/网页与 Linux 联调仍留阶段五；未提前执行。
- 下一阶段为“默认派发、文档与整体联调”，必须获得用户明确批准后执行。

### 阶段五记录

状态：执行中（2026-11-30，Asia/Shanghai）。用户明确批准“执行第五阶段，按文档完成实施、审查和验证”，沿用当前未提交工作区。启动时 22 个交接快照文件 SHA-256 全部匹配；Codex 0.172.0、Node v22.23.3、pnpm 10.33.0 已重新检测。实施、独立规范/质量审查、最终全量与下述真实 macOS 联调已通过；整体完成：否（已部署网页/Linux 尚未验证）。

实现与审查：
- Dispatcher 分离 DEFAULT_AGENT=codex 和 LEGACY_AGENT=pi；显式选择优先，其次沿用最新 worker，缺旧值按 pi；无 worker 才用 codex。机器按目标 Agent 严格筛选，拒绝不建 Thread；不修改 steward 模型。
- 离线 offer 固定已选 Agent，候选和按钮重试继续按能力过滤；没有合适替代机器时保留原 held 命令。旧 pi 下行仍可省略 agent，connector 旧消息兼容保持不变。
- 更新工具字段说明/角色提示、真实声明 Codex 能力的测试与 eval fixture、网页精确断言。handoff 空 Agent 归一 pi，避免旧会话被误判为跨 Agent。
- 根 README、connector README、agent-connect、usage、connector-pi 和 connector-do-protocol 中英文更新；新增唯一编号 ADR-0013 修订 ADR-0001 decision 3。保留既有历史 ADR 编号。
- 默认/继承回归先 3 fail；空 Agent handoff 回归先 2 fail；修复后 dispatch/offline/handoff/网页相关 5 文件 79 项通过。独立审查复验 handoff 18/18，通过后修正文档参数表与 pi 兼容措辞，无剩余已识别阻塞项。

已确认的最终验证：
- 指定 dispatch/offline/ui-session/history-relay：4 文件 83 项通过，退出码 0。
- routing selftest：退出码 0，selftest OK。
- 正式根 `pnpm typecheck`：所有 workspace 包通过，退出码 0；保留原 tsconfig noEmit 变更，Wrangler 类型为忽略产物。
- 完整真实 `pnpm --filter @alexlikevibe/steward eval:routing`：106 项，92 pass + 1 text-ask，wrong-route 1/106 (0.94%)，missed-ask 0/11，unnecessary-ask 12/95 (12.63%)，errors 0，退出码 0。既有 runner 正常认证、未修改 deepseek-flash 模型；结果 `apps/steward/eval/results/2026-11-30132201.json` 为忽略的本地临时产物。之前改动前完整运行 1/11 missed-ask 未达标，没有隐去失败或把它当通过。
- Connector 独立全量 580 项通过、1 项 live PR 按设计跳过；最终根全量退出码 0：`STEWARD_TEST_GROUPS=1 VITEST_MAX_WORKERS=2 SIG_PR_LIVE=0 pnpm test` 共 **1337 通过、1 项 live PR 跳过**（protocol 61、connector 580、preview-machine 7、steward 677+12），无失败。一次全量发现 4 文件 25 个手写 hello fixture 仍只报 pi/空能力，已为所需机器显式补 Codex 及准确能力并同步快照；未放宽生产过滤，旧 hello 空能力默认保留。定向 4 文件 86 项通过，独立规范/质量复核通过。
- Connector 最终 build 退出码 0；tracked/untracked whitespace 检查通过。

测试排查：首轮过高并发造成历史/进程回归时限，另一次测试碰到并行 build 清理 dist；已停止自己的过载测试树，采用 `STEWARD_TEST_GROUPS=1 VITEST_MAX_WORKERS=2 SIG_PR_LIVE=0 pnpm test` 顺序重跑。没有放宽断言、增加超时或启用 live PR。

真实 macOS 联调的已确认结果：正常本机认证/provider，Codex 0.172.0；临时目录写文件并读回精确内容、结构化报告与 reported 结算；只读真实 shell 写尝试 operation not permitted、文件未生成；运行中 steer 改写方向并取得实际 STEERED 产物；本地原生 full 经网页 assembler/describer 重组 34 页/54 记录、partial=false。使用临时目录，不手读认证文件或改全局配置。

补充真实结果：idle 500ms 回收后冷续接同一官方 thread，cold.txt=COLD_OK；interrupt 明确 aborted 后，同 thread 续接产出 resumed.txt=RESUMED_OK 并 reported。中断前工具已造成的写入由后续任务清理，interrupt 不回滚既有副作用。临时 CLI 单次 -c MCP/notify 探针均未触发（mcpRan=false、notifyRan=false），只读 shell 写入拒绝且无目标文件。控制探针后续因脚本把 UI describer 对象当函数调用而结束；这是临时验证脚本错误，未改产品。独立 full/UI 脚本已通过，不将这次脚本退出冒充全链路通过。

真实重启恢复最终通过：受控 SIGKILL 后新 WorkerManager 执行 reconcileStartup，lost(connector_restart) → resumed(count=1) → report done → settled reported → idle。沿用原官方 thread，recovered.txt 精确为 RECOVERED_OK；原命令 marker 仅一次，恢复输入为自动 marker 加评估式提示而非原任务重放。临时进程和目录已清理。退出后的真实 full 最终再次通过 57 页/126 条记录 UI 重组，全部为 Codex、partial=false。缺少 Codex 的严格拒绝/安装或显式改选提示由派发行为回归验证，不冒充已部署机器端到端验收。

验收限制：已部署网页与 Linux 无现成验证环境，不能用本地 UI 消费或 macOS 替代；docker CLI 存在但 daemon 不可连接。不自动部署以补验。全部工作仍未提交，未 push/PR/发布/部署。

## 11. 新会话可直接使用的指令

首次实施：

> 阅读 docs/superpowers/plans/2026-11-26-codex-app-server.md，核对当前仓库状态后执行阶段一。阶段完成后先审查、修复并验证，更新文档中的记录，然后暂停并询问我是否继续阶段二。不要提前执行下一阶段。

后续恢复：

> 阅读 docs/superpowers/plans/2026-11-26-codex-app-server.md，根据进度表和阶段记录汇报当前状态。我批准执行下一个尚未完成的阶段；只执行该阶段，审查通过后更新记录并暂停，再询问我是否继续。

## 12. 前四阶段最终复核与新会话交接（2026-11-30）

用户要求验证前四阶段，成功后创建新会话执行第五阶段的交接文档；本轮未授权或实施第五阶段。

- 独立审查再次逐项核对阶段 1/2 和 3/4。发现 stdout 非法 UTF-8 被静默替换而继续运行的阶段一缺口；新增 0xFF 和 EOF 残缺序列两项回归，先失败后改用 fatal streaming TextDecoder 修复。独立 process/adapter 63/63 复核通过，其他阶段无剩余已识别阻塞项。
- 修复后 connector 全量 `pnpm --filter @alexlikevibe/sig exec vitest run --maxWorkers=4`：退出码 0，580 项通过、1 项 opt-in live PR 测试跳过；steward UI/session/relay/shipping 82 项通过。共 662 项通过，1 项按设计跳过，不代表完整 steward suite/阶段五整体联调完成。
- 根目录 `pnpm typecheck` 全部 workspace 包通过；connector build 和 tracked/untracked whitespace 检查通过。
- 两个真实 Codex 0.172.0 入口的握手/基线 RPC/停止检查通过；临时 CODEX_HOME + localhost 401 probe 的错误结算、真实原生投递证据、无错误补报、退出后 summary/full 和 UI 重组通过。没有调用外部真实模型或读取认证文件内容。
- 本轮开始已存在 `tsconfig.base.json` 的 noEmit:true 变更，原样保留并在交接中注明。前四实现仍为未提交/未跟踪内容；交接必须沿用完整当前工作区。
- 交接入口：[第五阶段交接文档](2026-11-30-codex-app-server-phase5-handoff.md)。包含当前分支/基线、实现/测试 SHA-256、阶段五完整任务/验证、授权模板、安装背景、凭据/数据边界及未验证项。
- 当前结论：前四阶段范围校验通过；第五阶段保持未开始，等待新会话用户的明确执行指令。


### 第五阶段本轮收尾

- 授权内的实施、文档/ADR、独立审查、全量确定性验证、完整真实 routing eval 和本机模型联调已完成；已部署浏览器及 Linux 仍未验证，阶段五整体未标完成。
- 最终正式 typecheck、connector build 均退出码 0；最终 whitespace 检查通过；交接原有 22 个实现文件的 SHA-256 仍逐一匹配，前四阶段改动完整保留。
- 根测试日志 `/tmp/sig-phase5-verified-suite.log`，真实评估 `/tmp/sig-phase5-routing-final.log`；本机真实探针日志 `/tmp/sig-phase5-live.log`、`controls.log` / `external.log` / `restart.log`（后三者同 `sig-phase5-` 前缀），最后历史 `/tmp/sig-phase5-history-live-final.log`。这些是本机临时验证产物，没有提交原生会话或认证内容。
- 分支继续为 `feat/codex-app-server-phase1`，HEAD `02d15f5`。没有 commit、push、PR、发布、部署或数据库/协议迁移。后续验收需在有条件的已部署浏览器和 Linux 环境执行，不用本机通过结果替代。

用户后续决定：Linux 本轮暂不验证；保留为未验证平台限制，不再作为当前执行待办。已部署浏览器验收待更新 Cloudflare 和 connector 后进行。

### 用户授权后的实际部署（2026-11-30，Asia/Shanghai）

用户明确要求“你来帮我部署”，授权更新现有 Cloudflare 与本机 connector。Cloudflare OAuth 正常；先用 deployments list 确认原 sig-aa89 存在，再以仓库固定 Wrangler 4.151.0 执行 dry-run 和正式 deploy，未修改全局配置或密钥。

- 目标 https://sig-aa89.levensg.workers.dev；当前 100% 发布版本 `202722e7-b8d3-44f1-b1bf-391f192c95b8`，Wrangler 返回退出码 0；已上传 session-model.js/session.js 和 Worker。
- Connector 从当前源码构建、打包后安装到当前 Node 的全局目录。原 launchd 指向 npx 缓存，已备份 plist 并仅更新 ProgramArguments 的 CLI 路径为稳定安装位置，保持原环境、配对、数据及仓库登记。更新前仅 1 idle worker，无正在运行的任务。
- 发布后登录页 HTTP 200（密码和 passkey 控件存在），无认证 /api/messages HTTP 401；部署版本查询确认新版本 100%。已打开工作台供 owner 浏览器登录。没有读取认证文件、改变密码或重建 Durable Object。
- 浏览器内已认证后的新任务和完整历史交互尚未验证，不能以公共登录页/本机 UI 测试替代；Linux 继续按用户决定暂不验证。源码仍未提交或推送；本记录取代此前“尚未部署”的当前状态，保留此前历史记录。

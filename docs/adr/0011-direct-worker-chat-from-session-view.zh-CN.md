# ADR-0011：从已打开的会话视图直接与 worker 对话

状态：已接受（2026-10-24）。修订 ADR-0004 的「一期省略记忆管理、例程管理与直接 worker 聊天」及 ADR-0005 的决策「查看会话保持只读。直接 worker 聊天按 ADR-0002 继续推迟；指令与干预继续经 Pip」。就本文覆盖的唯一情形——owner 已经打开的会话——收窄 ADR-0001 决策 7（「干预走对话」）。对照 [connector-do-protocol.md](../design/connector-do-protocol.md) §5.3/§6.8 实现（issue #84）。

背景：工作台的「一段对话」模型（ADR-0004 决策 1）把每条 owner 指令都经 Sig 路由，因为一般而言 Sig 必须解析指令指向哪个 Thread、哪个 worker，并可能在派发前用记忆充实它。owner 往唯一的对话里打字时确实需要这一步。owner 已经打开某个 worker 会话的视图时就不需要了——UI 自己已经选好了 `workerId`，再强迫绕经 Sig 的推理去重新推导一个已知目标，纯属增加时延和多一跳，尤其手机上的 owner 正想对盯着的会话做快速、机械的控制（停、断、一句简短转向）。

## 决策

1. **已声明正在查看哪个会话的浏览器连接可以直接向该 worker 发机械命令。**新消息 `subscribe{workerId}` / `unsubscribe{}` 标记打开的会话视图，`worker_cmd{id, workerId, kind, args}`（§6.8）向其派发。**v1 范围是 `kind ∈ {send, interrupt}`**——两类已有确定性、无 LLM 派发路径的操作（`Dispatcher.sendToWorker`/`interruptWorker`）。`resume` 与 `stop_process` 尚无此路径（`resume` 折进 `continueThread` 的内部逻辑；`stop_process` 根本不作为 steward 动作暴露），留待有了可复用的路径后跟进——本 ADR 不为它们发明第二套平行实现。DO 调用与 steward 工具相同的 `Dispatcher` 方法，中间无 steward/LLM 步骤；connector 侧线上格式与 steward 下发的 `cmd` 完全一致，connector 无需改动。
2. **目标由服务端验证，不由客户端自封。**DO 只在曾对该确切 `workerId` 发过 `subscribe{workerId}` 的连接上接受 `worker_cmd`（记在连接自身状态上，`unsubscribe` 或断开即清除——不是逐消息的客户端自称）。订阅不符或缺失收到 `error{code:"forbidden"}`。这让「UI 已消歧目标」成为服务端强制的属性，而不只是 UX 约定。
3. **幂等复用既有网页变更模式。**`worker_cmd` 的 `id` 是调用方的 `sh_web_request` 值（ADR-0004 决策 3），直接成为命令的 `cmdId`——重试即一次效果，与 owner API 其余部分同一保证。这是唯一一处 `cmdId` 不源自 steward 工具调用（§7.1）；outbox 结构不变，只是多了一个 id 来源。
4. **Sig 被异步告知，不被同步询问。**`Dispatcher.sendToWorker`/`interruptWorker` 本就作为正常派发的一部分写 Thread 时间线条目（本 ADR 未改）——把 `provenance` 标为 `web_direct` 就够让 Sig 下次推理该 Thread 时知道这条不是它自己的工具调用。Sig 不为此唤醒。Sig 仍以正常方式得知结局：worker 产生的事件（`progress`/`report`/`settled`）经既有事件管线（§4.3）流回并按既有规则（§8 条 2）唤醒 Sig，无论命令是谁发的。
5. **仍然居间的东西。**任何需要 Sig 判断的——「哪台机器」「这合不进我们正在做的事」、把自由文本指令在到达 worker 前用记忆充实——仍走那一段对话。本 ADR 只为 owner 已通过打开视图选好目标的情形移除居间步骤；它不增加第二个对 Sig 说话的地方，也不改变 `web` 不能调 `register_repo`、`start_worker` 或其他需要项目/账号级信任的东西。

## 后果

- `start_worker` 与 `register_repo` 保持为 steward/owner 网页动作，不是会话视图动作——会话视图只与它已展示的 worker 交谈，不能另起新的。
- 这样发出的 `send` 跳过了 Sig 本可附加的充实（相关记忆、Thread 上下文）。这是「微操」的有意取舍：owner 直接对盯着的 agent 打字，不是请 Sig 转达。
- 这样派发的 `interrupt` 不再需要「在对话里跟 Pip 说」（ADR-0001 决策 7，ADR-0004 的一期注记重申）——它是机械的，协议转发中不含任何 LLM 判断。`stop_process` 与 `resume` 保持与之前同等的推迟状态，作为跟进工作跟踪，而非本 ADR 暗中承诺。
- 订阅状态丢失（DO 重启、重连竞速、休眠）时安全属性优雅降级：连接只是失去发 `worker_cmd` 的能力直到重新订阅，而不是静默指向错误的 worker。
- web 直发命令的 `cmd_ack`/`cmd_result` 被中继回已订阅的浏览器（§6.8），会话视图因此能显示真实的投递/结局状态，而不是伪造的乐观状态。

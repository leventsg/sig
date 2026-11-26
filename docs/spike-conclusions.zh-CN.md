# Spike 阶段结论

> 状态：**已收尾**（2026-10-15）。本文提炼 `spikes/` 阶段验证过的一切，写给实现真实系统的人（或 agent）：读本文加 [spec](spec.md) 和[设计文档](design/)即可开工——**无需阅读 spike 代码**。全部代码封存在 git 标签 `spike-final` 下；需要时用 `git show spike-final:<path>` 查阅。

## 0. 结论

每个关键设计假设都**经实践验证**：Durable Objects 上的 steward 协议、真实模型路由、跨 pi 与 Claude Code worker 的裁定与分支接力、可靠性层（看门狗/心跳/孤儿清扫/reap）、飞书卡片交互（含同意闸门）、一键部署、无 LLM 例程。系统在生产环境跑了完整闭环，并在一次 4 小时的云平台事故中存活（零数据丢失、自动恢复）。**可以开始真实实现了。**第 2、3 节是用真实代价换来的答案——先读它们。

## 1. 各 spike 验证了什么

| Spike | 验证内容 | 关键产出 |
|---|---|---|
| `do-protocol` | DO↔connector WebSocket 协议骨架（配对、outbox、ack、重发） | 协议设计修正；见 [research/do-protocol-spike.md](research/do-protocol-spike.md) |
| `pi-rpc` | pi `--mode rpc` 事件与控制面 | 事件形状；裁定输入 |
| `feishu-webhook` / `feishu` | 飞书入站 webhook、出站卡片、按钮回调 | 渠道方案；[research/feishu-channel.md](research/feishu-channel.md) |
| `steward-m1` | steward 核心：台账（DO 上的 SQLite）、reducer、报告模板、外发队列 | 15/15 测试；`sh_*` 表原型 |
| `steward-m2` | 作为 pi-durable 扩展的 steward：工具集、策略钩子、真实模型路由 | 路由评测 **100/106 (94.3%)**；落定时点的派发验证 |
| `e2e` | 完整闭环线上部署：飞书 → steward → connector → 真实 worker → 卡片 | 一条命令引导；M3 可靠性层；11 条 bug 清单 |

## 2. 集成陷阱（设计文档里没有的答案）

以下每一条都是实战撞上的。真实实现应当提前处理：

**pi RPC**
- 响应用 `success` 字段，**不是 `ok`**；检查 `r.success === false || r.error`。
- 事件流：`agent_start` / `tool_execution_start{toolName,args}` / `message_end` / `auto_retry_end` / `agent_settled{aborted,outcome}`。

**Claude Code 无头模式**
- 调用形态：`claude -p --output-format stream-json --verbose --mcp-config <cfg> --append-system-prompt <text>`（权限旁路是产品决策；spike 用了 `--dangerously-skip-permissions`）。
- **stdin 的 prompt 只在 EOF 时被处理**：写完后必须调 `stdin.end()`，否则进程永远挂起（实践撞过）。
- MCP 工具调用是**带命名空间**到达的（`mcp__shepherd__report`）；绝不要裸名匹配 `report`——用 `endsWith("__report")` 这类后缀匹配。
- 流事件：`system/init`、`assistant{message:{content:[tool_use|text]}}`、`result{subtype,is_error}`；stop_reason 映射为 `{end_turn→stop, tool_use→tool_use, max_tokens→length}`。
- 自定义 MCP 服务器（如 report 工具）只是 stdio 上 LF 分隔的 JSON-RPC：initialize → tools/list → tools/call，约 40 行。
- Claude worker 与 pi worker 可以在同一个台账里混用、走同一条裁定路径（已验证：接力分支跨 agent 类型交接）。

**Cloudflare DO 部署现实**
- **常驻 isolate 钉着旧代码和旧 secret**：`wrangler deploy` 返回几分钟后，被 WebSocket/alarm 拽着的 DO 仍跑上一版。轮换 secret 后先驱逐（断连 + 空闲）再验证。病态 isolate 的恢复：重部署同一代码强制驱逐。
- `CREATE TABLE IF NOT EXISTS` 不会给既有表加列——在线迁移需要幂等的 `ALTER TABLE`。
- DO 存储故障（平台事故）时每个请求都 1101，而**纯 Worker 路由继续工作**——用这个区分层。
- Workers 里别用环境变量认证 pi-ai：用 `createProvider` 配内联 `auth.apiKey.resolve`；`PiModel` 是 `{provider, id}`。

**connector 可靠性（最重要的四条）**
- **半死 TCP 是常态**：两端的 `send()` 都不报错，字节就是永远不到。唯一解药：双向应用层心跳（上行 ping / 下行 pong + 帧间超时强制拆链重连），加幂等 cmdId 去重与 hello 时补投 `failed` 命令。一次真实的家庭断网正是靠这条路径自愈。
- **DO 对事件去重**，所以 connector 重启后事件序号**必须续上**（持久化 seqs.json）——从 1 重新开始会让每个事件被静默丢弃。
- **停滞检测**：stdout 静默超过阈值**且**两次 CPU 采样 <5%（`ps -p PID -o %cpu=`）——安静但吃 CPU 是在编译，不是停滞。一次自动重生（同 worktree，注入「从断点继续」提示），第二次 → 落定为 `error:stall`。
- connector 崩溃/重启时，在途 worker 靠**锁文件 + 残留 worktree**被认成孤儿：锁存在 = 崩溃时活着 → 报 lost；干净的 worktree 被移除。DO 侧兜底是 reap 清扫（运行中 + 离线 10 分钟，或在线但静默 45 分钟 → lost）。

**接力依赖 thread 路由**
- 分支接力是 thread 范围的查找：若续接消息路由到**新 thread**，base 查找落空，第二段从 HEAD 开始——计划文档根本不在磁盘上。
- 修法在提示词里：一条显式的 steward 规则——「按方案 X 实施 / 继续 X / 在 X 基础上做，其中 X 是某个 thread 的产出 → 挂到那个 thread」——而反例（X 是外部文档）仍然新开。接力评测 6/6 通过。
- 接力机制本身：DO 在 start_worker 里带 `base = 该 thread 最新 worker 分支`；connector 跑 `git worktree add -b shepherd/<id> <dir> <base>`。

**飞书卡片交互**
- 按钮回调只带 `open_message_id`——经 `providerMsgId` 查外发表解析 thread；别把 thread id 塞进按钮 value（飞书会改写卡片 JSON，弄得很乱）。
- 同意闸门形态：报告卡片 [同意] / [先不要] → 回调 → `pr_worker` 命令（推分支 + `gh pr create`）→ 结果异步回到聊天。**happy path 从未在线上真点过**（按设计它需要用户自己的点击）。
- 摘要例程**无 LLM 确定性渲染**（运行中/提问/未读 → 卡片），无话可说时保持安静；调度是 `every@Ns` / `daily@HH:MM UTC`，例程自续 alarm，owner 可禁用。

**协议杂项**
- outbox 命令状态机：`queued → sent → acked / failed(timeout|rejected)`；hello 补投 queued+sent，**timeout 失败的也补**（半死连接残骸），cmdId 对重放去重。
- 双发竞态：外发投递用 claim token（条件 UPDATE + 归属检查）。
- 派发后落定时点验证：把 dispatchSeq 计数器与回复文本中的"已派发"声明比对；不符则跑一次纠正性追问。零误报观察。

## 3. bug 清单 → 真实实现的回归测试

全部在 spike 期间实战撞上并修复（细节：`spike-final` 的 `spikes/e2e/README.md`）：

1. 双发竞态导致重复投递 → claim token。
2. `CREATE TABLE IF NOT EXISTS` 不迁移既有表 → 幂等 ALTER。
3. 飞书发送无超时无重试，卡死事件处理 → 10 秒超时 + alarm 驱动重试。
4. 派发选中了已死设备（isolate 换血静默丢弃 socket）→ thread 记住上次的机器，离线时排队。
5. 排队命令从不重试 → 周期清扫，设备回来即投递，空闲约 30 分钟后失败。
6. 常驻 DO 钉着旧 secret/代码 → 判断部署前先驱逐。
7. Workers 里 pi-ai provider 构造（见上）。
8. pi RPC `success` 与 `ok`（见上）。
9. 单次派发守卫跨运行泄漏 → 守卫随 provenance 重置。
10. **下行也会静默死亡**：DO 看到健康连接，命令 ack 超时进 failed，hello 不补投 failed → 永久丢失。修法：双向心跳 + failed 补投 + cmdId 去重。
11. **路由决定接接力能否发生**：「按方案 X 实施」开了新 thread → 接力 base 丢失。修法：提示词里的续接规则 + 评测用例。

## 4. 量化结果（真实实现的基线）

- 路由评测（deepseek-flash，106 例）：**94.3% pass**，错路由 1.9%（目标 <2%），漏问 0%，不必要 4.2%（目标 <15%）。数据集在 `spike-final:spikes/steward-m2/eval/dataset.ts`——**106 条带理由的标注用例；直接继承为回归集**。
- 契约测试：connector 19/19、steward-m1 15/15、steward-m2 7/7。假 pi 场景（happy/unreported/error×3/aborted/crash/throttle/stall×2/…）与 mock-steward（ping 计数、吞帧、断连）是测试基础设施的好模板。
- 线上：摘要例程按调度触发；一次 send 改变了运行中 worker 的交付物；一次 interrupt 数秒内把 thread 翻为 idle；孤儿清扫恢复了 5 条丢失事件；reap 清扫解开了卡死的 thread。

## 5. 现场事故

- **4 小时云平台事故**（Cloudflare「Elevated Errors in China Network Colos」，2026-10-15）：每个 DO 请求 1101，重部署无效（不是 isolate 问题），纯 Worker 路由保持正常。connector 的 5 秒重试循环全程自愈——DO 一恢复立即重连 + hello，持久化数据零丢失，每日摘要在恢复窗口内按时触发。**结论：数据库背书的队列 + 幂等重试是正确设计；这类故障无需人工介入。**
- 两次真实 worker 停滞（1.4% CPU、静默 20 分钟）→ 看门狗设计由此而来。
- 一次真实家庭断网 → 经心跳路径自愈。

## 6. 交给真实实现的缺口（按优先级）

1. **connector 重启时自动恢复**：今天重启会报 lost（孤儿/reap 清扫），由用户重新派发。把锁文件 + 进程指纹升级为可恢复的会话续接。
2. **聊天内干预**：send/interrupt 今天只是 HTTP 管理路由；应变成飞书里的自然语句（「把那个停了」/「改用 pnpm」→ steward 调 interrupt/send）。
3. **pr_worker happy path**：等一次真实的 [同意] 点击闭环（保留同意闸门设计）。
4. **安装与分发**：connector 今天是 nohup 下的裸脚本。定夺 npm 包 / Tauri / launchd 服务，加自启与升级。
5. **多机调度**：白名单已支持多仓库；跨机器选择（负载、在线状态、亲和性）未实现。
6. **安全加固**：管理 token 走 HTTP 头（无轮换）、长期 SERVER_KEY、飞书回调签名校验的密钥管理。
7. 落定时点验证的自然发生统计（至今零误报，但样本小）。

## 7. 代码处置

`spikes/` 已从工作树移除（结论存于本文）；git 标签 `spike-final` 保留完整历史备查。本地 connector 进程已停止。`shepherd-hook` worker 仍部署在 Cloudflare 上、飞书 webhook 指向它——真实实现接管时用 `wrangler delete` 拆除（或留作参考）；`~/.shepherd-spike/` 仍持有设备 token 与两个含未跟踪 worker 交付物的 worktree，待清理。

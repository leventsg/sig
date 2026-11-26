# 协议原型实测：Durable Object 上的 connector 协议

日期：2026-10-14。原型代码：`spike-final:spikes/do-protocol`。对应设计：[connector-do-protocol.md](../design/connector-do-protocol.md)。

## 环境与方法

- 部署到真实 Cloudflare：Worker `shepherd-spike`（含一个 SQLite 背书的 Durable Object，`agents@0.28.1`、`wrangler@4.151.0`），测试后已删除。
- 测试客户端是 Node 的 `ws@8.22.0` 加一个模拟 connector，跑在用户机器上。**该机器的网络封锁 `*.workers.dev`（DNS 污染、SNI 触发 TLS 重置），因此所有真实环境测试都经本地代理（`127.0.0.1:7897`）**——下面的往返时延含代理开销，只能用于比较，不能当绝对值。
- 同一批测试也在本地 `wrangler dev`（workerd）跑过，功能结果一致；休眠、alarm 与唤醒计数只取自真实环境。
- steward 的模型用 pi-ai 的 faux provider（脚本化应答）；未调用真实模型。
- 每个测试通常只跑一次——无统计显著性。

## 原型实现了什么

Worker 入口做 HMAC token 预检并服务 `/pair`、`/admin/*`；DO（`Steward`）实现：设备与配对表、`onConnect` 认证（4401/4403）、同设备连接接管（4409）、`hello/welcome`、带 alarm 驱动重发的 `outbox`（命令）、带累计确认与 `resync` 的 `event_inbox`，以及让 `report` 事件驱动 steward 运行的 `PiHarness` 集成（`agents/harness/pi`）。协议字段与设计文档一致。

## 结果

| # | 验证内容 | 结果 |
|---|---|---|
| T1 | 坏 token 是否唤醒 DO | **否。**先让 DO 被驱逐（`instanceId` 变化），再以篡改 token 连 10 次；Worker 层直接回 HTTP 401。事后读唤醒计数 +1——那一次是读取本身 |
| T1 | token 校验 | 缺失与篡改都 401；有效 token 完成握手；错误配对码被拒 |
| T2 | 自定义关闭码 | 4409（被新连接取代）与 4403（已撤销）都**逐字到达 Node 的 `ws` 客户端**；撤销后用旧 token 重连通过 Worker 预检，DO 在 `onConnect` 里以 4403 关闭 |
| T3 | 命令重发与去重 | 故意丢弃首次投递的 ack 与结果；DO 的 alarm 在 ack 截止后重发；connector 按 `cmdId` 识别重复并回 `duplicate`；命令以 `attempts=2` 到达终态 `done`，而 connector **恰好执行了一次** |
| T4 | 事件回放 | 发出第一批后连接被 `terminate()`；重连时 `welcome.acks` 指明 DO 已有内容，connector 从其后回放；120 条事件各存一次，累计确认到 120，connector 日志排干 |
| T5 | 离线排队 | 设备离线时排队的命令保持 `queued`；设备上线后 `hello` 触发投递与完成，执行一次 |
| T6 | 休眠与 ping | 40 个空闲秒内 DO 被驱逐（`instanceId` 变化）而连接**保持打开**。**每 5 秒发一个 WebSocket 协议 ping，DO 照样被驱逐**；唤醒计数每次读取恰好 +1。结论：协议层 ping 既不唤醒 DO 也不阻止休眠 |
| T6 | 热/冷时延 | 热：173、172、174、177 ms；休眠后首条消息：207、224 ms。唤醒开销约 35–50 ms，被网络与代理时延淹没 |
| T7 | 休眠后的 alarm | 发一条命令，DO 休眠；20 秒后 alarm 唤醒并重发；命令完成，执行一次 |
| T8 | 事件驱动 steward | 一条 `report` 事件经 `harness.submit(..., {operationId})` 产生一次 steward 输入；steward 回复。**同一批事件重传 3 次仍恰好 1 次 steward 输入**；`accepted=false` 被正确识别 |
| T8 | 崩溃恢复 | steward 运行中途 `ctx.abort()` 硬重置 DO（`instanceId` 变化）；60 秒内**无任何请求触碰 DO**；再看时运行已完成且 `pending` 为空 |

## 原型中发现并修复的问题

1. **alarm 可能早于毫秒级截止触发。**`schedule()` 以整秒工作而我的 `ackDeadline` 是毫秒。alarm 处理器醒来一看「还没到期」便返回——而再无后续 alarm 被排上，命令永远停在 `sent`。修法：仍有未确认行时，处理器**自续排程**。已写进设计文档。
2. **`welcome.acks` 也是累计确认。**重连后 connector 不仅要用来决定回放起点，还要用它截断本地日志——否则日志只增不减。已写进设计文档。
3. **我们自己的一个模拟器 bug**（断连时发送队列未排干，虚增了重复事件计数）：与协议无关；已修；DO 侧去重自始至终正确。

## 对设计的结论

- 「事件如何唤醒 steward」有了可行答案：**持久化 connector 事件后，对每个值得处理的事件调用 `harness.submit(text, { operationId: "evt:<workerId>:<seq>", whenBusy: "followUp" })`。**`operationId` 使回放与重传天然幂等；`PiHarness` 为每个会话维护 alarm 心跳，被驱逐的 DO 经 alarm 重启并续跑。
- 保活只需 connector 的协议层 ping（或者什么都不用——连接能在 DO 休眠下存活）。无需应用层心跳。（spike 阶段注记，2026-10-15：e2e spike 后来发现了协议 ping 照流的半死 TCP——应用层心跳终究还是必要的；见 [spike-conclusions.md](../spike-conclusions.md) §2。）
- Worker 层 HMAC 预检有效：扫描与暴力尝试既不唤醒 DO 也不产生 DO 时长成本。

## 局限与未验证

- `ctx.abort()` 模拟崩溃；不是平台真实驱逐或宿主迁移。
- 未测大消息（接近 256 KiB）、并发 connector、多小时连接稳定性。
- 未测半开连接多快被察觉（笔记本休眠、网络切换）；本机经代理，不能代表真实路径。
- 休眠阈值只确认「40 秒内」；确切值未知。
- 未查计费：唤醒计数与时长成本是按定价文档估算的，未在控制台验证。
- steward 用的是 faux 模型。真实模型 I/O 让 DO 在内存里停留多久、以及 15 分钟的在途 I/O 上限，未测。
- 代理时延不能用于判断真实唤醒延迟。
- `https-proxy-agent` 只为本机绕过网络限制；不属于设计。

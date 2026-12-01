# ADR-0001：MVP 实现基线

决策 3 由 [ADR-0013](0013-codex-app-server-workers.zh-CN.md) 修订：接入 Codex App Server，新事项默认使用 Codex；保留已有 worker 与旧数据的 pi 兼容语义。

状态：已接受（2026-10-15）。决策 4、7、12 由 [ADR-0002](0002-pip-web-workspace.md)（Pip 网页工作台）修订。决策 4、7–9、12 又被 [ADR-0003](0003-web-entry-local-sessions.md) 针对网页入口与本地 worker 会话范围（已实现）进一步修订。

背景：spike 阶段收尾（[spike-conclusions.md](../spike-conclusions.md)）。真实实现开始前，[spec](../spec.md) 和[设计文档](../design/)遗留的开放选择在一次评审中定案。设计文档与 spike 实测结果冲突时，以 spike 为准。

## 决策

1. **重写，而非演化 spike。**真实代码从零开始，遵循设计文档。`spike-final` 的资产按需移植：106 例路由评测数据集、fake-pi、mock-steward、11 条 bug 清单作为回归测试。*原因：*spike 代码带着一次性结构；结论文档已收录其证明的东西。
2. **pnpm monorepo**，三个包：`packages/protocol`（共享消息类型与校验）、`apps/steward`（Worker + Durable Object）、`apps/connector`（Node 守护进程）。*原因：*协议被两端共享，绝不能漂移。
3. **agent：pi 优先，紧随其后 Claude Code**，都在 MVP 内、都在 `AgentAdapter` 契约之后。Codex 不进。*原因：*spike 已在同一个台账里跑过 pi 与 Claude Code worker 间的接力。
4. **MVP 范围 = steward 里程碑 M1–M4 + 最小网页**（时间线、原始过程、机器管理）。记忆页与例程列表页推迟；笔记与例程在对话中管理。
5. **spike 的全部交接缺口都在 MVP 内**：connector 重启自动恢复、聊天内干预、PR 同意闸门、connector 分发、多机选择、安全加固。
6. **多机选择是确定性规则**，压过 spec §9 的「只记录」：有该仓库的机器中，优先 用户点名 > Thread 上次的机器 > 在线 > 空闲槽最多。唯一胜者直接派发且报告里说「放在 X 上了」；平局或无在线机器走 `ask_user`。在线习惯预测不进。
7. **不做 HTTP 管理路由。**（管理面现在是 SERVER_KEY 门控的 owner API——[ADR-0003](0003-owner-api-replaces-chat-channel.md)）干预走飞书；管理走签名链接网页。唯一未认证入口是 `/pair` 和飞书 webhook。`SERVER_KEY` 必须可轮换。
8. **上手引导由 `SETUP_TOKEN` 把守**（已取代——无设置页，[ADR-0003](0003-owner-api-replaces-chat-channel.md)），部署时生成的 secret。设置页（飞书二维码/手工凭据）仅凭它打开，owner 绑定后永久关闭。*原因：*owner 绑定前没有 IM 可签发签名链接，先到先得会让泄露的 URL 劫持部署。
9. **飞书入站仅 webhook。**（已取代——聊天渠道已移除，[ADR-0003](0003-owner-api-replaces-chat-channel.md)）长连接整体推迟。先实现手工填 App ID/Secret（它是永久回退）；扫码创建在其上构建。
10. **connector 包名 `@iefnaf/shepherd`**（公开包/命令已被 [ADR-0002](0002-sig-brand-and-compatibility.md) 取代）（`shepherd` 在 npm 被占用）。配对命令：`npx @iefnaf/shepherd connect <url> <code>`。后台服务 macOS（launchd）与 Linux（systemd 用户单元）；无 Windows。
11. **steward 模型：服务商可配，默认 deepseek-flash**（评测基线）。换模型必须重跑路由评测。
12. **网页由 Worker 服务端渲染 HTML**，仅原始过程流用少量原生 JS。无前端构建链。
13. **connector LocalStore 用 `node:sqlite`**（命令状态与事件 seq 用事务；spike 的 `seqs.json` bug 说明原因）。
14. **路由评测闸门**：任何对 steward 提示词、工具定义、`findCandidates` 或模型的改动，合并前必须跑评测并达标（错路由 < 2%、漏问 < 3%、不必要 < 15%）。常规 CI 只跑确定性测试。
15. **每日预算软上限在 MVP 内**（steward.md §12）：超过后事件不再唤醒 LLM；模板报告与用户消息继续。

## 从 spike 吸收的设计文档修正

- **双向应用层心跳**（上行 ping / 下行 pong、帧间超时强制重连）取代协议文档 §3.2 的「仅协议层 ping」。
- **`hello` 也补投 `failed(timeout)` 命令**，按 `cmdId` 去重（spike bug 10）。
- **事件 `seq` 持久化**，跨 connector 重启续接（DO 会去重，从 1 重开会被全部丢弃）。
- **模糊命令检测用标记**：pi 扩展把 `commandId` 写进 `custom` 会话条目，取代「最后一条用户消息文本一致」（connector-pi.md 开放问题 2）。
- **connector 的停滞检测**要求静默与低 CPU 同时满足（两次采样 < 5%），落定为 `error:stall` 前有一次自动重生。

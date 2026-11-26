# ADR-0004：Sig 网页工作台

状态：已接受（2026-10-17；在 ADR-0002/0003 拿走 Sig 品牌与 owner API 时重新编号并调整）。修订 ADR-0001 决策 4、7、12——它们曾把网页限定为配套页面、仅聊天干预、仅原始过程流用客户端 JavaScript。其渠道、上手与独立原始过程页的决策被 [ADR-0005](0005-web-entry-and-local-sessions.md)（已实现）修订。其对直接 worker 聊天的一期省略被 [ADR-0011](0011-direct-worker-chat-from-session-view.md)（已实现）在 owner 已打开会话视图的情形下收窄。

背景：网页是 owner 日常与 agent 交流的地方——读回复、答问题、做决定。[`docs/design/web-workspace/`](../design/web-workspace/) 的原型定下形态；本文记录其实现背后的决策。合并后的设计里，工作台坐在 owner API 的本地渠道上（ADR-0003）：工作台与 `GET /api/messages` 是同一段对话的两个视图，不是两个渠道。

## 决策

1. **网页是同一段对话，不是第二段。**工作台呈现一段连续对话：owner 说的（`sh_inbound`，现保留其文本）与 Sig 说的（本地渠道上的 `sh_outbound`）。Threads 使其聚焦并路由下一条消息；选中一个绝不开启另一段对话。「需要你」是对该对话中卡片的视图（提问、PR 确认、离线派发、例程提议、记忆建议），不是收件箱。
2. **一个本地渠道，所有界面。**从工作台发起的运行与经 API 发起的运行落入同样的外发行；网页上点击卡片经与 API 动作相同的处理器应答（卡片的外发行而非浏览器决定按钮含义）。凭据（登录链接、配对命令）会投递但标 `private`，绝不在对话中列出。
3. **变更幂等且防 CSRF。**每个 owner 动作携带客户端请求 id（`sh_web_request`；运行为 `user:web:<id>`）：重试即一次效果，同 id 换载荷被拒。请求需要会话 cookie、CSRF token 头、同源 `Origin` 与 JSON body。
4. **静态文件，无前端构建。**页面是 `apps/steward/ui` 里的纯 HTML/CSS/ES modules，作为静态资产随 Worker 发布（根 `wrangler.jsonc` 的 `assets`、`run_worker_first` 让 `/app/assets/*` 仍在同一会话检查之后）。否决：把文件嵌成 TypeScript 字符串（转义、要同步的生成物）与前端框架或打包器（为一个面向 owner 的页面养一条工具链）。页面 CSP 禁止内联脚本、样式与任何其他来源，所有 DOM 由文本节点构建——agent 或仓库写的任何东西绝不会被当作 HTML 解析。
5. **靠推送保鲜，靠流看字。**任何台账写入都通知已连接的工作台（`?role=web&view=workspace` socket）重新拉快照；丢一次推送至多损失一分钟（页面还按定时器与重连时重拉）。写作中回复的字句经 pi 的 agent 事件流跟随，隔离在 `workspace-stream.ts`，因为该 API 是实验性且被钉住的：仅在工作台连接期间持有，Durable Object 唤醒后的下一次推送时重建，若失败回复仍会出现——完整的——片刻之后。
6. **默认英文，选择权在 owner。**界面以英文开始并记住显式的 EN/中文 选择（`pip.locale`（Pip 时代传下来的稳定浏览器存储键；保留以延续既有选择））。只翻译界面；用户与 agent 的内容按原样展示。

## 后果

- ADR-0001 的 thread 列表与时间线页被工作台取代；它们的 URL（`/app`、`/app/threads/:id`、卡片链接）打开工作台。`/app/machines`（撤销）与原始过程页保持服务端渲染。
- **已知限制：**系统自身生成的文本——报告与提问卡片、时间线行、失败解释、机器与原始过程页——由既有模板写成中文。工作台给它能标的加标签（卡片种类、标准按钮、状态），其余按原样展示。这些模板的本地化需要服务端知道 owner 的语言；建议作为下一步。
- 一期省略记忆管理、例程管理与直接 worker 聊天；停止 worker 仍要在对话里跟 Pip 说。（已打开会话视图的机械控制——send/interrupt/resume/stop——被 [ADR-0011](0011-direct-worker-chat-from-session-view.md) 划出；例程与记忆管理及任何需要 Sig 判断的事仍走对话。）

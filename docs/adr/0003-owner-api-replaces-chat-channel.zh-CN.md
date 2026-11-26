# 无聊天渠道：SERVER_KEY 门控的 owner API

浏览器登录与新部署密钥归属已被 [ADR-0010](0010-browser-password-authentication.md) 取代。显式密钥的 owner API 保留兼容。

飞书集成——扫码上手、手工凭据、事件 webhook、密封的租户 token、卡片渲染——暂时移除：它是部署里最大最复杂的一块，而产品没有聊天服务商也能工作。持有 `SERVER_KEY` 者即 owner。Worker 现在提供四条带密钥的路由，转发进 Durable Object：

- `POST /api/messages` —— owner 的文本（用 `replyTo` = 已发送消息 id 引用可做确定性 Thread 路由）；花费短语（`/花费` 等）保持确定性。
- `GET /api/messages?after=<sentAt-ms>` —— 读取侧：外发行按 `providerMsgId` 分组（静默合并的组共享一个 id、重渲染为一条消息）。
- `POST /api/actions` —— 我们某条消息上的按钮回调（询问选项、PR 确认、笔记决定、离线询问）。无请求级去重：处理器是幂等的，重复点击配得上诚实的回复。
- `POST /api/pairing` 与 `POST /api/login-link` —— 聊天命令 `/加机器` 与 `/网页` 过去做的事。

后果：「投递」是本地概念——一条外发行以 `providerMsgId` = 行 id 落定为已发送（合并组共享一个成员域 uuid），因此不存在配速、退避或 token 刷新；卡片变成 `LocalMessage` 对象（结构化文本 + 不透明动作按钮），由 `report-template.ts` 渲染；`sh_inbound`/`sh_outbound`/`sh_channel_log` 运行在渠道 `'local'` 上，旧飞书表原地保留（只追加的迁移；只是不再使用）。本 ADR 取代 ADR-0001 决策 8–9（设置页、仅 webhook 入站）及决策 7 的「不做 HTTP 管理路由」——该 API **就是**管理面，由部署 secret 本身把守。轮换窗口期接受 `SERVER_KEY_PREVIOUS`，已配置的客户端不断线。未来的聊天渠道在同一个外发队列后面重新引入一个适配器，而不是新核心。

# ADR-0006：设备优先认领与登录，无部署期 secret（已否决）

状态：在 PR #60/#61 合并时**否决**。ADR-0003（SERVER_KEY owner API）是合并的设计：SERVER_KEY 保持为部署期 secret 与 owner 凭据，`POST /api/login-link` 签发浏览器登录链接，机器用 `POST /api/pairing` 的一次性 code 配对。本 ADR 存活下来的部分是浏览器登录的形态——一次性链接打开会话——以及新部署走全程可由 owner 的 agent 执行的要求（ADR-0007）。以下文本作为被否决备选方案的记录保留。

Deploy-to-Cloudflare 部署没法要求其 owner 生成并保管三个 secret（SERVER_KEY、OWNER_KEY/Access 值）——最糟的一步是从构建日志里抄配对码。我们决定部署自身持有它的信任：Durable Object 首次启动时生成签名 secret，而 owner 的权威就是 Cloudflare 账号，在认领时经 Cloudflare 自家的 API 证明一次。网页工作台没有密码、公开页面上没有任何输入；每个浏览器会话都从已配对机器上签发的一次性链接开始。

- **认领（第一台机器）：**`shepherd connect <url>`（无 code）跑 Wrangler 的 OAuth（`account:read`、`workers_scripts:write`），解析 URL 背后确切的 Worker，经 Cloudflare API 写入随机 `SHEPHERD_CLAIM_SECRET`，并把其 SHA-256 POST 到 `/pair`。Worker 对自己的 secret 做哈希比对——吻合证明调用者刚经 Cloudflare 写过它，只有管理该账号的人做得到。兑换仅一次并把部署标记为已认领；后续认领被拒。*否决：*先连先得式认领（对所有权的一场未认证公开竞速）、构建日志里打印配对码（本 ADR 移除的 UX）、前置 Cloudflare Access（ADR-0003 的回答：需要 Zero Trust 套餐、部署后三项设置、且在 Worker 层挡 WebSocket）。
- **浏览器登录：**无会话的 `/app` 是一个没有输入的页面，只说明唯一入口——已配对机器上的 `shepherd login` 打印一次性链接（单次使用、数分钟有效；飞书时代的 `openLink` 机制）。机器全失可以在新机器上凭同一 Cloudflare 授权重新认领；被盗部署只有管理账号的人能救回。
- **密钥：**Durable Object 的认证根（首次启动生成、存其自身存储）签 SERVER_KEY 曾签的一切；仍设置的部署期 SERVER_KEY 保留在验证集里，升级前的 token、会话与密封 secret 继续工作。MODEL_KEY 仍是唯一可选的部署表单 secret。
- **部署表单不携带任何东西。**`scripts/deploy.mjs` 包装 `wrangler deploy`，盖 `SHEPHERD_IDENTITY`（账号 id + 脚本名）章用于目标核对，并打印连接命令。

后果：知道 URL 的未授权者什么都做不了（无输入、无可猜的 code、认领 secret 必须经 Cloudflare API 来）；代价是一次带 `workers_scripts:write` 的 Wrangler OAuth——比该 Worker 本身宽，且在授权屏上写明——浏览器登录还要求手边有一台已配对机器。取代 ADR-0003 决策 2（Access 前门）及其部署后三项设置；决策 3–8 不变。

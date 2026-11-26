# 网页入口与会话查看器

状态：已实现（[ADR-0005](../adr/0005-web-entry-and-local-sessions.md)、[ADR-0010](../adr/0010-browser-password-authentication.md)；浏览器认证取代了 ADR-0003/0005 中仅链接的入口。设备优先认领方案被否决，见 [ADR-0006](../adr/0006-device-first-claim-rejected.md)）。本文描述实际构建方式；决策及其理由在 ADR 里，操作者步骤见 [deploy.md](../deploy.md)。

## 门面

`apps/steward/src/index.ts` 是全部公开面。这里没列出的路径一律 `404`：

| 路径 | 谁用 | 由谁检查 |
| --- | --- | --- |
| `/` | 任何人 | 有效会话重定向到 `/app`；否则是共享的密码/passkey 登录页 |
| `/login.js`、品牌资产 | 任何人 | 仅登录/错误页使用的公开静态资产 |
| `/auth/password`、`/webauthn/login/*`（POST） | owner 的浏览器 | 精确同源请求、边缘与 Durable Object 的准入预算，然后在 Durable Object 里做密码/passkey 校验 |
| `/app`、`/app/*`（页面、`/app/api/*`、`/app/assets/*`） | owner 的浏览器 | 应用会话 cookie（Durable Object 中的 HMAC 与存活检查）；没有它：共享登录页，或 `/app/api/*` 下的 JSON `401` |
| `/app/ws`（WebSocket） | owner 的浏览器 | Durable Object 中的会话 HMAC 与存活检查 |
| `/api/*`（POST/GET） | 显式密钥部署（脚本、agent） | Worker 层和 Durable Object 层各验一次 `SERVER_KEY` bearer；新生成密钥的部署回答 `401` |
| `/pair`（POST） | 机器 | 经 `POST /api/pairing` 签发的一次性配对码，有防爆破保护 |
| `/link/<token>`（GET） | 卡片/详情链接；旧式登录链接 | Durable Object 中 token 的 HMAC 与一次性状态 |
| `/agents/steward/owner`（精确 WebSocket） | 已配对机器 | Durable Object 中生成/显式部署密钥与设备 token；浏览器 socket 则携带 `role=web` 的会话 cookie |

其余所有路径（含 Agent 子路径）都返回 `404`。Worker 把工作台 socket（`/app/ws`）以 `role=web` 重写到 Agents SDK 路由上；机器 socket 用设备 token 认证。门面由 `test/routes-audit.test.ts` 和 `test/generated-auth.test.ts` 钉死。

### 密钥与应用会话

新部署在 owner Durable Object 里生成签名/加密密钥，且永不通过 owner API 暴露。既有显式密钥部署保留 `SERVER_KEY` 和可选的 `SERVER_KEY_PREVIOUS` 轮换窗口（issue #27）。同一套密钥为设备 token、会话 cookie、WebAuthn challenge、旧式一次性链接签名，并密封模型设置。

应用会话（`sh_web_session`）携带 CSRF token 和登出状态。密码登录、passkey 登录和旧式一次性链接打开的都是这同一个会话；第二台设备可以用公开 URL 加任一主凭据。每个变更操作都要求 CSRF 头、精确同源的 `Origin` 和 JSON body。登出删除会话并关闭它打开的 socket。密码变更吊销所有浏览器会话、socket、未用链接和尝试状态，同时保留 passkey、机器凭据和密封的模型设置。

### owner

owner 是唯一控制部署密码/passkey（以及显式密钥部署上的 `SERVER_KEY`）的人。没有 owner 数据行，也没有消息身份。曾有飞书 owner 的部署里，旧数据行保留原 `receiveId` 值；新的外发行使用常量 owner id 寻址。

## 无飞书的 owner 工作流

- **设置**（`/app/api/settings`、`/app/api/settings/model`）：模型选择（`apiKey` 是布尔值——key 永不返回）。Issue #70：保存时把 `{provider, modelId, apiKey, baseUrl?}` 一起提交——是运行时切换而不只是换 key——并在部署密钥下整体重新密封；从此完全压过 `vars.STEWARD_MODEL`（steward.ts `mergeModelSelection`）。
- **配对**（`/app/api/pairing`）：签发一次性 code（10 分钟），以客户端请求 id 为键，重试会拿到同一个 code，并返回完整的 `npx @alexlikevibe/sig connect <origin> <code>` 命令。它只出现在机器面板里，从不出现在对话流中（外发行上 `private: true`）。
- **撤销**（`/app/api/machines/revoke`）：递增设备 epoch 并以 `4403` 关闭连接。
- **首启**：密码登录后，页面先索要设置（模型 key），然后提供可选的 passkey 和机器连接。
- **报告、提问与决定**是同一个本地渠道上的外发行（ADR-0003：行以 `providerMsgId` = 行 id 落定；`GET /api/messages` 读回同样的行）。工作台从消息模板自身的标记——开头的 【Thread】 前缀和语气 emoji——推导出结构化视图（语气、标题、正文、附注），因此 API 的纯文本和工作台的卡片永远不会不一致。无论浏览器是否在线它们都存在；在线的会被推送提醒。详情链接不再在工作台内生成：它本身就是那个页面。

## 会话内容

### 读取（connector）

`apps/connector/src/full-session-history.ts` 读取一个 worker 自己的会话文件——pi 用 `worker.sessionFile`，Claude Code 用 `claudeSessionPath`（Claude 的 `~/.claude/projects/<cwd, 非字母数字替换为 "-">/<uuid>.jsonl`，目录名不一致时按 worker 的会话 UUID 回退搜索）——按 JSON 行读取，**不做解析**。一行是一条记录；一条记录按其文本分片发送（`HistoryEntry.fragment = { data, offset, total }`，`role: "record"`，每片 ≤ 24 K 字符，绝不劈开代理对），每片携带 `nextCursor`。一页在字节预算用完（`done: false`，块标记为 `truncated`）、文件到尾、或最后一行仍在写入（还没有换行符——下次读取整行返回）时结束。

游标是不透明的（`full.<base64url>`）：行的字节偏移、行内进度、记录中途续传时该行的哈希、以及文件的 inode。不再吻合的游标——文件被替换、变短、记录在读侧被改动——会被拒绝（`cursor_invalid`），绝不拼接。缺失的文件是 `no_history`（首次读取前"尚不存在"，读取过一次后"已消失"）；不像记录存储的文件同样处理。浏览器只点名 worker，从不给路径；Claude 会话 id 必须是 UUID。

传输复用既有的历史中继（协议 §6.6），只在 `history_open` / `history_req` / `history_chunk` 上新增一个字段 `format: "full"`。摘要读取（旧的原始过程页、旧机器）不变，不带 format。中继仍然只转发：分片过内存，`history_relay` 行只存 id 和字节计量。

### 展示（浏览器）

`ui/session-model.js`（纯函数）重组分片（`createAssembler`：偏移必须连续否则拒绝流，记录中途恢复的读取从停下的地方继续），把一条记录读成展示块（`describeRecord`：pi 的 `message`/`toolResult`/`bashExecution`/system/compaction/branch-summary/model/custom 条目，Claude Code 的 `user`/`assistant`/`tool_use`/`tool_result`/`thinking`/`system`/`summary`；其余归为 `raw` 块），把工具调用与结果配对，并找出 pi 的当前分支（`branchOf`：只有某条目有两个子分支时才标"另一分支"）。

`ui/session.js` 负责绘制：先画最近 200 条，更早的按需加载（滚动锚定），长文本裁剪配"全部展开"，工具详情只在展开时构建，图片仅支持 png/jpeg/gif/webp 的 base64，一切都经 `h()` 文本节点。它通过一个 socket 短流读取（`1 MiB` 一页，被截断立即续读，超过 64 MB 才询问），标签页可见时每三秒跟随一次工作中的 agent，断线后从游标恢复，并明示自己处于哪种状态：连接中、加载中、跟随实时、已最新、还有更多、机器离线、尚无记录/记录缺失、已断开、出错。

| 情况 | owner 看到 |
| --- | --- |
| agent 运行中、connector 在线 | 目前的记录，随后新条目边写边出 |
| agent 已结束、connector 在线 | 保留的文件，已最新 |
| 读取中 connector 断开 | 已加载的保留；"连接丢失，正在重连…"；恢复无重复 |
| 打开时机器离线 | "那台机器离线了…"，带重试；Thread 摘要和报告仍在 |
| 还没有文件（agent 刚启动） | "还没有任何记录"——出现后即开始跟随 |
| 文件被删除 | "没有本地记录…可能已被删除" |
| 文件在读侧被替换 | 视图从头开始（至多三次） |
| connector 旧于全量读取 | 这种 connector 忽略 `format: "full"`，用不带 `format` 的旧摘要页应答；查看器显示"版本太旧…请运行 `sig upgrade`"（带重试）而不是绘制它们 |

## 测试

`vitest.config.ts` 对生产入口跑显式密钥兼容套件；`vitest.generated-auth.config.ts` 在独立的无 `SERVER_KEY` workerd 里跑新部署覆盖。`scripts/test-groups.mjs` 并行两者。connector 与 protocol 套件覆盖读取器和 schema；`ui-session.test.ts` 覆盖浏览器模型，`ui-modules.test.ts` 覆盖交付文件。

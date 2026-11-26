# 部署 Sig

一次 Sig 部署完全位于**你自己的 Cloudflare 账号**里：一个 Worker（steward，连同它的 Durable Object），中间没有第三方服务。在它周围，你连接若干台机器，每台运行一个小的 connector 进程。本指南走完整个路径：部署 → 自定义域名 → 模型 key → connector，然后是所有运维内容（费用、密钥轮换、更新）。

打开部署 URL 即可使用网页工作台。用部署密码或已注册的 passkey 登录。既有部署还可以使用 `SERVER_KEY` 门控的 [owner API](usage.md#the-owner-api)。[ADR-0010](adr/0010-browser-password-authentication.md) 描述了浏览器认证与恢复。

## 两种部署方式

- **一键部署** —— 主渠道（[ADR-0012](adr/0012-deploy-button-primary.md)）。[README 里的 Deploy-to-Cloudflare 按钮](../README.md#get-started)会构建并部署进你自己的账号，并要求填写登录密码。
- **交给你的 coding agent** —— 引导渠道（[ADR-0007](adr/0007-agent-driven-deploy.md)）：端到端验证、workers.dev 不可达时的自定义域名，以及由 agent 操作的安装。使用 [README 里的 prompt](../README.md#get-started)：[agent-deploy.md](agent-deploy.md) 负责部署 Sig、配置密钥并打开工作台；[agent-connect.md](agent-connect.md) 负责在每台机器上安装并配对。`npm run deploy -- --name <name>` 封装了部署这一步。

## 一键部署

打开表单之前，先用密码管理器生成并保存一个**至少 15 个字符**的独立密码。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iefnaf/sig)

表单会把仓库克隆进你自己的账号，并要求一个 secret：

| Secret | 说明 |
|---|---|
| `LOGIN_PASSWORD` | 你的 Sig 登录密码。至少 15 个字符，存入密码管理器。常见和已泄露密码会被拒绝。 |

模型服务商的 API key（默认服务商：DeepSeek —— [platform.deepseek.com](https://platform.deepseek.com)）不在表单里。构建完成后打开 Worker URL 登录；设置向导或工作台的 **Settings** 页会接收 key。

表单收集的是 Cloudflare Secret。Sig 在应用启动时检查密码，所以部署完成不代表密码通过了策略。被拒绝的密码无法创建浏览器会话。按登录页上的恢复指引替换它。

也可以从终端开始：

```sh
git clone https://github.com/iefnaf/sig && cd sig
pnpm install
wrangler deploy
wrangler secret put LOGIN_PASSWORD
wrangler deploy
```

打开 Worker URL 登录。内部密钥在 owner Durable Object 里生成并保留。浏览器或机器配对不需要 `SERVER_KEY`。

既有部署若带有显式 `SERVER_KEY`，保留该 secret 和任何轮换窗口期密钥。其 owner API 仍然可用：

```sh
curl -X POST https://<your-worker>.workers.dev/api/messages \
  -H "Authorization: Bearer $SERVER_KEY" -H 'content-type: application/json' \
  -d '{"text": "你好"}'
curl "https://<your-worker>.workers.dev/api/messages?limit=5" -H "Authorization: Bearer $SERVER_KEY"
```

## 部署排错

### GitHub 授权过期

如果 Cloudflare 报告 `Your GitHub authorization has expired`，按[官方重新授权指引](https://developers.cloudflare.com/pages/configuration/git-integration/github-integration/#reinstall-the-cloudflare-github-app)修复 Cloudflare 的 GitHub 连接，然后重试部署。这个错误关乎仓库访问，与 `LOGIN_PASSWORD` 无关。

Cloudflare Workers 与 Pages 共用同一个 GitHub App。重装它会暂时中断已连接仓库的新构建，既有部署的托管不受影响。恢复你现有项目需要的仓库访问权限即可。

### 部署成功但密码登录失败

如果 Sig 报告部署密码被拒绝，在 Cloudflare 打开你的 Worker，进入 **Settings > Variables and Secrets**。把 `LOGIN_PASSWORD` 换成至少 15 个字符的独立密码并部署该变更。仅仅在 Sig 登录页输入别的密码不会改变所配置的 Secret。

如果登录页提示密码检查暂不可用，等一分钟再试。检查服务中断不代表密码未过策略。已注册的 passkey 仍可使用。

## 打开网页工作台

打开根 URL 或 `/app`。用部署时设置的密码登录，或选择**使用 passkey**。已认证的浏览器直接进入工作台。第二台设备用同一 URL，两种认证方式任选，不要求第一台设备在线。

浏览器会话持续七天。首次使用时，工作台引导你连接模型，并提供 passkey 注册。可以跳过 passkey，稍后在 **Settings → Security** 里添加。认证变更要求近期登录过。

既有显式密钥部署仍可生成兼容的一次性链接：

```sh
curl -X POST https://<your-worker>.workers.dev/api/login-link -H "Authorization: Bearer $SERVER_KEY"
# → { "url": "https://<your-worker>.workers.dev/link/wl1.home.…" }  — 一次使用，15 分钟有效
```

普通浏览器登录不需要这些链接。

## 恢复浏览器访问

如果密码和 passkey 都不可用，在 Cloudflare 控制台打开你的 Worker。在 **Settings > Variables and Secrets** 里把 `LOGIN_PASSWORD` secret 换成新的强密码并部署更新的 Worker 版本。打开 Sig 的 URL，用新密码登录。

密码重置会吊销现有浏览器会话和未使用的登录链接。已注册的 passkey 保留。机器凭据和加密的模型设置独立于登录密码，继续可用。

保持 `LOGIN_PASSWORD` 作为控制台管理的可信来源。应用存储加盐校验值，Cloudflare 保留所配置的 Secret。移除该 Secret 会禁用密码登录；它不会让匿名访客接管实例。密码筛查不可用或所配置密码未过策略时，使用 passkey 或修正 Secret 后重试。

认证变更要部署到整个 Worker 版本。不要在密码 Secret 不同的情况下使用渐进部署，因为新旧版本不能交替密码配置。

## 自定义域名

功能上已不再必需（没有必须触达你的聊天平台），但**大陆用户应当绑定一个**：`*.workers.dev` 在大陆被整体封锁（DNS 污染 + SNI 重置，spike 中实测过），而 API、网页应用和 connector 的 WebSocket 都需要触达部署。agent 手册将这部分作为附录，仅在 workers.dev 不可达时附上。

1. 控制台 → **Workers & Pages** → 你的 Sig Worker → **Settings → Domains & Routes** → **Add → Custom domain**，例如 `sig.example.com`（一个托管在 Cloudflare DNS 上的 zone）。Cloudflare 会创建 DNS 记录和证书。
2. 所有地方都使用 `https://sig.example.com`：API 调用、`sig connect`、网页链接。

Passkey 按 WebAuthn 绑定部署主机名。如果之后再添加或更换自定义域名，在新主机名上用密码登录并重新注册 passkey；恢复和限流保持部署级生效。

Cloudflare 自定义域名从中国大陆也不保证可达；如果你的机器连不上，先用直接的 `curl` 验证，再去排查别的。

## 模型服务商

steward 背后需要一个 LLM。默认：`deepseek` / `deepseek-flash`（[路由评测](routing-eval.md)的基线）。按部署在根 `wrangler.jsonc` 里覆盖：

```jsonc
"vars": { "STEWARD_MODEL": "{\"provider\": \"deepseek\", \"modelId\": \"deepseek-v4-pro\"}" }
```

要在运行时连接服务商，打开 **Settings → Model providers** 并选择它的卡片。按提示选择套餐和区域（如果有），粘贴 API key，选择模型和思考档位。对话框显示预设端点，并链接到服务商的 key 页和控制台。**测试连接**用当前表单值发一次小的模型请求而不保存它们。可能消耗服务商额度。准备好后保存配置。

聊天输入框显示当前模型和思考档位。它的可搜索模型菜单按已配置服务商分组；思考菜单只显示该模型支持的档位。变更无需重新部署即可保存并应用于对话。如果模型不支持当前思考档位，Sig 使用其默认值并告知你。切换前等待当前回复完成。

运行时选择优先于 `vars.STEWARD_MODEL`。每个服务商的 key 在 Durable Object 里独立密封（`sh_provider_key`），切回去无需重输 key。`MODEL_KEY` 只为默认服务商播种一次 key。凭据缺失、key 被拒、模型不可用时，会给出修复配置的指引。更换出厂默认（`deepseek` / `deepseek-flash`）需要重跑路由评测（ADR-0001 决策 14）；更改你自己部署的选择不需要。

每日预算软上限（issue #28）：`vars.DAILY_BUDGET_USD`（UTC 日额度，默认 $1，`0` 禁用自动模型唤醒）。超过后，事件/例程/追问不再唤醒模型，而完成报告、兜底推送、摘要和对 owner 的回复继续。

## 连接一台机器

agent 引导的安装见 [agent-connect.md](agent-connect.md)，包括 npm 包不可用时的源码安装回退。使用下面的 `sig` 管理命令前，先 `npm install --global @alexlikevibe/sig`（或源码回退方式）安装 CLI。

每台你要派发工作的机器都运行一个小守护进程：持有到 steward 的 WebSocket，并驱动本地 coding agent。打开工作台的 **Machines**，在那里生成连接命令。

既有显式密钥部署也可以通过 owner API 请求配对码：

```sh
curl -X POST https://sig.example.com/api/pairing -H "Authorization: Bearer $SERVER_KEY"
# → { "code": "AB12CD34", "command": "npx @alexlikevibe/sig connect https://sig.example.com AB12CD34" }
```

在机器上（macOS 或 Linux，Node ≥ 22.18）运行该命令。它会完成配对（兑换一次性 code）、安装后台服务——macOS 上是 launchd agent（`dev.sig.connector`），Linux 上是 systemd 用户单元——并立即和登录时启动。`connect --foreground` 则以附着方式运行（容器、开发机）。受过滤网络追加 `--proxy http://127.0.0.1:7890`（issue #68）：两条通道、`git` 和 worker 子进程都跟随它，且会被存储，服务无需继承环境。

在工作台的 **Machines** 页，对在线机器选择 **Add directory** 登记每个已有目录。Sig 自动识别 Git 仓库；普通目录同样登记，但没有分支、worktree 隔离或 PR 支持。登记即时更新机器和工作台，无需重启。项目批准和写入策略仍是本地设置，用 `sig repo-config` 管理。

日常操作：

```sh
sig repo-config ~/code/myproject --isolation worktree --concurrency serial   # worktree（默认）| in-place 隔离；parallel（默认）| serial 并发
sig repo-config ~/code/myproject --approve            # 信任该仓库的本地 pi 扩展（§13）
sig status                       # 服务、配对、worker、已安装资产
sig proxy [url]                  # 显示/设置存储的代理；--clear 移除（issue #68）
sig doctor                       # 配对、服务、代理、可达性诊断（issue #68）
sig logs                         # 跟踪 ~/.sig/logs/connector.log（不含密钥和会话内容）
sig stop | start | restart       # 控制服务
sig upgrade                      # npm 安装最新包并重启服务
sig uninstall                    # 移除服务（保留 ~/.sig 数据）
```

状态位于 `~/.sig/`（`SIG_HOME` 可迁移）。前置条件：目标 coding agent（pi 优先，其次 Claude Code）已安装并登录——Sig 从不触碰 agent 自己的凭据。随时可在工作台撤销机器（机器 → 撤销）：其 token 立即失效（关闭码 4403）。

## 费用

Sig 被设计成**大部分时间休眠——不花钱**（spec §12.3）。数量级参考，免得账单吓到你（以 Cloudflare 定价页为准；会漂移）：

- **Cloudflare**：一个 Worker + 一个 Durable Object。Workers 免费档每天含 10 万请求；Durable Objects 按请求和 GB 时长计费——个人部署远低于付费档的最低标准，WebSocket 休眠 API 让连接但空闲的 connector 几乎零成本。
- **模型**：真正的成本。deepseek-flash 的目录价格让典型一天（几次派发 + 记账唤醒）远低于默认 $1/天上限；预算计数是精确的，`/花费` 不调用模型即可读取。

## 密钥与轮换

新部署在 owner Durable Object 里生成内部密钥。更新或恢复部署时保留该对象的存储。不要给生成密钥的部署添加 `SERVER_KEY` 或 `SERVER_KEY_PREVIOUS`；它会拒绝执行而不是替换现有密钥。内部密钥不作为 API 凭据暴露。更改 `LOGIN_PASSWORD` 不会轮换它们。

既有部署在升级期间保留 `SERVER_KEY` 和任何 `SERVER_KEY_PREVIOUS`。设置 `LOGIN_PASSWORD` 以启用密码登录。不要在本次特性的迁移中移除旧 key。回滚到旧构建仅对保留显式密钥的部署受支持；生成密钥的部署需要一个能理解这些密钥的构建。

`SERVER_KEY` 为 connector 设备 token 签名、密封静态密钥、并守护 owner API。它可以在不重新配对每台机器的前提下轮换——token 携带签名密钥的 id，`SERVER_KEY_PREVIOUS` 保持一个验证窗口（协议设计 §5.1）。API 在窗口期内接受旧密钥，所以你的脚本在换钥匙期间照常工作：

```sh
wrangler secret put SERVER_KEY_PREVIOUS   # 旧 key
wrangler secret put SERVER_KEY            # 新 key（openssl rand -hex 32）
wrangler deploy                           # 驱逐仍钉着旧密钥的 isolate
# ……让每台机器重连一次（每次 welcome 都会交给 connector 一把换新 token 的钥匙）……
wrangler secret delete SERVER_KEY_PREVIOUS
wrangler deploy
```

中间那次 `wrangler deploy` 之所以重要：常驻的 Durable Object isolate 在 secret 变更后几分钟内仍钉着旧代码和旧密钥——验证轮换前先驱逐它。窗口期内从未重连的机器在窗口关闭后必须重新配对（通过 `POST /api/pairing` 签发 code）。打开的浏览器会话和未使用的一次性登录链接在轮换后同样存活（旧密钥保留在验证集合里）。

`MODEL_KEY` 被一次性消费用于播种密封的 `sh_model` 行；之后可以删除环境 secret——密封行从此接管应答。

## 更新

`git pull && wrangler deploy` 更新 steward。每台机器上 `sig upgrade` 以 npm 安装最新 connector 包并重启服务；新守护进程启动时重写其带版本的 pi 资产（旧版本留在磁盘上供引用它们的会话使用）。

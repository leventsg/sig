# Agent 部署操作手册

你是一个 coding agent，正在帮 owner 把 Sig 部署到他们自己的 Cloudflare 账号。这份手册走完后，将得到一个可用的个人智能体和打开的网页工作台。连接电脑是独立的一步：之后在每台目标机器上使用 [agent-connect.md](agent-connect.md)。从头到尾按本手册执行，每个编号步骤验证通过后再继续，每完成一步就用一行汇报。遇到任何意外：把它摆到明面上，不要绕着它即兴发挥。

流程背后的决策：[ADR-0010](adr/0010-browser-password-authentication.md) 定义浏览器登录与密钥归属；[ADR-0007](adr/0007-agent-driven-deploy.md) 定义 agent 引导部署。

## 纪律（先读，全程适用）

- **密钥绝不经过你。** 任何 API key、token 或密码都不得出现在你的上下文、工具参数或你回显的输出中。owner 在部署表单或 Cloudflare 控制台里输入登录密码；模型 key 进入工作台的设置页。既有部署上的显式 SERVER_KEY secret 必须保留。
- **删除和花钱由 owner 决定。** 没有明确的许可，绝不删除 Worker、secret 或 DNS 记录——删除 Worker 会销毁部署的数据。Wrangler 的 OAuth 授权是 owner 的点击；不要围绕它做任何自动化。
- 本机只运行部署工具；Sig 本体运行在 Cloudflare 上。本手册不包含安装 connector。如果已存在部署，先识别它再做改动；不要替换它的 secret，也不要意外创建第二个部署。

## 0 · 前置条件

- Node ≥ 22.18（`node -v`）、npm、git，以及仓库 `package.json`（`packageManager`）里固定的 pnpm 版本。可用时用 Corepack 选择该版本。
- 能访问 [iefnaf/sig](https://github.com/iefnaf/sig)，或已有本地 checkout。如果 GitHub 拒绝访问，先请 owner 授权再克隆。
- 一个 Cloudflare 账号和一个模型服务商的 API key（见[费用](deploy.md#costs)）。如果需要注册账号，由 owner 在继续前完成。
- 需要走代理网络？在每个 wrangler 和 curl 步骤前导出 `HTTPS_PROXY`/`HTTP_PROXY`。如果第 3 步的探测无法到达 workers.dev 地址，先做[附录 A](#appendix-a--custom-domain) 再进行第 4 步。

## 1 · Cloudflare 授权 —— owner 的点击

```sh
npx wrangler login
```

浏览器会打开；owner 用将要持有该部署的账号登录并点击 **Allow**。用 `npx wrangler whoami` 验证。

## 2 · 用唯一名称部署

新部署时，选一个不易重复的 Worker 名，例如 `sig-<两个随机单词或 4 个十六进制字符>`，避免覆盖 owner 账号里的其他 Worker。更新时，改用既有部署的名称。

```sh
git clone https://github.com/iefnaf/sig && cd sig
pnpm install
npm run deploy -- --name <name>
```

若已有合适的 checkout 则复用。脚本会部署 Worker，wrangler 打印 URL——`https://<name>.<subdomain>.workers.dev`。从输出里读出它；后续每一步都使用它。Durable Object 绑定和 SQLite 迁移在根目录 `wrangler.jsonc` 里，随 Worker 一起部署。

## 3 · 初始化密钥

owner 在部署表单或 Cloudflare 控制台的 **Settings → Variables and Secrets** 里设置 `LOGIN_PASSWORD`。要求至少 15 个字符，并建议使用密码管理器。应用会拒绝常见和已泄露的密码。绝不要让 owner 把密码粘贴到聊天里。

终端部署时，owner 可以在自己的终端里运行这个交互式命令：

```sh
npx wrangler secret put LOGIN_PASSWORD --name <name>
npx wrangler deploy --name <name>
```

先部署包含新 Secret 的版本再继续。新部署会自动生成内部密钥。既有部署要保留 `SERVER_KEY` 和 `SERVER_KEY_PREVIOUS`；添加浏览器密码不会轮换这些密钥。

`MODEL_KEY` 不再随部署表单或 secret 下发。模型 key 现在只有一个通道：第 5 步里由 owner 粘贴进工作台的设置页。

对打印出的 URL 验证未认证的门禁：

```sh
curl -o /dev/null -sW '%{http_code}\n' https://<url>/app                                   # 200 — 登录页
curl -o /dev/null -sW '%{http_code}\n' https://<url>/api/messages                          # 401 — 无 bearer
```

检查登录页的密码和 passkey 控件是否可用。下一步 owner 的浏览器登录会验证所配置的密码。在 owner 配置模型之前不要发消息。

其他情况（本机超时）→ 按[附录 A](#appendix-a--custom-domain) 绑定自定义域名，然后对新主机名重跑本步验证再继续。

## 4 · 打开工作台

在 owner 的浏览器打开部署的根 URL。owner 直接在登录页输入密码。登录后出现模型设置向导，随后是可选的 passkey 注册。不要通过 agent 工具收集密码。

如果所配置的密码被拒绝或不可用，按[浏览器访问恢复](deploy.md#recover-browser-access)处理。等到可见的已认证工作台出现后再继续。

## 5 · 模型 key —— 只经 owner 之手

向 owner 索要模型服务商的 API key（默认服务商 DeepSeek：[platform.deepseek.com](https://platform.deepseek.com) → API Keys）。**由 owner 粘贴进工作台**：Settings（右上角头像）。如果 owner 把 key 发到聊天里，拒绝接收并指回设置页——被拒绝的 key 也会在那里得到清晰的提示与诊断。

## 6 · 首条消息与交接

owner 在工作台发一条消息（"hi"），Sig 作答。看到模型回复之前不要汇报成功。此检查无需 connector。

交付部署 URL 和 Worker 名。owner 可以在手机或第二个浏览器打开同一 URL，用密码或 passkey 登录。把 owner 引向 [README](../README.md#2-connect-your-computer) 里的第二段 prompt（由 [agent-connect.md](agent-connect.md) 支撑）来连接电脑。密码重置请链接[浏览器访问恢复](deploy.md#recover-browser-access)。

## 附录 A · 自定义域名

当 workers.dev 不可达（中国大陆）或 owner 想要自己的主机名时需要。要求域名的 DNS 托管在同一个 Cloudflare 账号（免费版即可）。

1. 列出账号的 zones（`npx wrangler` 授权 token → `GET https://api.cloudflare.com/client/v4/zones`），与 owner 商定主机名（`sig.example.com`）。
2. 绑定——控制台：Workers & Pages → 该 Worker → Settings → Domains & Routes → Add → Custom domain；或 API：`PUT /accounts/{account_id}/workers/domains`，参数 `{hostname, zone_id, service, environment:"production"}`。
3. 对新主机名重跑第 3 步的验证。把**最终 URL** 交给 connector 安装使用——机器拨打的是它们拿到的地址。如果机器此前配对的是别的主机名，用 [agent-connect.md](agent-connect.md) 重新连接。
4. 可选：关闭 workers.dev 路由（Worker 设置，或 `"workers_dev": false`）——反正部署不会在那里应答任何面向 owner 的内容。

## 故障手册

- **部署因名称失败**（已被占用）——换一个名字，重试第 2 步。
- **设置了密钥后 `/api/messages` 仍返回 401** —— 常驻的 Durable Object isolate 在 `secret put` 之后几分钟内仍钉着旧 secret；重新部署一次（`npx wrangler deploy --name <name>`），或等一分钟再验证。这是平台预期行为，不是密钥错了。
- **刚部署的修复"没生效"，或 `/app` 表现得像旧版本** —— 又是常驻 isolate；同样的处理方式。
- **Sig 回答「模型服务拒绝了这个 API key」** —— 粘贴的 key 无效或过期；owner 在 Settings 里重新粘贴。服务商的确切错误以 `model_call_error` 记录在渠道日志里。
- **Sig 回答「还没有配置模型 key」** —— 第 5 步还没发生；工作台的提示带有添加 key 的按钮。
- **大陆网络下 wrangler 连不上 Cloudflare** —— 设置 `HTTPS_PROXY`；`wrangler tail` 需要显式设置。代理挡住部署主机名时：验证步骤用 `curl --noproxy '*'`。
- **重新部署后 connector 重连循环** —— 还是常驻 isolate；它的重试循环一分钟内自愈。循环超过几分钟，再查 `sig status` 和 `sig logs`。
- **显式 `SERVER_KEY` 丢失** —— 无法重新推导。签发一把新钥匙，机器重连期间把旧钥匙留在 `SERVER_KEY_PREVIOUS`（见 [deploy.md](deploy.md#secrets-and-rotation)），错过窗口的机器重新配对。新生成密钥的部署没有 `SERVER_KEY`；改为保存好它们的 Durable Object 存储。

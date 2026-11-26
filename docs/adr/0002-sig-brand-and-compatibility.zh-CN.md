# Sig 品牌与稳定的部署、会话标识

状态：下方「保持稳定」的兼容清单已被 [ADR-0009](0009-drop-shepherd-compatibility.md) 取代——事实证明不会有改名前的用户；品牌决策（名称、标识、`sig` 命令）仍然有效。

产品名是 **Sig**，取自 Sigma（∑）。公开的 connector 命令是 `sig`，取代 ADR-0001 决策 10；其 npm scope 见 [ADR-0008](0008-nightboats-npm-scope.md)。原来的 `bin/shepherd.js` 入口保留为转发包装，供指向 checkout 的服务定义使用。`SIG_HOME` 与 `SIG_MACHINE_NAME` 优先于其 `SHEPHERD_*` 别名。默认状态目录保持 `~/.shepherd`，既有的配对凭据、worker 与日志无需搬文件即可继续使用。

保持稳定：Cloudflare Worker 名与 Durable Object 绑定、数据库名、签名/推导字符串、会话 cookie、服务标签（`dev.shepherd.connector`）、worker 分支前缀、私有工作台包名、agent 扩展/MCP 标识。它们标识既有资源、凭据与可续接的会话；随品牌一起改会制造新部署或破坏续接。GitHub 链接继续指向 `iefnaf/shepherd`，直到仓库本身改名。历史调研、已接受的基线决策与已记录的评测输出保留原名。

∑ 标志是 `public/brand/sig.svg` 中与字体无关的 SVG，旁边有 512 × 512 的 PNG 导出。只有这两个公开资产免认证供人访问；它们绝不进入 Durable Object。（曾使用该 PNG 的飞书头像预设随聊天渠道一起移除——见 ADR-0003。）

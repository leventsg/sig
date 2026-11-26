# 放弃 Shepherd 兼容层

状态：已接受并实现。取代 [ADR-0002](0002-sig-brand-and-compatibility.md) 的「保持稳定」清单；ADR-0002 的品牌决策（名字 Sig、∑ 标识、`sig` 命令）不变。

ADR-0002 曾保留全部 Shepherd 时代的标识——`~/.shepherd` 状态目录、`SHEPHERD_*` 环境别名、`dev.shepherd.connector` 服务标签、`shepherd_session` cookie、`shepherd-steward` Worker 名、`@shepherd/*` 包名、`shepherd:keyid:v1` / `shepherd:channel-secret:v1` 推导字符串、`shepherd/` worker 分支前缀、`/shepherd` 扩展命令及其 `shepherd.command` / `shepherd.report-reminder` 条目类型——好让既有部署、凭据与可续接会话继续工作。此后产品没有对外发布、除 owner 自己的机器外没有用户，所以没有任何外部东西依赖那些名字，而混杂词汇是持续的困惑源（面向用户的文案还在叫 owner 跑 `shepherd upgrade` / `shepherd repo-config`——新装机器上根本没有这些命令）。ADR-0002 钉住的一切现在一次性改名：

- 状态目录 `~/.sig`（`SIG_HOME`）；无 `SHEPHERD_HOME` / `SHEPHERD_MACHINE_NAME` 回退，子进程环境只剥离 `SIG_*` 命名空间。
- 服务标签 `dev.sig.connector`、单元入口 `bin/sig.js`；删除 `bin/shepherd.js` 转发包装。
- 会话 cookie `sig_session`；Worker 名 `sig-steward`；工作台包 `@nightboats/protocol` / `@nightboats/steward`（公开 scope 见 [ADR-0008](0008-nightboats-npm-scope.md)）。
- 推导字符串 `sig:keyid:v1` / `sig:channel-secret:v1`；worker 分支 `sig/<threadSlug>-<n>`。
- 扩展命令 `/sig` 配 `sig.command` / `sig.report-reminder` 条目类型与 `[sig:command <id>]` 转向标记；安装资产 `sig-pi-<version>.ts` / `sig-report-<version>.mjs`；Claude 的 MCP 服务器键 `sig`（工具 `mcp__sig__report`）；steward 扩展及其 `sig-situation` / `sig-notes` / `sig-role` 提示小节。

后果（全部在发布前接受）：跑过改名前构建的机器要重新配对（`sig connect`），因为其凭据住在旧的 `~/.shepherd` 下；任何已部署的 `shepherd-steward` Worker 用 `wrangler delete` 拆除而不是原地升级；改名前打开的 worker 会话无法跨标识变更续接。历史记录（早期 ADR、调研笔记、spike 结论、已记录的评测输出）保留原名，遵循 ADR-0002 定下的约定。

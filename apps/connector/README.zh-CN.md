<p align="center">
  <img src="brand/sig.svg" alt="Sig logo" width="96" height="96">
</p>

# Sig connector

[English](README.md) · 简体中文

`@alexlikevibe/sig` 会安装 `sig` 命令。Sig 是部署在你 Cloudflare 账号里的个人智能体（personal agent）；connector 运行在 macOS 或 Linux 电脑上，把这台电脑接入 Sig。它保持到你部署地址的 WebSocket 连接，启动本地的 pi、Claude Code 等 coding agent，并把进展回传给个人智能体。

Connector 只主动发起出站连接，不需要在电脑上开放入站端口。

## 环境要求

- macOS 或 Linux
- Node.js 22.18 或更新版本
- npm 7 或更新版本
- 已部署的 Sig 工作台
- 已单独安装并完成认证的本地 coding agent，例如 pi 或 Claude Code

## 安装

在需要运行 coding agent 的电脑上全局安装：

```sh
npm install --global @alexlikevibe/sig
sig --version
```

请使用当前用户可写的 npm prefix。遇到权限问题时不要用 `sudo` 绕过。

## 连接电脑

打开 Sig 网页工作台，进入 **机器 → 添加机器 → 生成配对命令**。工作台会生成一次性命令：

```sh
npx @alexlikevibe/sig connect https://sig.example.com <pairing-code>
```

如果已经全局安装 connector，可以直接运行：

```sh
sig connect https://sig.example.com <pairing-code>
```

配对码只能使用一次，10 分钟后过期。`connect` 会保存设备凭证，在 macOS 安装 launchd 服务、在 Linux 安装 systemd 用户服务，并启动 connector。没有受支持服务管理器的机器可以加 `--foreground`，并保持终端打开。

### 无法直连部署地址的网络

部分网络（典型如未开代理的中国大陆）无法访问 `*.workers.dev` 等域名。请传入代理，让配对请求和长连接都能通过：

```sh
sig connect https://sig.example.com <pairing-code> --proxy http://127.0.0.1:7890
```

不传 `--proxy` 时，`connect` 会捕获环境变量 `HTTPS_PROXY` 并持久化；后台服务、git 和 agent worker 都会继承该代理。可随时用 `sig doctor` 检查连通性，用 `sig proxy` 查看或修改已存储的代理。

配对后，在 Sig 工作台打开**机器**，找到在线机器并点击**添加目录**。选择一个已有目录或输入其绝对路径，Sig 会自动检测是否为 Git 仓库；普通目录也能添加，只是没有分支、worktree 隔离和 PR 支持。等待登记成功后再开始任务。逐个添加允许 Sig 使用的目录，无需重启 connector。

请明确指定仓库路径，不要登记整个 home 目录。

## 管理 connector

```sh
sig status                 # 查看服务、配对、worker 和已登记仓库
sig logs -n 50             # 查看最近日志
sig stop                   # 停止并取消开机自启
sig start                  # 启用并启动
sig restart                # 重启后台服务
sig upgrade                # 安装最新包并重启
sig uninstall              # 移除服务，保留本地状态
```

状态保存在 `~/.sig/`。你可以随时在 Sig 工作台撤销一台电脑。

## 许可证

采用 [MIT License](LICENSE)。

## 文档

部署与 connector 操作手册位于 [Sig 仓库](https://github.com/iefnaf/sig)：

- [部署 Sig](https://github.com/iefnaf/sig/blob/main/docs/deploy.md)
- [连接电脑](https://github.com/iefnaf/sig/blob/main/docs/agent-connect.md)
- [用法与 agent 行为](https://github.com/iefnaf/sig/blob/main/docs/usage.md)

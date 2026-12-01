# Agent connector 操作手册

你是一个 coding agent，运行在 owner 想连接到既有 Sig 部署的电脑上。安装 connector、配对这台机器、登记 owner 选定的仓库，并用一个真实任务做验证。云端部署见 [agent-deploy.md](agent-deploy.md)。

## 0 · 检查机器与目标

- 确认这台机器就是将要运行 coding agent 的机器。向 owner 索要既有 Sig 的 HTTPS URL，以及要连接的本地仓库路径。
- 检查 macOS 或 Linux、Node ≥ 22.18（`node -v`）、npm、git。后台模式在 macOS 上用 launchd，在 Linux 上用 systemd 用户服务。容器或没有受支持服务管理器的机器，使用前台模式，并说明其终端必须保持打开。
- 检查将要使用的本地 coding agent：新事项默认用 Codex（`codex --version`，稳定版 0.124.0+）；pi（`pi --version`）和已安装的 Claude Code（`claude --version`）可显式选择。这些 CLI 独立于 connector。若缺失，按官方说明安装 owner 选定的 agent。让 owner 直接完成它的登录或服务商配置，凭据不进聊天和日志。云端模型 key 不会配置本地 coding agent。
- 如果已安装 `sig`，先运行 `sig status`。保留正确的配对。如果它指向别的部署，确认要替换目标后再重新配对。
- 检查 `SIG_HOME` 覆盖但不要倾倒环境变量。自定义状态目录无法安装共享的后台服务；澄清意图或改用 `--foreground`。
- 验证部署 URL 可达。未认证的 `GET /app` 返回 401 属预期。在 URL 只能通过本地 HTTP 代理访问的网络（受过滤网络、中国大陆）上，用 `sig connect <url> <code> --proxy http://127.0.0.1:7890` 连接——两条通道（fetch、WebSocket）、connector 的 `git` 调用以及 worker 子进程都跟随它，且选择会被存储，后台服务无需继承环境。shell 里已设置的 `HTTPS_PROXY` 会被自动捕获；出问题时 `sig doctor` 诊断直连与代理两种可达性。

不要读取凭据存储，也不要让 owner 把 SERVER_KEY、模型 key、登录链接或设备 token 粘贴到聊天里。配对只需要一个短时效的 code，而不是 owner 的永久 SERVER_KEY。

### Codex 配置

新事项（或没有历史 worker 的事项）默认使用 Codex。另行安装官方 CLI：`npm install --global @openai/codex`，检查 `codex --version`（**稳定版 0.124.0 或更新版本**），并在终端完成 `codex login` 或本机服务商配置。不要把认证文件或 key 粘贴到聊天中。connector 在启动时检测已安装的 agent；安装或修复后运行 `sig restart`，检查机器上报的 agent。缺失、损坏或版本过旧的 Codex 不会被上报为可用。

显式选择 agent 优先；否则已有事项沿用最新 worker 的 agent。旧 worker 缺失 agent 值时仍按 pi 处理。机器必须支持所选 agent：Codex 不可用时，安装/修复它，或显式选择 pi、Claude Code；Sig 不会静默回退。Codex 使用本机默认模型、服务商和 profile；显式任务模型只覆盖模型。Sig 的云端模型配置独立。

派发前与 owner 确认[写入与只读权限](usage.zh-CN.md#本地-coding-agent)。

## 1 · 安装 connector

如果公开的 npm 包可用（`npm view @alexlikevibe/sig version`），安装到稳定位置：

```sh
npm install --global @alexlikevibe/sig
sig --version
```

使用 owner 正常的 Node 安装和用户可写的 npm prefix；不要为了修权限去用 `sudo`。全局安装让后台服务有稳定的可执行路径，也让 `sig` 命令可供后续步骤使用。

### 如果包尚未发布

npm 404 不等于安装成功。使用可访问的 [iefnaf/sig](https://github.com/iefnaf/sig) checkout；如果访问被拒，请 owner 授权 GitHub 或提供 checkout。在仓库根目录，使用其固定的 pnpm 版本：

```sh
git clone https://github.com/iefnaf/sig && cd sig   # 或使用已有 checkout
pnpm install
pnpm --filter @alexlikevibe/sig build
sig_package_dir="$(mktemp -d)"
npm pack ./apps/connector --ignore-scripts --pack-destination "$sig_package_dir"
npm install --global "$sig_package_dir"/alexlikevibe-sig-*.tgz
sig --version
```

构建出的 tarball 包含 CLI 及其资产，因此安装出的服务不依赖 checkout 或 npx 缓存。如果在运行中的 connector 上安装更新，之后运行 `sig restart`。npm 包发布之前，更新靠重复这套源码安装流程，而不是 `sig upgrade`。若遇到的是网络或 registry 错误而非缺包，先诊断错误，不要把它当作包未发布的证据。

## 2 · 与个人智能体配对

让 owner 打开既有 Sig 网页工作台，进入 **Machines → Add a machine → Create pairing command**（中文：**机器 → 添加机器 → 生成配对命令**）。安装完成后再生成 code；它是一次性的，10 分钟过期。

工作台生成的命令形如：

```sh
npx @alexlikevibe/sig connect https://sig.example.com <pairing-code>
```

用已安装的 CLI 加上该命令里的 URL 和 code（受过滤网络追加 `--proxy <url>`——见第 0 步）：

```sh
sig connect https://sig.example.com <pairing-code>
```

owner 可以直接在自己的终端运行，让配对 code 不出现在 agent 的记录里。拥有已授权的浏览器会话时，agent 可以执行配对而不在报告里复述 code。使用最终可达的部署 URL，不要复用示例里的 code。

`connect` 保存设备凭据、安装后台服务并启动它。在没有 launchd/systemd 用户服务的机器上，改为在持久终端里运行 `sig connect <url> <code> --foreground`。code 过期或已被使用，就在工作台重新生成。owner 无法登录时，按[浏览器访问恢复](deploy.md#recover-browser-access)处理。绝不在聊天里索要密码或 SERVER_KEY。

## 3 · 登记选定的仓库

在网页工作台打开 **Machines**，找到已连接的机器，选择 **Add directory**（中文：**机器 → 添加目录**）。选择一个已有目录或输入其绝对路径，然后等待登记成功。owner 选的每个目录都重复一遍。connector 会自动识别 Git 仓库；普通目录同样可以登记，但没有分支、worktree 隔离和 PR 支持。

connector 先在本地解析并保存每个目录的标识，工作台随后显示为已登记。登记期间保持 connector 在线。无需重启。

除非 owner 想要别的写入策略，保持默认 `worktree` 隔离——普通（非 Git）目录只能以 `in-place` 运行。不要把 `--approve` 当作安装捷径：它启用仓库的本地 pi 扩展，是另一个独立的信任决定。仓库设置见 [deploy.md](deploy.md#connecting-a-machine)。

## 4 · 验证整条连接

1. 运行 `sig status`。确认目标部署、已安装/运行中的服务（或存活的前台进程）以及已登记的仓库。仅有保存的配对不能证明 WebSocket 已连接。
2. 检查 `sig logs -n 50` 里的 `welcomed` 事件，并确认工作台 Machines 页里这台机器**在线**、仓库和 agent 符合预期。先解决反复连接失败的问题再继续。
3. 在工作台里让 Sig 用 **Codex** 跑一个小的只读任务，例如："在这台机器上用 Codex 总结这个仓库的 README，不要修改文件。" 如果 owner 明确选择了 pi，则改用 pi 完成此项检查。验证任务返回结果且其会话记录可以打开。Claude Code 的适配器不支持 Sig 的只读模式；如果只配置了 Claude Code，如实报告只读检查待完成，而不是宣称通过或悄悄派发一个有写权限的任务。

交接机器名、已连接的仓库和观察到的任务结果。说明电脑必须保持唤醒和联网，并把以下管理命令交给 owner：

```sh
sig status
sig logs -n 50
sig stop
sig start
sig restart
sig uninstall   # 移除服务，保留本地状态
```

状态存储在 `~/.sig/`。owner 随时可以在工作台撤销机器。更新与运维见 [deploy.md](deploy.md)，agent 行为与会话查看见 [usage.md](usage.md)。

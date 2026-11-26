# ADR-0012：Deploy-to-Cloudflare 按钮是主部署渠道

取代 [ADR-0007](0007-agent-driven-deploy.md) 的渠道次序。runbook 保持其 agent 引导渠道的角色，secret 纪律不变。

ADR-0007 agent 优先选择背后的两个前提都已过期。第一，按钮表单现在收集 Worker secret：它读取 `.dev.vars.example` 的声明（2025-07 平台更新日志）和 `package.json` 里 `cloudflare.bindings` 的字段描述，旧按钮缺失的部署后终端步骤不复存在——而 [ADR-0010](0010-browser-password-authentication.md) 把其余一切也移出了终端：登录密码进了部署表单，模型 key 进了工作台的设置页。第二，公开镜像上的实地点击显示表单会用示例文件的值预填每个字段，这敲定了模板文件必须采用的形态。相比之下，agent 驱动部署保留其真实方差：名称冲突、代理处理、异构 agent 围绕 runbook 的即兴发挥。

- **README 的开始使用以按钮领衔。**agent prompt 保留为文档化的备选：workers.dev 不可达（自定义域名）、端到端验证、经 agent 运营的 owner。`docs/agent-deploy.md` 角色不变。
- **部署表单只问一个 secret。**`LOGIN_PASSWORD` 附带空的示例值：表单会预填示例所带的任何值，非空示例会让每个按钮部署都带着一个仓库里公开的登录密码。模型 key 现在只有一个渠道——登录后工作台的设置页。
- **表单无法强制密码策略**（最小长度、泄露筛查）。被拒密码在登录时浮出，登录页上写明控制台补救；登录时探出拒绝状态的加载期探针作为跟进项跟踪。
- 终端与 agent 部署保留 `MODEL_KEY` 支持；其播种一次的语义不变。

后果：仓库公开时按钮激活，ADR-0007 的开源卡点（公开仓库、connector 上 npm）仍然成立；部署面一变就要对按钮路径做线上重验——pnpm monorepo 经 Workers Builds 的构建是当前未关闭的检查项；connector prompt（README 第 2 步）保持 agent 驱动，因为在目标机器上安装与配对需要本地判断，表单替代不了。

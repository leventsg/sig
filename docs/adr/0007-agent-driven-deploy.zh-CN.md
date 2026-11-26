# ADR-0007：由 agent 驱动的部署

密码设置与浏览器交接已被 [ADR-0010](0010-browser-password-authentication.md) 取代。agent 引导的部署仍受支持，不再要求一次性登录链接。渠道次序——runbook 作为主部署渠道——已被 [ADR-0012](0012-deploy-button-primary.md) 取代；runbook 仍是 agent 引导渠道。

Deploy-to-Cloudflare 按钮只覆盖 `wrangler deploy`；让一个部署真正可用的一切——可达的主机名、secret、第一台机器、浏览器登录、模型 key——之后仍要在终端里完成。而且按钮的默认地址在大陆不可用（`*.workers.dev` 在那里被封锁），按钮流程不动控制台就修不了。我们决定主部署渠道是一份由 owner 自己的 coding agent 执行的 runbook：owner 把指向 `docs/agent-deploy.md` 的一段话交给自己的 agent，agent 负责部署、验证、配置 secret，并引导必须由人完成的步骤。初始化遵循 ADR-0003 的设计：agent 生成并设置 SERVER_KEY（及可选 MODEL_KEY），然后用它验证 owner API。

- **runbook 是第一体验面**：仓库里一个带版本的文件，由 owner 的 agent 从源头读取而非从聊天粘贴。写作形态是带逐步验证与停止点的编号步骤——可被异构 agent（pi、Claude Code……）执行，不是给人读的散文。其故障手册吸收试点部署实际撞上的诊断路径（名称冲突、常驻 isolate 代码滞后、模型 key 被拒、secret 设置出错）。
- **默认地址是 workers.dev**，配防撞的唯一 worker 名（`npm run deploy -- --name <name>`；workers.dev 名全局有效，防撞名避开仓库默认值）。自定义域名退出主线、进 runbook 附录，只在 workers.dev 不可达或 owner 想要时附上。
- **secret 纪律是渠道契约的一部分**：secret 可由 agent 编排但绝不被它观察——提示词、工具参数、回显输出里都不出现 key。SERVER_KEY 由 agent 跑的命令生成（`openssl rand -hex 32`，直管进 `wrangler secret put`）并经带外交给 owner；模型 key 的渠道是工作台的设置页（或 owner 自己跑的命令）。
- **owner 的部分是一段话和第一条消息**：agent 跑 runbook、验证闸门、交接一个能用的的工作台（经 owner API 签发的一次性登录链接）。
- Deploy 按钮保留为无 agent 的备选，不变；ADR-0003 的 SERVER_KEY 设计不受影响——部署如何产生与谁拥有它正交。

后果：runbook 要能按原文执行，仓库必须公开、connector 必须发到 npm（开源的两个卡点）；runbook 描述的流程一变就要重新验证——把它当代码，不是文档。

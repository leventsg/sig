# ADR-0013：Codex App Server worker 与新事项默认值

状态：已接受（2026-11-30）。明确修订原本排除 Codex 的 **ADR-0001 决策 3**。owner 已批准 [Codex 实施计划](../superpowers/plans/2026-11-26-codex-app-server.md)第五阶段。接受产品决策不代表真实联调或 routing eval 闸门已完成；结果以计划记录为准。

## 背景

Sig 已通过 `AgentAdapter` 抽象本地 coding agent。Codex App Server 通过标准 stdio 提供持久化 thread、turn 改向/中断和结构化最终输出。接入时需保留已有事项、旧 connector 消息、本机模型配置和原生会话记录的本地归属。

## 决策

1. **通过 `codex app-server` 支持 Codex**，要求稳定版 CLI 0.124.0 或更新版本，继续支持 pi 与 Claude Code。只有检测到可用安装后才在 `hello.agents` 上报；认证留在本机。不依赖抓取 `codex exec` 输出、私有数据库、全局配置修改或实验性完整历史 API。
2. **Agent 选择顺序：**显式任务 agent → 已有事项最新 worker 的 agent → 无可沿用 worker 时 Codex。只有显式选择才切换 agent，遵循既有分支/接力规则。旧 worker 缺失 agent、旧机器 agents 为空及未带 agent 的旧 `start_worker` 协议消息继续兼容 pi。新默认不改变 Sig 自身云端模型/服务商。
3. **按实际 Agent 能力过滤机器。** Codex 任务要求机器上报 Codex 能力。无符合条件机器时，明确提示安装/修复 Codex 或显式选择 pi/Claude Code，不静默切换 agent。离线排队、换机与重试保留所选 agent。
4. **保留本机配置并明确权限。**沿用 Codex 默认模型、服务商和 profile；只有显式任务 model 覆盖模型。写任务采用 `danger-full-access`、`never` 审批及仓库现有隔离策略。只读任务在 thread/turn 上使用只读沙箱，并禁用 MCP、Apps、插件、外部执行功能、网页搜索及 notify hook，包括所选 profile 的工具开关。pi 的 `approveProject` 不限制 Codex 访问。暂不支持图片输入及原生排队 follow-up。
5. **复用生命周期与数据边界。**投递任务前持久化官方 thread 身份/路径；续接同一 thread，以原生 command marker 和完整性锚点对账，不自动重放不确定命令。summary/full 历史从可信持久化本机路径读取，经认证的临时中继传送，未知记录保留 raw；不建立云端档案或浏览器持久缓存。机器离线或记录不可用明确报错。ADR-0005 的本地记录归属、ADR-0011 的目标校验规则继续有效。

## 影响

- 新工作默认需要可用 Codex，owner 可显式选择其他 agent。已有 pi/Claude Code 工作沿用原 agent。
- 写任务有完整本机权限；worktree 用于分离 Git 改动，不隔离任意系统副作用。只读模式不只依赖提示词。本地认证和模型错误直接呈现，不回退。
- worker 锁和原生文件活动检查不是跨 Codex 应用的 OS 级锁。marker 不保证 shell/tool 副作用严格 exactly-once；report/settled 独立持久化可能产生补写重复报告。
- 恢复观察上限 64 MiB，证据不完整时保守拒绝。full 历史分片大记录，对超过约 256 MiB 的单条记录明确拒绝，续读校验前缀。浏览器每加载 64 MiB 后暂停等待继续。Codex 原生 Limited 记录未保存的事件不能凭空展示。
- routing eval 和真实联调仍为验收闸门，macOS 结果不代表 Linux 已通过。本 ADR 不授权发布或部署，不改变数据库结构或云端协议。

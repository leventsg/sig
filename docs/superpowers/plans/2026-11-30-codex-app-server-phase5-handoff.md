# Codex App Server：前四阶段校验与第五阶段交接

校验日期：2026-11-30（Asia/Shanghai）。本文件可作为新会话的任务入口，不依赖之前聊天记录。

> 后续状态：用户已在本会话明确批准执行第五阶段；已沿用完整未提交工作区实施。最新实施、审查及验证结果以[原计划的阶段五记录](2026-11-26-codex-app-server.md#阶段五记录)为准。下文是实施前交接快照，授权与默认值的历史描述不代表当前状态。

## 结论与授权边界

前四阶段的实现、确定性测试和当前阶段所需检查已重新校验，通过。复审发现并修复了一处阶段一缺口：stdout 非法 UTF-8 原先被替换成 `�` 后继续处理，现使用 fatal streaming TextDecoder，非法字节及 EOF 残缺序列均以协议错误关闭连接；合法跨 chunk UTF-8 保持正常。两项回归先失败，再修复到通过，独立复核通过。

**这不代表第五阶段或整个产品的真实联调已完成。** 新事项默认仍是 pi，尚未修改默认派发、提示、ADR 或安装文档。外部真实模型下的写任务、只读写入拒绝、控制与恢复、已部署网页、Linux 和完整 routing eval 仍未完成。

本轮用户仅要求“验证前四阶段，成功后创建交接文档”。第五阶段尚未开始，不能从本文件自动推断已获当前会话授权。新会话用户明确要求“执行第五阶段”或“按此交接执行第五阶段”时，记录该授权后执行，不必重新询问已确认产品决定。仅要求阅读或解释时不实施。

## 工作区：必须保留未提交实现

- 仓库：`/Volumes/macOS/VSCodeProject/GoProject/project/sig`
- 分支：`feat/codex-app-server-phase1`
- 本次基线 HEAD：`02d15f511af3cf06b8727f869efe6dc0a518f9be`
- **前四阶段实现全部仍在修改/未跟踪文件中，未 commit、push、PR、发布或部署。仅 checkout 此 HEAD 得不到 Codex 实现。** 新会话应继续使用当前目录；若另建 worktree/换机器，必须携带完整 dirty tree，不能只复制本文或从 HEAD 开工。
- `tsconfig.base.json` 的 `noEmit: true` 在本轮开始时已存在，不在此前阶段记录中。本轮未修改或回滚它；新会话应保留并单独判断其来源。
- `package.json.packageManager` 是权威版本：pnpm 10.33.0（含现有 integrity 后缀），不要无故改动。当前 Node v22.23.3。
- Wrangler 生成的 `worker-configuration.d.ts` 被 gitignore 忽略，是正式 typecheck 的准备产物，不应当作手写实现提交。

先运行 `git status --short --branch`，检查后面的文件清单和 SHA-256。若与本次快照不同，以当前实际代码为准，补受影响的验证，不照搬通过结论；不要 reset、clean、stash 丢掉既有工作。

## 已完成内容及代码入口

| 阶段 | 当前实现 | 主要入口与回归 |
| --- | --- | --- |
| 1 | 最低版本检测；标准 stdio；initialize → initialized；ID 关联；通知/请求分离；严格 JSONL/UTF-8；超时、退出、pending 和进程树清理；环境过滤和诊断脱敏 | `apps/connector/src/codex-process.ts`、`test/codex-process.test.ts`（现 32 项）、`test/fake-codex.mjs` |
| 2 | 按安装注册；显式 Codex；官方 thread ID/path 先落盘再发任务；逐轮结构化报告；steer/interrupt/正常续接；只读限制和能力降级 | `codex-adapter.ts`、`agent.ts`、`store.ts`、`connector-app.ts`、`worker-manager.ts`；adapter/manager 及旧 pi/Claude 回归 |
| 3 | 原生 user marker 投递证据；双锚点游标；保守 dedup；崩溃补结算/恢复；watchdog；停止竞争和预算；同一 thread、评估式续接、不重放原命令 | `codex-session.ts`、`commands.ts`、`worker-manager.ts`；`codex-session.test.ts`、`codex-recovery.test.ts` |
| 4 | 可信本地路径 summary/full；巨型记录分片与游标；退出后读取；Codex 网页消息/工具/用量/错误/原文；语义去重、工具失败合并和损坏 JSON 原文；history=true | `codex-history.ts`、`full-session-history.ts`、`worker-manager.ts`；`apps/steward/ui/session-model.js`、`session.js`；history/UI/relay 回归 |

上表未写完整目录的源文件在 `apps/connector/src/`，对应 connector 测试在 `apps/connector/test/`。详细需求、阶段授权、历次审查修复和历史验证见 [原分阶段计划](2026-11-26-codex-app-server.md)。早期记录的“恢复/历史暂不支持”是阶段二当时的限制，已分别在阶段三、四解除；不要按旧阶段临时状态回滚当前能力。

只读限制不是单纯提示词：保留 thread/turn 的 read-only sandbox，禁用有效配置中的 MCP、Apps、插件、外部执行入口、notify 等，并覆盖基线所选 profile 的工具开关。写任务保持完整访问、never 审批；沿用本机 provider/默认模型，仅显式 model 覆盖。不改变 steward 自己的模型/provider。

## 本次重新校验的实际证据

所有命令从仓库根运行；下列结论针对本文 SHA-256 快照。

```sh
pnpm --filter @alexlikevibe/sig exec vitest run --maxWorkers=4
pnpm --filter @alexlikevibe/steward test test/ui-session.test.ts test/history-relay.test.ts test/ui-modules.test.ts
pnpm typecheck
pnpm --filter @alexlikevibe/sig build
git diff --check
```

- Connector 全量：退出码 0，49 个文件 / **580 项通过**；1 个文件 / 1 项 opt-in live PR 测试按设计跳过。
- Steward 本次相关 UI/shipping/history relay：退出码 0，3 个文件 / **82 项通过**。两组共 **662 项通过，1 项跳过**；不是完整 steward suite 或完整 `pnpm test` 的替代声明。
- 根目录正式 `pnpm typecheck`：protocol、connector、steward、preview-machine 全部退出码 0，含必要的 Wrangler 类型生成。
- connector build、tracked/untracked whitespace 检查：退出码 0。`dist` 为忽略的构建产物。
- 独立审查重新逐项核对了阶段 1/2 与 3/4，未只依赖以前的通过记录。UTF-8 修复独立 process/adapter 63 项通过；恢复/历史审查的相关回归亦通过。当前无剩余已识别的阶段 1–4 阻塞项。
- 测试输出有既有 Node experimental、第三方 source map 缺源和临时目录清理时的 logger 诊断，未造成失败或未处理 promise。

真实程序补验也已完成：

1. 当前 PATH/nvm 和 `/opt/homebrew/bin/codex` 都是 0.172.0，均通过真实 initialize、基线只读 RPC `configRequirements/read`、正常停止及 PID 清理检查。
2. 真实 Codex + 临时 CODEX_HOME + localhost 固定 401 provider：只读启动、错误结算、原生 marker 为 delivered、失败窗口不被补成 reported，均通过。
3. 上述进程退出后，summary/full 读取通过；full 页经过实际网页 assembler/describer 重组，10 条原生记录均识别为 Codex、保留 raw，UTF-8 用户文本只展示一次。

本地 401 模拟未访问外部模型，也未手工读取本机认证文件；不能据此声称真实账号认证、写任务或沙箱写拒绝已通过。所有临时进程、HTTP 服务和目录均已清理。

**不要启用 `SIG_PR_LIVE=1`。** 被跳过的 live PR 测试会创建 GitHub 仓库、push 和 PR，不属于本计划授权。第五阶段执行全量测试时保持它未启用；若继承环境已开启，应在测试子进程中显式关闭。

## 本机 Codex 安装背景

之前 `/opt/homebrew` 下的 0.124.0 原生主程序曾被 macOS 判定并移到废纸篓，JS 入口还在，所以出现 ENOENT。已从官方 npm 源更新到 0.172.0，本轮再次验证两个入口均正常。不要为了复测最低版本而在这台 Mac 强行恢复旧二进制、关闭防护或移除隔离属性；具体系统命中规则未证明为误报。

协议最小基线依旧是官方 rust-v0.124.0 定义及 fixtures；本机真实执行验证的是 0.172.0。新会话先重新检测，不假定路径、版本或认证状态始终不变。不修改 Codex 全局配置，不打印/提交 token 或认证文件内容。

## 第五阶段应执行什么

原计划第 8 节是完整验收依据。先读 `AGENTS.md`、`CONTEXT.md`、`docs/agents/domain.md`，以及 ADR-0001、0005、0011 的实际文件，再确认当前工作区与批准。

1. **默认选择顺序**：显式 input.agent → 已有事项最新 worker 的 agent → 无可沿用 worker 时 codex。已有事项沿用原 Agent，只有显式指定才按既有接力规则切换；不改变 steward 模型。
2. **严格机器能力过滤**：候选必须实际支持目标 Agent；没有 Codex 时明确拒绝并提示安装/修复或显式改选 pi/Claude，不自动回退。
3. **分开新默认与旧兼容值**：缺 agent 的旧 worker、空 agents 的旧机器、旧 start_worker 消息继续按 pi 兼容。不要全局替换 pi 字符串。
4. 更新 steward 工具说明/提示、相关 dispatcher/continuation/offline/retry 测试及 eval fixtures。Fixture 真正上报 Codex 能力，不能放宽生产过滤器凑通过。
5. 更新中英文根 README、connector README、`docs/agent-connect*.md`、`docs/usage*.md` 和有关设计文档；说明安装、认证、最低版本、模型配置、权限及限制。
6. 新建唯一编号的中英文 ADR，明确修订 ADR-0001 decision 3（它目前确实排除 Codex）。现在已有重复编号的历史 ADR，不要借本任务重编号；新会话重新检查编号，当前最大为 0012，0013 是候选。
7. 运行确定性验证、完整 routing eval 和真实联调，发现问题就在第五阶段修复并重验。通过前不标整体完成。

### 最需要阅读的第五阶段入口

- `apps/steward/src/dispatch.ts`：当前 `DEFAULT_AGENT = "pi"` 同时服务多个兼容路径。`startWorker` 的 `input.agent ?? DEFAULT_AGENT`、空能力回退和默认参数必须分开分析。
- `apps/steward/src/handoff.ts`：现有同 Agent 续接及跨 Agent 接力语义。
- `apps/steward/src/llm/extension.ts`：工具字段描述目前仍写默认 pi。
- `apps/steward/test/dispatch.test.ts`、`offline-dispatch.test.ts`、`handoff.test.ts`、`routing.test.ts`。
- `apps/steward/eval/harness.ts`、`dataset.ts`、`run-eval.ts` 与 `docs/routing-eval.md`。
- 根 README 中英文、`apps/connector/README*.md`、`docs/agent-connect*.md`、`docs/usage*.md`、`docs/design/connector-pi*.md`、`connector-do-protocol*.md`。

### 第五阶段最终验证命令

```sh
pnpm --filter @alexlikevibe/steward test test/dispatch.test.ts test/offline-dispatch.test.ts test/ui-session.test.ts test/history-relay.test.ts
pnpm --filter @alexlikevibe/steward eval:routing:selftest
pnpm test
pnpm typecheck
pnpm --filter @alexlikevibe/sig build
pnpm --filter @alexlikevibe/steward eval:routing
git diff --check
```

完整 routing eval 必须全量、真实模型：wrong-route <2%、missed-ask <3%、unnecessary-ask <15%。selftest、子集或旧运行结果不能代替。使用既有 runner/正常认证机制，不手工输出认证文件或把 key 写进命令/文档。缺凭据时如实记录“未验证”，不声称整体通过。

真实联调至少包括：写任务产出实际变更与报告；只读任务实际尝试写入并被拒（包括可绕过沙箱的外部入口）；运行中改向；中断后续接；空闲回收后续接；connector 重启恢复；网页完整历史；缺少 Codex 的机器提示准确。真实 macOS 不能替代 Linux 验证；无 Linux 环境时明确保留限制。不要把本次 localhost 401 probe 当成这些项目的完成证据。

## 不能丢掉的边界

- 恢复源观察上限 64 MiB；证据不足保持 ambiguous/拒绝自动继续。full 单条记录约 256 MiB 上限，超出显式拒绝而不截断。
- 历史前缀校验/summary 去重需要重扫前缀；网页沿用前向读取及 64 MiB 自动加载后手动继续，raw 不持久化到云端或浏览器缓存。
- 本机 worker 锁、descendant 和文件观察不是 OS 级跨应用 Codex 会话锁。marker 不承诺任意 shell/tool 副作用严格 exactly-once。
- report/settled 独立持久化之间崩溃可能补写重复报告；保留运行基线可避免遗失结算，不因此重放任务。
- 不改变权限/数据边界/产品范围；需要数据库迁移或云端协议变更时按原计划给出具体最小方案并取得确认。若触及 steward sweep/ledger 指定生命周期方法，执行 `verify-sweep-grid` 技能。
- 不自动 commit、push、创建 PR、发布包或部署。第五阶段末写回原计划并报告真实通过/未验证项目，不把预算或凭据不足当成已完成。

## 校验快照 SHA-256

仅覆盖实现/回归和本轮保留的 tsconfig，不包含会随交接更新的文档和忽略的生成文件。新会话可用 Python hashlib 或 shasum 对照；不匹配时检查实际变化。

```text
375099f97e355a4228f556cd766b31405baea7472be9e9df6c873292fd0bf95a  apps/connector/src/agent.ts
63f54a9234fc03000a6c6ad5328402eacd0db44c38bc9144f500e7a92403f165  apps/connector/src/codex-adapter.ts
f3230c31334c6a00b0990065b4b6b607143a0663aecfaf05bef2d414cd87c8a9  apps/connector/src/codex-history.ts
7ee3bc4eebaddd5940d70565dda06c7d947a015da031036c2feda8d11b28d0cb  apps/connector/src/codex-process.ts
0f173754f83855eaa252d277b38404712ac5f18f95a45bd68334682734d669d9  apps/connector/src/codex-session.ts
341f337d3dd51a4f1632101d43291fc8d4a524c06fc3cc6981369b1c1a9b6bf9  apps/connector/src/commands.ts
c2672c3b39c0154ef010045ddecf527cebed1cd9d4282446326b4218a035f7b4  apps/connector/src/connector-app.ts
10df1f011cb10e1b4c1cd3569b74d1e8255432fe9d3fa5fc123c67aa280455df  apps/connector/src/full-session-history.ts
7ad17aab0e4e01e691b177c08b891bbff0a27ee8f61a6fec5ec6e1ac6a215010  apps/connector/src/store.ts
2200afcb9658161f2950d6fb600bb37891b2f784133c3dfc5a9ba9df4cedbbb8  apps/connector/src/worker-manager.ts
1972552e37f6da178546a056daa1fb24a6a18ee42aecdff91fbb5e2f36d88542  apps/connector/test/claude-adapter.test.ts
124628c827a7af3fe3ebc87f38b8e2cc7400e916e8a1b556a849dc8b13be6985  apps/connector/test/codex-adapter.test.ts
f0f3be5ebcb8efb62f141c5ee50f27bdf89a3ba552b622debc7ad52df1d9df03  apps/connector/test/codex-history.test.ts
2e5006296c0e85a5aa648b702eb4da796534a122b45a3cd978111936dd897017  apps/connector/test/codex-manager.test.ts
90bb611ad2bcd295f9e8e6c044faaae7985e50435c2c90ec6dd148d2aa190986  apps/connector/test/codex-process.test.ts
9d777bc91a60fed6482ec0dae683d7742d394df7a1586da2b866cd13f4fb34d9  apps/connector/test/codex-recovery.test.ts
1e5929937081a501e7be1ecdc05119f749c5af9d690fed38165ee2947201568c  apps/connector/test/codex-session.test.ts
49fb2fe0c77e9451eaf752225851b6ea1039ef7e54812796e91bfd45d6eee469  apps/connector/test/fake-codex.mjs
c8fbcacc9d85a7beb3835388894faf131bb38a34e44c177285c4a9526f9b258b  apps/steward/test/ui-session.test.ts
72075fe12a86bd3a07ed3742392358105cc75a236f81d624f9aec62f1bcaa649  apps/steward/ui/session-model.js
e98d709363d85527ab63b90224f12da85a305c19dec7c430bca1ed078d53b1e9  apps/steward/ui/session.js
8c33694052857d1fdfc4bb9479ac3548481340de693517be9127d6717533a291  tsconfig.base.json
```

## 新会话可直接粘贴的指令

下面是待用户在新会话发送的模板，不是本轮已执行的授权：

> 阅读 `docs/superpowers/plans/2026-11-30-codex-app-server-phase5-handoff.md` 和原计划，核对当前工作区及校验快照。我批准执行第五阶段；沿用前四阶段实现，完成默认派发、文档/ADR、全部必要验证和真实联调，审查修复后更新记录。未验证项如实保留，不提前声称整体完成，不自动 commit、push、创建 PR、发布或部署。

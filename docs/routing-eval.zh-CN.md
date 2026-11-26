# 路由评测（issue #7，steward.md §3.4，ADR-0001 决策 14）

路由是产品价值的核心：把一句话挂到正确的 Thread、新开一个、或者反问——绝不瞎猜。任何对 **steward 提示词、工具定义、`threads.findCandidates` 或模型**的改动，合并前都必须跑本评测并达标。常规 CI 保持纯确定性；此闸门按需运行（要花真实模型 token）。

## 运行方式

```bash
cd apps/steward

pnpm eval:routing                     # 对 deepseek-flash 跑迁移来的 106 条用例
pnpm eval:routing:selftest            # 无模型无 key：世界/召回/闸门/计分检查
node eval/run-eval.ts --only 61,63    # 迭代时跑子集
node eval/run-eval.ts --limit 20      # 前 N 条
```

API key 解析顺序：环境变量 `DEEPSEEK_API_KEY`，然后 `~/.pi/agent/auth.json` 里的 `deepseek` 条目（开发机的 pi 凭据库；绝不打印）。更改默认模型（ADR-0001 决策 11）意味着要针对新默认重跑本评测。

任何 OpenAI 兼容端点都可以顶替目录里的服务商——本地路由器、代理、自托管服务器：

```bash
node eval/run-eval.ts --endpoint '{"id":"magpie","baseUrl":"http://127.0.0.1:3425/v1","apiKey":"…","model":"zhipu/glm-5.3-flash"}'
```

结果以 JSON 落在 `eval/results/`（提交的文件以 baseline 命名；带时间戳的是临时跑）。**三项阈值全部达标才退出码 0**——以 `pnpm --filter @shepherd/steward eval:routing` 接入合并检查。

## 指标（steward.md §3.4）

| 指标 | 定义 | 目标 |
|---|---|---|
| 错路由 wrong-route | 自动挂到/建到错误目标，或在纯聊天中派发 | < 2% |
| 应反问未反问 missed-ask | 应当反问，却挂上/新开/闲聊 | < 3%（占 ask 标注用例） |
| 不必要反问 unnecessary-ask | 标注里有明确路由却反问了 | < 15%（占非 ask 用例） |

每条用例在从 `eval/dataset.ts` 播种的全新内存世界里运行真实的 steward 扩展（`find_threads`、置信度闸门、`ask_user`）——106 条用例从 `spike-final` 逐字迁移（ADR-0001 决策 1），标注 A–G 加接力簇 101–106（spike bug 11：「按 X 方案实施」要挂到产出该方案的 thread）。列出候选的散文式回复算作反问（`pass_text_ask`）——带按钮的工具才是产品行为，文字反问不算路由失败——但仍被上报以保持可见。

## 已记录的运行

### 默认模型基线：`deepseek-flash-baseline.json`（+ `-confirm`），2026-10-17

**默认模型上闸门为绿**——最终树上三次运行，三项阈值全部达标（ADR-0001 决策 14）：

| 运行 | pass | wrong-route | missed-ask | unnecessary-ask |
|---|---|---|---|---|
| `deepseek-flash-baseline.json` | 93+1/106 (88.7%) | 1 (0.9%) ✓ | 0/11 ✓ | 11/95 (11.6%) ✓ |
| `deepseek-flash-baseline-confirm.json` | 92+2/106 (88.7%) | 0 (0.0%) ✓ | 0/11 ✓ | 12/95 (12.6%) ✓ |

（+1/+2 是文字反问 `pass_text_ask`，计为 pass。）拿到第一份真实模型基线花了三处修复，全部由这些运行发现：

1. **工具 schema**（`llm/extension.ts`）：`notes_commit` 参数用了 `Type.Intersect`，序列化成裸 `allOf` 且没有顶层 `type: "object"`——DeepSeek 以 400 拒绝（`schema must be a JSON Schema of 'type: "object"', got 'type: null'`），默认模型上**每一轮都挂**。改用合并后的 `Type.Object`。
2. **评测 harness 接线**（`eval/harness.ts`）：`buildEvalContext` 从未接上 `sendToWorker`/`interruptWorker`，因此挂接并转向——命令式追问用例的标注结局——抛 `ctx.sendToWorker is not a function` 并计为 `chat`（一个 4.7% 的错路由假象；修后 0–0.9%）。同类问题：`routines`（create / set_followup / suggest / cancel / pause）也缺失，于是「写完提醒我 review」以 `setFollowup 未定义` 失败而不是记下路由。`eval/` 在 tsconfig 的 include 之外，因此这些缺口从不在类型检查中浮出——扩展 context 接口时值得记住。
3. **提示词规则**（规则 2，`llm/extension.ts`）：症状/排查类话语（「有点慢，帮我看看」）挂在自选的 thread 上，用一个只读 worker 作理由。owner 的产品裁决：**不确定就问——只读排查不是豁免**（发现会落进错误 thread 的上下文）。规则 2 补充：一个可能源于同主题多个 thread 的症状属于「多候选匹配」情形 → `ask_user`；要求全面排查的是新工作 → 新 thread。这把 #63（唯一的 missed-ask）翻成 ask，顺带修好 #75（全面排查 → 新开）。

残余失败簇只有 unnecessary-ask（11–12/95，跨运行稳定）：下面这些标注边缘用例，每条都带数据集自注标记其可辩护。对比用 spike 基线（deepseek-flash，2026-10-14）：94.3% pass，错路由 1.9%，漏问 0%，不必要 4.2%——记录在案的运行间方差 88–93%（spike README 的回归协议：单次运行说明不了什么；重跑并找失败簇）。两份提交的运行就是那次重跑。

### 本地路由器运行（2026-10-16，harness 修复前）

拿到有效 DeepSeek key 之前，三次运行经本地 OpenAI 兼容路由器（`--endpoint`），同世界、同提示词——但在上述 harness 接线**之前**，因此它们的错路由数字带同样的以 chat 代替 relay 的假象（missed-ask 不受影响；那条路径从不涉及 relay 工具）：

| 运行（文件在 `eval/results/`） | pass | wrong-route | missed-ask | unnecessary-ask |
|---|---|---|---|---|
| `baseline-group-never-stuck.json`（最强本地模型） | 98/106 (92.5%) | 1.9% ✓ | 2/11 (18.2%) ✗ | 4.2% ✓ |
| `glm-5.3-full.json` | 95/106 (89.6%) | 2.8% ✗ | 2/11 (18.2%) ✗ | 6.3% ✓ |
| `glm-5.3-flash-full-v2.json` | 95/106 (89.6%) | 3.8% ✗ | 2/11 (18.2%) ✗ | 5.3% ✓ |

runner 的头条计数是 `pass + pass_text_ask`（两次 glm 运行是 93 + 2——2 是文字反问，在各 JSON 的 `summary` 里单列）；本表早期版本把它们重复计成"95+2"。

**默认模型上闸门为绿**（见上表基线）：2026-10-17 的提示词规则解决了 #63——不确定就问，只读排查不是豁免——两份提交的运行均达标。下方的本地路由器运行早于 harness 接线、保持红；留作历史，不作闸门。

### 持续存在的簇

本地路由器运行漏掉同一小撮，而数据集自注把它们标记为两种标注下皆可辩护（默认模型基线的残余就是同一簇）：

- **#63 「网关那边有点慢」**（标注：ask）——存在两个网关 thread，但模型论证性能排查既不是进行中的重构也不是日志 thread，于是新派一个。标注注释自己都说该簇有歧义。
- **#72 「把登录的几件事都收尾一下」**（标注：ask）——模型枚举登录 thread，把追问挂到运行中的那个，并汇报另一个已完成。标注注释：「模型谨慎确认子集，可接受」。
- **#66 / #67 / #90 / #93 / #95** 在模型间摇摆——都带「可接受/重验可接受」注释。

严格计分器把它们计为失败；这是有意的（标准就是标准）。该簇的实际含义：残余是标注边缘的校准问题，不是机制问题——最强模型的错路由在标准之下，且对无关 thread 的误挂为零。

## selftest 覆盖什么（无需模型）

`pnpm eval:routing:selftest` 断言确定性层：世界为每条数据集 thread 播种正确的派生状态、强计分器绝不漏掉候选集、显式信号（回复路由、带标题的提及）短路、置信度闸门拦下无 `routing`/只有 `medium` 的挂接并在 `high` 时放行——包括信号 2 豁免：find_threads 刚对该 thread 回答了 `explicit` 之后的挂接不需要 `routing`（评审 #48 发现 1）——以及计分器的判定表。

# issue 跟踪器：GitHub

本仓库的 issue 与 spec 存为 GitHub issue。所有操作使用 `gh` CLI。

## 惯例

- **创建 issue**：`gh issue create --title "..." --body "..."`。多行正文用 heredoc。
- **读 issue**：`gh issue view <number> --comments`，用 `jq` 过滤评论并一并取标签。
- **列 issue**：`gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`，配适当的 `--label` 与 `--state` 过滤。
- **评论**：`gh issue comment <number> --body "..."`
- **加/移标签**：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **关闭**：`gh issue close <number> --comment "..."`

从 `git remote -v` 推断仓库；在 clone 里运行时 `gh` 自动完成。

## PR 作为分诊面

**PR 作为请求面：否。**_（若本仓库把外部 PR 当作功能请求处理则设为 `yes`；`/triage` 读取该标志。）_

设为 `yes` 时，PR 走与 issue 相同的标签和状态，用 `gh pr` 等价命令：

- **读 PR**：`gh pr view <number> --comments` 与 `gh pr diff <number>` 看 diff。
- **列出待分诊的外部 PR**：`gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments`，然后只保留 `authorAssociation` 为 `CONTRIBUTOR`、`FIRST_TIME_CONTRIBUTOR` 或 `NONE` 的（丢掉 `OWNER`/`MEMBER`/`COLLABORATOR`）。
- **评论/打标签/关闭**：`gh pr comment`、`gh pr edit --add-label`/`--remove-label`、`gh pr close`。

GitHub 的 issue 与 PR 共用一个编号空间，所以裸 `#42` 可能是任一：用 `gh pr view 42` 解析并回退到 `gh issue view 42`。

## 当技能说「发布到 issue 跟踪器」

创建一个 GitHub issue。

## 当技能说「取相关工单」

运行 `gh issue view <number> --comments`。

## 寻路操作

供 `/wayfinder` 使用。**地图**是单个 issue，其**子** issue 作为工单。

- **地图**：一个带 `wayfinder:map` 标签的 issue，持有 Notes / Decisions-so-far / Fog 正文。`gh issue create --label wayfinder:map`。
- **子工单**：作为 GitHub sub-issue 链接到地图的 issue（对 sub-issues 端点用 `gh api`）。sub-issues 未启用时，把子项加进地图正文的任务清单，并在子项正文顶部写 `Part of #<map>`。标签：`wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。一旦认领，工单指派给主导的开发者。
- **阻塞**：GitHub 的**原生 issue 依赖**——规范的、UI 可见的表示。加一条边：`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，其中 `<blocker-db-id>` 是阻塞者的数字**数据库 id**（`gh api repos/<owner>/<repo>/issues/<n> --jq .id`，_不是_ `#number` 或 `node_id`）。GitHub 报告 `issue_dependencies_summary.blocked_by`（仅开放中的阻塞者，即活闸门）。依赖不可用时，回退为子项正文顶部的 `Blocked by: #<n>, #<n>` 行。每个阻塞者关闭后工单才解除阻塞。
- **前沿查询**：列出地图的开放子项（`gh issue list --state open`，限定到地图的 sub-issues / 任务清单），丢掉有开放阻塞者（`issue_dependencies_summary.blocked_by > 0`，或 `Blocked by` 行里有开放 issue）或有指派人的；按地图顺序第一个获胜。
- **认领**：`gh issue edit <n> --add-assignee @me`，会话的第一个写操作。
- **解决**：`gh issue comment <n> --body "<答案>"`，然后 `gh issue close <n>`，再往地图的 Decisions-so-far 追加一个上下文指针（gist + 链接）。

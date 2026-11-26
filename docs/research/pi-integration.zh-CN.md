# pi 集成调研

日期：2026-10-14。主题：pi 的 RPC 模式（`pi --mode rpc`）——Shepherd connector 驱动的第一个 agent。

证据分三类：

- **实测**：本机用 pi 1.2.0 加默认模型 `zhipu/glm-5.3` 跑出；脚本在 `spike-final:spikes/pi-rpc`。样本小——大多数只跑了一次。
- **源码/文档**：读自 `earendil-works/pi` 仓库（`packages/coding-agent`）；未实测。
- **未验证**：见最后一节。

## 1. 集成选项

| 选项 | 形态 | 结论 |
|---|---|---|
| `pi --print` / `--mode json` | 一次性进程 | 不适合需要中断与续接的流程 |
| **`pi --mode rpc`** | 常驻子进程；stdin 收 JSONL 命令，stdout 回响应与事件 | **采用** |
| SDK（`createAgentSession`） | 进程内 | 无进程隔离；会话共享进程及默认的基于文件的设置与凭据；文档对隔离场景推荐 RPC。不采用 |

RPC 要求严格的 LF 分帧（不能用按 Unicode 行分隔符切分的 reader）、协议记录只走 stdout（日志走 stderr）、且客户端必须持续排干 stdout 否则背压卡死。

## 2. 实测结果

| # | 发现 | 实验 |
|---|---|---|
| 1 | `--extension <path>` 按进程注入扩展；agent 能调用注入的 `report` 工具且结构化参数完整往返 | A |
| 2 | `steer` 不打断运行中的工具——只在当前这批工具结束后生效（`sleep 8` 期间发的 steer 在睡眠结束后才改变行为）；`follow_up` 在一切结束后处理 | B |
| 3 | `abort` 约 3 ms 内应答、杀掉 bash 子进程、发出 `agent_settled{aborted:true}`，且进程随后接受新命令 | E |
| 4 | 对 pi 发 SIGKILL 后会话已在磁盘；用 `--session` 起新进程能读回对话；结尾悬空的工具调用（有调用无结果）不妨碍续接 | C |
| 5 | 对 connector 发 SIGKILL 后，pi 及其 `sleep` 子进程 2 秒内全部退出——无孤儿 | H |
| 6 | 5 个并发 pi 进程：约 350 ms 就绪；空闲约 135 MB RSS，小任务后约 153 MB；共享一个会话目录不冲突（各一个文件） | G |
| 7 | `new_session`、`switch_session`、`fork` 可用；`new_session` 产生新 sessionId 与文件 | F |
| 8 | 一个极小会话（9 条）的 `get_entries` 就有约 15 KB（含系统提示）；`limit` 参数被忽略 | F |
| 9 | 图片输入：base64 PNG 被接受并原样存储；256x256 纯红图片被答"Red"。16x16 图片得到离题回答——模型侧问题 | J |
| 10 | 无 UI 时，项目本地 `.pi/` 扩展**默认不运行**——无确认提示、无 `extension_ui_request`；加 `--approve` 才运行；`--no-approve` 即默认。**`AGENTS.md` 无论信任与否都会加载** | L |
| 11 | `report` 调用率：仅工具描述 5/6（另一轮 3/4）；加 `agent_before_settle` 钩子强制最后一次尝试得 6/6，其中 1 次被钩子救回且无重复调用 | I、spike3 |
| 12 | 不注入扩展且模型用纯文本提问时，协议只带 `agent_settled` 和最终文本——没有"提问中"信号 | I |
| 13 | 模型调用失败（403）**不产生错误事件**——只有最后一条 assistant 消息上的 `stopReason:"error"` 与 `errorMessage` | A |
| 14 | 极小任务：约 55–76 KB stdout、49–90 条 `message_update` 记录 | I |
| 15 | **直接对 pi 发 SIGKILL 后，它启动的工具子进程（`sleep 33`）仍活着**（6 秒后仍在）成为孤儿。对比 #5：杀 connector 时 pi 在 stdin 关闭后优雅退出并清理子进程；直接杀 pi 就做不到了 | K |
| 16 | `--tools read,grep,find,ls,report` 把 agent 限为只读：让它建文件，它没有工具、如实说明，并调 `report` 报告受阻；文件未创建；注入的扩展工具也可进 `--tools` 白名单 | M |

## 3. 源码与文档发现（未实测）

**RpcClient**（`src/modes/rpc/rpc-client.ts`）：从主入口导出，但它把命令硬编码为 `spawn("node", [cliPath, ...])`，`cliPath` 默认 `dist/cli.js`——无法直接启动安装好的 `pi` 二进制；stderr 无限累积；崩溃后无自动重启（必须 `stop()` 再 `start()`）；`stop()` 清空待处理请求而不拒绝它们。`@earendil-works/pi-coding-agent` 是否发布到 npm 从仓库看不出来。

**命令集**（`rpc-types.ts`）：`prompt{message, images?, streamingBehavior?}`、`steer`、`follow_up`、`abort`、`clear_queue`、`new_session`、`get_state`、`get_messages`、`get_entries{since?}`、`get_tree`、`get_fork_messages`、`get_last_assistant_text`、`get_session_stats`、`switch_session`、`fork`、`clone`、`set_model`、`set_thinking_level`、`compact`、`set_auto_retry`、`abort_retry`、`bash`、`abort_bash`、`set_session_name`、`get_commands` 等更多。

**会话**：
- 存于 `~/.pi/agent/sessions/--<cwd 路径转义>--/<时间戳>_<sessionId>.jsonl`；首行 JSONL 是头部，其余是带 `id/parentId` 的树条目（`message`、`model_change`、`compaction`、`custom`、`custom_message`、…）。
- `--session <path|id>`：含 `/` 或以 `.jsonl` 结尾按路径处理；否则先在当前项目里按 ID 或 ID 前缀匹配，再全局。
- `--session-id <id>`：在当前项目里按确切 ID 打开或创建；允许字符为字母、数字、`.`、`_`、`-`，两端为字母或数字。
- **没有文件锁**；写入是纯追加；两个进程打开同一会话文件属未定义行为。
- 不启动 agent 也能读会话：`SessionManager.list/open` 静态方法，或直接解析 JSONL。
- `get_entries` 的 `since`（某条目之后的一切）是唯一的增量读取；其余读命令无分页无过滤。

**事件**：`agent_end` 之后可能还有重试、压缩或排队消息——**真正的结束是 `agent_settled`**。重试事件是 `auto_retry_start{attempt,maxAttempts,delayMs,errorMessage}` 与 `auto_retry_end{success,attempt,finalError?}`，默认至多 3 次重试。没有专门的「运行失败」标志。

**扩展钩子**：`agent_before_settle` 是「最后一个可操作边界」——可以返回 `{entries:[custom_message...], continue:true}` 追加条目并强制再一次模型请求；文档警告必须防循环。`agent_settled` 仅通知。扩展以完整 OS 权限在进程内运行、可写文件。

**系统提示**：`--system-prompt` 替换、`--append-system-prompt` 追加（可重复）；扩展可在 `before_agent_start` 里改它。

**关停**：stdin 关闭 → dispose → `abortBash()`、`agent.abort()` → `killProcessTree`。`SIGTERM/SIGHUP` 额外清理分离的子进程。bash 子进程以 `detached: true` 启动，因此**对 pi 本体发 SIGKILL 会留下未收尸的子进程**（未实测）。

**信任**（`src/core/project-trust.ts`）：无 UI 时 `hasUI=false`、无任何阻挡。顺序：`--approve/--no-approve` → 无受保护资源则信任 → 用户级扩展的 `project_trust` 事件 → `~/.pi/agent/trust.json` 里最近的记录 → `defaultProjectTrust` 设置 → 否则不信任。受保护资源是 `.pi/` 的 `settings.json`、`mcp.json`、`extensions`、`skills`、`prompts`、`themes`、`SYSTEM.md`、`APPEND_SYSTEM.md`，加 `.agents/skills`。`AGENTS.md` 与 `CLAUDE.md` 不受保护。

**用量**：`get_session_stats` 返回 `tokens{input,output,cacheRead,cacheWrite,total}`、`cost`、调用次数与 `contextUsage`；每条 assistant 消息都带 `usage`。

**图片**：`prompt/steer/follow_up` 的 `images` 是 `{type:"image", data(base64), mimeType}`；RPC 层没找到大小限制；`read` 工具默认缩放到 2000x2000 px / 4.5 MB base64——prompt 图片是否有同样缩放未确认；RPC 不支持 `@file`。

**仓库中已有的集成**：没有现成的远程编排或 web UI。`packages/env`（经 SSH 的远程工具执行）与 `packages/chord`（多进程可观察状态）是相关的积木。

## 4. 对设计的约束

1. connector 自写薄 RPC 客户端；不用 `RpcClient`。
2. 「完成 / 受阻 / 需要决定」来自 `report` 工具加一个强制最后一次尝试的 `agent_before_settle` 钩子；保留对提问的纯文本兜底归类。
3. 失败检测必须查最后一条 assistant 消息的 `stopReason` 和 `auto_retry_end`——只看 `agent_end` 或 `agent_settled` 会把失败读成完成。
4. 一个会话文件同时至多一个 pi 进程——由 connector 保证。`--session-id <workerId>` 可行。
5. 默认 `--no-approve`；只对用户明确信任的仓库用 `--approve`。`AGENTS.md` 总会加载——它是提示注入面。
6. 每机并发 worker 设上限（各约 150 MB）。pi 崩溃留下孤儿工具进程——connector 需要进程组跟踪与启动清理。只读任务用 `--tools` 白名单。
7. 原始事件先在 connector 压缩再上报；L3 原始转录按需经 `get_entries since` 或直接读 JSONL 拉取。
8. 「现在就停」走 `abort` 加续接；「改方向」走 `steer`——但它要等当前工具结束。

## 5. 未验证

- 其他模型（Claude、GPT……）上的 `report` 调用率与钩子行为。
- 数小时长跑的内存增长；运行中压缩对事件流的影响。
- `get_entries since`、`--session-id`、`auto_retry` 事件的真实行为。
- 机器休眠/唤醒前后 pi 进程与 connector 连接的行为。
- 注入扩展时 `AGENTS.md` 里的指令与 `report` 约定的冲突。

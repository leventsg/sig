# Using Sig

[English README](../README.md) · [中文 README](../README.zh-CN.md)

## The owner API

This API requires an explicit `SERVER_KEY` and remains available for existing deployments and programmatic clients. New deployments can use the web workspace and machine pairing without configuring this API credential. The generated internal signing key is never exposed as a bearer token.

There is no chat channel for now ([ADR-0003](adr/0003-owner-api-replaces-chat-channel.md)). Browser authority comes from the deployment password or a registered passkey ([ADR-0010](adr/0010-browser-password-authentication.md)); holding `SERVER_KEY` authorizes the optional owner API. Natural language in, natural language out — the model dispatches through its `start_worker` tool (machine choice, branch relay, and the three-part done-report stay deterministic) and only ever disturbs you on its own initiative through `notify_user`/`ask_user`. In event-triggered runs its plain text output is discarded by structure — quiet by default is guaranteed by the code, not the prompt.

```sh
KEY="Authorization: Bearer $SERVER_KEY"

# Say something (the reply lands in the message list below):
curl -X POST https://sig.example.com/api/messages -H "$KEY" -H 'content-type: application/json' \
  -d '{"text": "把 repo-a 里的登录 bug 修了"}'

# Read what came back — replies, done reports, questions, digests (poll with ?after=<cursor>):
curl "https://sig.example.com/api/messages?limit=20" -H "$KEY"

# Quote a message to continue that Thread / answer its question:
curl -X POST https://sig.example.com/api/messages -H "$KEY" -H 'content-type: application/json' \
  -d '{"text": "改用 pnpm", "replyTo": "<message id from the list>"}'

# Press a button a message carries (ask options, PR consent [同意/先不要], offline asks):
curl -X POST https://sig.example.com/api/actions -H "$KEY" -H 'content-type: application/json' \
  -d '{"cardMsgId": "<message id>", "action": "pr_approve"}'

# Add a machine / open the web workspace:
curl -X POST https://sig.example.com/api/pairing     -H "$KEY"   # → run this on the new machine
curl -X POST https://sig.example.com/api/login-link  -H "$KEY"   # → one-time web login URL
```

Follow-up work continues relay-style (spec §5.3): the same agent on the same machine **resumes the previous session**, while a machine/agent switch, a bloated context (≥ 80%), or your explicit ask for a fresh perspective starts a **new session on the previous worker's branch**, prefixed with a deterministic handoff brief. You can also reach a worker mid-run — 「改用 pnpm」 goes out as a steer, 「停下那个」 aborts, and stopping only ever follows your explicit instruction.

Two exact phrases stay deterministic and never reach the model — they mint credentials, so they must work without one: `/加机器` (also `/添加机器`, `/add-machine`) answers with the connect command, and `/网页` (also `/web`, `/login`) answers with a one-time login link. The same things exist as the `/api/pairing` and `/api/login-link` routes above.

## Local coding agents

Codex is the default for a new Thread (or one with no previous worker). Install the official CLI separately with `npm install --global @openai/codex`, check `codex --version` (**stable 0.124.0 or newer**), and complete `codex login` or your local provider setup in a terminal. Never paste authentication files or keys into chat. The connector detects installed agents when it starts; after installation or repair, run `sig restart` and check the machine's advertised agents. A missing, broken, or too-old Codex installation is not advertised as available.

Explicit agent selection wins; otherwise an existing Thread keeps its latest worker's agent. Missing agent values on old workers remain pi. Machines must support the selected agent: if Codex is unavailable, install/repair it or explicitly choose pi or Claude Code; Sig never silently falls back. Codex uses its local default model/provider and profile; an explicit task model overrides only the model. Sig's cloud model configuration is separate.

Codex write tasks use `danger-full-access` with approval policy `never`; worktree isolation separates Git changes but is not a security sandbox. Read-only tasks enforce the `read-only` sandbox on both thread and turn, disable configured MCP servers, Apps, plugins, external execution features, web search and notify hooks (including selected-profile tool switches), and keep the local model/provider. `approveProject` is pi-specific and does not gate Codex write access. Codex supports steering, interruption, session continuation and structured final reports; image input and native queued follow-up are unavailable. Unsupported capabilities fail explicitly or use the connector's declared deferred delivery behavior.

Codex's native session record stays on the machine. Summary/full history is streamed on demand through the authenticated relay, including after the agent process exits; the machine must remain online. Unknown entries retain raw content. There is no cloud archive or persistent browser cache. Missing records and invalid cursors return an error. Recovery uses the same official Codex thread and checks native delivery markers and record integrity; ambiguous delivery is never automatically replayed. This does not guarantee exactly-once shell/tool side effects or an OS-wide lock against other Codex apps. Recovery observation is limited to 64 MiB; full history rejects individual records above approximately 256 MiB rather than truncating them.

Claude Code is discovered automatically when installed. It uses headless `claude -p`, stream-json and a Sig `report` MCP tool. Its adapter does not support read-only mode, images or mid-run steering; choose Codex or pi explicitly for read-only work.


## The web workspace

`/app` is the owner's everyday entry ([ADR-0004](adr/0004-web-workspace.md)): one continuous conversation — the same local channel the owner API serves — with the Threads behind it, a "Needs you" view over open decisions (questions, PR consent, offline asks, routine and memory suggestions), machines and pairing, and the day's model spend against the budget cap. The page is plain HTML/CJS/ES modules with no frontend build and a CSP that forbids inline script and every other origin; it stays current over a browser WebSocket nudge and can show a reply as it is being written. The interface is English by default with an in-page EN/中文 switch.

Open the deployment URL and sign in with the deployment password or a registered passkey. Either method creates a seven-day browser session. Existing explicit-key deployments can still use `POST /api/login-link` for a single-use login link. See [browser access and recovery](deploy.md#opening-the-web-workspace).

Each Thread exposes its workers' **session records** ([ADR-0005](adr/0005-web-entry-and-local-sessions.md)): the full recorded session — messages, tool calls and results, images, compaction notes — streamed from the machine through the Durable Object over the browser socket and never stored or logged server-side (protocol doc §6.6). The connector serves it from the live agent process or, once the process is gone, from the session file on disk, resumable with a cursor and bounded per page; an offline machine shows why the record is unavailable instead of an empty page. Machines are listed and revoked in the workspace too (撤销 bumps the device epoch and closes the connection with 4403, so a stolen token dies instantly).

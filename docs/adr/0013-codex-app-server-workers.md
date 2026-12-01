# ADR-0013: Codex App Server workers and the new-Thread default

Status: accepted (2026-11-30). Amends **ADR-0001 decision 3**, which excluded Codex. The owner approved phase five of the [Codex implementation plan](../superpowers/plans/2026-11-26-codex-app-server.md). Acceptance of this product decision does not certify completion of the plan's live integration or routing-eval gates; those results are tracked in the plan.

## Context

Sig already abstracts local coding agents behind `AgentAdapter`. Codex App Server provides persistent threads, turn steering/interruption and structured final output over standard stdio. Adding it should preserve existing Threads, old connector messages, local model configuration and local ownership of session records.

## Decisions

1. **Support Codex through `codex app-server`**, stable CLI version 0.124.0 or newer, alongside pi and Claude Code. Detect a working installation before advertising it in `hello.agents`; authentication remains on the machine. No `codex exec` scraping, private database, global config edits or experimental full-history API is required.
2. **Select the agent in this order:** explicit task agent → latest worker's agent on an existing Thread → Codex when no worker can be inherited. Only explicit selection changes agents, following the existing branch/handoff rules. Missing agent on legacy workers, empty agent capabilities on old machines and old `start_worker` wire messages without an agent retain pi compatibility. The new default does not change Sig's own cloud model/provider.
3. **Filter machines by actual agent support.** Codex tasks require advertised Codex capability. If none qualifies, report the missing capability and ask the owner to install/repair Codex or explicitly select pi/Claude Code; never silently switch agents. Offline queueing, alternative-machine selection and retries retain the selected agent.
4. **Keep local configuration and explicit permissions.** Inherit Codex's configured default model/provider/profile; only an explicit task model overrides the model. Write tasks use `danger-full-access`, approval policy `never`, and the repository's existing isolation policy. Read-only tasks use read-only thread/turn sandboxes and disable MCP, Apps, plugins, external execution features, web search and notify hooks, including selected-profile tool flags. The pi `approveProject` flag does not gate Codex access. Image input and native queued follow-up remain unsupported.
5. **Reuse existing lifecycle and data boundaries.** Persist the official thread identity/path before task delivery. Resume the same thread; reconcile native command markers and integrity checkpoints, never automatically replaying ambiguous commands. Read summary/full history from trusted persisted local paths through the authenticated transient relay. Preserve unknown raw records; no cloud transcript archive or persistent browser cache. An offline machine or unavailable record is an explicit error. ADR-0005's local-record ownership and ADR-0011's targeting rules stay in force.

## Consequences

- New work needs a usable Codex installation unless the owner explicitly selects another agent. Existing pi/Claude Code work continues with its previous agent.
- Write access is full local access; worktrees isolate Git changes, not arbitrary system effects. Read-only mode is enforced beyond prompt text. Local authentication and model errors remain visible rather than falling back.
- The current worker lock and native-file activity checks are not an OS-wide lock across Codex applications. Markers do not guarantee exactly-once shell/tool side effects; independent report/settled persistence may cause duplicate recovered reports.
- Recovery observation is bounded at 64 MiB and fails conservatively when evidence is incomplete. Full history fragments large entries, rejects a single entry over approximately 256 MiB, and validates prefixes on continuation. Browser loading pauses after each 64 MiB allowance. Native Limited records cannot show events Codex did not record.
- Routing eval and real integration remain required acceptance gates. macOS results do not certify Linux. This ADR authorizes no publication or deployment and changes no database schema or cloud wire protocol.

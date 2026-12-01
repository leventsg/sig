import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
  AgentAdapter,
  AgentCapabilities,
  Delivery,
  RawAdapterEvent,
  StartSpec,
  WorkerHandle,
} from "./agent.ts";
import { AdapterError } from "./agent.ts";
import { adjudicate } from "./adjudication.ts";
import { normalizeReport, RESUME_PROMPT } from "./pi-adapter.ts";
import {
  CodexProcess,
  CodexRpcError,
  type CodexNotification,
  type CodexServerRequest,
} from "./codex-process.ts";

import { observeCodexSession, pendingCodexCursor } from "./codex-session.ts";

export { detectCodex } from "./codex-process.ts";
const nullableString = { type: ["string", "null"] };
const nullableList = { type: ["array", "null"], items: { type: "string" } };
const properties = {
  status: { type: "string", enum: ["done", "blocked", "needs_decision"] },
  summary: { type: "string" },
  changes: nullableList,
  decisions: nullableList,
  leftovers: nullableList,
  question: nullableString,
  next: nullableString,
  answer: nullableString,
  tests: {
    type: ["object", "null"],
    additionalProperties: false,
    required: ["ran", "passed", "note"],
    properties: {
      ran: { type: "boolean" },
      passed: { type: ["boolean", "null"] },
      note: nullableString,
    },
  },
};
export const CODEX_REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
};
const INSTRUCTIONS =
  "Complete the user's task. Your final answer must be a JSON object matching the supplied output schema: status done/blocked/needs_decision, summary, changes, decisions, leftovers, tests, question, next, answer. Use null for absent optional fields. Explain blockers or questions in this final report. Do not call a report tool.";
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const cleanNull = (v: unknown): unknown =>
  object(v)
    ? Object.fromEntries(
        Object.entries(v)
          .filter(([, x]) => x !== null)
          .map(([k, x]) => [k, cleanNull(x)]),
      )
    : v;
const READONLY_FLAGS = [
  "apps",
  "plugins",
  "multi_agent",
  "multi_agent_v2",
  "browser_use",
  "remote_control",
  "remote_plugin",
  "js_repl",
  "code_mode",
  "code_mode_only",
  "computer_use",
  "in_app_browser",
  "codex_hooks",
  "image_generation",
  "skill_mcp_dependency_install",
];
export interface CodexAdapterOptions {
  stateDir: string;
  command?: string[];
  env?: Record<string, string | undefined>;
  version?: string;
  workerLogsDir?: string | null;
  rpcTimeoutMs?: number;
}
interface Runtime {
  spec: StartSpec;
  process: CodexProcess;
  threadId: string;
  activeTurn?: string;
  starting: boolean;
  early: CodexNotification[];
  buffered: RawAdapterEvent[] | null;
  stopping: boolean;
  finalText?: string;
  lastStatus?: string;
  turnCount: number;
  endWaiters: Set<() => void>;
}
export class CodexAdapter implements AgentAdapter {
  readonly kind = "codex" as const;
  readonly capabilities: AgentCapabilities = {
    steer: true,
    followUp: false,
    interrupt: true,
    resume: true,
    history: true,
    images: false,
    structuredReport: true,
    readonly: true,
  };
  readonly version?: string;
  private runtimes = new Map<string, Runtime>();
  private listeners: Array<(event: RawAdapterEvent) => void> = [];
  constructor(private options: CodexAdapterOptions) {
    this.version = options.version;
  }
  on(_event: "worker-event", fn: (event: RawAdapterEvent) => void): void {
    this.listeners.push(fn);
  }
  private emit(r: Runtime, event: RawAdapterEvent): void {
    if (r.buffered) r.buffered.push(event);
    else for (const fn of this.listeners) fn(event);
  }
  async start(spec: StartSpec): Promise<WorkerHandle> {
    if (this.runtimes.has(spec.workerId))
      throw new AdapterError("lock_held", "Codex worker already running");
    if (spec.images?.length)
      throw new AdapterError(
        "unsupported",
        "Codex image input is not supported",
      );
    const logs =
      this.options.workerLogsDir === null
        ? null
        : (this.options.workerLogsDir ?? join(this.options.stateDir, "logs"));
    if (logs) mkdirSync(logs, { recursive: true });
    let r!: Runtime;
    const proc = new CodexProcess({
      command: this.options.command,
      cwd: spec.cwd,
      env: this.options.env,
      defaultRpcTimeoutMs: this.options.rpcTimeoutMs,
      stderrFile: logs ? join(logs, `codex-${spec.workerId}.log`) : undefined,
      onNotification: (event) => this.notification(r, event),
      onRequest: (req) => this.request(req),
      onExit: (info) => {
        for (const resolve of r.endWaiters) resolve();
        r.endWaiters.clear();
        this.emit(r, {
          type: "process_exit",
          workerId: spec.workerId,
          code: info.code,
          signal: info.signal,
          unexpected: !r.stopping && !!(r.activeTurn || r.starting),
        });
        if (this.runtimes.get(spec.workerId) === r)
          this.runtimes.delete(spec.workerId);
      },
    });
    r = {
      spec,
      process: proc,
      threadId: "",
      starting: false,
      early: [],
      buffered: [],
      stopping: false,
      turnCount: 0,
      endWaiters: new Set(),
    };
    this.runtimes.set(spec.workerId, r);
    try {
      if (spec.resumeSessionId && spec.resumeSessionFile) {
        this.validateResumeRecord(spec.resumeSessionFile, spec.resumeSessionId);
      }
      await proc.start();
      const config: Record<string, unknown> = {};
      if (spec.mode === "readonly") {
        const response = await proc.rpc("config/read", {
          cwd: spec.cwd,
          includeLayers: false,
        });
        if (!object(response) || !object(response.config))
          throw new AdapterError(
            "startup_failed",
            "Cannot inspect readonly tool configuration",
          );
        const servers = response.config.mcp_servers;
        if (servers !== undefined && !object(servers))
          throw new AdapterError("startup_failed", "Invalid MCP configuration");
        for (const name of Object.keys(servers ?? {})) {
          const key = /^[A-Za-z0-9_-]+$/.test(name)
            ? name
            : JSON.stringify(name);
          config[`mcp_servers.${key}.enabled`] = false;
        }
        for (const flag of READONLY_FLAGS) config[`features.${flag}`] = false;
        config.web_search = "disabled";
        // Selected profile features override base features in Codex config loading.
        // Preserve the profile (and its model/provider), overriding only tool access.
        if (typeof response.config.profile === "string") {
          const profileKey = JSON.stringify(response.config.profile);
          for (const flag of READONLY_FLAGS)
            config[`profiles.${profileKey}.features.${flag}`] = false;
          config[`profiles.${profileKey}.web_search`] = "disabled";
        }
        // Legacy notify hooks run outside the tool sandbox after a turn.
        config.notify = [];
      }
      const params = {
        cwd: spec.cwd,
        approvalPolicy: "never",
        sandbox: spec.mode === "readonly" ? "read-only" : "danger-full-access",
        developerInstructions: INSTRUCTIONS,
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.mode === "readonly" ? { config } : {}),
        ...(spec.resumeSessionId
          ? { threadId: spec.resumeSessionId }
          : { ephemeral: false }),
      };
      const response = await proc.rpc(
        spec.resumeSessionId ? "thread/resume" : "thread/start",
        params,
      );
      if (
        !object(response) ||
        !object(response.thread) ||
        typeof response.thread.id !== "string" ||
        !response.thread.id
      )
        throw new AdapterError(
          "startup_failed",
          "Invalid Codex thread identity",
        );
      r.threadId = response.thread.id;
      if (spec.resumeSessionId && r.threadId !== spec.resumeSessionId)
        throw new AdapterError(
          "startup_failed",
          "Codex resumed a different thread",
        );
      const path =
        typeof response.thread.path === "string" ? response.thread.path : null;
      if (!path || !isAbsolute(path))
        throw new AdapterError(
          "startup_failed",
          "Codex returned an invalid persistent session path",
        );
      // Persistence errors must abort before any user task is delivered.
      const observation = spec.resumeSessionId
        ? this.validateResumeRecord(path, r.threadId)
        : observeCodexSession(path);
      if (
        observation.readable &&
        (!observation.complete || observation.truncated)
      )
        throw new AdapterError(
          "session_unavailable",
          "Codex session record is incomplete",
        );
      const nativeMeta = observation.entries.find(
        (e) => e.type === "session_meta",
      );
      if (
        observation.readable &&
        (!object(nativeMeta?.payload) || nativeMeta.payload.id !== r.threadId)
      )
        throw new AdapterError(
          "session_mismatch",
          "Codex record identity does not match the resumed thread",
        );
      if (
        spec.resumeSessionId &&
        object(nativeMeta?.payload) &&
        typeof nativeMeta.payload.model_provider === "string" &&
        typeof response.modelProvider === "string" &&
        nativeMeta.payload.model_provider !== response.modelProvider
      )
        throw new AdapterError(
          "provider_mismatch",
          "Codex session provider no longer matches local configuration",
        );
      const baseline =
        observation.lastEntryId ?? pendingCodexCursor(r.threadId);
      spec.onSession?.(path, baseline, { sessionId: r.threadId });
      await this.turn(r, this.mark(spec.prompt, spec.commandId));
      setImmediate(() => {
        const events = r.buffered;
        r.buffered = null;
        for (const event of events ?? [])
          for (const fn of this.listeners) fn(event);
      });
      return {
        workerId: spec.workerId,
        sessionId: r.threadId,
        sessionFile: path ?? undefined,
        cwd: spec.cwd,
      };
    } catch (error) {
      r.stopping = true;
      r.buffered = null;
      await proc.close();
      if (this.runtimes.get(spec.workerId) === r)
        this.runtimes.delete(spec.workerId);
      throw error;
    }
  }
  private require(id: string): Runtime {
    const r = this.runtimes.get(id);
    if (!r || r.process.hasExited)
      throw new AdapterError("not_running", "No live Codex worker");
    return r;
  }
  private async turn(r: Runtime, text: string): Promise<void> {
    if (r.activeTurn || r.starting)
      throw new AdapterError("busy", "Codex already has an active turn");
    r.starting = true;
    r.finalText = undefined;
    r.lastStatus = undefined;
    r.early = [];
    try {
      const response = await r.process.rpc("turn/start", {
        threadId: r.threadId,
        input: [{ type: "text", text, text_elements: [] }],
        cwd: r.spec.cwd,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: r.spec.mode === "readonly" ? "readOnly" : "dangerFullAccess",
        },
        outputSchema: CODEX_REPORT_SCHEMA,
        ...(r.spec.model ? { model: r.spec.model } : {}),
      });
      if (
        !object(response) ||
        !object(response.turn) ||
        typeof response.turn.id !== "string" ||
        !response.turn.id
      )
        throw new AdapterError("protocol_error", "Invalid Codex turn identity");
      r.activeTurn = response.turn.id;
      r.turnCount++;
    } catch (error) {
      // A failed acceptance response can leave an unknown delivered turn. Retire
      // this process instead of permitting another prompt against uncertain state.
      r.stopping = true;
      r.early = [];
      await r.process.close();
      if (error instanceof CodexRpcError && typeof error.code === "number")
        throw error;
      throw new AdapterError(
        "delivery_uncertain",
        `Codex turn delivery is uncertain: ${error instanceof Error ? error.message : "unknown response"}`,
      );
    } finally {
      r.starting = false;
    }
    for (const event of r.early.splice(0)) this.notification(r, event);
  }
  async send(
    id: string,
    input: {
      text: string;
      images?: { data: string; mimeType: string }[];
      commandId?: string;
    },
    how: Delivery,
  ): Promise<{ effect?: string }> {
    const r = this.require(id);
    if (input.images?.length || how === "follow_up")
      throw new AdapterError("unsupported", "Codex delivery is not supported");
    if (how === "prompt") {
      await this.turn(r, this.mark(input.text, input.commandId));
      return { effect: "prompt" };
    }
    const expectedTurnId = r.activeTurn;
    if (!expectedTurnId)
      throw new AdapterError("not_running", "Codex turn has already ended");
    await r.process.rpc("turn/steer", {
      threadId: r.threadId,
      expectedTurnId,
      input: [
        {
          type: "text",
          text: this.mark(input.text, input.commandId),
          text_elements: [],
        },
      ],
    });
    return { effect: "steer" };
  }
  async interrupt(
    id: string,
  ): Promise<{ returned: string[]; alreadySettled?: boolean }> {
    const r = this.require(id),
      turnId = r.activeTurn;
    if (!turnId) return { returned: [], alreadySettled: true };
    let finalStatus: string | undefined;
    // Capture the matching turn's terminal status synchronously, before a later
    // prompt can reset lastStatus or create another active turn.
    const capture = () => {
      if (r.activeTurn !== turnId) finalStatus = r.lastStatus;
    };
    r.endWaiters.add(capture);
    try {
      await r.process.rpc("turn/interrupt", { threadId: r.threadId, turnId });
      // Acceptance is not the outcome: normal completion can win this race.
      if (r.activeTurn === turnId && !r.process.hasExited) {
        await new Promise<void>((resolve, reject) => {
          const finished = () => {
            clearTimeout(timer);
            r.endWaiters.delete(finished);
            resolve();
          };
          const timer = setTimeout(() => {
            r.endWaiters.delete(finished);
            reject(
              new AdapterError(
                "interrupt_timeout",
                "Codex did not confirm interruption",
              ),
            );
          }, this.options.rpcTimeoutMs ?? 30_000);
          r.endWaiters.add(finished);
        });
      }
      if (!finalStatus)
        throw new AdapterError(
          "not_running",
          "Codex exited before confirming interruption",
        );
      return {
        returned: [],
        ...(finalStatus !== "interrupted" ? { alreadySettled: true } : {}),
      };
    } finally {
      r.endWaiters.delete(capture);
    }
  }
  async resume(
    id: string,
    _reason: string,
    options: { commandId?: string } = {},
  ): Promise<void> {
    await this.send(
      id,
      { text: RESUME_PROMPT, commandId: options.commandId },
      "prompt",
    );
  }
  private mark(text: string, commandId?: string): string {
    if (!commandId) return text;
    if (/[\r\n\[\]]/.test(commandId))
      throw new AdapterError(
        "invalid_command",
        "Invalid command marker identity",
      );
    return `[sig.command:${commandId}]\n${text}`;
  }
  private validateResumeRecord(file: string, threadId: string) {
    const observation = observeCodexSession(file);
    if (!observation.readable || !observation.complete || observation.truncated)
      throw new AdapterError(
        "session_unavailable",
        "Codex session record is missing or incomplete",
      );
    const meta = observation.entries.find((e) => e.type === "session_meta");
    if (!object(meta?.payload) || meta.payload.id !== threadId)
      throw new AdapterError(
        "session_mismatch",
        "Codex session record belongs to a different thread",
      );
    return observation;
  }
  async stopProcess(id: string): Promise<void> {
    const r = this.runtimes.get(id);
    if (!r) return;
    r.stopping = true;
    await r.process.close();
  }
  simulateCrash(): void {
    for (const r of this.runtimes.values()) {
      r.stopping = true;
      if (!r.process.hasExited && r.process.pid !== undefined) {
        try {
          process.kill(r.process.pid, "SIGKILL");
        } catch {
          /* already exited */
        }
      }
    }
    this.runtimes.clear();
  }
  isRunning(id: string): boolean {
    return this.runtimes.has(id) && !this.runtimes.get(id)!.process.hasExited;
  }
  isStreaming(id: string): boolean {
    const r = this.runtimes.get(id);
    return !!(r?.activeTurn || r?.starting);
  }
  workerPids(): Array<{ workerId: string; pid: number }> {
    return [...this.runtimes.values()]
      .filter((r) => !r.process.hasExited && r.process.pid !== undefined)
      .map((r) => ({ workerId: r.spec.workerId, pid: r.process.pid! }));
  }
  workerActivity(): Array<{
    workerId: string;
    pid: number;
    lastOutputAt: number;
  }> {
    return this.workerPids().map((x) => ({
      ...x,
      lastOutputAt: this.runtimes.get(x.workerId)!.process.lastOutputAt,
    }));
  }
  private request(req: CodexServerRequest): unknown {
    if (
      req.method === "item/commandExecution/requestApproval" ||
      req.method === "item/fileChange/requestApproval"
    )
      return { decision: "decline" };
    // Unknown/user-input/dynamic-tool requests receive -32601 from the transport.
    return undefined;
  }
  private notification(r: Runtime, event: CodexNotification): void {
    const p = event.params;
    if (!object(p) || p.threadId !== r.threadId) return;
    if (r.starting) {
      r.early.push(event);
      return;
    }
    if (!r.activeTurn) return;
    const turn = object(p.turn) ? p.turn : undefined;
    if ((turn?.id ?? p.turnId) !== r.activeTurn) return;
    if (
      event.method === "item/completed" &&
      object(p.item) &&
      p.item.type === "agentMessage" &&
      (p.item.phase === undefined ||
        p.item.phase === null ||
        p.item.phase === "final_answer") &&
      typeof p.item.text === "string"
    )
      r.finalText = p.item.text;
    if (event.method === "item/started") {
      const item = object(p.item) ? p.item : {};
      this.emit(r, {
        type: "progress",
        workerId: r.spec.workerId,
        phase: item.type === "reasoning" ? "thinking" : "tool",
        ...(item.type !== "reasoning"
          ? { tool: String(item.type ?? "unknown") }
          : {}),
        turn: r.turnCount,
      });
    }
    if (
      event.method !== "turn/completed" ||
      !turn ||
      !["completed", "interrupted", "failed"].includes(String(turn.status))
    )
      return;
    // Final turn items are authoritative, including when item/completed was lost.
    if (Array.isArray(turn.items))
      for (const item of turn.items)
        if (
          object(item) &&
          item.type === "agentMessage" &&
          (item.phase === undefined ||
            item.phase === null ||
            item.phase === "final_answer") &&
          typeof item.text === "string"
        )
          r.finalText = item.text;
    r.lastStatus = String(turn.status);
    r.activeTurn = undefined;
    for (const resolve of r.endWaiters) resolve();
    r.endWaiters.clear();
    let report;
    try {
      report =
        normalizeReport(cleanNull(JSON.parse(r.finalText ?? ""))) ?? undefined;
    } catch {
      /* unreported fallback */
    }
    const result = adjudicate({
      aborted: turn.status === "interrupted",
      report,
      lastAssistant: {
        text: r.finalText ?? "",
        ...(turn.status === "failed"
          ? {
              stopReason: "error",
              errorMessage: object(turn.error)
                ? String(turn.error.message ?? "")
                : "",
            }
          : {}),
      },
    });
    this.emit(r, { type: "settled", workerId: r.spec.workerId, ...result });
  }
}

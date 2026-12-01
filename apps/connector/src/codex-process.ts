// Codex App Server stdio transport, baseline rust-v0.124.0. No worker/session policy here.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { childEnv } from "./pi-adapter.ts";
import { killOrphans, listDescendants } from "./descendants.ts";
import { appendCapped } from "./logger.ts";
import { redactText } from "./redact.ts";

export function detectCodex(command = ["codex"], timeoutMs = 5000): { installed: boolean; version?: string } {
  try {
    const result = spawnSync(command[0]!, [...command.slice(1), "--version"], {
      timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", env: childEnv(), maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) return { installed: false };
    const match = /^codex-cli (\d+)\.(\d+)\.(\d+)\s*$/.exec(result.stdout.trim());
    if (!match) return { installed: false };
    const [major, minor] = [Number(match[1]), Number(match[2])];
    if (major! < 1 && minor! < 124) return { installed: false };
    return { installed: true, version: `${match[1]}.${match[2]}.${match[3]}` };
  } catch { return { installed: false }; }
}

export class CodexRpcError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message); this.name = "CodexRpcError";
  }
}
export interface CodexNotification { method: string; params?: unknown }
export interface CodexServerRequest extends CodexNotification { id: number | string }
export interface CodexProcessOptions {
  /** argv prefix; production always appends `app-server`. */
  command?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  defaultRpcTimeoutMs?: number;
  stopGraceMs?: number;
  stderrTailBytes?: number;
  stderrFile?: string;
  onNotification?: (event: CodexNotification) => void;
  /** Synchronous request dispatch. undefined means unsupported (-32601). */
  onRequest?: (request: CodexServerRequest) => unknown;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
}
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const validId = (x: unknown): x is number | string => typeof x === "string" || (typeof x === "number" && Number.isSafeInteger(x));

export class CodexProcess {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private ready = false;
  private failure?: Error;
  private exited = false;
  private closing?: Promise<void>;
  private startPromise?: Promise<void>;
  private exitWaiters: Array<() => void> = [];
  private stdoutBuffer = "";
  private readonly stdoutDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stderrBuffer = "";
  private stderrOverflow = false;
  private stderrTail = "";
  private lastOutputAtMs = 0;

  constructor(private readonly options: CodexProcessOptions) {}
  get pid(): number | undefined { return this.child?.pid; }
  get hasExited(): boolean { return this.exited; }
  get lastOutputAt(): number { return this.lastOutputAtMs; }
  getStderrTail(): string { return this.stderrTail; }

  start(): Promise<void> {
    return this.startPromise ??= this.initialize();
  }
  private async initialize(): Promise<void> {
    if (this.failure) throw this.failure;
    const command = this.options.command ?? ["codex"];
    this.child = spawn(command[0]!, [...command.slice(1), "app-server"], {
      cwd: this.options.cwd,
      // Filter after merging, so an override cannot reintroduce connector credentials.
      env: childEnv({ ...process.env, ...this.options.env }),
      stdio: ["pipe", "pipe", "pipe"], detached: false,
    });
    this.lastOutputAtMs = Date.now();
    this.child.stdout.on("data", (chunk: Buffer) => this.stdout(chunk));
    this.child.stdout.on("end", () => {
      if (this.failure) return;
      try { this.stdoutBuffer += this.stdoutDecoder.decode(); }
      catch { this.fail(new CodexRpcError("Codex protocol error: invalid UTF-8 at EOF")); return; }
      this.fail(new CodexRpcError(this.stdoutBuffer.length ? "Codex protocol error: truncated line at EOF" : "Codex stdout EOF"));
    });
    this.child.stderr.on("data", (chunk: Buffer) => this.stderr(this.stderrDecoder.write(chunk)));
    this.child.stderr.on("end", () => { this.stderr(this.stderrDecoder.end()); this.flushStderr(); });
    this.child.stdin.on("error", () => this.fail(new CodexRpcError("Codex input closed")));
    this.child.on("error", () => {
      // Avoid leaking argv, paths, or environment from spawn diagnostics.
      this.fail(new CodexRpcError("Codex process spawn error"));
      this.handleExit(null, null);
    });
    this.child.on("exit", (code, signal) => this.handleExit(code, signal));
    try {
      const init = await this.request("initialize", { clientInfo: { name: "sig", version: "0.1.3" } });
      if (!object(init) || ["userAgent", "codexHome", "platformFamily", "platformOs"].some(key => typeof init[key] !== "string")) {
        throw new CodexRpcError("Codex protocol error: incompatible initialize response");
      }
      this.write({ method: "initialized" });
      this.ready = true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new CodexRpcError("Codex initialize failed"));
      await this.close();
      throw this.failure;
    }
  }

  rpc(method: string, params?: unknown, timeoutMs = this.options.defaultRpcTimeoutMs ?? 30_000): Promise<unknown> {
    if (!this.ready || this.failure) return Promise.reject(this.failure ?? new CodexRpcError("Codex is not initialized"));
    return this.request(method, params, timeoutMs);
  }
  private request(method: string, params?: unknown, timeoutMs = this.options.defaultRpcTimeoutMs ?? 30_000): Promise<unknown> {
    if (!this.child || this.failure) return Promise.reject(this.failure ?? new CodexRpcError("Codex is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexRpcError(`Codex RPC timed out after ${timeoutMs}ms; delivery is uncertain`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch (error) {
        clearTimeout(timer); this.pending.delete(id);
        reject(error instanceof Error ? error : new CodexRpcError("Codex write failed"));
      }
    });
  }
  private write(message: Record<string, unknown>): void {
    if (!this.child || this.failure) throw this.failure ?? new CodexRpcError("Codex is not running");
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private stdout(chunk: Buffer): void {
    if (this.failure) return;
    this.lastOutputAtMs = Date.now();
    try { this.stdoutBuffer += this.stdoutDecoder.decode(chunk, { stream: true }); }
    catch { this.fail(new CodexRpcError("Codex protocol error: invalid UTF-8")); return; }
    let nl: number;
    while (!this.failure && (nl = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, nl).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      try { this.dispatch(JSON.parse(line)); }
      catch { this.fail(new CodexRpcError("Codex protocol error: malformed message")); }
    }
  }
  private dispatch(message: unknown): void {
    if (!object(message)) throw new Error("not an object");
    const hasId = "id" in message;
    if (hasId && !validId(message.id)) throw new Error("invalid id");
    if ("method" in message) {
      if (typeof message.method !== "string" || "result" in message || "error" in message) throw new Error("invalid method");
      const event = { method: message.method, ...("params" in message ? { params: message.params } : {}) };
      if (!hasId) { this.options.onNotification?.(event); return; }
      try {
        const result = this.options.onRequest?.({ ...event, id: message.id as string | number });
        this.write(result === undefined
          ? { id: message.id, error: { code: -32601, message: "Method not found" } }
          : { id: message.id, result });
      } catch { this.write({ id: message.id, error: { code: -32603, message: "Internal error" } }); }
      return;
    }
    if (!hasId || ("result" in message) === ("error" in message)) throw new Error("invalid response");
    if ("error" in message && (!object(message.error) || !Number.isInteger(message.error.code) || typeof message.error.message !== "string")) throw new Error("invalid error");
    // IDs are type-sensitive. Unknown/late replies cannot resurrect timed-out requests.
    const pending = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!pending) return;
    this.pending.delete(message.id as number); clearTimeout(pending.timer);
    if (object(message.error)) pending.reject(new CodexRpcError(redactText(message.error.message as string), message.error.code as number, message.error.data));
    else pending.resolve(message.result);
  }

  private get stderrLimit(): number { return this.options.stderrTailBytes ?? 64 * 1024; }
  private stderr(text: string): void {
    // Buffer complete lines before redaction: a secret may cross data chunks. Oversize
    // lines are discarded instead of persisting partially redacted credentials.
    for (const part of text.split(/(?<=\n)/)) {
      if (!this.stderrOverflow) this.stderrBuffer += part;
      if (Buffer.byteLength(this.stderrBuffer) > this.stderrLimit) { this.stderrBuffer = ""; this.stderrOverflow = true; }
      if (part.endsWith("\n")) this.flushStderr();
    }
  }
  private flushStderr(): void {
    const text = this.stderrOverflow ? "[sig] oversized stderr line discarded\n" : redactText(this.stderrBuffer);
    this.stderrBuffer = ""; this.stderrOverflow = false;
    this.stderrTail = Buffer.from(this.stderrTail + text).subarray(-this.stderrLimit).toString("utf8");
    // Remove replacement chars from a sliced UTF-8 prefix to keep the byte bound.
    while (Buffer.byteLength(this.stderrTail) > this.stderrLimit) this.stderrTail = this.stderrTail.slice(1);
    if (text && this.options.stderrFile) {
      try { appendCapped(this.options.stderrFile, text, this.stderrLimit); } catch { /* diagnostics are best effort */ }
    }
  }
  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error; this.ready = false; this.rejectPending(error);
    void this.close(0);
  }
  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.failure ??= new CodexRpcError(`Codex process exited (code=${code}, signal=${signal})`);
    this.ready = false; this.rejectPending(this.failure);
    for (const resolve of this.exitWaiters.splice(0)) resolve();
    this.options.onExit?.({ code, signal, error: this.failure });
  }
  waitExit(): Promise<void> {
    if (this.exited || !this.child) return Promise.resolve();
    return new Promise(resolve => this.exitWaiters.push(resolve));
  }
  close(graceMs = this.options.stopGraceMs ?? 3000): Promise<void> {
    if (this.closing) return this.closing;
    this.failure ??= new CodexRpcError("Codex connection closed");
    this.ready = false; this.rejectPending(this.failure);
    return this.closing = this.stop(graceMs);
  }
  private async stop(graceMs: number): Promise<void> {
    const child = this.child;
    if (!child) return;
    // Capture identity before stdin EOF can let the parent exit and reparent children.
    const descendants = child.pid && !this.exited ? await listDescendants(child.pid) : [];
    if (!this.exited) {
      child.stdin.end();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.waitExit(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); }),
      ]);
      clearTimeout(timer);
      if (!this.exited) {
        // Tools may fork after stdin EOF, during the grace window. Capture those
        // identities before killing the parent; afterwards they are reparented.
        if (child.pid) descendants.push(...await listDescendants(child.pid));
        child.kill("SIGKILL");
        await this.waitExit();
      }
    }
    await killOrphans(descendants);
  }
}

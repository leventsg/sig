import { EventEmitter } from "node:events";
import { appendFileSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentAdapter, StartSpec } from "../src/agent.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { LocalStore } from "../src/store.ts";
import { CommandLog } from "../src/commands.ts";
import { CodexAdapter } from "../src/codex-adapter.ts";
import { pidAlive } from "../src/locks.ts";
import { observeCodexSession } from "../src/codex-session.ts";
import { tmpDir } from "./helpers.ts";
let dir: string, file: string, store: LocalStore, manager: WorkerManager, peer: RecoveryPeer;
let events: Array<Record<string, unknown>>;
const native = (type: string, payload: unknown, timestamp = "2026-11-26T00:00:00Z") => JSON.stringify({ timestamp, type, payload }) + "\n";
const header = () => native("session_meta", { id: "official-thread", cwd: dir, model_provider: "openai" });
const begin = (id = "turn-1") => native("event_msg", { type: "task_started", turn_id: id });
const user = (text = "[sig.command:original]\noriginal request") => native("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
const answer = () => native("response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: JSON.stringify({ status: "done", summary: "recovered report" }) }] });
const complete = (id = "turn-1") => native("event_msg", { type: "task_complete", turn_id: id, last_agent_message: JSON.stringify({ status: "done", summary: "recovered report" }) });
class RecoveryPeer extends EventEmitter implements AgentAdapter {
  readonly kind = "codex";
  readonly capabilities = { steer: true, followUp: false, interrupt: true, resume: true, history: false, images: false, structuredReport: true, readonly: true };
  hot = false; specs: StartSpec[] = [];
  start = async (spec: StartSpec) => {
    this.specs.push(spec); this.hot = true;
    spec.onSession?.(file, observeCodexSession(file).lastEntryId, { sessionId: "official-thread" });
    appendFileSync(file, begin("recovery-turn") + user(`[sig.command:${spec.commandId}]\n${spec.prompt}`));
    return { workerId: spec.workerId, sessionId: "official-thread", sessionFile: file, cwd: dir };
  };
  send = async () => ({});
  resume = async () => {};
  interrupt = async () => ({ returned: [] });
  stopProcess = async () => { this.hot = false; };
  isRunning = () => this.hot;
  isStreaming = () => false;
}
beforeEach(() => {
  dir = tmpDir("sig-codex-recovery"); file = join(dir, "rollout.jsonl"); writeFileSync(file, header());
  store = new LocalStore(join(dir, "connector.sqlite"));
  store.addRepo({ repoId: "repo", name: "workspace", path: dir, capability: { kind: "plain" } });
  peer = new RecoveryPeer(); events = [];
  manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], recovery: { autoResumeBackoffMs: 10, maxAutoResumesPerHour: 2 }, emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
});
afterEach(async () => { manager.stop(); await peer.stopProcess(); store.close(); rmSync(dir, { recursive: true, force: true }); });
const row = (state = "running", baseline = observeCodexSession(file).lastEntryId) => store.upsertWorker({ workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "readonly", state, sessionId: "official-thread", sessionFile: file, lastKnownEntryId: baseline });

describe("Codex crash windows and conservative recovery", () => {
  it("settles a native completed report when the final live notification was lost", async () => {
    row(); appendFileSync(file, begin() + user() + answer() + complete());
    await manager.reconcileStartup();
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "reported" });
    expect(events.filter(e => e.type === "report")).toHaveLength(1);
    expect(peer.specs).toHaveLength(0);
  });
  it.each(["retroactive", "live"])("retains the run baseline when %s event persistence is interrupted", async path => {
    row(); appendFileSync(file, begin() + user() + answer() + complete());
    const baseline = store.getWorker("w-codex")?.lastKnownEntryId;
    manager.stop();
    manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], emit: (_id, fields) => { if (path === "retroactive" || fields.type === "settled") throw new Error("event persistence interrupted"); } });
    if (path === "retroactive") {
      await expect(manager.reconcileStartup()).rejects.toThrow("event persistence interrupted");
    } else {
      await expect((manager as unknown as { onAdapterEvent(event: unknown): Promise<void> }).onAdapterEvent({ type: "settled", workerId: "w-codex", outcome: "reported", report: { status: "done", summary: "recovered report" } })).rejects.toThrow("event persistence interrupted");
    }
    expect(store.getWorker("w-codex")).toMatchObject({ state: "running", lastKnownEntryId: baseline });
    manager.stop(); manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
    await manager.reconcileStartup();
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "reported" });
    expect(events.some(e => e.type === "settled" && e.outcome === "reported")).toBe(true);
    expect(peer.specs).toHaveLength(0);
  });
  it("resumes active work on its original thread with assessment rather than replay", async () => {
    row(); appendFileSync(file, begin() + user());
    await manager.reconcileStartup();
    await expect.poll(() => peer.specs.length).toBe(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
    expect(peer.specs[0]?.resumeSessionFile).toBe(file);
    expect(peer.specs[0]?.prompt).toContain("check");
    expect(peer.specs[0]?.prompt).not.toBe("original request");
    expect(events.some(e => e.type === "lost")).toBe(true);
  });
  it("preserves the running window across two connector restarts during backoff", async () => {
    row(); appendFileSync(file, begin() + user());
    await manager.reconcileStartup(); manager.simulateCrash();
    manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], recovery: { autoResumeBackoffMs: 10 }, emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
    await manager.reconcileStartup();
    await expect.poll(() => peer.specs.length).toBe(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
    expect(store.getWorker("w-codex")?.lastOutcome).not.toBe("startup_interrupted");
  });
  it("does not mistake freshly written records from its own crashed turn for external activity", async () => {
    row(); const now = new Date().toISOString();
    appendFileSync(file, native("event_msg", { type: "task_started", turn_id: "turn-1" }, now) + native("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "[sig.command:original]\noriginal request" }] }, now));
    await manager.reconcileStartup();
    await expect.poll(() => peer.specs.length).toBe(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
  });
  it("preserves a hot-resumed turn window if the next process crashes", async () => {
    row("idle"); peer.hot = true;
    peer.resume = async () => { appendFileSync(file, begin() + user()); };
    await manager.handleCommand("resume", "resume", { workerId: "w-codex" });
    peer.hot = false;
    peer.emit("worker-event", { type: "process_exit", workerId: "w-codex", code: 1, signal: null, unexpected: true });
    await expect.poll(() => peer.specs.length).toBe(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
  });
  it("does not adopt external writes between two restarts during backoff", async () => {
    row(); appendFileSync(file, begin() + user());
    await manager.reconcileStartup(); manager.simulateCrash();
    appendFileSync(file, native("event_msg", { type: "user_message", message: "external input during backoff" }, new Date().toISOString()));
    manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], recovery: { autoResumeBackoffMs: 10 }, emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
    await manager.reconcileStartup();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(peer.specs).toHaveLength(0);
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "session_in_use" });
  });
  it("watchdog resumes the same thread with assessment and enforces the second-strike stop", async () => {
    row(); appendFileSync(file, begin() + user()); peer.hot = true;
    const strike = (manager as unknown as { handleStallStrike(id: string, strike: 1 | 2, why: string): Promise<void> }).handleStallStrike.bind(manager);
    await strike("w-codex", 1, "silent");
    expect(peer.specs).toHaveLength(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
    expect(peer.specs[0]?.prompt).toContain("check");
    expect(peer.specs[0]?.prompt).not.toContain("original request");
    await strike("w-codex", 2, "silent again");
    expect(peer.specs).toHaveLength(1);
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "error:stall" });
  });
  it("watchdog refuses external writes after its process reclaim checkpoint", async () => {
    row(); appendFileSync(file, begin() + user()); peer.hot = true;
    manager.cleanupOrphans = async () => { appendFileSync(file, native("event_msg", { type: "user_message", message: "external while reclaimed" }, new Date().toISOString())); return []; };
    await (manager as unknown as { handleStallStrike(id: string, strike: 1, why: string): Promise<void> }).handleStallStrike("w-codex", 1, "silent");
    expect(peer.specs).toHaveLength(0);
    expect(store.getWorker("w-codex")?.state).toBe("broken");
  });
  it("rejects manual resume of an active hot turn without moving its baseline or budget", async () => {
    row(); appendFileSync(file, begin() + user()); peer.hot = true; peer.isStreaming = () => true;
    const baseline = store.getWorker("w-codex")?.lastKnownEntryId;
    peer.resume = async () => { throw Object.assign(new Error("already running"), { code: "already_running" }); };
    await expect(manager.handleCommand("busy-resume", "resume", { workerId: "w-codex" })).rejects.toMatchObject({ code: "already_running" });
    expect(store.getWorker("w-codex")).toMatchObject({ state: "running", lastKnownEntryId: baseline });
    expect(store.countResumes("w-codex", 3600000)).toBe(0);
  });
  it.each(["before-thread-identity", "before-task-input"])("decides the %s crash window without launching work", async window => {
    const commands = new CommandLog(store.database);
    if (window === "before-thread-identity") {
      store.upsertWorker({ workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "readonly", state: "starting" });
    } else row("starting");
    commands.begin("startup-window", { workerId: "w-codex", kind: "start_worker" }); commands.markSending("startup-window");
    if (window === "before-task-input") commands.expectMarker("startup-window", { sessionFile: file, afterEntryId: observeCodexSession(file).lastEntryId });
    expect(commands.reconcileCrashed()[0]).toMatchObject({ recovery: "not_delivered", state: "failed" });
    await manager.reconcileStartup();
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "startup_interrupted" });
    expect(peer.specs).toHaveLength(0);
  });
  it("does not resume a thread created before the first task was delivered", async () => {
    row(); await manager.reconcileStartup();
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "startup_interrupted" });
    expect(peer.specs).toHaveLength(0);
  });
  it.each(["missing", "torn", "replaced"])("refuses %s native evidence without claiming an undelivered task", async failure => {
    row();
    if (failure === "missing") rmSync(file);
    if (failure === "torn") appendFileSync(file, begin() + user() + '{"type":');
    if (failure === "replaced") { renameSync(file, file + ".old"); writeFileSync(file, header() + begin() + user()); }
    await manager.reconcileStartup();
    expect(store.getWorker("w-codex")?.state).toBe("broken");
    expect(store.getWorker("w-codex")?.lastOutcome).not.toBe("startup_interrupted");
    expect(peer.specs).toHaveLength(0);
  });
  it("never uses an old report to settle a newer incomplete turn", async () => {
    appendFileSync(file, begin() + user() + answer() + complete()); row();
    appendFileSync(file, begin("turn-2") + user("[sig.command:new]\nnew task") + '{"type":');
    await manager.reconcileStartup();
    expect(events.some(e => e.type === "report")).toBe(false);
    expect(store.getWorker("w-codex")?.lastOutcome).not.toBe("reported");
  });
  it("rejects recent external native writes before an idle-cold continuation", async () => {
    row("idle"); appendFileSync(file, native("event_msg", { type: "user_message", message: "external user" }, new Date().toISOString()));
    await expect(manager.handleCommand("send", "send", { workerId: "w-codex", text: "next", intent: "auto" })).rejects.toMatchObject({ code: "session_in_use" });
    expect(peer.specs).toHaveLength(0);
  });
  it.each(["old", "future"])("rejects recent external appends with %s payload timestamps", async kind => {
    row("idle"); appendFileSync(file, native("event_msg", { type: "user_message", message: "copied record" }, kind === "future" ? new Date(Date.now() + 86400000).toISOString() : undefined));
    await expect(manager.handleCommand("send", "send", { workerId: "w-codex", text: "next", intent: "auto" })).rejects.toMatchObject({ code: "session_in_use" });
    expect(peer.specs).toHaveLength(0);
  });
  it("rejects changed identity before cold continuation", async () => {
    row("idle"); renameSync(file, file + ".old"); writeFileSync(file, header());
    await expect(manager.handleCommand("send", "send", { workerId: "w-codex", text: "next", intent: "auto" })).rejects.toMatchObject({ code: "session_changed" });
    expect(peer.specs).toHaveLength(0);
  });
  it("resumes an unexpected exit under the existing budget", async () => {
    row(); appendFileSync(file, begin() + user());
    peer.emit("worker-event", { type: "process_exit", workerId: "w-codex", code: 1, signal: null, unexpected: true });
    await expect.poll(() => peer.specs.length).toBe(1);
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread");
    expect(store.countResumes("w-codex", 3600000)).toBe(1);
  });
});

describe("Codex command evidence after restart", () => {
  it("recovers delivered user input without sending the original command again", () => {
    row(); const commands = new CommandLog(store.database);
    commands.begin("original", { workerId: "w-codex", kind: "send" }); commands.markSending("original");
    commands.expectMarker("original", { sessionFile: file, afterEntryId: observeCodexSession(file).lastEntryId });
    appendFileSync(file, begin() + user());
    expect(commands.reconcileCrashed()[0]).toMatchObject({ recovery: "delivered", state: "done" });
    expect(peer.specs).toHaveLength(0);
  });
  it("does not count assistant/tool quotations as delivery", () => {
    row(); const commands = new CommandLog(store.database);
    commands.begin("quote", { workerId: "w-codex", kind: "send" }); commands.markSending("quote");
    commands.expectMarker("quote", { sessionFile: file, afterEntryId: observeCodexSession(file).lastEntryId });
    appendFileSync(file, begin() + user("different input") + native("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "[sig.command:quote]" }] }));
    expect(commands.reconcileCrashed()[0]?.recovery).not.toBe("delivered");
  });
});


it("fault-injects a real fake-process crash after delivery and recovers without replay", async () => {
  manager.stop();
  rmSync(file); // The real fake peer allocates its own official thread identity.
  const commands = new CommandLog(store.database);
  const adapters: CodexAdapter[] = [];
  const create = (hold: boolean) => {
    const adapter = new CodexAdapter({ stateDir: dir, command: [process.execPath, join(import.meta.dirname, "fake-codex.mjs"), "adapter"], env: { FAKE_CODEX_SCENARIO: JSON.stringify({ turns: [{ hold }] }) }, workerLogsDir: null });
    adapters.push(adapter); return adapter;
  };
  const install = (adapter: CodexAdapter) => new WorkerManager({ store, stateDir: dir, adapters: [adapter], recovery: { autoResumeBackoffMs: 10 }, onExpectMarker: (cmdId, metadata) => commands.expectMarker(cmdId, metadata), emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
  try {
    const first = create(true); manager = install(first);
    commands.begin("crashed-start", { workerId: "w-codex", kind: "start_worker" }); commands.markSending("crashed-start");
    await manager.handleCommand("crashed-start", "start_worker", { workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "readonly", prompt: "original task delivered once" });
    const identity = store.getWorker("w-codex")?.sessionId;
    const pid = first.workerPids()[0]!.pid;
    manager.simulateCrash(); await expect.poll(() => pidAlive(pid)).toBe(false);
    expect(commands.reconcileCrashed().find(c => c.cmdId === "crashed-start")).toMatchObject({ recovery: "delivered", state: "done" });
    manager = install(create(false)); await manager.reconcileStartup();
    await expect.poll(() => store.getWorker("w-codex")?.state).toBe("idle");
    expect(store.getWorker("w-codex")).toMatchObject({ sessionId: identity, lastOutcome: "reported" });
    const record = observeCodexSession(store.getWorker("w-codex")?.sessionFile);
    const originals = record.entries.filter(e => JSON.stringify(e).includes("original task delivered once") && e.type === "response_item");
    expect(originals).toHaveLength(1);
  } finally { await Promise.all(adapters.map(a => a.stopProcess("w-codex"))); }
});

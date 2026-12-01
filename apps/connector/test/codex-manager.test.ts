import { EventEmitter } from "node:events";
import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentAdapter, RawAdapterEvent, StartSpec } from "../src/agent.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { LocalStore } from "../src/store.ts";
import { CodexAdapter } from "../src/codex-adapter.ts";
import { observeCodexSession } from "../src/codex-session.ts";
import { CommandLog } from "../src/commands.ts";
import { tmpDir, waitFor } from "./helpers.ts";

class CodexPeer extends EventEmitter implements AgentAdapter {
  readonly kind = "codex";
  readonly capabilities = { steer: true, followUp: false, interrupt: true, resume: true, history: false, images: false, structuredReport: true, readonly: true };
  hot = false;
  early = false;
  specs: StartSpec[] = [];
  beforeTask?: () => void;
  deliveries: string[] = [];
  start = async (spec: StartSpec) => {
    this.specs.push(spec); this.hot = true;
    spec.onSession?.(join(dir, "codex.jsonl"), observeCodexSession(join(dir, "codex.jsonl")).lastEntryId, { sessionId: "official-thread-id" });
    this.beforeTask?.();
    if (this.early) this.finish(spec.workerId);
    return { workerId: spec.workerId, sessionId: "official-thread-id", sessionFile: join(dir, "codex.jsonl"), cwd: spec.cwd };
  };
  send = async (id: string, input: { text: string }) => { this.deliveries.push(input.text); if (this.early) this.finish(id); return {}; };
  resume = async (id: string) => { if (this.early) this.finish(id); };
  interrupt = async () => ({ returned: [], alreadySettled: true });
  stopProcess = async () => { this.hot = false; };
  isRunning = () => this.hot;
  finish(id = "w-codex") { this.emit("worker-event", { type: "settled", workerId: id, outcome: "reported", report: { status: "done", summary: "done" } } satisfies RawAdapterEvent); }
}
let dir: string, store: LocalStore, manager: WorkerManager, peer: CodexPeer;
let events: Array<Record<string, unknown>>;
beforeEach(() => {
  dir = tmpDir("sig-codex-manager");
  store = new LocalStore(join(dir, "connector.sqlite"));
  store.addRepo({ repoId: "repo", name: "plain", path: dir, capability: { kind: "plain" } });
  writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ timestamp: "2026-11-26T00:00:00Z", type: "session_meta", payload: { id: "official-thread-id" } }) + "\n");
  peer = new CodexPeer(); events = [];
  manager = new WorkerManager({ store, stateDir: dir, adapters: [peer], recovery: { autoResumeBackoffMs: 10 }, emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
});
afterEach(async () => { manager?.stop(); await peer?.stopProcess(); store?.close(); rmSync(dir, { recursive: true, force: true }); });
const start = () => manager.handleCommand("start", "start_worker", { workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "readonly", prompt: "inspect" });
const row = (state: string) => store.upsertWorker({ workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "readonly", state, sessionId: "official-thread-id", sessionFile: join(dir, "codex.jsonl"), lastKnownEntryId: observeCodexSession(join(dir, "codex.jsonl")).lastEntryId });

describe("Codex manager integration before recovery/history stages", () => {
  it("persists thread identity and path atomically before first task delivery", async () => {
    peer.beforeTask = () => expect(store.getWorker("w-codex")).toMatchObject({ sessionId: "official-thread-id", sessionFile: join(dir, "codex.jsonl"), state: "starting" });
    await start();
    expect(store.getWorker("w-codex")?.agent).toBe("codex");
  });
  it("publishes started before early settlement and preserves its idle verdict", async () => {
    peer.early = true; await start();
    await waitFor(() => events.some(e => e.type === "settled"));
    expect(events.findIndex(e => e.type === "started")).toBeLessThan(events.findIndex(e => e.type === "report"));
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "reported" });
  });
  it("publishes started before an early idle-hot continuation settlement", async () => {
    await start(); peer.finish();
    await waitFor(() => store.getWorker("w-codex")?.state === "idle");
    events.length = 0; peer.early = true;
    await manager.handleCommand("send", "send", { workerId: "w-codex", text: "next", intent: "auto" });
    await waitFor(() => events.some(e => e.type === "settled"));
    expect(events.findIndex(e => e.type === "started")).toBeLessThan(events.findIndex(e => e.type === "report"));
  });
  it("resumes an idle-cold worker using its original official thread ID", async () => {
    row("idle");
    // This is a native Codex record; it must not enter the pi activity parser.
    await manager.handleCommand("send", "send", { workerId: "w-codex", text: "continue", intent: "auto" });
    expect(peer.specs[0]?.resumeSessionId).toBe("official-thread-id");
    expect(events.some(e => e.type === "external_activity")).toBe(false);
  });
  it("defers follow-up delivery until the active run settles", async () => {
    await start();
    expect(await manager.handleCommand("after", "send", { workerId: "w-codex", text: "afterwards", intent: "after" })).toMatchObject({ delivery: "queued", effect: "after_run_end" });
    expect(peer.deliveries).toEqual([]);
    peer.early = true; peer.finish();
    await expect.poll(() => events.filter(e => e.type === "settled").length).toBe(2);
    expect(peer.deliveries).toEqual(["afterwards"]);
  });
  it("steers an active Codex worker through the adapter", async () => {
    await start();
    expect(await manager.handleCommand("steer", "send", { workerId: "w-codex", text: "change direction", intent: "now" })).toMatchObject({ delivery: "steer" });
    expect(peer.deliveries).toEqual(["change direction"]);
  });
  it.each([true, false])("publishes resumed before early settlement when hot=%s", async hot => {
    row("idle"); peer.hot = hot; peer.early = true;
    await manager.handleCommand("resume", "resume", { workerId: "w-codex", reason: "manual" });
    await expect.poll(() => events.some(e => e.type === "settled")).toBe(true);
    expect(events.findIndex(e => e.type === "resumed")).toBeLessThan(events.findIndex(e => e.type === "report"));
    expect(store.getWorker("w-codex")?.state).toBe("idle");
  });
  it("queues concurrent sends while hot resume owns the transition", async () => {
    row("idle"); peer.hot = true; peer.early = true;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    peer.resume = async id => { entered(); await gate; peer.finish(id); };
    const resuming = manager.handleCommand("resume-race", "resume", { workerId: "w-codex" });
    await started;
    const sending = manager.handleCommand("send-race", "send", { workerId: "w-codex", text: "queued after resume", intent: "auto" });
    const observed = sending.catch(error => error);
    try { expect(peer.deliveries).toHaveLength(0); }
    finally { release(); await resuming; await observed; }
    await expect.poll(() => events.filter(e => e.type === "settled").length).toBe(2);
    expect(events.findIndex(e => e.type === "resumed")).toBeLessThan(events.findIndex(e => e.type === "report"));
    expect(store.getWorker("w-codex")?.state).toBe("idle");
  });
  it("blocks further task delivery when turn/start delivery is uncertain", async () => {
    row("idle"); peer.hot = true;
    peer.send = async () => { peer.hot = false; throw Object.assign(new Error("turn acceptance uncertain"), { code: "delivery_uncertain" }); };
    await expect(manager.handleCommand("uncertain", "send", { workerId: "w-codex", text: "once", intent: "auto" })).rejects.toMatchObject({ code: "delivery_uncertain" });
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "delivery_uncertain" });
    await expect(manager.handleCommand("retry", "send", { workerId: "w-codex", text: "again", intent: "auto" })).rejects.toMatchObject({ code: "broken_worker" });
  });
  it("does not overwrite a user stop racing the unsupported Codex stall recovery", async () => {
    await start();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0;
    peer.stopProcess = async () => { if (++calls === 1) { entered(); await gate; } peer.hot = false; };
    const strike = (manager as unknown as { handleStallStrike(id: string, strike: number, why: string): Promise<void> }).handleStallStrike("w-codex", 1, "silent");
    await started; await manager.stopProcess("w-codex"); release(); await strike;
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "stopped" });
  });
  it("preserves stop when a cold continuation start returns late", async () => {
    row("idle");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const originalStart = peer.start;
    peer.start = async spec => { entered(); await gate; return originalStart(spec); };
    const send = manager.handleCommand("cold-race", "send", { workerId: "w-codex", text: "next", intent: "auto" });
    const result = expect(send).rejects.toMatchObject({ code: "aborted" });
    await started; await manager.stopProcess("w-codex"); release(); await result;
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "stopped" });
    expect(events.some(e => e.type === "started")).toBe(false);
    expect(peer.hot).toBe(false);
  });
  it("preserves user stop over an uncertain hot prompt", async () => {
    row("idle"); peer.hot = true;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    peer.send = async () => { entered(); await gate; throw Object.assign(new Error("unknown acceptance"), { code: "delivery_uncertain" }); };
    const sending = manager.handleCommand("hot-stop", "send", { workerId: "w-codex", text: "next", intent: "auto" });
    const result = sending.catch(error => error);
    await started; await manager.stopProcess("w-codex"); release(); await result;
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "stopped" });
    expect(events.filter(e => e.type === "settled").map(e => e.outcome)).toEqual(["aborted"]);
  });
  it("preserves stop racing the crash orphan cleanup", async () => {
    await start(); peer.hot = false;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0;
    manager.cleanupOrphans = async () => { if (++calls === 1) { entered(); await gate; } return []; };
    peer.emit("worker-event", { type: "process_exit", workerId: "w-codex", code: 1, signal: null, unexpected: true });
    await started; await manager.stopProcess("w-codex"); release();
    await new Promise(resolve => setImmediate(resolve));
    expect(store.getWorker("w-codex")).toMatchObject({ state: "idle", lastOutcome: "stopped" });
    expect(events.filter(e => e.type === "settled").map(e => e.outcome)).toEqual(["aborted"]);
  });
  it("prevents reusing a Codex worker under a different permission mode", async () => {
    row("idle");
    await expect(manager.handleCommand("new-mode", "start_worker", { workerId: "w-codex", threadId: "matter", repoId: "repo", agent: "codex", mode: "write", prompt: "next" })).rejects.toMatchObject({ code: "mode_mismatch" });
    expect(peer.specs).toHaveLength(0);
    expect(store.getWorker("w-codex")?.mode).toBe("readonly");
  });
  it.each([undefined, "full" as const])("reports unavailable %s native history explicitly", async format => {
    row("idle"); writeFileSync(join(dir, "codex.jsonl"), "{}\n");
    await expect(manager.history("w-codex", undefined, 8192, format)).rejects.toMatchObject({ code: "history_unavailable" });
  });
  it.each(["running", "lost", "recovering", "starting"])("does not auto-replay a crashed %s Codex session with changed evidence", async state => {
    row(state);
    writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "official-thread-id" } }) + "\n");
    await manager.reconcileStartup();
    await new Promise(r => setTimeout(r, 30));
    expect(store.getWorker("w-codex")).toMatchObject({ state: "broken", lastOutcome: "session_ambiguous" });
    expect(peer.specs).toHaveLength(0);
    expect(events.some(e => e.type === "settled" && String(e.lastText).includes("evidence"))).toBe(true);
  });
  it("reports an exit before task delivery without inventing an active turn", async () => {
    await start(); peer.hot = false;
    peer.emit("worker-event", { type: "process_exit", workerId: "w-codex", code: 1, signal: null, unexpected: true });
    await expect.poll(() => store.getWorker("w-codex")?.state).toBe("broken");
    expect(store.getWorker("w-codex")?.lastOutcome).toBe("startup_interrupted");
    expect(peer.specs).toHaveLength(1);
  });
  it("keeps crashed Codex commands ambiguous without feeding records to the pi evidence parser", () => {
    row("running");
    // Deliberately pi-shaped contents must not prove Codex command delivery either way.
    writeFileSync(join(dir, "codex.jsonl"), JSON.stringify({ type: "message", id: "x", message: { role: "user" } }) + "\n");
    const commands = new CommandLog(store.database);
    commands.begin("send", { workerId: "w-codex", kind: "send" }); commands.markSending("send");
    commands.expectMarker("send", { sessionFile: join(dir, "codex.jsonl"), afterEntryId: observeCodexSession(join(dir, "codex.jsonl")).lastEntryId });
    expect(commands.reconcileCrashed()[0]).toMatchObject({ recovery: "ambiguous", state: "ambiguous" });
  });
});


describe("Codex default registration", () => {
  it("advertises installed Codex, keeps pi first, and omits broken installations", async () => {
    const { defaultAdapters } = await import("../src/connector-app.ts");
    const fake = join(dir, "version.mjs");
    writeFileSync(fake, "console.log('codex-cli 0.124.0')");
    const missing = [join(dir, "missing-agent")];
    const installed = defaultAdapters(dir, missing, [process.execPath, fake]);
    expect(installed.map(a => a.kind)).toEqual(["pi", "codex"]);
    expect(installed.find(a => a.kind === "codex")?.version).toBe("0.124.0");
    expect(defaultAdapters(dir, missing, missing).map(a => a.kind)).toEqual(["pi"]);
  });
});


it("dispatches and cold-continues through the real adapter protocol client", async () => {
  manager.stop();
  const actual = new CodexAdapter({ stateDir: dir, command: [process.execPath, join(import.meta.dirname, "fake-codex.mjs"), "adapter"], env: { FAKE_CODEX_TRACE: join(dir, "trace.jsonl") }, workerLogsDir: null });
  manager = new WorkerManager({ store, stateDir: dir, adapters: [actual], emit: (workerId, fields) => { events.push({ workerId, ...fields }); } });
  try {
    await start();
    await expect.poll(() => store.getWorker("w-codex")?.state).toBe("idle");
    expect(store.getWorker("w-codex")?.sessionId).toBe("official-thread-123");
    expect(events.findIndex(e => e.type === "started")).toBeLessThan(events.findIndex(e => e.type === "report"));
    await actual.stopProcess("w-codex");
    await manager.handleCommand("next", "send", { workerId: "w-codex", text: "continue same thread", intent: "auto" });
    await expect.poll(() => events.filter(e => e.type === "settled").length).toBe(2);
    expect(store.getWorker("w-codex")).toMatchObject({ agent: "codex", sessionId: "official-thread-123", state: "idle", lastOutcome: "reported" });
  } finally { await actual.stopProcess("w-codex"); }
});

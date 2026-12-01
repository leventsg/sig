import { beforeEach, afterEach, expect, it } from "vitest";
import {
  readFileSync,
  rmSync,
  appendFileSync,
  existsSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAdapter } from "../src/codex-adapter.ts";
import type { RawAdapterEvent, StartSpec } from "../src/agent.ts";
import { tmpDir } from "./helpers.ts";
let dir: string, adapter: CodexAdapter, events: RawAdapterEvent[];
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const spec = (): StartSpec => ({
  workerId: "w1",
  threadId: "sig-thread",
  cwd: dir,
  mode: "write",
  prompt: "do work",
  commandId: "c1",
});
function setup(scenario: unknown = {}, rpcTimeoutMs?: number) {
  events = [];
  adapter = new CodexAdapter({
    stateDir: dir,
    command: [process.execPath, fake, "adapter"],
    env: {
      FAKE_CODEX_TRACE: join(dir, "trace"),
      FAKE_CODEX_UNSAFE_FILE: join(dir, "unsafe-write"),
      FAKE_CODEX_SCENARIO: JSON.stringify(scenario),
    },
    workerLogsDir: null,
    rpcTimeoutMs,
  });
  adapter.on("worker-event", (e) => events.push(e));
  return adapter;
}
const trace = () =>
  readFileSync(join(dir, "trace"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
const settled = () => events.filter((e) => e.type === "settled");
beforeEach(() => {
  dir = tmpDir("sig-codex-adapter");
  setup();
});
afterEach(async () => {
  await adapter.stopProcess("w1");
  rmSync(dir, { recursive: true, force: true });
});
it("persists official identity before task delivery and buffers early final events", async () => {
  const handle = await adapter.start({
    ...spec(),
    onSession: (file, _tail, meta) => {
      expect(file).toBe(realpathSync(join(dir, "rollout.jsonl")));
      expect(_tail).toMatch(/^codex-v1:/);
      expect(meta?.sessionId).toBe("official-thread-123");
      appendFileSync(
        join(dir, "trace"),
        JSON.stringify({ persisted: true }) + "\n",
      );
    },
  });
  expect(handle.sessionId).toBe("official-thread-123");
  expect(events).toEqual([]);
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({
    outcome: "reported",
    report: { summary: "finished" },
  });
  const rows = trace();
  expect(rows.findIndex((r) => r.persisted)).toBeLessThan(
    rows.findIndex((r) => r.method === "turn/start"),
  );
  const thread = rows.find((r) => r.method === "thread/start").params;
  expect(thread).toMatchObject({
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    ephemeral: false,
  });
  expect(thread.model).toBeUndefined();
  expect(rows.find((r) => r.method === "turn/start").params).toMatchObject({
    approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" },
    outputSchema: { additionalProperties: false },
  });
});
it("fails closed when identity persistence fails, before sending task", async () => {
  await expect(
    adapter.start({
      ...spec(),
      onSession: () => {
        throw new Error("disk full");
      },
    }),
  ).rejects.toThrow("disk full");
  expect(trace().some((r) => r.method === "turn/start")).toBe(false);
});
it.each([
  {
    status: "failed",
    error: "401 unauthorized",
    outcome: "error",
    errorClass: "auth",
  },
  { status: "interrupted", outcome: "aborted" },
  { commentary: true, outcome: "unreported" },
  { text: "not json", outcome: "unreported" },
])("settles authoritative final state %j", async (turn) => {
  setup({ turns: [{ ...turn, duplicate: true }] });
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({
    outcome: turn.outcome,
    ...("errorClass" in turn ? { errorClass: turn.errorClass } : {}),
  });
});
it("steers only the expected active turn, interrupts by final notification", async () => {
  setup({ turns: [{ hold: true }] });
  await adapter.start(spec());
  await adapter.send("w1", { text: "change direction" }, "steer");
  expect(trace().find((r) => r.method === "turn/steer").params).toMatchObject({
    expectedTurnId: "turn-1",
    threadId: "official-thread-123",
  });
  expect(await adapter.interrupt("w1")).toEqual({ returned: [] });
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({ outcome: "aborted" });
  expect((await adapter.interrupt("w1")).alreadySettled).toBe(true);
  await expect(
    adapter.send("w1", { text: "stale" }, "steer"),
  ).rejects.toMatchObject({ code: "not_running" });
});
it("does not convert normal completion racing interruption into aborted", async () => {
  setup({
    turns: [{ hold: true }],
    interruptCompletes: true,
    interruptDelay: true,
  });
  await adapter.start(spec());
  expect(await adapter.interrupt("w1")).toEqual({
    returned: [],
    alreadySettled: true,
  });
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({ outcome: "reported" });
});
it("starts successive turns and resumes official threads without fallback", async () => {
  setup({ turns: [{}, {}] });
  writeFileSync(
    join(dir, "rollout.jsonl"),
    JSON.stringify({
      type: "session_meta",
      payload: { id: "persisted-thread" },
    }) + "\n",
  );
  await adapter.start({
    ...spec(),
    resumeSessionId: "persisted-thread",
    model: "chosen-model",
  });
  await expect.poll(() => settled().length).toBe(1);
  await adapter.send("w1", { text: "next", commandId: "c2" }, "prompt");
  await expect.poll(() => settled().length).toBe(2);
  expect(
    trace().find((r) => r.method === "thread/resume").params,
  ).toMatchObject({ threadId: "persisted-thread", model: "chosen-model" });
  expect(trace().filter((r) => r.method === "turn/start")).toHaveLength(2);
  expect(trace().every((r) => r.method !== "thread/start")).toBe(true);
});
it("disables configured MCP, apps, plugins and delegation for readonly tasks", async () => {
  setup({ requireReadonly: true });
  await adapter.start({ ...spec(), mode: "readonly" });
  await expect.poll(() => settled().length).toBe(1);
  const config = trace().find((r) => r.method === "thread/start").params.config;
  expect(config).toMatchObject({
    notify: [],
    "features.apps": false,
    "features.plugins": false,
    "features.multi_agent": false,
    "mcp_servers.writable.enabled": false,
    'mcp_servers."with.dot".enabled': false,
  });
  expect(trace().find((r) => r.method === "thread/start").params.sandbox).toBe(
    "read-only",
  );
  expect(settled()[0]).toMatchObject({ outcome: "reported" });
  expect(existsSync(join(dir, "unsafe-write"))).toBe(false);
});
it("refuses unexpected interaction requests without hanging", async () => {
  setup({
    turns: [
      { interaction: "item/commandExecution/requestApproval", late: true },
    ],
  });
  await adapter.start(spec());
  await expect
    .poll(() => trace().some((r) => r.id === "approval-1" && r.result))
    .toBe(true);
  expect(trace().find((r) => r.id === "approval-1" && r.result).result).toEqual(
    { decision: "decline" },
  );
  await expect.poll(() => settled().length).toBe(1);
});
it("advertises completed history support while refusing images and followUp", () => {
  expect(adapter.capabilities).toMatchObject({
    history: true,
    images: false,
    followUp: false,
    readonly: true,
    steer: true,
  });
});

it("maintains readonly restrictions on thread resume and subsequent turns", async () => {
  setup({ requireReadonly: true, turns: [{}, {}] });
  writeFileSync(
    join(dir, "rollout.jsonl"),
    JSON.stringify({
      type: "session_meta",
      payload: { id: "existing-thread" },
    }) + "\n",
  );
  await adapter.start({
    ...spec(),
    mode: "readonly",
    resumeSessionId: "existing-thread",
  });
  await expect.poll(() => settled().length).toBe(1);
  await adapter.send("w1", { text: "another readonly request" }, "prompt");
  await expect.poll(() => settled().length).toBe(2);
  expect(
    trace().find((r) => r.method === "thread/resume").params,
  ).toMatchObject({
    sandbox: "read-only",
    approvalPolicy: "never",
    config: { "features.apps": false, "mcp_servers.writable.enabled": false },
  });
  expect(
    trace()
      .filter((r) => r.method === "turn/start")
      .every(
        (r) =>
          r.params.sandboxPolicy.type === "readOnly" &&
          r.params.approvalPolicy === "never",
      ),
  ).toBe(true);
  expect(existsSync(join(dir, "unsafe-write"))).toBe(false);
});
it("does not create a fresh thread when resume fails", async () => {
  setup({ resumeError: true });
  await expect(
    adapter.start({ ...spec(), resumeSessionId: "missing-thread" }),
  ).rejects.toThrow("thread not found");
  expect(
    trace().some(
      (r) => r.method === "thread/start" || r.method === "turn/start",
    ),
  ).toBe(false);
});
it("propagates managed-policy refusal without broadening readonly permissions", async () => {
  setup({ threadError: "read-only policy rejected" });
  await expect(adapter.start({ ...spec(), mode: "readonly" })).rejects.toThrow(
    "policy rejected",
  );
  expect(trace().filter((r) => r.method === "thread/start")).toHaveLength(1);
  expect(trace().some((r) => r.method === "turn/start")).toBe(false);
});
it("normalizes nullable optional report values and only takes final answers", async () => {
  setup({
    turns: [
      {
        text: JSON.stringify({
          status: "done",
          summary: "ok",
          changes: null,
          tests: { ran: true, passed: null, note: null },
          answer: "answer",
        }),
      },
    ],
  });
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({
    outcome: "reported",
    report: { summary: "ok", answer: "answer", tests: { ran: true } },
  });
  const schema = trace().find((r) => r.method === "turn/start").params
    .outputSchema;
  expect(schema.required.sort()).toEqual(Object.keys(schema.properties).sort());
  expect(schema.properties.tests).toMatchObject({
    additionalProperties: false,
    required: ["ran", "passed", "note"],
  });
});

it("treats process exit after a completed turn as expected", async () => {
  setup({ turns: [{ exitAfter: true }] });
  await adapter.start(spec());
  await expect
    .poll(() => events.some((e) => e.type === "process_exit"))
    .toBe(true);
  expect(events.find((e) => e.type === "process_exit")).toMatchObject({
    unexpected: false,
  });
  expect(settled()).toHaveLength(1);
  expect(settled()[0]).toMatchObject({ outcome: "reported" });
});
it.each([null, "relative.jsonl", ""])(
  "requires an absolute persistent session path: %j",
  async (sessionFile) => {
    setup({ sessionFile });
    await expect(adapter.start(spec())).rejects.toThrow(/session path/i);
    expect(trace().some((r) => r.method === "turn/start")).toBe(false);
  },
);
it("invalidates the process after a rejected subsequent turn/start", async () => {
  setup({ turns: [{}, { startError: "delivery failed" }] });
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  await expect(
    adapter.send("w1", { text: "second" }, "prompt"),
  ).rejects.toThrow("delivery failed");
  expect(adapter.isRunning("w1")).toBe(false);
  await expect(
    adapter.send("w1", { text: "retry" }, "prompt"),
  ).rejects.toMatchObject({ code: "not_running" });
  expect(trace().filter((r) => r.method === "turn/start")).toHaveLength(2);
});

it("invalidates the process when turn/start response is lost", async () => {
  setup({ turns: [{}, { hold: true, lostResponse: true }] }, 300);
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  await expect(
    adapter.send("w1", { text: "second" }, "prompt"),
  ).rejects.toMatchObject({ code: "delivery_uncertain" });
  expect(adapter.isRunning("w1")).toBe(false);
  await expect(
    adapter.send("w1", { text: "retry" }, "prompt"),
  ).rejects.toMatchObject({ code: "not_running" });
  expect(trace().filter((r) => r.method === "turn/start")).toHaveLength(2);
});

it("does not treat an unknown future message phase as a final report", async () => {
  setup({ turns: [{ phase: "future_phase" }] });
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  expect(settled()[0]).toMatchObject({ outcome: "unreported" });
});
it("rejects unexpected user-input and external tool requests without fabricated answers", async () => {
  setup({ turns: [{ interaction: "item/tool/requestUserInput", late: true }] });
  await adapter.start(spec());
  await expect
    .poll(() => trace().some((r) => r.id === "approval-1" && r.error))
    .toBe(true);
  expect(
    trace().find((r) => r.id === "approval-1" && r.error).error,
  ).toMatchObject({ code: -32601 });
  await expect.poll(() => settled().length).toBe(1);
});

it("disables readonly external tools enabled again by the selected profile", async () => {
  setup({ requireReadonly: true, profile: "my.profile" });
  await adapter.start({ ...spec(), mode: "readonly" });
  await expect.poll(() => settled().length).toBe(1);
  const config = trace().find((r) => r.method === "thread/start").params.config;
  expect(config['profiles."my.profile".features.apps']).toBe(false);
  expect(config['profiles."my.profile".web_search']).toBe("disabled");
  expect(existsSync(join(dir, "unsafe-write"))).toBe(false);
});

it("retires a process when turn/start returns an empty turn identity", async () => {
  setup({ emptyTurnId: true });
  await expect(adapter.start(spec())).rejects.toMatchObject({
    code: "delivery_uncertain",
  });
  expect(adapter.isRunning("w1")).toBe(false);
});

it("keeps the interrupted turn outcome when a new prompt starts before interrupt acknowledgement", async () => {
  setup({ turns: [{ hold: true }, { hold: true }], interruptAckDelay: true });
  await adapter.start(spec());
  const interrupted = adapter.interrupt("w1");
  await expect.poll(() => settled().length).toBe(1);
  await adapter.send("w1", { text: "next turn" }, "prompt");
  expect(adapter.isStreaming("w1")).toBe(true);
  expect(await interrupted).toEqual({ returned: [], alreadySettled: true });
});

it("marks start, prompt, steer and manual resume inputs with native command identities", async () => {
  setup({ turns: [{}, { hold: true }, {}] });
  await adapter.start(spec());
  await expect.poll(() => settled().length).toBe(1);
  await adapter.send("w1", { text: "next", commandId: "c2" }, "prompt");
  await adapter.send("w1", { text: "steer", commandId: "c3" }, "steer");
  await adapter.interrupt("w1");
  await adapter.resume("w1", "manual", { commandId: "c4" });
  const inputs = trace()
    .filter((r) => ["turn/start", "turn/steer"].includes(r.method))
    .map((r) => r.params.input[0].text);
  expect(inputs[0]).toMatch(/^\[sig.command:c1\]\n/);
  expect(inputs[1]).toBe("[sig.command:c2]\nnext");
  expect(inputs[2]).toBe("[sig.command:c3]\nsteer");
  expect(inputs[3]).toMatch(/^\[sig.command:c4\]\n/);
});
it("fails resume with missing native records before any new input", async () => {
  await expect(
    adapter.start({
      ...spec(),
      resumeSessionId: "missing",
      resumeSessionFile: join(dir, "missing.jsonl"),
    }),
  ).rejects.toMatchObject({ code: "session_unavailable" });
  expect(existsSync(join(dir, "trace"))).toBe(false);
  expect(adapter.isRunning("w1")).toBe(false);
});

it("rejects resumed native provider mismatches without creating a replacement thread", async () => {
  setup({ modelProvider: "other-provider" });
  writeFileSync(
    join(dir, "rollout.jsonl"),
    JSON.stringify({
      type: "session_meta",
      payload: { id: "existing", model_provider: "original-provider" },
    }) + "\n",
  );
  await expect(
    adapter.start({ ...spec(), resumeSessionId: "existing" }),
  ).rejects.toMatchObject({ code: "provider_mismatch" });
  expect(
    trace().some(
      (r) => r.method === "turn/start" || r.method === "thread/start",
    ),
  ).toBe(false);
});
it("simulates a crash only for its owned process, preserving native records", async () => {
  setup({ turns: [{ hold: true }] });
  const handle = await adapter.start(spec());
  adapter.simulateCrash();
  await expect
    .poll(() => events.some((e) => e.type === "process_exit"))
    .toBe(true);
  expect(adapter.isRunning("w1")).toBe(false);
  expect(readFileSync(handle.sessionFile!, "utf8")).toContain(
    "[sig.command:c1]",
  );
});

// Native shapes from openai/codex rust-v0.124.0 protocol.rs/models.rs.
import { beforeEach, afterEach, it, expect } from "vitest";
import {
  writeFileSync,
  appendFileSync,
  rmSync,
  renameSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers.ts";
import {
  observeCodexSession,
  inspectCodexCommandDelivery,
  inspectCodexSessionTail,
  externalCodexActivity,
  codexRecoveryCursor,
  unwrapCodexRunBaseline,
  pendingCodexCursor,
} from "../src/codex-session.ts";
let dir: string, file: string, baseline: string | null;
const record = (type: string, payload: unknown) =>
  JSON.stringify({ timestamp: "2026-11-27T00:00:00Z", type, payload }) + "\n";
const append = (type: string, payload: unknown) =>
  appendFileSync(file, record(type, payload));
const user = (text: string) =>
  append("response_item", {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  });
const start = (id = "turn-1") =>
  append("event_msg", { type: "task_started", turn_id: id });
const final = (phase = "final_answer") =>
  append("response_item", {
    type: "message",
    role: "assistant",
    phase,
    content: [
      {
        type: "output_text",
        text: JSON.stringify({ status: "done", summary: "finished" }),
      },
    ],
  });
beforeEach(() => {
  dir = tmpDir("codex-session");
  file = join(dir, "rollout.jsonl");
  writeFileSync(
    file,
    record("session_meta", {
      id: "official-thread",
      model_provider: "provider",
    }),
  );
  baseline = observeCodexSession(file).lastEntryId;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
it("observes immutable native entries and binds opaque cursor to identity/content", () => {
  const obs = observeCodexSession(file);
  expect(obs).toMatchObject({
    readable: true,
    complete: true,
    truncated: false,
  });
  expect(obs.lastEntryId).toMatch(/^codex-v1:/);
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("not_delivered");
});
it("only recognizes actual user input markers in the current run", () => {
  start();
  append("response_item", {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "[sig.command:c]" }],
  });
  append("response_item", {
    type: "function_call_output",
    output: "[sig.command:c]",
  });
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("ambiguous");
  user("[sig.command:c]\n任务🙂");
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("delivered");
});
it("ignores previous windows and records before baseline", () => {
  start();
  user("[sig.command:c]");
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  const after = observeCodexSession(file).lastEntryId;
  start("turn-2");
  user("[sig.command:d]");
  expect(
    inspectCodexCommandDelivery(file, "c", after, "official-thread"),
  ).not.toBe("delivered");
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).not.toBe("delivered");
});
it.each(["partial", "replace", "truncate", "rewrite", "missing"])(
  "returns ambiguous for %s evidence",
  (kind) => {
    if (kind === "partial") appendFileSync(file, '{"type":');
    if (kind === "replace") {
      renameSync(file, file + ".old");
      writeFileSync(file, record("session_meta", { id: "official-thread" }));
    }
    if (kind === "truncate") writeFileSync(file, "");
    if (kind === "rewrite")
      writeFileSync(file, record("session_meta", { id: "different-thread" }));
    if (kind === "missing") rmSync(file);
    expect(
      inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
    ).toBe("ambiguous");
    expect(
      inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
        .kind,
    ).toBe("ambiguous");
  },
);
it("does not infer delivered from a marker in an incomplete record range", () => {
  start();
  user("[sig.command:c]");
  appendFileSync(file, '{"unfinished":');
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("ambiguous");
});
it("settles only a current completed turn with a final report", () => {
  start();
  user("[sig.command:c]");
  final();
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" }),
  ).toEqual({
    kind: "settled",
    report: { status: "done", summary: "finished" },
  });
  start("turn-2");
  user("[sig.command:d]");
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
});
it.each(["commentary", "future_phase"])("does not settle %s JSON", (phase) => {
  start();
  user("[sig.command:c]");
  final(phase);
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
});
it("does not settle aborted or mismatched final windows", () => {
  start();
  user("[sig.command:c]");
  final();
  append("event_msg", { type: "task_complete", turn_id: "other" });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
  append("event_msg", {
    type: "turn_aborted",
    turn_id: "turn-1",
    reason: "interrupted",
  });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
});
it("distinguishes thread-only startup from lost active work", () => {
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("not_started");
  start();
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("lost");
});
it("supports missing-initial-file cursor only when later metadata matches the official thread", () => {
  const pending = pendingCodexCursor("official-thread");
  start();
  user("[sig.command:c]");
  expect(
    inspectCodexCommandDelivery(file, "c", pending, "official-thread"),
  ).toBe("delivered");
  expect(
    inspectCodexCommandDelivery(
      file,
      "c",
      pendingCodexCursor("other"),
      "official-thread",
    ),
  ).toBe("ambiguous");
  expect(inspectCodexCommandDelivery(file, "c", null, "official-thread")).toBe(
    "ambiguous",
  );
});
it("marks partial external evidence conservatively and does not expose user text", () => {
  start();
  user("secret session content sk-abcdefghijk");
  const activity = externalCodexActivity(observeCodexSession(file), baseline);
  expect(activity).toMatchObject({ partial: false });
  expect(activity?.summary).not.toContain("secret session content");
  expect(
    externalCodexActivity(observeCodexSession(file), "invalid")?.partial,
  ).toBe(true);
});
it("bounded observations never infer absence from omitted bytes", () => {
  expect(observeCodexSession(file, 4)).toMatchObject({
    complete: false,
    truncated: true,
  });
});

it("requires explicit durable baseline to avoid settling previous work", () => {
  start();
  user("[sig.command:c]");
  final();
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  expect(
    inspectCodexSessionTail(file, { threadId: "official-thread" }).kind,
  ).toBe("ambiguous");
});
it("does not treat a quoted marker inside a different user command as delivery", () => {
  start();
  user("[sig.command:other]\nQuoted old input:\n[sig.command:c]");
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("ambiguous");
});
it("does not declare unknown nonempty evidence not_started or not_delivered", () => {
  append("future_record", { unknown: "value" });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("ambiguous");
  expect(
    inspectCodexCommandDelivery(file, "c", baseline, "official-thread"),
  ).toBe("ambiguous");
});
it("does not let a new turn context inherit an old report", () => {
  start();
  user("[sig.command:c]");
  final();
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  append("turn_context", { turn_id: "turn-2" });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).not.toBe("settled");
});

it.each(["error", "turn_aborted"])(
  "does not let task_complete erase preceding %s",
  (kind) => {
    start();
    user("[sig.command:c]");
    final();
    append("event_msg", { type: kind, turn_id: "turn-1" });
    append("event_msg", {
      type: "task_complete",
      turn_id: "turn-1",
      last_agent_message: JSON.stringify({
        status: "done",
        summary: "finished",
      }),
    });
    expect(
      inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
        .kind,
    ).toBe("lost");
  },
);
it.each([null, undefined, "different text"])(
  "requires matching authoritative completion text: %j",
  (text) => {
    start();
    user("[sig.command:c]");
    final();
    append("event_msg", {
      type: "task_complete",
      turn_id: "turn-1",
      last_agent_message: text,
    });
    expect(
      inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
        .kind,
    ).toBe("lost");
  },
);
it("keeps run baseline separate from recovery observed head across repeated crashes", () => {
  start();
  user("[sig.command:c]");
  const head = observeCodexSession(file).lastEntryId!;
  const compound = codexRecoveryCursor(baseline!, head);
  expect(unwrapCodexRunBaseline(compound)).toBe(baseline);
  expect(externalCodexActivity(observeCodexSession(file), compound)).toBe(null);
  expect(
    inspectCodexSessionTail(file, {
      baseline: compound,
      threadId: "official-thread",
    }).kind,
  ).toBe("lost");
  const again = codexRecoveryCursor(compound, head);
  expect(again).toBe(compound);
  final();
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  expect(
    externalCodexActivity(observeCodexSession(file), compound)?.partial,
  ).toBe(false);
  expect(
    inspectCodexSessionTail(file, {
      baseline: compound,
      threadId: "official-thread",
    }).kind,
  ).toBe("settled");
});

it.each(["truncate", "rewrite"])(
  "validates observed head as well as run anchor after %s",
  (kind) => {
    const header = readFileSync(file, "utf8");
    start();
    user("[sig.command:old]\noriginal user");
    const original = readFileSync(file, "utf8");
    const compound = codexRecoveryCursor(
      baseline!,
      observeCodexSession(file).lastEntryId!,
    );
    writeFileSync(
      file,
      kind === "truncate"
        ? header
        : original.replace("original user", "rewritten user"),
    );
    start("new-turn");
    user("[sig.command:new]");
    final();
    append("event_msg", {
      type: "task_complete",
      turn_id: "new-turn",
      last_agent_message: JSON.stringify({
        status: "done",
        summary: "finished",
      }),
    });
    expect(
      inspectCodexCommandDelivery(file, "new", compound, "official-thread"),
    ).toBe("ambiguous");
    expect(
      inspectCodexSessionTail(file, {
        baseline: compound,
        threadId: "official-thread",
      }).kind,
    ).toBe("ambiguous");
  },
);
it.each([
  [
    "response_item",
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hook requests more work" }],
    },
  ],
  [
    "response_item",
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "continue after hook" }],
    },
  ],
  [
    "response_item",
    {
      type: "message",
      role: "assistant",
      phase: "commentary",
      content: [{ type: "output_text", text: "continuing" }],
    },
  ],
  ["response_item", { type: "function_call", name: "shell", arguments: "{}" }],
  ["response_item", { type: "function_call_output", output: "work result" }],
  ["compacted", { message: "compaction replaced context" }],
  ["event_msg", { type: "exec_command_begin", call_id: "tool" }],
])(
  "invalidates a final candidate after post-final %s activity",
  (type, payload) => {
    start();
    user("[sig.command:c]");
    final();
    append(type as string, payload);
    append("event_msg", {
      type: "task_complete",
      turn_id: "turn-1",
      last_agent_message: JSON.stringify({
        status: "done",
        summary: "finished",
      }),
    });
    expect(
      inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
        .kind,
    ).toBe("lost");
  },
);
it("accepts a genuinely new final after a hook continuation", () => {
  start();
  user("[sig.command:c]");
  final();
  user("hook requires another check");
  final();
  append("event_msg", {
    type: "task_complete",
    turn_id: "turn-1",
    last_agent_message: JSON.stringify({ status: "done", summary: "finished" }),
  });
  expect(
    inspectCodexSessionTail(file, { baseline, threadId: "official-thread" })
      .kind,
  ).toBe("settled");
});

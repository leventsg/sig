import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as fullReader from "../src/full-session-history.ts";
import { chunkPage } from "../src/history-stream.ts";
import { readCodexHistory } from "../src/codex-history.ts";
import { LocalStore } from "../src/store.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { CodexAdapter } from "../src/codex-adapter.ts";
import { tmpDir } from "./helpers.ts";
import { createHash } from "node:crypto";
import type { HistoryPage } from "@alexlikevibe/protocol";
let dir: string, file: string;
const line = (type: string, payload: unknown) =>
  JSON.stringify({ type, payload, timestamp: "2026-11-30T00:00:00Z" }) + "\n";
const header = () => line("session_meta", { id: "official-thread", cwd: dir });
const message = (role: string, text: string) =>
  line("response_item", {
    type: "message",
    role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  });
beforeEach(() => {
  dir = tmpDir("sig-codex-history");
  file = join(dir, "rollout.jsonl");
  writeFileSync(file, header());
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
const read = (since?: string, maxBytes = 8192, format?: "full") =>
  readCodexHistory(file, "official-thread", since, maxBytes, format);
function reassemble(pages: HistoryPage[]) {
  const records: string[] = [];
  let pending = "";
  for (const entry of pages.flatMap((p) => p.entries)) {
    const fragment = entry.fragment!;
    if (!fragment.offset) pending = "";
    pending += fragment.data;
    if (fragment.offset + fragment.data.length === fragment.total)
      records.push(pending);
  }
  return records;
}
it("reads native user/assistant and tool summaries without the pi parser", async () => {
  appendFileSync(
    file,
    message("user", "你好🙂") +
      line("response_item", {
        type: "function_call",
        call_id: "call1",
        name: "exec_command",
        arguments: JSON.stringify({ command: "git status" }),
      }) +
      message("assistant", "完成"),
  );
  const page = await read();
  expect(
    page.entries.some((e) => e.role === "user" && e.text === "你好🙂"),
  ).toBe(true);
  expect(
    page.entries.some((e) =>
      e.tools?.some(
        (t) => t.name === "exec_command" && t.args?.includes("git status"),
      ),
    ),
  ).toBe(true);
  expect(
    page.entries.some((e) => e.role === "assistant" && e.text === "完成"),
  ).toBe(true);
});
it("round trips giant raw records across pages including all Unicode", async () => {
  const raw = message("assistant", '日本語🙂 "quote"\\'.repeat(12000));
  appendFileSync(file, raw);
  const pages: HistoryPage[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 1000; n++) {
    const p = await read(cursor, 4096, "full");
    pages.push(p);
    cursor = p.cursor ?? undefined;
    if (p.done) break;
  }
  expect(pages.length).toBeGreaterThan(2);
  expect(pages.at(-1)?.done).toBe(true);
  expect(reassemble(pages)).toEqual([header().trimEnd(), raw.trimEnd()]);
  for (const p of pages)
    expect(Buffer.byteLength(JSON.stringify(p.entries))).toBeLessThanOrEqual(
      4096,
    );
});
it.each([undefined, "full" as const])(
  "waits for torn records and resumes appended data in %s",
  async (format) => {
    appendFileSync(
      file,
      message("user", "first") +
        '{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"par',
    );
    const first = await read(undefined, 8192, format);
    expect(first.done).toBe(true);
    appendFileSync(file, 'tial🙂"}]}}\n');
    const next = await read(first.cursor!, 8192, format);
    if (format)
      expect(JSON.parse(reassemble([next])[0]!).payload.content[0].text).toBe(
        "partial🙂",
      );
    else expect(next.entries.some((e) => e.text === "partial🙂")).toBe(true);
  },
);
it.each([undefined, "full" as const])(
  "rejects invalid, cross-format and rewritten cursors in %s",
  async (format) => {
    appendFileSync(file, message("user", "original"));
    const page = await read(undefined, 8192, format);
    await expect(read("garbage", 8192, format)).rejects.toMatchObject({
      code: "cursor_invalid",
    });
    await expect(
      read(page.cursor!, 8192, format ? undefined : "full"),
    ).rejects.toMatchObject({ code: "cursor_invalid" });
    writeFileSync(file, header() + message("user", "rewritten"));
    await expect(read(page.cursor!, 8192, format)).rejects.toMatchObject({
      code: "cursor_invalid",
    });
  },
);
it.each([undefined, "full" as const])(
  "refuses file replacement even with the same thread metadata in %s",
  async (format) => {
    const page = await read(undefined, 8192, format);
    renameSync(file, file + ".old");
    writeFileSync(file, header());
    await expect(read(page.cursor!, 8192, format)).rejects.toMatchObject({
      code: "cursor_invalid",
    });
  },
);
it("shows only one primary message for dual native event/response records", async () => {
  appendFileSync(
    file,
    line("event_msg", { type: "task_started", turn_id: "one" }) +
      message("user", "repeated") +
      line("event_msg", { type: "user_message", message: "repeated" }) +
      line("event_msg", { type: "task_started", turn_id: "two" }) +
      message("user", "repeated"),
  );
  const page = await read();
  expect(
    page.entries.filter((e) => e.role === "user" && e.text === "repeated"),
  ).toHaveLength(2);
});
it("summary continuation cannot stall on a record much larger than its byte budget", async () => {
  appendFileSync(
    file,
    message("assistant", "多字🙂".repeat(50000)) +
      message("user", "after giant"),
  );
  let since: string | undefined;
  const pages: HistoryPage[] = [];
  for (let n = 0; n < 20; n++) {
    const p = await read(since, 4096);
    pages.push(p);
    expect(p.done || p.cursor !== since).toBe(true);
    since = p.cursor ?? undefined;
    if (p.done) break;
  }
  expect(pages.at(-1)?.done).toBe(true);
  expect(
    pages.flatMap((p) => p.entries).some((e) => e.text === "after giant"),
  ).toBe(true);
});
it("does not turn missing/unreadable or wrong-session files into empty success", async () => {
  rmSync(file);
  await expect(read()).rejects.toMatchObject({ code: "no_history" });
  mkdirSync(file);
  await expect(read()).rejects.toMatchObject({ code: "no_history" });
  rmSync(file, { recursive: true });
  writeFileSync(file, line("session_meta", { id: "another-thread" }));
  await expect(read()).rejects.toMatchObject({ code: "no_history" });
});
it("retains unknown records verbatim in full mode and offers a summary preview", async () => {
  const raw = line("future_native_type", { nested: "keep me", id: "same" });
  appendFileSync(file, raw);
  expect(reassemble([await read(undefined, 8192, "full")])).toContain(
    raw.trimEnd(),
  );
  expect(
    (await read()).entries.some((e) => e.text.includes("future_native_type")),
  ).toBe(true);
});

it("rejects a forged full position that disagrees with its prefix anchor", async () => {
  appendFileSync(file, message("user", "content"));
  const page = await read(undefined, 8192, "full");
  const prefix = "codex-history-v1:";
  const cursor = JSON.parse(
    Buffer.from(page.cursor!.slice(prefix.length), "base64url").toString(),
  );
  const inner = JSON.parse(
    Buffer.from(cursor.position.slice(5), "base64url").toString(),
  );
  inner.byte = 0;
  inner.offset = 0;
  delete inner.hash;
  cursor.position =
    "full." + Buffer.from(JSON.stringify(inner)).toString("base64url");
  await expect(
    read(
      prefix + Buffer.from(JSON.stringify(cursor)).toString("base64url"),
      8192,
      "full",
    ),
  ).rejects.toMatchObject({ code: "cursor_invalid" });
});
it("rejects a summary cursor forged inside a JSON line even with a matching digest", async () => {
  const page = await read();
  const prefix = "codex-history-v1:";
  const cursor = JSON.parse(
    Buffer.from(page.cursor!.slice(prefix.length), "base64url").toString(),
  );
  cursor.byte = 12;
  cursor.hash = createHash("sha256")
    .update(Buffer.from(header()).subarray(0, 12))
    .digest("hex");
  await expect(
    read(prefix + Buffer.from(JSON.stringify(cursor)).toString("base64url")),
  ).rejects.toMatchObject({ code: "cursor_invalid" });
});

it("can resume a summary stream from any acknowledged relay chunk", async () => {
  appendFileSync(
    file,
    Array.from({ length: 100 }, (_, n) =>
      message("assistant", `item ${n}:` + "x".repeat(3500)),
    ).join(""),
  );
  const page = await read(undefined, 2 * 1024 * 1024);
  const chunks = chunkPage("req", page, 32 * 1024);
  expect(chunks.length).toBeGreaterThan(1);
  const first = chunks[0]!;
  const continued = await read(first.cursor!, 2 * 1024 * 1024);
  expect(continued.entries[0]?.id).not.toBe(first.entries[0]?.id);
  expect(continued.entries.some((e) => e.text.startsWith("item 99:"))).toBe(
    true,
  );
});

it("rejects full-page content changed between reading and issuing its cursor, while allowing append", async () => {
  appendFileSync(file, message("assistant", "OLD_TEXT"));
  const original = fullReader.readFullSessionHistory;
  vi.spyOn(fullReader, "readFullSessionHistory").mockImplementation(
    async (...args) => {
      const page = await original(...args);
      writeFileSync(
        file,
        header() +
          message("assistant", "NEW_TEXT") +
          message("user", "appended"),
      );
      return page;
    },
  );
  await expect(read(undefined, 8192, "full")).rejects.toMatchObject({
    code: "cursor_invalid",
  });
});

it("manager reads only its persisted record after process exit and reports unavailable history", async () => {
  appendFileSync(file, message("user", "stored session"));
  const store = new LocalStore(join(dir, "state.sqlite"));
  const adapter = new CodexAdapter({ stateDir: dir, workerLogsDir: null });
  const manager = new WorkerManager({
    store,
    stateDir: dir,
    adapters: [adapter],
  });
  try {
    store.upsertWorker({
      workerId: "worker",
      threadId: "matter",
      repoId: "repo",
      mode: "readonly",
      state: "idle",
      agent: "codex",
      sessionId: "official-thread",
      sessionFile: file,
    });
    expect(adapter.isRunning("worker")).toBe(false);
    expect(adapter.capabilities.history).toBe(true);
    expect(
      (await manager.history("worker", undefined, 8192)).entries.some(
        (e) => e.text === "stored session",
      ),
    ).toBe(true);
    expect(
      reassemble([await manager.history("worker", undefined, 8192, "full")]),
    ).toContain(message("user", "stored session").trimEnd());
    rmSync(file);
    await expect(
      manager.history("worker", undefined, 8192, "full"),
    ).rejects.toMatchObject({ code: "history_unavailable" });
  } finally {
    manager.stop();
    store.close();
  }
});

it("permits pure append during a full read and fetches it from the issued cursor", async () => {
  appendFileSync(file, message("assistant", "original"));
  const original = fullReader.readFullSessionHistory;
  vi.spyOn(fullReader, "readFullSessionHistory").mockImplementationOnce(
    async (...args) => {
      const page = await original(...args);
      appendFileSync(file, message("user", "added while reading"));
      return page;
    },
  );
  const first = await read(undefined, 8192, "full");
  const next = await read(first.cursor!, 8192, "full");
  expect(reassemble([first, next])).toEqual([
    header().trimEnd(),
    message("assistant", "original").trimEnd(),
    message("user", "added while reading").trimEnd(),
  ]);
});

it("refuses a thread header changed after identity validation but before raw reading", async () => {
  appendFileSync(file, message("user", "old thread"));
  const original = fullReader.readFullSessionHistory;
  vi.spyOn(fullReader, "readFullSessionHistory").mockImplementationOnce(
    async (...args) => {
      writeFileSync(
        file,
        line("session_meta", { id: "different-thread", cwd: dir }) +
          message("user", "other thread content") +
          message("assistant", "appended extra content"),
      );
      return original(...args);
    },
  );
  await expect(read(undefined, 8192, "full")).rejects.toMatchObject({
    code: "cursor_invalid",
  });
});

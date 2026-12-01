// Native Codex history is served from the worker's trusted local path, never a request path.
import { createReadStream } from "node:fs";
import { stat, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { HistoryEntry, HistoryPage } from "@alexlikevibe/protocol";
import {
  readFullSessionHistory,
  fullSessionPosition,
  sessionLines,
} from "./full-session-history.ts";

interface Cursor {
  mode: "full" | "summary";
  threadId: string;
  dev: string;
  ino: string;
  byte: number;
  hash: string;
  position?: string;
}
const PREFIX = "codex-history-v1:";
const failure = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });
const invalid = () =>
  failure(
    "cursor_invalid",
    "The Codex history position no longer matches this record. Reload its history.",
  );
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const clip = (text: string, max: number) => {
  let end = Math.min(text.length, max);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
};
const encode = (cursor: Cursor): string =>
  PREFIX + Buffer.from(JSON.stringify(cursor)).toString("base64url");
function decode(value: string, threadId: string, mode: Cursor["mode"]): Cursor {
  try {
    if (!value.startsWith(PREFIX) || value.length > 4096) throw invalid();
    const cursor: unknown = JSON.parse(
      Buffer.from(value.slice(PREFIX.length), "base64url").toString(),
    );
    if (
      !object(cursor) ||
      cursor.threadId !== threadId ||
      cursor.mode !== mode ||
      typeof cursor.dev !== "string" ||
      typeof cursor.ino !== "string" ||
      !Number.isSafeInteger(cursor.byte) ||
      (cursor.byte as number) < 0 ||
      typeof cursor.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(cursor.hash)
    )
      throw invalid();
    if (mode === "full" && typeof cursor.position !== "string") throw invalid();
    return cursor as unknown as Cursor;
  } catch {
    throw invalid();
  }
}

/** Compute all prefix anchors in one streaming pass, without buffering the session. */
async function hashes(
  path: string,
  offsets: number[],
): Promise<Map<number, string>> {
  const points = [...new Set(offsets)].sort((a, b) => a - b);
  const out = new Map<number, string>();
  const hash = createHash("sha256");
  let at = 0,
    index = 0;
  if (points[0] === 0) {
    out.set(0, hash.copy().digest("hex"));
    index++;
  }
  const end = points.at(-1) ?? 0;
  if (!end) return out;
  for await (const chunk of createReadStream(path, {
    start: 0,
    end: end - 1,
  }) as AsyncIterable<Buffer>) {
    let from = 0;
    while (index < points.length && points[index]! <= at + chunk.length) {
      const until = points[index]! - at;
      hash.update(chunk.subarray(from, until));
      from = until;
      out.set(points[index]!, hash.copy().digest("hex"));
      index++;
    }
    hash.update(chunk.subarray(from));
    at += chunk.length;
  }
  if (index !== points.length) throw invalid();
  return out;
}

/** Verify the actual complete-line snapshot read by the shared fragmenter. */
async function rangeHash(
  path: string,
  start: number,
  end: number,
): Promise<string> {
  const hash = createHash("sha256");
  let read = 0;
  if (end > start)
    for await (const chunk of createReadStream(path, {
      start,
      end: end - 1,
    }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      read += chunk.length;
    }
  if (read !== end - start) throw invalid();
  return hash.digest("hex");
}

interface SummaryState {
  turn: string;
  unmatched: Map<string, number>;
}
function normalize(
  text: string,
  byte: number,
  state: SummaryState,
): HistoryEntry | null {
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return {
      id: `L${byte}`,
      role: "assistant",
      text: clip(`[unreadable record]\n${text}`, 4000),
    };
  }
  if (!object(record) || !object(record.payload))
    return { id: `L${byte}`, role: "assistant", text: clip(text, 4000) };
  const p = record.payload,
    type = String(p.type ?? "");
  if (
    record.type === "event_msg" &&
    ["task_started", "turn_started"].includes(type)
  ) {
    state.turn = String(p.turn_id ?? "");
    state.unmatched.clear();
  }
  if (
    record.type === "turn_context" &&
    typeof p.turn_id === "string" &&
    p.turn_id !== state.turn
  ) {
    state.turn = p.turn_id;
    state.unmatched.clear();
  }
  let role: "user" | "assistant" = "assistant",
    content = "",
    source = "";
  if (
    record.type === "response_item" &&
    type === "message" &&
    (p.role === "user" || p.role === "assistant")
  ) {
    role = p.role;
    content = Array.isArray(p.content)
      ? p.content
          .filter((b) => object(b) && typeof b.text === "string")
          .map((b) => (b as { text: string }).text)
          .join("\n")
      : "";
    source = "response";
  } else if (
    record.type === "event_msg" &&
    ["user_message", "agent_message"].includes(type) &&
    typeof p.message === "string"
  ) {
    role = type === "user_message" ? "user" : "assistant";
    content = p.message;
    source = "event";
  }
  if (source) {
    const phase = role === "assistant" ? String(p.phase ?? "final_answer") : "";
    const key = `${role}\0${phase}\0${createHash("sha256").update(content).digest("hex")}`;
    const other = `${source === "event" ? "response" : "event"}\0${key}`;
    const count = state.unmatched.get(other) ?? 0;
    if (count) {
      state.unmatched.set(other, count - 1);
      return null;
    }
    const own = `${source}\0${key}`;
    state.unmatched.set(own, (state.unmatched.get(own) ?? 0) + 1);
    return { id: `L${byte}`, role, text: clip(content, 4000) };
  }
  if (
    record.type === "response_item" &&
    ["function_call", "custom_tool_call"].includes(type)
  ) {
    const name = clip(String(p.name ?? type), 80);
    let args: unknown = p.arguments ?? p.input;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        /* inspect malformed tool arguments in full history */
      }
    }
    const target = object(args)
      ? ["command", "cmd", "path", "file_path", "query"]
          .map((k) => args[k])
          .find((v) => typeof v === "string")
      : args;
    return {
      id: `L${byte}`,
      role: "assistant",
      text: "",
      tools: [
        {
          name,
          ...(typeof target === "string" ? { args: clip(target, 80) } : {}),
        },
      ],
    };
  }
  if (
    record.type === "response_item" &&
    ["function_call_output", "custom_tool_call_output"].includes(type)
  )
    return {
      id: `L${byte}`,
      role: "assistant",
      text: clip(
        `[tool result ${String(p.call_id ?? "")}]\n${typeof p.output === "string" ? p.output : JSON.stringify(p.output)}`,
        4000,
      ),
    };
  return {
    id: `L${byte}`,
    role: "assistant",
    text: clip(
      `[${String(record.type)}${type ? ` · ${type}` : ""}]\n${JSON.stringify(p)}`,
      4000,
    ),
  };
}

export async function readCodexHistory(
  path: string,
  threadId: string,
  since: string | undefined,
  maxBytes: number,
  format?: "full",
): Promise<HistoryPage> {
  const mode = format ?? "summary";
  const start = since ? decode(since, threadId, mode) : undefined;
  if (!Number.isFinite(maxBytes) || maxBytes < 4096)
    throw failure("history_budget", "The history byte budget is too small.");
  let before;
  try {
    before = await stat(path);
  } catch {
    throw failure(
      "no_history",
      "The local Codex session record is unavailable.",
    );
  }
  if (!before.isFile())
    throw failure(
      "no_history",
      "The Codex session record is not a readable file.",
    );
  const dev = String(before.dev),
    ino = String(before.ino);
  if (
    start &&
    (start.dev !== dev || start.ino !== ino || start.byte > before.size)
  )
    throw invalid();
  if (start?.position) {
    const inner = fullSessionPosition(start.position);
    if (inner.byte !== start.byte || String(inner.ino) !== ino) throw invalid();
  }
  if (start && start.byte > 0) {
    const handle = await open(path, "r");
    try {
      const previous = Buffer.alloc(1);
      const { bytesRead } = await handle.read(previous, 0, 1, start.byte - 1);
      if (bytesRead !== 1 || previous[0] !== 10) throw invalid();
    } finally {
      await handle.close();
    }
  }
  let first: { text: string; byte: number; next: number } | undefined;
  try {
    for await (const row of sessionLines(path, 0)) {
      if (!row.terminated) break;
      if (row.text.trim()) {
        first = row;
        break;
      }
    }
  } catch {
    throw failure(
      "no_history",
      "The local Codex session record cannot be read.",
    );
  }
  try {
    const meta: unknown = JSON.parse(first?.text ?? "");
    if (
      !object(meta) ||
      meta.type !== "session_meta" ||
      !object(meta.payload) ||
      meta.payload.id !== threadId
    )
      throw new Error();
  } catch {
    throw failure(
      "no_history",
      "The local record does not identify this Codex thread (yet).",
    );
  }
  const headerHash = createHash("sha256")
    .update(first!.text)
    .update("\n")
    .digest("hex");
  const initialHash = (await hashes(path, [start?.byte ?? 0])).get(
    start?.byte ?? 0,
  )!;
  if (start && start.hash !== initialHash) throw invalid();
  const base: Omit<Cursor, "byte" | "hash"> = { mode, threadId, dev, ino };
  const zeroHash = createHash("sha256").digest("hex");
  let page: HistoryPage;
  if (format === "full") {
    const sourceBegin = start?.byte ?? 0;
    let sourceEnd = sourceBegin;
    const sourceHash = createHash("sha256");
    const raw = await readFullSessionHistory(path, start?.position, maxBytes, {
      onLine: (line) => {
        sourceHash.update(line.text).update("\n");
        sourceEnd = line.next;
      },
    });
    const positions = [...raw.entries.map((e) => e.nextCursor!), raw.cursor!];
    const bytes = positions.map((p) => {
      const info = fullSessionPosition(p);
      if (String(info.ino) !== ino) throw invalid();
      return info.byte;
    });
    const anchors = await hashes(path, [...bytes, start?.byte ?? 0]);
    if (start && anchors.get(start.byte) !== start.hash) throw invalid();
    if (
      (await rangeHash(path, sourceBegin, sourceEnd)) !==
      sourceHash.digest("hex")
    )
      throw invalid();
    const wrap = (position: string): string => {
      const byte = fullSessionPosition(position).byte;
      return encode({ ...base, byte, hash: anchors.get(byte)!, position });
    };
    const entries = raw.entries.map((e) => ({
      ...e,
      nextCursor: wrap(e.nextCursor!),
    }));
    // Extra cursor integrity fields must also fit the existing wire-page allowance.
    while (
      entries.length > 1 &&
      Buffer.byteLength(JSON.stringify(entries)) > maxBytes - 256
    )
      entries.pop();
    if (Buffer.byteLength(JSON.stringify(entries)) > maxBytes)
      throw failure(
        "history_budget",
        "The history budget cannot hold a Codex fragment and its cursor.",
      );
    page = {
      format: "full",
      entries,
      cursor: entries.at(-1)?.nextCursor ?? wrap(raw.cursor!),
      done: raw.done && entries.length === raw.entries.length,
    };
  } else {
    const entries: HistoryEntry[] = [];
    const state: SummaryState = { turn: "", unmatched: new Map() };
    const hash = createHash("sha256");
    let used = 1024,
      cursor = since ?? encode({ ...base, byte: 0, hash: zeroHash }),
      done = true;
    for await (const row of sessionLines(path, 0)) {
      if (!row.terminated) break;
      hash.update(row.text + "\n");
      const item = normalize(row.text, row.byte, state);
      if (row.next <= (start?.byte ?? 0)) continue;
      const nextCursor = encode({
        ...base,
        byte: row.next,
        hash: hash.copy().digest("hex"),
      });
      if (item) {
        item.nextCursor = nextCursor;
        // A summary can shorten text; the full reader preserves every original character.
        if (!entries.length)
          while (
            Buffer.byteLength(JSON.stringify(item)) + 512 > maxBytes - used &&
            item.text.length
          )
            item.text = clip(item.text, Math.floor(item.text.length / 2));
        const size = Buffer.byteLength(JSON.stringify(item)) + 256;
        if (used + size > maxBytes) {
          done = false;
          break;
        }
        entries.push(item);
        used += size;
      }
      cursor = nextCursor;
    }
    page = { entries, cursor, done };
    const end = decode(cursor!, threadId, mode);
    if ((await hashes(path, [end.byte])).get(end.byte) !== end.hash)
      throw invalid();
  }
  if ((await rangeHash(path, first!.byte, first!.next)) !== headerHash)
    throw invalid();
  const after = await stat(path).catch(() => {
    throw failure(
      "no_history",
      "The Codex record disappeared during the read.",
    );
  });
  if (
    String(after.dev) !== dev ||
    String(after.ino) !== ino ||
    after.size < before.size ||
    (after.size === before.size && after.mtimeMs !== before.mtimeMs)
  )
    throw invalid();
  return page;
}

// Native rollout evidence, baseline rust-v0.124.0 protocol.rs/models.rs. Never rewrites files.
import { openSync, closeSync, fstatSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import type {
  SessionObservation,
  ExternalActivity,
  CommandDelivery,
} from "./session-observation.ts";
import type { ReportPayload } from "./agent.ts";
import { normalizeReport } from "./pi-adapter.ts";
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
interface Cursor {
  dev: string;
  ino: string;
  offset: number;
  sha256: string;
}
interface NativeObservation extends SessionObservation {
  identity?: { dev: string; ino: string };
  bytes?: Buffer;
}
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const cursor = (c: Cursor) =>
  "codex-v1:" + Buffer.from(JSON.stringify(c)).toString("base64url");
export const pendingCodexCursor = (threadId: string) =>
  "codex-pending:" + Buffer.from(threadId).toString("base64url");
const RECOVERY_PREFIX = "codex-recovery-v1:";
function recoveryAnchors(
  value: string | null | undefined,
): { runBaseline: string; observedHead: string } | null {
  if (!value?.startsWith(RECOVERY_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(value.slice(RECOVERY_PREFIX.length), "base64url").toString(),
    );
    return object(parsed) &&
      typeof parsed.runBaseline === "string" &&
      typeof parsed.observedHead === "string"
      ? { runBaseline: parsed.runBaseline, observedHead: parsed.observedHead }
      : null;
  } catch {
    return null;
  }
}
export function unwrapCodexRunBaseline(
  value: string | null | undefined,
): string | null | undefined {
  return recoveryAnchors(value)?.runBaseline ?? value;
}
export function codexRecoveryCursor(
  runBaseline: string,
  observedHead: string,
): string {
  return (
    RECOVERY_PREFIX +
    Buffer.from(
      JSON.stringify({
        runBaseline: unwrapCodexRunBaseline(runBaseline),
        observedHead:
          recoveryAnchors(observedHead)?.observedHead ?? observedHead,
      }),
    ).toString("base64url")
  );
}
export function observeCodexSession(
  file: string | null | undefined,
  maxBytes = 64 * 1024 * 1024,
): NativeObservation {
  const unavailable: NativeObservation = {
    entries: [],
    lastEntryId: null,
    readable: false,
    complete: false,
    truncated: false,
  };
  if (!file) return unavailable;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) return unavailable;
    const size = Number(before.size);
    if (size > maxBytes)
      return { ...unavailable, readable: true, truncated: true };
    const bytes = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, bytes, read, size - read, read);
      if (!n) break;
      read += n;
    }
    const after = fstatSync(fd, { bigint: true });
    const named = statSync(file, { bigint: true });
    const identity = { dev: String(before.dev), ino: String(before.ino) };
    let complete =
      read === size &&
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      after.ino === named.ino &&
      after.dev === named.dev;
    const entries: NativeObservation["entries"] = [];
    let at = 0;
    const hash = createHash("sha256");
    while (at < read) {
      const nl = bytes.indexOf(10, at);
      if (nl < 0) {
        complete = false;
        break;
      }
      const end = nl + 1;
      hash.update(bytes.subarray(at, end));
      try {
        const e = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(at, nl),
          ),
        );
        if (!object(e) || typeof e.type !== "string" || !object(e.payload))
          throw new Error();
        entries.push({
          ...e,
          type: e.type,
          id: cursor({
            ...identity,
            offset: end,
            sha256: hash.copy().digest("hex"),
          }),
        });
      } catch {
        complete = false;
      }
      at = end;
    }
    return {
      entries,
      lastEntryId: cursor({
        ...identity,
        offset: at,
        sha256: hash.digest("hex"),
      }),
      readable: true,
      complete,
      truncated: false,
      identity,
      bytes: bytes.subarray(0, read),
    };
  } catch {
    return unavailable;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function metadata(obs: NativeObservation): Record<string, unknown> | undefined {
  const m = obs.entries.find((e) => e.type === "session_meta");
  return object(m?.payload) ? m.payload : undefined;
}
function range(
  obs: NativeObservation,
  baseline: string | null | undefined,
  threadId?: string,
): number | null {
  if (!obs.readable || !obs.complete || obs.truncated || !obs.bytes)
    return null;
  const meta = metadata(obs);
  if (
    !meta ||
    typeof meta.id !== "string" ||
    (threadId && meta.id !== threadId)
  )
    return null;
  if (baseline?.startsWith("codex-pending:"))
    return Buffer.from(baseline.slice(14), "base64url").toString() === meta.id
      ? 0
      : null;
  if (!baseline?.startsWith("codex-v1:")) return null;
  try {
    const c = JSON.parse(
      Buffer.from(baseline.slice(9), "base64url").toString(),
    ) as Cursor;
    if (
      c.dev !== obs.identity?.dev ||
      c.ino !== obs.identity?.ino ||
      !Number.isSafeInteger(c.offset) ||
      c.offset < 0 ||
      c.offset > obs.bytes.length ||
      digest(obs.bytes.subarray(0, c.offset)) !== c.sha256
    )
      return null;
    if (c.offset !== 0 && obs.bytes[c.offset - 1] !== 10) return null;
    return obs.entries.findIndex((e) => {
      try {
        return (
          JSON.parse(Buffer.from(e.id!.slice(9), "base64url").toString())
            .offset > c.offset
        );
      } catch {
        return false;
      }
    }) === -1
      ? obs.entries.length
      : obs.entries.findIndex(
          (e) =>
            JSON.parse(Buffer.from(e.id!.slice(9), "base64url").toString())
              .offset > c.offset,
        );
  } catch {
    return null;
  }
}
function evidenceRange(
  obs: NativeObservation,
  baseline: string | null | undefined,
  threadId?: string,
): number | null {
  const begin = range(obs, unwrapCodexRunBaseline(baseline), threadId);
  const anchors = recoveryAnchors(baseline);
  if (!anchors) return begin;
  const head = range(obs, anchors.observedHead, threadId);
  return begin === null || head === null || head < begin ? null : begin;
}
const payload = (e: SessionObservation["entries"][number]) =>
  object(e.payload) ? e.payload : {};
const eventType = (e: SessionObservation["entries"][number]) =>
  e.type === "event_msg" ? payload(e).type : undefined;
const isStart = (e: SessionObservation["entries"][number]) =>
  ["task_started", "turn_started"].includes(String(eventType(e)));
function input(e: SessionObservation["entries"][number]): string | undefined {
  const p = payload(e);
  if (
    e.type === "event_msg" &&
    p.type === "user_message" &&
    typeof p.message === "string"
  )
    return p.message;
  if (
    e.type !== "response_item" ||
    p.type !== "message" ||
    p.role !== "user" ||
    !Array.isArray(p.content)
  )
    return;
  return p.content
    .filter(
      (b) => object(b) && b.type === "input_text" && typeof b.text === "string",
    )
    .map((b) => (b as { text: string }).text)
    .join("");
}
function windowStart(entries: SessionObservation["entries"]): number {
  for (let i = entries.length - 1; i >= 0; i--)
    if (isStart(entries[i]!)) return i;
  return -1;
}
export function inspectCodexCommandDelivery(
  file: string | null | undefined,
  commandId: string,
  afterEntryId?: string | null,
  threadId?: string,
): CommandDelivery {
  const obs = observeCodexSession(file),
    begin = evidenceRange(obs, afterEntryId, threadId);
  if (begin === null) return "ambiguous";
  const suffix = obs.entries.slice(begin),
    start = windowStart(suffix);
  const current = start >= 0 ? suffix.slice(start) : suffix;
  const marker = `[sig.command:${commandId}]`;
  // Exact marker occupies its own line; assistant/tool quotations are never evidence.
  if (current.some((e) => input(e)?.split(/\r?\n/, 1)[0] === marker))
    return "delivered";
  if (start >= 0 || suffix.some((e) => e.type !== "session_meta"))
    return "ambiguous";
  return "not_delivered";
}
export type CodexSessionTail =
  | { kind: "settled"; report: ReportPayload }
  | { kind: "lost" | "not_started" | "ambiguous" };
export function inspectCodexSessionTail(
  file: string | null | undefined,
  opts: {
    baseline?: string | null;
    threadId?: string;
  } = {},
): CodexSessionTail {
  const obs = observeCodexSession(file);
  const begin = evidenceRange(obs, opts.baseline, opts.threadId);
  if (begin === null) return { kind: "ambiguous" };
  const suffix = obs.entries.slice(begin),
    start = windowStart(suffix);
  if (start < 0)
    return {
      kind: suffix.some((e) => e.type !== "session_meta")
        ? "ambiguous"
        : "not_started",
    };
  const current = suffix.slice(start),
    turnId = payload(current[0]!).turn_id;
  if (
    typeof turnId !== "string" ||
    !current.some((e) => input(e) !== undefined)
  )
    return { kind: "lost" };
  let text: string | undefined,
    completedText: string | undefined,
    completed = false,
    failedOrAborted = false;
  for (const e of current.slice(1)) {
    const p = payload(e),
      type = eventType(e);
    if (
      e.type === "turn_context" &&
      p.turn_id !== undefined &&
      p.turn_id !== turnId
    )
      return { kind: "ambiguous" };
    const finalPhase =
      p.phase === undefined || p.phase === null || p.phase === "final_answer";
    const finalResponse =
      e.type === "response_item" &&
      p.type === "message" &&
      p.role === "assistant" &&
      finalPhase &&
      Array.isArray(p.content);
    const finalEvent =
      type === "agent_message" && finalPhase && typeof p.message === "string";
    // Limited native history omits some errors. A stop hook may append more
    // work after a final message; that candidate is no longer a finished task.
    if (
      e.type === "compacted" ||
      (e.type === "response_item" && !finalResponse) ||
      (e.type === "event_msg" &&
        !finalEvent &&
        ![
          "token_count",
          "task_complete",
          "turn_complete",
          "error",
          "turn_aborted",
        ].includes(String(type)))
    ) {
      text = undefined;
    }
    if (
      e.type === "response_item" &&
      p.type === "message" &&
      p.role === "assistant" &&
      (p.phase === undefined ||
        p.phase === null ||
        p.phase === "final_answer") &&
      Array.isArray(p.content)
    )
      text = p.content
        .filter(
          (b) =>
            object(b) && b.type === "output_text" && typeof b.text === "string",
        )
        .map((b) => (b as { text: string }).text)
        .join("");
    if (
      type === "agent_message" &&
      (p.phase === undefined ||
        p.phase === null ||
        p.phase === "final_answer") &&
      typeof p.message === "string"
    )
      text = p.message;
    if (
      ["task_complete", "turn_complete"].includes(String(type)) &&
      p.turn_id === turnId
    ) {
      completed = true;
      completedText =
        typeof p.last_agent_message === "string"
          ? p.last_agent_message
          : undefined;
    }
    if (["turn_aborted", "error"].includes(String(type)))
      failedOrAborted = true;
    if (completed && input(e) !== undefined) failedOrAborted = true;
  }
  if (!completed || failedOrAborted || !text || completedText !== text)
    return { kind: "lost" };
  try {
    const clean = (v: unknown): unknown =>
      object(v)
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([, x]) => x !== null)
              .map(([k, x]) => [k, clean(x)]),
          )
        : v;
    const report = normalizeReport(clean(JSON.parse(text)));
    return report ? { kind: "settled", report } : { kind: "lost" };
  } catch {
    return { kind: "lost" };
  }
}
export function externalCodexActivity(
  obs: NativeObservation,
  baseline: string | null | undefined,
): ExternalActivity | null {
  const observedHead = recoveryAnchors(baseline)?.observedHead ?? baseline;
  if (!obs.readable)
    return {
      entryCount: 0,
      firstTimestamp: null,
      lastTimestamp: null,
      lastEntryId: obs.lastEntryId,
      partial: true,
      summary: "Codex session evidence is unavailable.",
      changedFiles: [],
    };
  const validAnchors = evidenceRange(obs, baseline) !== null;
  if (obs.complete && obs.lastEntryId === observedHead && validAnchors)
    return null;
  const begin = validAnchors ? range(obs, observedHead) : null,
    entries = obs.entries.slice(begin ?? 0);
  return {
    entryCount: entries.length,
    firstTimestamp:
      typeof entries[0]?.timestamp === "string" ? entries[0].timestamp : null,
    lastTimestamp:
      typeof entries.at(-1)?.timestamp === "string"
        ? (entries.at(-1)!.timestamp as string)
        : null,
    lastEntryId: obs.lastEntryId,
    partial: begin === null,
    summary:
      "Codex session records changed; inspect local activity before resuming.",
    changedFiles: [],
  };
}

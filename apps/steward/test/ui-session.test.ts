// The session viewer's pure half (ui/session-model.js): reassembling a recorded entry from its
// fragments, reading pi's and Claude Code's records into display blocks without losing any, and
// telling the agent's current branch from the ones it left behind. No DOM here — session.js draws
// what this describes, and is checked as shipped in ui-modules.test.ts.
import { describe, expect, it } from "vitest";
import { branchOf, callSummary, clip, createAssembler, createRecordDescriber, describeRecord, imageSrc, inputRows, placeOf, pretty } from "../ui/session-model.js";

const fragments = (id: string, text: string, size: number) => {
  const out: Array<{ id: string; fragment: { data: string; offset: number; total: number } }> = [];
  for (let offset = 0; offset < text.length; offset += size) out.push({ id, fragment: { data: text.slice(offset, offset + size), offset, total: text.length } });
  return out;
};

describe("reassembling a recorded entry", () => {
  it("joins fragments, across as many pages as it took, into the record that was written", () => {
    const record = { id: "a1", text: "日本語 🙂 ".repeat(50) };
    const assembler = createAssembler();
    const pieces = fragments("L0", JSON.stringify(record), 37);
    const results = pieces.map((piece) => assembler.push(piece));
    expect(results.slice(0, -1).every((result) => "pending" in result)).toBe(true);
    expect(assembler.partial).toBe(false);
    expect(results[results.length - 1]).toEqual({ record });
  });

  it("holds a half-received entry while the next page is fetched", () => {
    const assembler = createAssembler();
    const [first, second] = fragments("L0", '{"a":1}', 4);
    expect(assembler.push(first!)).toEqual({ pending: true });
    expect(assembler.partial).toBe(true);
    expect(assembler.push(second!)).toEqual({ record: { a: 1 } });
  });

  it("refuses a stream that skips, repeats, overruns or is not fragments at all", () => {
    const [first, second, third] = fragments("L0", '{"abcdef":1}', 4);
    const skipped = createAssembler();
    skipped.push(first!);
    expect(skipped.push(third!)).toEqual({ error: "gap" });
    expect(skipped.partial).toBe(false);
    const repeated = createAssembler();
    repeated.push(first!);
    repeated.push(second!);
    expect(repeated.push(second!)).toEqual({ error: "gap" });
    const mixed = createAssembler();
    mixed.push(first!);
    expect(mixed.push({ ...second!, id: "L99" })).toEqual({ error: "gap" });
    const overrun = createAssembler();
    expect(overrun.push({ id: "L0", fragment: { data: '{"a":1}extra', offset: 0, total: 7 } })).toEqual({ error: "overflow" });
    const nonsense = createAssembler();
    for (const entry of [{}, { id: "L0" }, { id: "L0", fragment: { data: 5, offset: 0, total: 1 } }, { id: "L0", fragment: { data: "x", offset: 0.5, total: 1 } }, null, undefined]) {
      expect(nonsense.push(entry as never), JSON.stringify(entry)).toEqual({ error: "malformed" });
    }
  });

  it("reports an entry that is not JSON as unreadable, and carries on with the next", () => {
    const assembler = createAssembler();
    expect(assembler.push({ id: "L0", fragment: { data: "this is not json", offset: 0, total: 16 } })).toEqual({ error: "parse", json: "this is not json" });
    expect(assembler.push({ id: "L20", fragment: { data: '{"ok":true}', offset: 0, total: 11 } })).toEqual({ record: { ok: true } });
  });

  it("starts over when an entry restarts, and can be reset", () => {
    const assembler = createAssembler();
    const [first] = fragments("L0", '{"a":1}', 4);
    assembler.push(first!);
    expect(assembler.push({ id: "L9", fragment: { data: '{"b":2}', offset: 0, total: 7 } })).toEqual({ record: { b: 2 } });
    assembler.push(first!);
    assembler.reset();
    expect(assembler.partial).toBe(false);
  });
});

describe("reading pi's records", () => {
  const message = (role: string, rest: Record<string, unknown>, id = "m1", parentId: string | null = null) => ({ type: "message", id, parentId, timestamp: "2026-10-18T10:00:00.000Z", message: { role, ...rest } });

  it("reads user and assistant messages, thinking, and tool calls with their whole arguments", () => {
    const user = describeRecord(message("user", { content: "fix the login bug" }));
    expect(user).toMatchObject({ id: "m1", parentId: null, agent: "pi", sidechain: false, at: Date.parse("2026-10-18T10:00:00.000Z") });
    expect(user.blocks).toEqual([{ t: "text", role: "user", text: "fix the login bug" }]);

    const assistant = describeRecord(message("assistant", {
      model: "claude-sonnet-4-5",
      content: [
        { type: "thinking", thinking: "look at the session code first" },
        { type: "text", text: "On it." },
        { type: "toolCall", id: "c1", name: "write", arguments: { path: "a.ts", content: "line 1\nline 2" } },
      ],
    }, "m2", "m1"));
    expect(assistant).toMatchObject({ id: "m2", parentId: "m1", model: "claude-sonnet-4-5" });
    expect(assistant.blocks).toEqual([
      { t: "thinking", text: "look at the session code first", redacted: false },
      { t: "text", role: "assistant", text: "On it." },
      { t: "tool_call", callId: "c1", name: "write", input: { path: "a.ts", content: "line 1\nline 2" } },
    ]);
  });

  it("reads tool results, with images and errors, and bash executions", () => {
    const result = describeRecord(message("toolResult", { toolCallId: "c1", toolName: "read", isError: true, content: [{ type: "text", text: "no such file" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }, "m3", "m2"));
    expect(result.blocks).toEqual([{ t: "tool_result", callId: "c1", name: "read", text: "no such file", images: [{ mime: "image/png", data: "AAAA" }], error: true }]);
    const bash = describeRecord(message("bashExecution", { command: "ls", output: "a\nb", exitCode: 0, cancelled: false, truncated: true }));
    expect(bash.blocks).toEqual([{ t: "bash", command: "ls", output: "a\nb", exitCode: 0, cancelled: false, truncated: true }]);
  });

  it("shows an error the model hit, and a system prompt change by what it changed", () => {
    const failed = describeRecord(message("assistant", { content: [], stopReason: "error", errorMessage: "rate limited" }));
    expect(failed.blocks).toEqual([{ t: "meta", kind: "error", title: "error", detail: "rate limited" }]);
    const system = describeRecord(message("system", { content: "", sections: { preamble: "You are…", cwd: "/work" }, toolsAdded: [{ name: "read" }, { name: "edit" }], toolsRemoved: [{ name: "write" }] }));
    expect(system.blocks[0]).toMatchObject({ t: "meta", kind: "system", title: "preamble, cwd · +2 tools · −1 tools" });
    expect((system.blocks[0] as { detail: string }).detail).toContain("## cwd\n/work");
  });

  it("reads the bookkeeping entries: header, model, compaction, branch summary, extensions", () => {
    expect(describeRecord({ type: "session", version: 3, id: "session-uuid", cwd: "/work" })).toMatchObject({ id: null, blocks: [{ t: "meta", kind: "session", title: "/work" }] }); // the header is not a tree node
    expect(describeRecord({ type: "model_change", id: "x", parentId: "m1", provider: "openai", modelId: "gpt-4o" }).blocks).toEqual([{ t: "meta", kind: "model", title: "openai/gpt-4o", detail: "" }]);
    expect(describeRecord({ type: "compaction", id: "x", parentId: "m1", summary: "earlier work", tokensBefore: 50000 }).blocks).toEqual([{ t: "meta", kind: "compaction", title: "50000", detail: "earlier work" }]);
    expect(describeRecord({ type: "branch_summary", id: "x", parentId: "m1", fromId: "m9", summary: "tried A" }).blocks).toEqual([{ t: "meta", kind: "branch_summary", title: "m9", detail: "tried A" }]);
    expect(describeRecord({ type: "custom", id: "x", parentId: "m1", customType: "sig", data: { commandId: "c1" } }).blocks).toEqual([{ t: "meta", kind: "custom", title: "sig", detail: pretty({ commandId: "c1" }) }]);
  });

  it("keeps anything it does not know as a raw block instead of dropping it", () => {
    const strange = describeRecord({ type: "hologram", id: "z", parentId: null, payload: [1, 2] });
    expect(strange.blocks).toEqual([{ t: "raw", title: "hologram", json: pretty({ type: "hologram", id: "z", parentId: null, payload: [1, 2] }) }]);
    expect(describeRecord(message("telepathy", { content: "x" })).blocks[0]).toMatchObject({ t: "raw", title: "message · telepathy" });
    expect(describeRecord(message("assistant", { content: [{ type: "hologram", x: 1 }] })).blocks[0]).toMatchObject({ t: "raw", title: "hologram" });
    expect(describeRecord("a string").blocks[0]).toMatchObject({ t: "raw", json: "a string" });
    expect(describeRecord(null).blocks[0]).toMatchObject({ t: "raw" });
    expect(describeRecord([1, 2]).blocks[0]).toMatchObject({ t: "raw" });
  });
});

describe("reading Claude Code's records", () => {
  it("reads messages, tool use, and the tool results that come back as user records", () => {
    const user = describeRecord({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-18T10:00:00.000Z", message: { role: "user", content: "fix it" } });
    expect(user).toMatchObject({ id: "u1", parentId: null, agent: "claude" });
    expect(user.blocks).toEqual([{ t: "text", role: "user", text: "fix it" }]);

    const assistant = describeRecord({ type: "assistant", uuid: "u2", parentUuid: "u1", message: { role: "assistant", model: "claude-sonnet-4-5", content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la" } },
    ] } });
    expect(assistant).toMatchObject({ id: "u2", parentId: "u1", model: "claude-sonnet-4-5" });
    expect(assistant.blocks.map((block) => block.t)).toEqual(["thinking", "text", "tool_call"]);

    const result = describeRecord({ type: "user", uuid: "u3", parentUuid: "u2", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "total 0" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }], is_error: false },
    ] } });
    expect(result.blocks).toEqual([{ t: "tool_result", callId: "t1", name: "", text: "total 0", images: [{ mime: "image/png", data: "QUJD" }], error: false }]);
    expect(describeRecord({ type: "user", uuid: "u4", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "plain", is_error: true }] } }).blocks[0]).toMatchObject({ text: "plain", error: true });
  });

  it("reads system notes and summaries, flags sub-agent work, and keeps the rest raw", () => {
    expect(describeRecord({ type: "system", uuid: "s1", subtype: "compact_boundary", level: "info", content: "Conversation compacted" }).blocks).toEqual([{ t: "meta", kind: "info", title: "compact_boundary · info", detail: "Conversation compacted" }]);
    expect(describeRecord({ type: "summary", summary: "Fixing login", leafUuid: "u9" }).blocks).toEqual([{ t: "meta", kind: "summary", title: "", detail: "Fixing login" }]);
    expect(describeRecord({ type: "assistant", uuid: "x", isSidechain: true, message: { role: "assistant", content: "sub" } }).sidechain).toBe(true);
    expect(describeRecord({ type: "file-history-snapshot", messageId: "m", snapshot: {} }).blocks[0]).toMatchObject({ t: "raw", title: "file-history-snapshot" });
    expect(describeRecord({ type: "user", uuid: "e", message: { role: "user", content: [] } }).blocks[0]).toMatchObject({ t: "raw", title: "user" }); // never an empty entry
  });
});

describe("the conversation tree", () => {
  const n = (id: string | null, parentId: string | null = null, sidechain = false, agent = "pi") => ({ id, parentId, sidechain, agent });

  it("puts a straight conversation entirely on the branch, and says nothing about branches", () => {
    const nodes = [n(null), n("a"), n("b", "a"), n("c", "b")];
    const branch = branchOf(nodes);
    expect(branch.forked).toBe(false);
    expect(nodes.map((node) => placeOf(node, branch))).toEqual(["main", "main", "main", "main"]);
  });

  it("marks what the agent left behind once it really forked: the leaf is the last entry, the branch its ancestry", () => {
    // a ─ b ─ c            (abandoned)
    //      └─ d ─ e        (current)
    const nodes = [n("a"), n("b", "a"), n("c", "b"), n("d", "b"), n("e", "d")];
    const branch = branchOf(nodes);
    expect(branch.forked).toBe(true);
    expect([...branch.onBranch].sort()).toEqual(["a", "b", "d", "e"]);
    expect(nodes.map((node) => placeOf(node, branch))).toEqual(["main", "main", "other", "main", "main"]);
  });

  it("does not mistake a stray root for a fork", () => {
    const nodes = [n("a"), n("b", "a"), n("loose"), n("c", "b")];
    expect(nodes.map((node) => placeOf(node, branchOf(nodes)))).toEqual(["main", "main", "main", "main"]);
  });

  it("leaves Claude Code alone: parallel tool results hang off sibling entries and are not a fork", () => {
    // assistant A2 and A3 call tools in parallel; each result's parent is the entry that made the call.
    const nodes = [n("A1", null, false, "claude"), n("A2", "A1", false, "claude"), n("A3", "A2", false, "claude"), n("U1", "A2", false, "claude"), n("U2", "A3", false, "claude"), n("A4", "U2", false, "claude")];
    const branch = branchOf(nodes);
    expect(branch.forked).toBe(false);
    expect(nodes.map((node) => placeOf(node, branch))).toEqual(["main", "main", "main", "main", "main", "main"]);
  });

  it("treats sub-agent chains as their own thing, never as an abandoned branch or as the leaf", () => {
    const nodes = [n("a"), n("b", "a"), n("s1", "b", true), n("s2", "s1", true), n("c", "b")];
    const branch = branchOf(nodes);
    expect(branch.forked).toBe(false);
    expect(nodes.map((node) => placeOf(node, branch))).toEqual(["main", "main", "sidechain", "sidechain", "main"]);
  });

  it("survives a missing parent, a cycle and an empty file", () => {
    expect(branchOf([n("b", "gone"), n("c", "b"), n("d", "b")]).forked).toBe(true);
    expect([...branchOf([n("b", "gone"), n("c", "b"), n("d", "b")]).onBranch].sort()).toEqual(["b", "d"]);
    const cycle = [n("a", "b"), n("b", "a"), n("c", "a")];
    expect(() => branchOf(cycle)).not.toThrow();
    expect(branchOf([]).forked).toBe(false);
  });
});

describe("showing values", () => {
  it("summarizes a tool call by the argument that says what it is about", () => {
    expect(callSummary({ command: "ls -la\necho hi" })).toBe("ls -la");
    expect(callSummary({ file_path: "src/a.ts", content: "x" })).toBe("src/a.ts");
    expect(callSummary({ pattern: "TODO" })).toBe("TODO");
    expect(callSummary({ command: "x".repeat(300) })).toHaveLength(141);
    expect(callSummary({ unrelated: 1 })).toBe("");
    expect(callSummary("just a string")).toBe("just a string");
    expect(callSummary(undefined)).toBe("");
  });

  it("lays arguments out as rows, strings as written", () => {
    expect(inputRows({ path: "a.ts", content: "line 1\nline 2", options: { force: true } })).toEqual([
      ["path", "a.ts"], ["content", "line 1\nline 2"], ["options", pretty({ force: true })],
    ]);
    expect(inputRows("plain")).toEqual([["", "plain"]]);
    expect(inputRows(undefined)).toEqual([]);
    expect(inputRows(null)).toEqual([]);
  });

  it("clips long text without cutting a character in two", () => {
    expect(clip("short", 10)).toEqual({ shown: "short", hidden: 0 });
    expect(clip("abcdefghij", 4)).toEqual({ shown: "abcd", hidden: 6 });
    const emoji = "ab🙂cd"; // the emoji is two UTF-16 units at index 2–3
    expect(clip(emoji, 3)).toEqual({ shown: "ab", hidden: 4 });
    expect(clip(emoji, 4)).toEqual({ shown: "ab🙂", hidden: 2 });
  });

  it("makes a picture from base64 only for common raster types", () => {
    expect(imageSrc({ mime: "image/png", data: "QUJD" })).toBe("data:image/png;base64,QUJD");
    expect(imageSrc({ mime: "image/jpeg", data: "QUJDRA==" })).toBe("data:image/jpeg;base64,QUJDRA==");
    for (const bad of [
      { mime: "image/svg+xml", data: "QUJD" },
      { mime: "text/html", data: "QUJD" },
      { mime: "image/png", data: 'QUJD" onerror="x' },
      { mime: "image/png", data: "" },
      { mime: "image/png", data: "QUJD\n" },
      { mime: "", data: "QUJD" },
      null,
    ]) expect(imageSrc(bad as never), JSON.stringify(bad)).toBeNull();
  });
});

// Native shapes from Codex rust-v0.124.0 protocol.rs/models.rs.
describe('reading Codex native records', () => {
  const native = (type: string, payload: unknown) => ({ timestamp: '2026-11-30T00:00:00Z', type, payload });
  const message = (role: string, text: string) =>
    native('response_item', {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    });
  it('recognizes native header, context, messages and unknown fields without pi branches', () => {
    const header = describeRecord(
      native('session_meta', { id: 'thread-native', cwd: '/repo', cli_version: '0.124.0' }),
    );
    expect(header.agent).toBe('codex');
    expect(header.id).toBe(null);
    expect(header.blocks[0]).toMatchObject({ t: 'meta', kind: 'session', title: '/repo' });
    expect(describeRecord(message('user', '你好🙂')).blocks[0]).toEqual({ t: 'text', role: 'user', text: '你好🙂' });
    expect(
      describeRecord(native('turn_context', { turn_id: 'turn-1', model: 'chosen-model', cwd: '/repo' })),
    ).toMatchObject({ agent: 'codex', model: 'chosen-model' });
    expect(header.blocks.some((b: any) => b.t === 'raw' && b.json.includes('thread-native'))).toBe(true);
    const reader = createRecordDescriber();
    reader.describe(native('session_meta', { id: 'thread' }));
    const unknown = reader.describe({
      type: 'message',
      parentId: 'pi-parent',
      id: 'pi-looking',
      payload: { future: '<script>' },
    });
    expect(unknown.agent).toBe('codex');
    expect(unknown.parentId).toBe(null);
    expect(branchOf([unknown]).forked).toBe(false);
    expect(unknown.blocks[0]).toMatchObject({ t: 'raw' });
  });
  it('shows reasoning, arguments, results, compaction, usage and errors with full raw inspection', () => {
    const reasoning = describeRecord(
      native('response_item', {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'checking' }],
        encrypted_content: 'encrypted',
      }),
    );
    expect(reasoning.blocks[0]).toMatchObject({ t: 'thinking', text: 'checking' });
    const call = describeRecord(
      native('response_item', {
        type: 'function_call',
        call_id: 'call-1',
        name: 'exec_command',
        arguments: '{"command":"git status"}',
      }),
    );
    expect(call.blocks[0]).toMatchObject({
      t: 'tool_call',
      callId: 'call-1',
      name: 'exec_command',
      input: { command: 'git status' },
    });
    const result = describeRecord(
      native('response_item', {
        type: 'function_call_output',
        call_id: 'call-1',
        output: [{ type: 'output_text', text: 'clean' }],
      }),
    );
    expect(result.blocks[0]).toMatchObject({ t: 'tool_result', callId: 'call-1', text: 'clean' });
    expect(describeRecord(native('compacted', { message: 'retained summary' })).blocks[0]).toMatchObject({
      t: 'meta',
      kind: 'compaction',
      detail: 'retained summary',
    });
    expect(
      describeRecord(native('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 42 } } }))
        .blocks[0],
    ).toMatchObject({ t: 'meta', kind: 'usage' });
    expect(describeRecord(native('event_msg', { type: 'error', message: '401 unavailable' })).blocks[0]).toMatchObject({
      t: 'meta',
      kind: 'error',
      detail: '401 unavailable',
    });
  });
  it('pairs dual-format messages once per turn while retaining every original raw record', () => {
    const reader = createRecordDescriber();
    const blocks: any[] = [];
    for (const id of ['turn-a', 'turn-b']) {
      blocks.push(...reader.describe(native('event_msg', { type: 'task_started', turn_id: id })).blocks);
      blocks.push(...reader.describe(native('event_msg', { type: 'user_message', message: 'same request' })).blocks);
      blocks.push(...reader.describe(message('user', 'same request')).blocks);
      blocks.push(...reader.describe(message('assistant', 'same reply')).blocks);
      blocks.push(...reader.describe(native('event_msg', { type: 'agent_message', message: 'same reply' })).blocks);
    }
    expect(blocks.filter((b) => b.t === 'text' && b.role === 'user')).toHaveLength(2);
    expect(blocks.filter((b) => b.t === 'text' && b.role === 'assistant')).toHaveLength(2);
    expect(blocks.filter((b) => b.t === 'raw')).toHaveLength(10);
  });
  it('does not collapse legitimately repeated messages within a turn and resets on reload', () => {
    const reader = createRecordDescriber();
    const a = reader.describe(message('user', 'repeat'));
    const b = reader.describe(message('user', 'repeat'));
    const c = reader.describe(native('event_msg', { type: 'user_message', message: 'repeat' }));
    const d = reader.describe(native('event_msg', { type: 'user_message', message: 'repeat' }));
    expect([a, b, c, d].flatMap((x) => x.blocks).filter((x: any) => x.t === 'text')).toHaveLength(2);
    reader.reset();
    expect(reader.describe(message('user', 'repeat')).blocks.some((b: any) => b.t === 'text')).toBe(true);
  });
  it('links call/result IDs across incremental fragments and deduplicates event representations', () => {
    const reader = createRecordDescriber(),
      assembler = createAssembler();
    const records = [
      native('response_item', {
        type: 'function_call',
        call_id: 'c1',
        name: 'shell',
        arguments: '{"command":"echo <x>"}',
      }),
      native('event_msg', { type: 'exec_command_begin', call_id: 'c1', command: ['echo', '<x>'], cwd: '/repo' }),
      native('event_msg', { type: 'exec_command_end', call_id: 'c1', stdout: '🙂', stderr: '', exit_code: 0 }),
      native('response_item', { type: 'function_call_output', call_id: 'c1', output: '🙂' }),
    ];
    const results: any[] = [];
    records.forEach((r, i) => {
      for (const f of fragments(String(i), JSON.stringify(r), 11)) {
        const v = assembler.push(f);
        if ('record' in v) results.push(reader.describe(v.record));
      }
    });
    const blocks = results.flatMap((r) => r.blocks);
    expect(blocks.filter((b) => b.t === 'tool_call')).toHaveLength(1);
    expect(blocks.filter((b) => b.t === 'tool_result')).toHaveLength(1);
    expect(blocks.filter((b) => b.t === 'tool_call' || b.t === 'tool_result').every((b) => b.callId === 'c1')).toBe(
      true,
    );
    expect(blocks.filter((b) => b.t === 'raw')).toHaveLength(4);
  });
});

describe('Codex history edge cases', () => {
  const native = (type: string, payload: unknown) => ({ type, payload });
  it('keeps custom tools, MCP results, malformed arguments and future data inspectable', () => {
    expect(
      describeRecord(
        native('response_item', {
          type: 'custom_tool_call',
          call_id: 'patch',
          name: 'apply_patch',
          input: '*** Begin Patch\n<x>',
        }),
      ).blocks[0],
    ).toMatchObject({ t: 'tool_call', callId: 'patch', input: '*** Begin Patch\n<x>' });
    expect(
      describeRecord(
        native('response_item', {
          type: 'function_call',
          call_id: 'malformed',
          name: 'future-tool',
          arguments: '{not-json',
        }),
      ).blocks[0],
    ).toMatchObject({ t: 'tool_call', input: '{not-json' });
    const result = describeRecord(
      native('event_msg', {
        type: 'mcp_tool_call_end',
        call_id: 'mcp',
        invocation: { server: 'local', tool: 'read' },
        result: { Err: '<script>alert(1)</script>' },
      }),
    );
    expect(result.blocks[0]).toMatchObject({
      t: 'tool_result',
      callId: 'mcp',
      error: true,
      text: '<script>alert(1)</script>',
    });
    const future = describeRecord(native('response_item', { type: 'future_tool', future: 'verbatim🙂' }));
    expect(future.agent).toBe('codex');
    expect(future.blocks).toHaveLength(1);
    expect(future.blocks[0]).toMatchObject({ t: 'raw' });
    expect((future.blocks[0] as any).json).toContain('verbatim🙂');
  });
  it('does not deduplicate commentary with a final answer having the same text', () => {
    const reader = createRecordDescriber();
    const one = reader.describe(native('event_msg', { type: 'agent_message', phase: 'commentary', message: 'same' }));
    const two = reader.describe(
      native('response_item', {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'same' }],
      }),
    );
    expect([one, two].flatMap((x) => x.blocks).filter((b: any) => b.t === 'text')).toHaveLength(2);
  });
  it('starts a fresh pairing scope on repeated task markers and never links pi branches', () => {
    const reader = createRecordDescriber();
    const nodes = [];
    for (let i = 0; i < 2; i++) {
      reader.describe(native('event_msg', { type: 'task_started', turn_id: 'same-id' }));
      nodes.push(reader.describe(native('event_msg', { type: 'user_message', message: 'same input' })));
    }
    expect(nodes.flatMap((n) => n.blocks).filter((b: any) => b.t === 'text')).toHaveLength(2);
    expect(branchOf(nodes)).toMatchObject({ forked: false });
  });
  it('leaves pi and Claude inference unchanged after a full reader reset', () => {
    const reader = createRecordDescriber();
    reader.describe(native('session_meta', { id: 'native' }));
    reader.reset();
    expect(reader.describe({ type: 'message', id: 'pi-id', message: { role: 'user', content: 'pi' } }).agent).toBe(
      'pi',
    );
    expect(reader.describe({ type: 'user', uuid: 'claude-id', message: { content: 'claude' } }).agent).toBe('claude');
  });
});
it('pairs equivalent Codex reasoning records without hiding the alternate raw entry', () => {
  const reader = createRecordDescriber();
  const records = [
    {
      type: 'response_item',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'reasoning once' }] },
    },
    { type: 'event_msg', payload: { type: 'agent_reasoning', text: 'reasoning once' } },
  ];
  const blocks = records.flatMap((r) => reader.describe(r).blocks);
  expect(blocks.filter((b: any) => b.t === 'thinking')).toHaveLength(1);
  expect(blocks.filter((b: any) => b.t === 'raw')).toHaveLength(2);
});

it.each(['shell', 'mcp'])(
  'merges late authoritative %s failures into the single primary result across reads',
  (kind) => {
    const reader = createRecordDescriber();
    const primary = reader.describe({
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'same-call', output: 'initial output' },
    });
    const primaryResult = primary.blocks.find((b: any) => b.t === 'tool_result') as any;
    expect(primaryResult.error).toBe(false);
    const duplicate = reader.describe({
      type: 'event_msg',
      payload:
        kind === 'shell'
          ? { type: 'exec_command_end', call_id: 'same-call', stdout: 'failed output', exit_code: 1 }
          : {
              type: 'mcp_tool_call_end',
              call_id: 'same-call',
              invocation: { tool: 'read' },
              result: { Err: 'denied' },
            },
    });
    expect(primaryResult.error).toBe(true);
    expect([primary, duplicate].flatMap((x) => x.blocks).filter((b: any) => b.t === 'tool_result')).toHaveLength(1);
    expect((duplicate as any).resultUpdates).toEqual([primaryResult]);
  },
);
it('does not downgrade an event failure when its response representation arrives later', () => {
  const reader = createRecordDescriber();
  const primary = reader.describe({
    type: 'event_msg',
    payload: { type: 'exec_command_end', call_id: 'c', stdout: 'failed', exit_code: 1 },
  });
  const duplicate = reader.describe({
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: 'c', output: 'same operation' },
  });
  expect((primary.blocks.find((b: any) => b.t === 'tool_result') as any).error).toBe(true);
  expect((duplicate as any).resultUpdates[0].error).toBe(true);
});

it('pairs a multi-paragraph native message with its event representation without trimming text', () => {
  const reader = createRecordDescriber();
  const response = reader.describe({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'one  ' },
        { type: 'input_text', text: 'two' },
      ],
    },
  });
  const event = reader.describe({ type: 'event_msg', payload: { type: 'user_message', message: 'one  \ntwo' } });
  const blocks = [response, event].flatMap((r) => r.blocks);
  expect(blocks.filter((b: any) => b.t === 'text')).toEqual([{ t: 'text', role: 'user', text: 'one  \ntwo' }]);
  expect(blocks.filter((b: any) => b.t === 'raw')).toHaveLength(2);
});

it('retains all assembled malformed JSON source text for raw inspection across fragments', () => {
  const original = '{ "broken": ["你好🙂", }\n';
  const assembler = createAssembler();
  let result: any;
  for (const fragment of fragments('broken-native', original, 5)) result = assembler.push(fragment);
  expect(result).toEqual({ error: 'parse', json: original });
  expect(assembler.partial).toBe(false);
});

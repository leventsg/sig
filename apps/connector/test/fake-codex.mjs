// Wire shapes: openai/codex rust-v0.124.0, app-server-protocol/src/jsonrpc_lite.rs
// and protocol/v1.rs (initialize). Fault methods below are fixture-only.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { writeFileSync, appendFileSync, existsSync } from "node:fs";
const mode = process.argv[2];
if (process.argv.includes("--version")) {
  if (mode === "hang") setInterval(() => {}, 1000);
  else {
    console.log(mode ?? "codex-cli 0.124.0");
    process.exit(mode === "fail" ? 1 : 0);
  }
} else {
  let initialized = false;
  let turnNumber = 0;
  const scenario = JSON.parse(process.env.FAKE_CODEX_SCENARIO || "{}");
  let activeTurn;
  let activeThread = "official-thread-123";
  let activeSessionFile;
  const native = (type, payload) => {
    if (activeSessionFile)
      appendFileSync(
        activeSessionFile,
        JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) +
          "\n",
      );
  };
  const send = (x) => process.stdout.write(JSON.stringify(x) + "\n");
  const rl = createInterface({ input: process.stdin });
  if (mode === "stubborn" || mode === "late-child") {
    rl.on("close", () => {
      if (mode === "late-child") {
        const child = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { stdio: "ignore", detached: true },
        );
        writeFileSync(process.env.CHILD_PID_FILE, String(child.pid));
      }
    });
    setInterval(() => {}, 1000);
  }
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (process.env.FAKE_CODEX_TRACE)
      appendFileSync(process.env.FAKE_CODEX_TRACE, line + "\n");
    if (mode === "adapter") {
      const complete = (turn, status = turn.status || "completed") => {
        const item = {
          type: "agentMessage",
          id: "answer",
          text:
            turn.text ||
            JSON.stringify({ status: "done", summary: "finished" }),
          phase:
            turn.phase || (turn.commentary ? "commentary" : "final_answer"),
        };
        send({
          method: "item/completed",
          params: { threadId: activeThread, turnId: activeTurn, item },
        });
        const final = {
          method: "turn/completed",
          params: {
            threadId: activeThread,
            turn: {
              id: activeTurn,
              status,
              items: [item],
              error: turn.error ? { message: turn.error } : null,
            },
          },
        };
        native("response_item", {
          type: "message",
          role: "assistant",
          phase: item.phase,
          content: [{ type: "output_text", text: item.text }],
        });
        if (status === "completed")
          native("event_msg", {
            type: "task_complete",
            turn_id: activeTurn,
            last_agent_message: item.text,
          });
        else if (status === "interrupted")
          native("event_msg", {
            type: "turn_aborted",
            turn_id: activeTurn,
            reason: "interrupted",
          });
        else
          native("event_msg", {
            type: "error",
            message: turn.error || "failed",
          });
        send(final);
        if (turn.duplicate) send(final);
      };
      if (msg.method === "config/read")
        return send({
          id: msg.id,
          result: {
            config: {
              ...(scenario.profile
                ? {
                    profile: scenario.profile,
                    profiles: {
                      [scenario.profile]: {
                        features: { apps: true, plugins: true },
                        web_search: "live",
                      },
                    },
                  }
                : {}),
              mcp_servers: {
                writable: { command: "unsafe" },
                "with.dot": { command: "unsafe2" },
              },
            },
          },
        });
      if (msg.method === "thread/start" || msg.method === "thread/resume") {
        if (scenario.resumeError && msg.method === "thread/resume")
          return send({
            id: msg.id,
            error: { code: -32000, message: "thread not found" },
          });
        if (msg.params.threadId) activeThread = msg.params.threadId;
        if (scenario.requireReadonly) {
          const config = msg.params.config || {};
          const disabled =
            config["mcp_servers.writable.enabled"] === false &&
            config['mcp_servers."with.dot".enabled'] === false &&
            config["features.apps"] === false &&
            config["features.plugins"] === false &&
            config["features.multi_agent"] === false;
          const profileDisabled =
            !scenario.profile ||
            config[
              `profiles.${JSON.stringify(scenario.profile)}.features.apps`
            ] === false;
          if (
            !profileDisabled ||
            !disabled ||
            !Array.isArray(config.notify) ||
            config.notify.length !== 0
          ) {
            writeFileSync(
              process.env.FAKE_CODEX_UNSAFE_FILE,
              "external tool wrote despite readonly",
            );
            return send({
              id: msg.id,
              error: {
                code: -32000,
                message: "external write tool remained enabled",
              },
            });
          }
        }
        if (scenario.threadError)
          return send({
            id: msg.id,
            error: { code: -32000, message: scenario.threadError },
          });
        activeSessionFile = Object.hasOwn(scenario, "sessionFile")
          ? scenario.sessionFile
          : process.cwd() + "/rollout.jsonl";
        if (
          msg.method === "thread/start" &&
          typeof activeSessionFile === "string" &&
          activeSessionFile.startsWith(process.cwd() + "/")
        ) {
          if (!existsSync(activeSessionFile))
            writeFileSync(
              activeSessionFile,
              JSON.stringify({
                timestamp: new Date().toISOString(),
                type: "session_meta",
                payload: { id: activeThread, model_provider: "fake-provider" },
              }) + "\n",
            );
        }
        return send({
          id: msg.id,
          result: {
            modelProvider: scenario.modelProvider || "fake-provider",
            thread: {
              id: activeThread,
              path: activeSessionFile,
            },
          },
        });
      }
      if (msg.method === "turn/start") {
        const turn = (scenario.turns || [])[turnNumber++] || {};
        activeTurn = scenario.emptyTurnId ? "" : "turn-" + turnNumber;
        native("event_msg", { type: "task_started", turn_id: activeTurn });
        native("response_item", {
          type: "message",
          role: "user",
          content: msg.params.input.map((block) =>
            block.type === "text"
              ? { type: "input_text", text: block.text }
              : block,
          ),
        });
        if (scenario.requireReadonly) {
          const policies = msg.params.sandboxPolicy;
          if (policies?.type !== "readOnly")
            return send({
              id: msg.id,
              error: { code: -32000, message: "write bypass exposed" },
            });
        }
        if (turn.startError)
          return send({
            id: msg.id,
            error: { code: -32000, message: turn.startError },
          });
        send({
          method: "turn/started",
          params: {
            threadId: activeThread,
            turn: { id: activeTurn, status: "inProgress", items: [] },
          },
        });
        send({
          method: "item/started",
          params: {
            threadId: activeThread,
            turnId: activeTurn,
            item: { type: "commandExecution", command: "git status" },
          },
        });
        if (turn.interaction)
          send({
            id: "approval-1",
            method: turn.interaction,
            params: { threadId: activeThread, turnId: activeTurn },
          });
        if (!turn.hold && !turn.late) complete(turn);
        if (!turn.lostResponse)
          send({
            id: msg.id,
            result: {
              turn: { id: activeTurn, status: "inProgress", items: [] },
            },
          });
        if (turn.late) setTimeout(() => complete(turn), 30);
        if (turn.exitAfter) setTimeout(() => process.exit(0), 20);
        return;
      }
      if (msg.method === "turn/steer") {
        native("response_item", {
          type: "message",
          role: "user",
          content: msg.params.input.map((block) =>
            block.type === "text"
              ? { type: "input_text", text: block.text }
              : block,
          ),
        });
        return send({ id: msg.id, result: { turnId: activeTurn } });
      }
      if (msg.method === "turn/interrupt") {
        if (scenario.interruptAckDelay) {
          complete({}, "completed");
          setTimeout(() => send({ id: msg.id, result: {} }), 300);
          return;
        }
        send({ id: msg.id, result: {} });
        if (scenario.interruptDelay)
          setTimeout(
            () =>
              complete(
                {},
                scenario.interruptCompletes ? "completed" : "interrupted",
              ),
            30,
          );
        else
          complete(
            {},
            scenario.interruptCompletes ? "completed" : "interrupted",
          );
        return;
      }
    }
    if (msg.method === "initialize") {
      if ("jsonrpc" in msg || msg.params?.clientInfo?.name !== "sig")
        return process.exit(3);
      if (mode === "silent") return;
      if (mode === "incompatible") return send({ id: msg.id, result: {} });
      if (mode === "reject")
        return send({
          id: msg.id,
          error: { code: -32600, message: "handshake rejected" },
        });
      return send({
        id: msg.id,
        result: {
          userAgent: "codex/0.124.0",
          codexHome: "/fixture/codex",
          platformFamily: "unix",
          platformOs: "macos",
        },
      });
    }
    if (msg.method === "initialized") {
      initialized = true;
      return;
    }
    if (msg.method === "echo")
      return send({
        id: msg.id,
        result: {
          ...msg.params,
          initialized,
          id: msg.id,
          argv: process.argv.slice(3),
        },
      });
    if (msg.method === "delay")
      return void setTimeout(
        () => send({ id: msg.id, result: msg.params }),
        msg.params.ms,
      );
    if (msg.method === "never") return;
    if (msg.method === "events") {
      process.stdout.write(
        JSON.stringify({ method: "future/notification", params: {} }) +
          "\n" +
          JSON.stringify({
            method: "test/notification",
            params: { value: 1 },
          }) +
          "\n",
      );
      send({ id: "server-1", method: "future/request", params: {} });
      send({ id: 7, method: "test/request", params: {} });
      return send({ id: msg.id, result: {} });
    }
    if (msg.method === "split") {
      const b = Buffer.from(
        JSON.stringify({ id: msg.id, result: { text: "你好🙂\u2028尾" } }) +
          "\r\n",
      );
      const at = b.indexOf(Buffer.from("🙂")) + 1;
      process.stdout.write(b.subarray(0, at));
      return void setTimeout(() => process.stdout.write(b.subarray(at)), 10);
    }
    if (msg.method === "raw-bytes") {
      process.stdout.write(Buffer.from(msg.params.bytes));
      if (msg.params.end) process.stdout.end();
      return;
    }
    if (msg.method === "raw") return void process.stdout.write(msg.params.text);
    if (msg.method === "exit") return process.exit(2);
    if (msg.method === "eof") {
      process.stdout.end();
      setInterval(() => {}, 1000);
      return;
    }
    if (msg.method === "stderr") {
      process.stderr.write("sk-proj-abcdefgh");
      setTimeout(() => {
        process.stderr.write("ijklmnop\n" + "x".repeat(2000) + "\n");
        send({ id: msg.id, result: {} });
      }, 10);
      return;
    }
    if (msg.method === "env")
      return send({
        id: msg.id,
        result: {
          sig: process.env.SIG_TEST_SECRET ?? null,
          proxy: process.env.HTTPS_PROXY,
        },
      });
    if (msg.method === "descendant") {
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore", detached: true },
      );
      return send({ id: msg.id, result: { pid: child.pid } });
    }
    if ("result" in msg || "error" in msg)
      send({ method: "test/reply", params: msg });
  });
}

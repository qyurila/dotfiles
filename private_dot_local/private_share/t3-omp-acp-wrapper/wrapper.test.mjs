import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_WRAPPER_DEPTH,
  SYSTEM_PROMPT,
  WRAPPER_DEPTH_ENV,
  appendCappedText,
  buildSuggestionMessages,
  buildSuggestionUpdateLine,
  createBufferedWriter,
  createLineSplitter,
  extractPromptText,
  formatAssistantTurn,
  makeIdKey,
  resolveBinaryPath,
  sanitizeSuggestion,
  trimHistory,
} from "./wrapper.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WRAPPER_OMP = path.join(__dirname, "omp");
const WRAPPER_AGY = path.join(__dirname, "agy");

const MOCK_OMP_SOURCE = String.raw`
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let lastSession = "sess-1";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;

  const id = msg.id;
  const method = msg.method;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }

  if (method === "session/new") {
    const sid = params.sessionId || "sess-1";
    lastSession = sid;
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/load") {
    const sid = params.sessionId || "sess-loaded";
    lastSession = sid;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Earlier question about " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "rust traits" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Earlier answer: use bounds." } } } });
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/cancel") return;

  if (method === "session/close" || method === "session/delete") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId || lastSession;
    const text = (Array.isArray(params.prompt) ? params.prompt : [])
      .filter((block) => block && block.type === "text")
      .map((block) => block.text || "")
      .join("\n");

    if (text.includes("__RAW_NOISE__")) {
      process.stdout.write("<<not-json>>\n");
      process.stdout.write("\n");
    }

    if (text.includes("__TOOL_ONLY__")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "Edited config.yml", toolCallId: "t-only" },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("__UTF8_SPLIT__")) {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "응답: " + text },
          },
        },
      }) + "\n";
      const buf = Buffer.from(payload, "utf8");
      for (let i = 0; i < buf.length; i += 1) {
        process.stdout.write(buf.subarray(i, i + 1));
        await new Promise((resolve) => setImmediate(resolve));
      }
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply: " },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
    }

    if (text.includes("__TOOL__")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "Ran npm test", toolCallId: "t1" },
        },
      });
    }

    if (text.includes("__CANCELLED__")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      return;
    }

    if (text.includes("__ERROR__")) {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "boom" } });
      return;
    }

    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
}

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (Array.isArray(msg)) {
    for (const item of msg) await handleMessage(item);
  } else {
    await handleMessage(msg);
  }
}

rl.on("line", (line) => {
  void handleLine(line).catch((error) => {
    process.stderr.write(String(error) + "\n");
  });
});
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJsonResponse(res, status, value) {
  if (!res || res.destroyed || res.writableEnded) return;
  const payload = typeof value === "string" ? value : JSON.stringify(value);
  try {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload);
  } catch {
    // Client may have aborted.
  }
}

function isSuggestionEntry(entry, sessionId, text) {
  const parsed = entry?.parsed;
  if (!parsed || parsed.method !== "session/update") return false;
  const update = parsed.params?.update;
  if (update?.sessionUpdate !== "prompt_suggestions_update") return false;
  if (sessionId !== undefined && parsed.params?.sessionId !== sessionId) {
    return false;
  }
  if (text !== undefined) {
    const emitted = update.suggestions?.[0]?.prompt?.[0]?.text;
    return emitted === text;
  }
  return true;
}

async function createHarness({ llmHandler, envExtra = {} } = {}) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-wrapper-test-"));
  const mockPath = path.join(tempDir, "mock-omp.mjs");
  await fsp.writeFile(mockPath, `#!${process.execPath}\n${MOCK_OMP_SOURCE}`, {
    mode: 0o755,
  });

  const requests = [];
  const handler =
    llmHandler ||
    (async ({ res }) => {
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "Next, run the tests" } }],
      });
    });

  const server = http.createServer(async (req, res) => {
    res.on("error", () => {});
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      // Request may have been aborted.
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      // Keep body null.
    }
    const entry = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
      raw,
    };
    requests.push(entry);
    try {
      await handler({ req, res, entry, requests });
    } catch {
      sendJsonResponse(res, 500, { error: "handler error" });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  const env = {
    ...process.env,
    OMP_REAL_BIN: mockPath,
    OMP_SUGGEST_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OMP_SUGGEST_MODEL: "test-model",
    OMP_SUGGEST_API_KEY: "test-key",
    OMP_SUGGEST_TIMEOUT_MS: "1500",
    OMP_SUGGEST_DEBUG: "",
    OMP_SUGGEST_DISABLED: "",
    ...envExtra,
  };

  const child = spawn(WRAPPER_OMP, ["acp"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lines = [];
  const waiters = [];
  let stdoutPending = Buffer.alloc(0);
  let stderrText = "";

  const notifyWaiters = (entry) => {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(entry)) continue;
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      waiter.resolve(entry);
    }
  };

  child.stdout.on("data", (chunk) => {
    stdoutPending = Buffer.concat([stdoutPending, chunk]);
    let newlineIndex;
    while ((newlineIndex = stdoutPending.indexOf(0x0a)) !== -1) {
      const lineBuffer = stdoutPending.subarray(0, newlineIndex + 1);
      stdoutPending = stdoutPending.subarray(newlineIndex + 1);
      const raw = lineBuffer.toString("utf8");
      let parsed = null;
      try {
        parsed = JSON.parse(raw.trim());
      } catch {
        parsed = null;
      }
      const entry = { raw, buffer: Buffer.from(lineBuffer), parsed };
      lines.push(entry);
      notifyWaiters(entry);
    }
  });
  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => resolve({ error }));
  });

  function sendLine(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function sendRaw(buffer) {
    child.stdin.write(buffer);
  }

  function waitFor(predicate, timeoutMs = 5000, label = "matching line") {
    const existing = lines.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (entry) => {
          clearTimeout(timer);
          resolve(entry);
        },
      };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(
          new Error(
            `Timed out waiting for ${label}. Received lines:\n${lines
              .map((entry) => entry.raw.trim())
              .join("\n")}\nstderr:\n${stderrText}`,
          ),
        );
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  function waitForResponse(id, timeoutMs = 5000) {
    return waitFor(
      (entry) =>
        entry.parsed &&
        entry.parsed.id === id &&
        !Object.prototype.hasOwnProperty.call(entry.parsed, "method"),
      timeoutMs,
      `response id=${JSON.stringify(id)}`,
    );
  }

  function waitForSuggestion(sessionId, text, timeoutMs = 5000) {
    return waitFor(
      (entry) => isSuggestionEntry(entry, sessionId, text),
      timeoutMs,
      `suggestion for session ${JSON.stringify(sessionId)} text=${JSON.stringify(text)}`,
    );
  }

  async function waitForLlmRequest(count = 1, timeoutMs = 4000) {
    const start = Date.now();
    while (requests.length < count) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(
          `Timed out waiting for LLM request #${count} (have ${requests.length})`,
        );
      }
      await sleep(5);
    }
    return requests[count - 1];
  }

  async function waitForExit(timeoutMs = 1500) {
    const result = await Promise.race([
      exitPromise.then((info) => ({ exited: true, info })),
      sleep(timeoutMs).then(() => ({ exited: false })),
    ]);
    return result;
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      child.stdin.end();
    } catch {
      // Ignore.
    }
    let result = await waitForExit(800);
    if (!result.exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      result = await waitForExit(1000);
    }
    try {
      server.closeAllConnections?.();
    } catch {
      // Ignore.
    }
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    child,
    env,
    lines,
    requests,
    sendLine,
    sendRaw,
    waitFor,
    waitForResponse,
    waitForSuggestion,
    waitForLlmRequest,
    waitForExit,
    close,
    get stderr() {
      return stderrText;
    },
    exitPromise,
  };
}

async function initialize(h, { id = 1, promptSuggestions = "v1" } = {}) {
  const params = { protocolVersion: 1 };
  if (promptSuggestions === "v1") {
    params.clientCapabilities = { session: { promptSuggestions: {} } };
  } else if (promptSuggestions === "v2") {
    params.capabilities = { session: { promptSuggestions: {} } };
  } else if (promptSuggestions != null) {
    params.clientCapabilities = promptSuggestions;
  }
  h.sendLine({ jsonrpc: "2.0", id, method: "initialize", params });
  await h.waitForResponse(id);
}

// ---------------------------------------------------------------------------
// Pure helper tests
// ---------------------------------------------------------------------------

test("pure: sanitizeSuggestion cleans, caps, and drops unusable output", () => {
  assert.equal(
    sanitizeSuggestion('  "Run the tests again"  '),
    "Run the tests again",
  );
  assert.equal(
    sanitizeSuggestion('"Fix A" and "B"'),
    '"Fix A" and "B"',
  );
  assert.equal(
    sanitizeSuggestion("```text\nrun tests\n```"),
    "run tests",
  );
  assert.equal(
    sanitizeSuggestion("Suggestion: run tests"),
    "run tests",
  );
  assert.equal(
    sanitizeSuggestion("User: > Next message: check logs"),
    "check logs",
  );
  assert.equal(
    sanitizeSuggestion("`다음 단계로 진행해 주세요`"),
    "다음 단계로 진행해 주세요",
  );
  assert.equal(
    sanitizeSuggestion("\u201CContinue with the fix\u201D"),
    "Continue with the fix",
  );
  assert.equal(
    sanitizeSuggestion("「テストを実行して」"),
    "テストを実行して",
  );
  assert.equal(
    sanitizeSuggestion("『次のステップへ』"),
    "次のステップへ",
  );
  assert.equal(
    sanitizeSuggestion("«Lancer les tests»"),
    "Lancer les tests",
  );
  assert.equal(
    sanitizeSuggestion("Line one\n\nLine two    now"),
    "Line one",
  );
  assert.equal(sanitizeSuggestion("a".repeat(300)).length, 240);
  // Truncation must not split surrogate pairs (emoji).
  const emojiCapped = sanitizeSuggestion("a".repeat(239) + "🚀tail");
  assert.equal(Array.from(emojiCapped).length, 240);
  assert.ok(emojiCapped.endsWith("🚀"));
  assert.ok(!/[\uD800-\uDFFF]/.test(emojiCapped.replace(/\p{Extended_Pictographic}/gu, "")));

  assert.equal(sanitizeSuggestion("  ... !!!  "), null);
  assert.equal(sanitizeSuggestion(""), null);
  assert.equal(sanitizeSuggestion(null), null);
  assert.equal(sanitizeSuggestion("None"), null);
  assert.equal(sanitizeSuggestion("N/A"), null);
  assert.equal(sanitizeSuggestion("(empty)"), null);

  assert.equal(sanitizeSuggestion("No suggestions."), null);
  assert.equal(sanitizeSuggestion("No suggestion"), null);
  assert.equal(sanitizeSuggestion("Nothing to suggest\u2026"), null);
  assert.equal(sanitizeSuggestion("I checked, so no suggestions."), null);
  assert.equal(sanitizeSuggestion("All done; nothing to suggest!"), null);
  assert.equal(sanitizeSuggestion("Delegated task completed"), null);
  assert.equal(
    sanitizeSuggestion("Update on pull request #42 (checks green)"),
    null,
  );
  assert.equal(
    sanitizeSuggestion("Update on pull request #42: ready"),
    null,
  );
  assert.equal(
    sanitizeSuggestion("Update on pull request #42 is ready"),
    "Update on pull request #42 is ready",
  );
});

test("pure: extractPromptText joins text and annotates attachments concisely", () => {
  assert.equal(
    extractPromptText([
      { type: "text", text: "Hello" },
      {
        type: "resource_link",
        title: "docs",
        uri: "file:///very-long-" + "x".repeat(500),
      },
      {
        type: "resource",
        resource: { uri: "file:///a", text: "Z".repeat(5000) },
      },
      { type: "image", mimeType: "image/png" },
    ]),
    "Hello\n[resource_link: docs]\n[resource: file:///a]\n[image: image/png]",
  );
  const extracted = extractPromptText([
    { type: "text", text: "Read this" },
    { type: "resource", resource: { text: "secret".repeat(1000) } },
  ]);
  assert.equal(extracted, "Read this\n[resource]");
  assert.ok(!extracted.includes("secretsecret"));

  assert.equal(extractPromptText("plain string"), "plain string");
  assert.equal(extractPromptText(null), "");
  assert.equal(extractPromptText([{ type: "text", text: "" }]), "");
});

test("pure: trimHistory keeps recent messages and preserves the tail", () => {
  const history = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `message-${index}`,
  }));
  const trimmed = trimHistory(history);
  assert.deepEqual(
    trimmed.map((entry) => entry.text),
    [
      "message-2",
      "message-3",
      "message-4",
      "message-5",
      "message-6",
      "message-7",
      "message-8",
      "message-9",
      "message-10",
      "message-11",
    ],
  );
  // Original is not mutated.
  assert.equal(history.length, 12);

  const charTrimmed = trimHistory(
    [
      { role: "user", text: "a".repeat(7000) },
      { role: "assistant", text: "b".repeat(7000) },
    ],
    { maxChars: 10000 },
  );
  assert.equal(charTrimmed.length, 1);
  assert.equal(charTrimmed[0].text, "b".repeat(7000));

  const single = trimHistory(
    [{ role: "assistant", text: "START" + "x".repeat(12000) + "ENDTAIL" }],
    { maxChars: 100 },
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].text.length, 100);
  assert.ok(single[0].text.endsWith("ENDTAIL"));
});

test("pure: appendCappedText keeps the ending of long turns", () => {
  assert.equal(appendCappedText("abc", "def", 6), "abcdef");
  assert.equal(appendCappedText("abc", "def", 4), "cdef");
  assert.ok(appendCappedText("", "x".repeat(7000)).endsWith("x".repeat(100)));
  assert.equal(appendCappedText("", "x".repeat(7000)).length, 6000);
});

test("pure: formatAssistantTurn, suggestion message and update building", () => {
  assert.equal(
    formatAssistantTurn("Done", ["Ran tests", "Fixed bug"]),
    "Done\n[Tools used: Ran tests; Fixed bug]",
  );
  assert.equal(formatAssistantTurn("", ["Ran tests"]), "[Tools used: Ran tests]");
  assert.equal(formatAssistantTurn("", []), "");

  const messages = buildSuggestionMessages([
    { role: "user", text: "Fix it" },
    { role: "assistant", text: "Fixed" },
    { role: "user", text: "   " },
    { role: "system", text: "ignore me" },
  ]);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], { role: "system", content: SYSTEM_PROMPT });
  assert.equal(messages[1].role, "user");
  assert.ok(messages[1].content.includes("<transcript>\nUser: Fix it\n\nAssistant: Fixed\n</transcript>"));
  assert.deepEqual(buildSuggestionMessages([]), []);

  const line = buildSuggestionUpdateLine("sess-1", "Run the tests");
  assert.equal(
    line,
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"prompt_suggestions_update","suggestions":[{"prompt":[{"type":"text","text":"Run the tests"}]}]}}}\n',
  );
  assert.equal(makeIdKey(1), "number:1");
  assert.notEqual(makeIdKey(1), makeIdKey("1"));
});

test("pure: createLineSplitter preserves raw bytes across arbitrary chunk boundaries", () => {
  const line1 = Buffer.from(
    JSON.stringify({ jsonrpc: "2.0", text: "안녕하세요 🌍" }) + "\n",
    "utf8",
  );
  const line2 = Buffer.from("{\"ok\":true}\n", "utf8");
  const line3 = Buffer.from("\n", "utf8");
  const combined = Buffer.concat([line1, line2, line3]);

  const expected = [line1, line2, line3];
  const actual = [];
  const splitter = createLineSplitter((line) => actual.push(line));
  for (let i = 0; i < combined.length; i += 1) {
    splitter.push(combined.subarray(i, i + 1));
  }
  assert.equal(actual.length, 3);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(actual[i].equals(expected[i]));
  }
  assert.equal(actual[0].toString("utf8"), line1.toString("utf8"));
});

test("pure: createLineSplitter flushes a trailing line without newline", () => {
  const actual = [];
  const splitter = createLineSplitter((line) => actual.push(line));
  splitter.push(Buffer.from("part-one", "utf8"));
  splitter.push(Buffer.from("-part-two", "utf8"));
  splitter.flush();
  assert.equal(actual.length, 1);
  assert.equal(actual[0].toString("utf8"), "part-one-part-two");
});

test("pure: createBufferedWriter respects backpressure and preserves order", async () => {
  const stream = new EventEmitter();
  const writes = [];
  let blocked = true;
  stream.write = (chunk) => {
    writes.push(Buffer.from(chunk));
    return !blocked;
  };
  stream.end = () => {};

  const writer = createBufferedWriter(stream);
  writer.push(Buffer.from("line1\n"));
  writer.push(Buffer.from("line2\n"));
  writer.push(Buffer.from("line3\n"));

  assert.equal(writes.length, 1);
  assert.equal(writes[0].toString(), "line1\n");

  blocked = false;
  stream.emit("drain");
  await writer.drained();

  assert.deepEqual(
    writes.map((chunk) => chunk.toString()),
    ["line1\n", "line2\n", "line3\n"],
  );
  assert.equal(writer.pending, 0);
});

// ---------------------------------------------------------------------------
// Integration tests (real wrapper process + mock omp + local mock LLM server)
// ---------------------------------------------------------------------------

test("integration: transparently forwards initialize, session/new, streaming updates, tool calls, responses, and raw noise", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: null });
    const initLine = await h.waitForResponse(1);
    assert.equal(initLine.parsed.result.protocolVersion, 1);

    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    const newLine = await h.waitForResponse(2);
    assert.equal(newLine.parsed.result.sessionId, "sess-1");

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "hello __TOOL__ __RAW_NOISE__" }],
      },
    });

    const response = await h.waitForResponse(3);
    assert.equal(response.parsed.result.stopReason, "end_turn");

    const firstChunk = h.lines.find(
      (entry) =>
        entry.parsed?.params?.update?.sessionUpdate === "agent_message_chunk" &&
        entry.parsed.params.update.content.text === "Reply: ",
    );
    assert.ok(firstChunk);
    const echoedPrompt = h.lines.find(
      (entry) =>
        entry.parsed?.params?.update?.sessionUpdate === "agent_message_chunk" &&
        entry.parsed.params.update.content.text.includes(
          "__TOOL__ __RAW_NOISE__",
        ),
    );
    assert.ok(echoedPrompt);
    const toolCall = h.lines.find(
      (entry) => entry.parsed?.params?.update?.sessionUpdate === "tool_call",
    );
    assert.equal(toolCall.parsed.params.update.title, "Ran npm test");

    // Invalid JSON and empty lines are forwarded verbatim without crashing.
    assert.ok(h.lines.some((entry) => entry.raw === "<<not-json>>\n"));
    assert.ok(h.lines.some((entry) => entry.raw === "\n"));

    // Streaming updates arrived before the final response.
    const chunkIndex = h.lines.indexOf(firstChunk);
    const responseIndex = h.lines.indexOf(response);
    assert.ok(chunkIndex < responseIndex);

    assert.equal(h.requests.length, 0);
  } finally {
    await h.close();
  }
});

for (const [label, capabilityStyle] of [
  ["v1 clientCapabilities", "v1"],
  ["v2 capabilities", "v2"],
]) {
  test(`integration: emits prompt_suggestions_update for ${label}`, async () => {
    const h = await createHarness();
    try {
      await initialize(h, { promptSuggestions: capabilityStyle });
      h.sendLine({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: "/tmp" },
      });
      await h.waitForResponse(2);

      h.sendLine({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId: "sess-1",
          prompt: [{ type: "text", text: "Run the tests" }],
        },
      });
      await h.waitForResponse(3);

      const suggestion = await h.waitForSuggestion("sess-1");
      const expected = {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "prompt_suggestions_update",
            suggestions: [
              { prompt: [{ type: "text", text: "Next, run the tests" }] },
            ],
          },
        },
      };
      assert.deepEqual(suggestion.parsed, expected);
      assert.equal(suggestion.raw, `${JSON.stringify(expected)}\n`);

      assert.equal(h.requests.length, 1);
      const request = h.requests[0];
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, "Bearer test-key");
      assert.equal(request.body.model, "test-model");
      assert.equal(request.body.max_tokens, 80);
      assert.equal(request.body.temperature, 0.2);
      assert.equal(request.body.reasoning_effort, "none");
      assert.equal(request.body.messages.length, 2);
      assert.equal(request.body.messages[0].role, "system");
      assert.equal(request.body.messages[0].content, SYSTEM_PROMPT);
      assert.equal(request.body.messages[1].role, "user");
      assert.ok(
        request.body.messages[1].content.includes(
          "User: Run the tests\n\nAssistant: Reply: Run the tests",
        ),
      );
    } finally {
      await h.close();
    }
  });
}

test("integration: does not emit suggestions when client does not advertise promptSuggestions", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: null });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);
    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Run the tests" }],
      },
    });
    await h.waitForResponse(3);
    await sleep(250);
    assert.equal(h.requests.length, 0);
    assert.ok(!h.lines.some((entry) => isSuggestionEntry(entry)));
  } finally {
    await h.close();
  }
});

test("integration: does not emit suggestions when stopReason is not end_turn", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);
    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Cancel this __CANCELLED__" }],
      },
    });
    const response = await h.waitForResponse(3);
    assert.equal(response.parsed.result.stopReason, "cancelled");
    await sleep(250);
    assert.equal(h.requests.length, 0);
    assert.ok(!h.lines.some((entry) => isSuggestionEntry(entry)));
  } finally {
    await h.close();
  }
});

test("integration: a new session/prompt aborts the in-flight suggestion and never emits the stale one", async () => {
  let heldResponse = null;
  const h = await createHarness({
    llmHandler: async ({ res, requests }) => {
      if (requests.length === 1) {
        heldResponse = res;
        return; // Hold the first request open.
      }
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "Second suggestion" } }],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "First prompt" }],
      },
    });
    await h.waitForResponse(3);
    await h.waitForLlmRequest(1);
    assert.ok(heldResponse);

    // New prompt while suggestion #1 is still in flight.
    h.sendLine({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Second prompt" }],
      },
    });
    // Try to simulate a very late stale response too.
    sendJsonResponse(heldResponse, 200, {
      choices: [{ message: { content: "First suggestion" } }],
    });

    await h.waitForResponse(4);
    const suggestion = await h.waitForSuggestion("sess-1", "Second suggestion");
    assert.ok(suggestion);
    await sleep(200);

    const suggestions = h.lines.filter((entry) => isSuggestionEntry(entry));
    assert.equal(suggestions.length, 1);
    assert.equal(
      suggestions[0].parsed.params.update.suggestions[0].prompt[0].text,
      "Second suggestion",
    );
  } finally {
    await h.close();
  }
});

test("integration: session/cancel aborts the in-flight suggestion and later turns still work", async () => {
  let heldResponse = null;
  const h = await createHarness({
    llmHandler: async ({ res, requests }) => {
      if (requests.length === 1) {
        heldResponse = res;
        return;
      }
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "After cancel suggestion" } }],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Cancel prompt" }],
      },
    });
    await h.waitForResponse(3);
    await h.waitForLlmRequest(1);
    assert.ok(heldResponse);

    h.sendLine({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "sess-1" },
    });
    sendJsonResponse(heldResponse, 200, {
      choices: [{ message: { content: "Stale cancelled suggestion" } }],
    });
    await sleep(250);
    assert.ok(!h.lines.some((entry) => isSuggestionEntry(entry)));

    h.sendLine({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "After cancel" }],
      },
    });
    await h.waitForResponse(4);
    const suggestion = await h.waitForSuggestion(
      "sess-1",
      "After cancel suggestion",
    );
    assert.ok(suggestion);
    await sleep(150);
    const suggestions = h.lines.filter((entry) => isSuggestionEntry(entry));
    assert.equal(suggestions.length, 1);
  } finally {
    await h.close();
  }
});

test("integration: HTTP 500, invalid JSON, and timeouts never crash the proxy and later turns recover", async () => {
  const timers = new Set();
  const h = await createHarness({
    envExtra: { OMP_SUGGEST_TIMEOUT_MS: "200" },
    llmHandler: async ({ res, requests }) => {
      const idx = requests.length;
      if (idx === 1) {
        sendJsonResponse(res, 500, { error: "server error" });
        return;
      }
      if (idx === 2) {
        sendJsonResponse(res, 200, "this is not json");
        return;
      }
      if (idx === 3) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          sendJsonResponse(res, 200, {
            choices: [{ message: { content: "Too late" } }],
          });
        }, 500);
        timers.add(timer);
        res.on("close", () => {
          clearTimeout(timer);
          timers.delete(timer);
        });
        return;
      }
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "Recovered suggestion" } }],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);

    const prompts = [
      { id: 3, text: "Request __500__" },
      { id: 4, text: "Request __BADJSON__" },
      { id: 5, text: "Request __TIMEOUT__" },
    ];
    let requestCount = 0;
    for (const prompt of prompts) {
      h.sendLine({
        jsonrpc: "2.0",
        id: prompt.id,
        method: "session/prompt",
        params: {
          sessionId: "sess-1",
          prompt: [{ type: "text", text: prompt.text }],
        },
      });
      const response = await h.waitForResponse(prompt.id);
      assert.equal(response.parsed.result.stopReason, "end_turn");
      requestCount += 1;
      await h.waitForLlmRequest(requestCount);
    }
    await sleep(320);
    assert.ok(!h.lines.some((entry) => isSuggestionEntry(entry)));

    h.sendLine({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Final good turn" }],
      },
    });
    await h.waitForResponse(6);
    const suggestion = await h.waitForSuggestion(
      "sess-1",
      "Recovered suggestion",
    );
    assert.ok(suggestion);
    assert.equal(h.child.exitCode, null);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await h.close();
  }
});

test("integration: multi-byte UTF-8 split across byte boundaries is forwarded intact in both directions", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: null });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);

    const promptText = "한글 질문 __UTF8_SPLIT__ 🌍";
    const clientLine = Buffer.from(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: {
          sessionId: "sess-1",
          prompt: [{ type: "text", text: promptText }],
        },
      })}\n`,
      "utf8",
    );
    for (let i = 0; i < clientLine.length; i += 1) {
      h.sendRaw(Buffer.from([clientLine[i]]));
      await new Promise((resolve) => setImmediate(resolve));
    }

    const response = await h.waitForResponse(3);
    assert.equal(response.parsed.result.stopReason, "end_turn");

    const expectedText = `응답: ${promptText}`;
    const agentChunk = h.lines.find(
      (entry) =>
        entry.parsed?.params?.update?.sessionUpdate ===
          "agent_message_chunk" &&
        entry.parsed.params.update.content.text === expectedText,
    );
    assert.ok(agentChunk);
    assert.equal(agentChunk.parsed.params.update.content.text, expectedText);

    const expectedLine = Buffer.from(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: expectedText },
          },
        },
      })}\n`,
      "utf8",
    );
    assert.ok(
      agentChunk.buffer.equals(expectedLine),
      "forwarded line bytes should be identical to the agent's line",
    );
    assert.equal(h.requests.length, 0);
  } finally {
    await h.close();
  }
});

test("integration: session/load replay populates history without suggesting, and the next prompt has context", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: "v1" });

    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId: "loaded-1", cwd: "/tmp" },
    });
    await h.waitForResponse(2);
    await sleep(200);
    assert.equal(h.requests.length, 0);
    assert.ok(!h.lines.some((entry) => isSuggestionEntry(entry)));

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "loaded-1",
        prompt: [{ type: "text", text: "Follow-up question" }],
      },
    });
    await h.waitForResponse(3);
    await h.waitForSuggestion("loaded-1");

    assert.equal(h.requests.length, 1);
    const messages = h.requests[0].body.messages;
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], { role: "system", content: SYSTEM_PROMPT });
    assert.equal(messages[1].role, "user");
    assert.ok(
      messages[1].content.includes(
        "User: Earlier question about rust traits\n\nAssistant: Earlier answer: use bounds.\n\nUser: Follow-up question\n\nAssistant: Reply: Follow-up question",
      ),
    );

    const suggestions = h.lines.filter((entry) => isSuggestionEntry(entry));
    assert.equal(suggestions.length, 1);
  } finally {
    await h.close();
  }
});

test("integration: retries without reasoning_effort when the endpoint returns HTTP 400", async () => {
  const h = await createHarness({
    llmHandler: async ({ res, entry }) => {
      if (Object.prototype.hasOwnProperty.call(entry.body || {}, "reasoning_effort")) {
        sendJsonResponse(res, 400, {
          error: { message: "reasoning_effort is not supported" },
        });
        return;
      }
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "Retried ok" } }],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    await h.waitForResponse(2);
    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Retry test" }],
      },
    });
    await h.waitForResponse(3);
    const suggestion = await h.waitForSuggestion("sess-1", "Retried ok");
    assert.ok(suggestion);

    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[0].body.reasoning_effort, "none");
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        h.requests[1].body,
        "reasoning_effort",
      ),
      false,
    );
    assert.equal(h.requests[1].url, "/v1/chat/completions");
    assert.equal(h.requests[1].headers.authorization, "Bearer test-key");
  } finally {
    await h.close();
  }
});

test("lifecycle: wrapper entrypoint is executable and guards against self-recursion", async () => {
  const stats = fs.statSync(WRAPPER_OMP);
  assert.ok(stats.mode & 0o111, "omp entrypoint must be executable");
  assert.equal(path.basename(WRAPPER_OMP), "omp");

  const result = await new Promise((resolve, reject) => {
    const child = spawn(WRAPPER_OMP, ["acp"], {
      env: { ...process.env, OMP_REAL_BIN: WRAPPER_OMP },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("wrapper recursion guard did not exit"));
    }, 3000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /refusing to spawn self/i);
});

test("lifecycle: forwards SIGTERM to the child and terminates with SIGTERM", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: null });
    h.child.kill("SIGTERM");
    const { exited, info } = await h.waitForExit(3000);
    assert.equal(exited, true);
    assert.equal(info.signal, "SIGTERM");
  } finally {
    await h.close();
  }
});

test("integration: second session/load resets history without duplication", async () => {
  const h = await createHarness();
  try {
    await initialize(h, { promptSuggestions: "v1" });

    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId: "loaded-dup", cwd: "/tmp" },
    });
    await h.waitForResponse(2);

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/load",
      params: { sessionId: "loaded-dup", cwd: "/tmp" },
    });
    await h.waitForResponse(3);

    h.sendLine({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "loaded-dup",
        prompt: [{ type: "text", text: "After reload" }],
      },
    });
    await h.waitForResponse(4);
    await h.waitForSuggestion("loaded-dup");

    const transcript = h.requests[0].body.messages[1].content;
    const occurrences = transcript.split("Earlier question about rust traits").length - 1;
    assert.equal(occurrences, 1);
  } finally {
    await h.close();
  }
});

test("integration: handles id: 0, string vs numeric id collisions, and batch arrays", async () => {
  let reqCount = 0;
  const h = await createHarness({
    llmHandler: async ({ res }) => {
      reqCount += 1;
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: `Suggestion #${reqCount}` } }],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 0,
      method: "session/prompt",
      params: {
        sessionId: "sess-zero",
        prompt: [{ type: "text", text: "Prompt with id zero" }],
      },
    });
    await h.waitForResponse(0);
    await h.waitForSuggestion("sess-zero", "Suggestion #1");

    // Batch with colliding numeric 1 and string "1" across two sessions.
    h.sendLine([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: {
          sessionId: "sess-num",
          prompt: [{ type: "text", text: "Numeric id" }],
        },
      },
      {
        jsonrpc: "2.0",
        id: "1",
        method: "session/prompt",
        params: {
          sessionId: "sess-str",
          prompt: [{ type: "text", text: "String id" }],
        },
      },
    ]);
    await h.waitForResponse(1);
    await h.waitForResponse("1");
    await h.waitForSuggestion("sess-num");
    await h.waitForSuggestion("sess-str");
  } finally {
    await h.close();
  }
});

test("integration: tool-only turn triggers suggestion and reasoning-only null content is handled cleanly", async () => {
  let turn = 0;
  const h = await createHarness({
    envExtra: { OMP_SUGGEST_DEBUG: "1" },
    llmHandler: async ({ res }) => {
      turn += 1;
      if (turn === 1) {
        sendJsonResponse(res, 200, {
          choices: [{ message: { content: "Verify config changes" } }],
        });
        return;
      }
      sendJsonResponse(res, 200, {
        choices: [
          {
            message: {
              content: null,
              reasoning_content: "Thinking took all tokens",
            },
          },
        ],
      });
    },
  });
  try {
    await initialize(h, { promptSuggestions: "v1" });
    h.sendLine({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: {
        sessionId: "sess-tool",
        prompt: [{ type: "text", text: "Update config __TOOL_ONLY__" }],
      },
    });
    await h.waitForResponse(2);
    await h.waitForSuggestion("sess-tool", "Verify config changes");
    assert.ok(
      h.requests[0].body.messages[1].content.includes("[Tools used: Edited config.yml]"),
    );

    h.sendLine({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "sess-tool",
        prompt: [{ type: "text", text: "Second turn" }],
      },
    });
    await h.waitForResponse(3);
    await h.waitForLlmRequest(2);
    await sleep(150);
    const suggestions = h.lines.filter((entry) => isSuggestionEntry(entry));
    assert.equal(suggestions.length, 1);
    assert.match(h.stderr, /reasoning_content/);
  } finally {
    await h.close();
  }
});

test("lifecycle: works through a symlink, guards bare-name PATH recursion, env marker, and ENOENT", async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-symlink-test-"));
  try {
    const symlinkPath = path.join(tempDir, "omp");
    await fsp.symlink(WRAPPER_OMP, symlinkPath);

    // 1. Running through a symlink still finds wrapper.mjs and hits ENOENT cleanly.
    const enoent = await new Promise((resolve, reject) => {
      const child = spawn(symlinkPath, ["acp"], {
        env: { ...process.env, OMP_REAL_BIN: path.join(tempDir, "does-not-exist") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("ENOENT child did not exit"));
      }, 3000);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(enoent.code, 1);
    assert.match(enoent.stderr, /failed to start omp/i);

    // 2. Bare-name OMP_REAL_BIN=omp with wrapper dir first on PATH is caught.
    const bareGuard = await new Promise((resolve, reject) => {
      const child = spawn(symlinkPath, ["acp"], {
        env: {
          ...process.env,
          OMP_REAL_BIN: "omp",
          PATH: `${tempDir}:${process.env.PATH || ""}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("bare-name guard did not exit"));
      }, 3000);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(bareGuard.code, 1);
    assert.match(bareGuard.stderr, /refusing to spawn self/i);
    assert.equal(
      resolveBinaryPath("omp", `${tempDir}:${process.env.PATH || ""}`),
      fs.realpathSync(WRAPPER_OMP),
    );

    // 3. WRAPPER_DEPTH_ENV limit blocks indirect recursive cycles unconditionally.
    const envGuard = await new Promise((resolve, reject) => {
      const child = spawn(WRAPPER_OMP, ["acp"], {
        env: { ...process.env, [WRAPPER_DEPTH_ENV]: String(MAX_WRAPPER_DEPTH) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("env marker guard did not exit"));
      }, 3000);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(envGuard.code, 1);
    assert.match(envGuard.stderr, /refusing to spawn self/i);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("agy: passes through non-ACP CLI invocations (--version, acp --help, acp --login) and proxies acp", async () => {
  const stats = fs.statSync(WRAPPER_AGY);
  assert.ok(stats.mode & 0o111, "agy entrypoint must be executable");
  assert.equal(path.basename(WRAPPER_AGY), "agy");

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-wrapper-test-"));
  try {
    const mockAgyPath = path.join(tempDir, "mock-agy.mjs");
    await fsp.writeFile(
      mockAgyPath,
      `#!${process.execPath}
if (process.argv.includes("--version")) {
  process.stdout.write("1.6.7-mock\\n");
  process.exit(0);
}
if (process.argv.includes("--help") || process.argv.includes("--login")) {
  process.stdout.write("PASSTHROUGH:" + process.argv.slice(2).join(" ") + "\\n");
  process.exit(0);
}
${MOCK_OMP_SOURCE}`,
      { mode: 0o755 },
    );

    const runCli = (args, extraEnv = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(WRAPPER_AGY, args, {
          env: { ...process.env, AGY_REAL_BIN: mockAgyPath, ...extraEnv },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`timeout for args ${args.join(" ")}`));
        }, 3000);
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });

    const ver = await runCli(["--version"]);
    assert.equal(ver.code, 0);
    assert.equal(ver.stdout.trim(), "1.6.7-mock");

    const help = await runCli(["acp", "--help"]);
    assert.equal(help.code, 0);
    assert.equal(help.stdout.trim(), "PASSTHROUGH:acp --help");

    const login = await runCli(["acp", "--login"]);
    assert.equal(login.code, 0);
    assert.equal(login.stdout.trim(), "PASSTHROUGH:acp --login");

    // Self-recursion guard for agy both in passthrough and acp mode.
    const selfAcp = await runCli(["acp"], { AGY_REAL_BIN: WRAPPER_AGY });
    assert.equal(selfAcp.code, 1);
    assert.match(selfAcp.stderr, /refusing to spawn self/i);

    const selfVer = await runCli(["--version"], { AGY_REAL_BIN: WRAPPER_AGY });
    assert.equal(selfVer.code, 1);
    assert.match(selfVer.stderr, /refusing to spawn self/i);

    // Full ACP mode through agy wrapper with mock LLM server.
    const server = http.createServer(async (req, res) => {
      for await (const _ of req) {}
      sendJsonResponse(res, 200, {
        choices: [{ message: { content: "Check the logs" } }],
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    const child = spawn(
      WRAPPER_AGY,
      ["acp", "--gemini-dir", tempDir, "--app-data-dir", "antigravity-acp"],
      {
        env: {
          ...process.env,
          AGY_REAL_BIN: mockAgyPath,
          OMP_SUGGEST_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OMP_SUGGEST_MODEL: "test-model",
          OMP_SUGGEST_API_KEY: "test-key",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const received = [];
    let buf = "";
    const waitMsg = (pred) =>
      new Promise((resolve, reject) => {
        const hit = received.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(
          () => reject(new Error(`timeout; got: ${JSON.stringify(received)}`)),
          4000,
        );
        const onLine = (obj) => {
          if (pred(obj)) {
            clearTimeout(timer);
            listeners.delete(onLine);
            resolve(obj);
          }
        };
        listeners.add(onLine);
      });
    const listeners = new Set();
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const obj = JSON.parse(line);
        received.push(obj);
        for (const fn of [...listeners]) fn(obj);
      }
    });

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: { session: { promptSuggestions: {} } },
          },
        })}\n`,
      );
      await waitMsg((m) => m.id === 1);

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "session/prompt",
          params: {
            sessionId: "agy-sess-1",
            prompt: [{ type: "text", text: "Hello agy" }],
          },
        })}\n`,
      );
      await waitMsg((m) => m.id === 2);
      const sug = await waitMsg(
        (m) =>
          m.method === "session/update" &&
          m.params?.sessionId === "agy-sess-1" &&
          m.params?.update?.sessionUpdate === "prompt_suggestions_update",
      );
      assert.equal(
        sug.params.update.suggestions[0].prompt[0].text,
        "Check the logs",
      );
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once("close", resolve));
      server.close();
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

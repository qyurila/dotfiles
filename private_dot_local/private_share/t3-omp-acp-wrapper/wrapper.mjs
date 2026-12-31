import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_OMP_BIN = path.join(
  os.homedir(),
  ".local",
  "share",
  "mise",
  "installs",
  "oh-my-pi",
  "latest",
  "omp",
);
export const WRAPPER_DEPTH_ENV = "T3_ACP_WRAPPER_DEPTH";
export const MAX_WRAPPER_DEPTH = 4;

export const DEFAULT_SUGGEST_BASE_URL = "http://127.0.0.1:3425/v1";
export const DEFAULT_SUGGEST_MODEL =
  "commandcode-plan/deepseek/deepseek-v4.1-flash";
export const DEFAULT_SUGGEST_API_KEY = "magpie";
export const DEFAULT_SUGGEST_TIMEOUT_MS = 12000;

export const SYSTEM_PROMPT = [
  "Predict the single most likely next message the human user will type in a coding chat.",
  "Write like a busy developer: terse, natural, 2-10 words (never over 15 words).",
  "Mirror the user's language, casing, punctuation, and brevity from their prior messages.",
  "Prefer short imperatives or casual fragments (e.g. run the tests / commit and push / yes, go ahead / try option 2).",
  "Avoid pleasantries, filler, or assistant-like phrasing (no Great, Thanks, Could you please, or Would you like).",
  "If the assistant asked a question or proposed a concrete next step, predict the user's brief reply.",
  "If the task looks complete with no obvious follow-up, output an empty string.",
  "Never mimic automatic notifications or wrap output in quotes or labels. Output only the suggested message.",
].join(" ");

export const MAX_SUGGESTION_CHARS = 240;
export const MAX_ASSISTANT_TURN_CHARS = 6000;
export const MAX_TOOLS_PER_TURN = 10;
export const MAX_HISTORY_MESSAGES = 10;
export const MAX_HISTORY_CHARS = 12000;

export function makeIdKey(id) {
  return `${typeof id}:${String(id)}`;
}

function compactLabel(value, maxChars = 120) {
  if (value == null) return "";
  const text = String(value).replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}\u2026`;
}

/**
 * Extract concise text for a human user prompt from ACP prompt content blocks.
 * Text blocks are joined; attachments are represented by short annotations
 * without copying large payloads.
 */
export function extractPromptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";

  const parts = [];
  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text": {
        if (typeof block.text === "string" && block.text.length > 0) {
          parts.push(block.text);
        }
        break;
      }
      case "resource_link": {
        const label = compactLabel(
          block.title ?? block.name ?? block.uri ?? block.url ?? "",
        );
        parts.push(`[resource_link${label ? `: ${label}` : ""}]`);
        break;
      }
      case "resource": {
        const resource =
          block.resource && typeof block.resource === "object"
            ? block.resource
            : block;
        const label = compactLabel(
          resource.title ??
            resource.name ??
            resource.uri ??
            resource.url ??
            "",
        );
        parts.push(`[resource${label ? `: ${label}` : ""}]`);
        break;
      }
      case "image": {
        const mime = compactLabel(block.mimeType ?? block.mime_type ?? "");
        parts.push(`[image${mime ? `: ${mime}` : ""}]`);
        break;
      }
      default:
        break;
    }
  }
  return parts.join("\n");
}

const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
  ["\u300C", "\u300D"],
  ["\u300E", "\u300F"],
  ["\u00AB", "\u00BB"],
];

function stripCodeFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[^\n]*\n?([\s\S]*?)\n?```$/);
  return match ? match[1].trim() : trimmed;
}

function stripLeadingPrefix(text) {
  let value = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const next = value
      .replace(
        /^(?:(?:suggested\s+)?(?:next\s+)?(?:user\s+)?(?:message|prompt|suggestion|follow[- ]?up)|user)\s*:\s*/i,
        "",
      )
      .replace(/^>\s*/, "");
    if (next !== value) {
      value = next.trim();
      changed = true;
    }
  }
  return value;
}

function stripWrappingQuotes(text) {
  let value = text.trim();
  let changed = true;
  while (changed && value.length >= 2) {
    changed = false;
    for (const [open, close] of QUOTE_PAIRS) {
      if (value.startsWith(open) && value.endsWith(close)) {
        const inner = value.slice(open.length, value.length - close.length);
        // Only unwrap when the closing delimiter does not also appear inside
        // (preserves strings like `"Fix A" and "B"`).
        if (!inner.includes(close)) {
          value = inner.trim();
          changed = true;
          break;
        }
      }
    }
  }
  return value;
}

const EMPTY_SUGGESTION_RE =
  /^(?:(?:[^:"\u201C\u2018`]*, so )?no suggestions?|(?:[^:"\u201C\u2018`]*; )?nothing to suggest|\(?none\)?|\(?empty\)?|n\/a)[.!\u2026]*$/i;

/**
 * Clean up a model-produced prompt suggestion, returning null when it should
 * be dropped.
 */
export function sanitizeSuggestion(raw) {
  if (typeof raw !== "string") return null;

  const unfenced = stripCodeFence(raw);
  const firstLine = unfenced
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let suggestion = stripWrappingQuotes(
    stripLeadingPrefix(stripWrappingQuotes(firstLine)),
  );
  suggestion = suggestion.replace(/\s+/g, " ").trim();

  const chars = Array.from(suggestion);
  if (chars.length > MAX_SUGGESTION_CHARS) {
    suggestion = chars.slice(0, MAX_SUGGESTION_CHARS).join("").trimEnd();
  }

  if (!suggestion) return null;
  if (!/[\p{L}\p{N}]/u.test(suggestion)) return null;
  if (EMPTY_SUGGESTION_RE.test(suggestion)) return null;
  if (suggestion.startsWith("Delegated task")) return null;
  if (/^Update on pull request #\d+(?: \(|[,:])/i.test(suggestion)) return null;

  return suggestion;
}

export function appendCappedText(
  current,
  addition,
  maxChars = MAX_ASSISTANT_TURN_CHARS,
) {
  const combined = `${current ?? ""}${addition ?? ""}`;
  if (combined.length <= maxChars) return combined;
  return combined.slice(-maxChars);
}

/**
 * Keep the most recent messages up to maxMessages, then keep the tail within
 * maxChars overall (preserving the ending if a single message is too long).
 */
export function trimHistory(
  history,
  { maxMessages = MAX_HISTORY_MESSAGES, maxChars = MAX_HISTORY_CHARS } = {},
) {
  if (!Array.isArray(history)) return [];
  const trimmed = history.slice(-maxMessages).map((entry) => ({ ...entry }));

  let totalChars = 0;
  for (const entry of trimmed) {
    totalChars += typeof entry.text === "string" ? entry.text.length : 0;
  }

  while (trimmed.length > 1 && totalChars > maxChars) {
    const removed = trimmed.shift();
    totalChars -= typeof removed.text === "string" ? removed.text.length : 0;
  }

  if (trimmed.length === 1) {
    const only = trimmed[0];
    if (typeof only.text === "string" && only.text.length > maxChars) {
      only.text = only.text.slice(-maxChars);
    }
  }

  return trimmed;
}

export function formatAssistantTurn(text, tools = []) {
  const cleanText = typeof text === "string" ? text.trim() : "";
  const cleanTools = Array.isArray(tools)
    ? tools
        .map((title) => compactLabel(title, 120))
        .filter((title) => title.length > 0)
    : [];

  if (!cleanText && cleanTools.length === 0) return "";
  if (cleanTools.length === 0) return cleanText;

  const toolLine = `[Tools used: ${cleanTools.join("; ")}]`;
  return cleanText ? `${cleanText}\n${toolLine}` : toolLine;
}

export function buildSuggestionMessages(
  history,
  systemPrompt = SYSTEM_PROMPT,
) {
  const turns = [];
  if (Array.isArray(history)) {
    for (const entry of history) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.role !== "user" && entry.role !== "assistant") continue;
      if (typeof entry.text !== "string") continue;
      const content = entry.text.trim();
      if (!content) continue;
      const label = entry.role === "user" ? "User" : "Assistant";
      turns.push(`${label}: ${content}`);
    }
  }
  if (turns.length === 0) return [];
  return [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: `<transcript>\n${turns.join("\n\n")}\n</transcript>\n\nPredict the human user's next message based on the transcript above.`,
    },
  ];
}

export function buildSuggestionUpdateLine(sessionId, suggestion) {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [{ prompt: [{ type: "text", text: suggestion }] }],
      },
    },
  })}\n`;
}

export function buildChatCompletionsBody({ model, messages }) {
  return {
    model,
    messages,
    max_tokens: 80,
    temperature: 0.2,
    reasoning_effort: "none",
  };
}

/**
 * Split a byte stream on raw 0x0a newline bytes. Every emitted chunk is a
 * complete line including its trailing newline, preserved verbatim. Partial
 * bytes (including split multi-byte UTF-8 sequences) are buffered until the
 * next chunk or flush().
 */
export function createLineSplitter(onLine) {
  const pending = [];
  let pendingLength = 0;

  return {
    push(chunk) {
      if (chunk == null) return;
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, "utf8");
      if (buffer.length === 0) return;

      let start = 0;
      while (start < buffer.length) {
        const newlineIndex = buffer.indexOf(0x0a, start);
        if (newlineIndex === -1) break;

        const tail = buffer.subarray(start, newlineIndex + 1);
        let line;
        if (pendingLength > 0) {
          line = Buffer.concat([...pending, tail], pendingLength + tail.length);
          pending.length = 0;
          pendingLength = 0;
        } else {
          line = Buffer.from(tail);
        }
        start = newlineIndex + 1;
        onLine(line);
      }

      if (start < buffer.length) {
        const remainder = Buffer.from(buffer.subarray(start));
        pending.push(remainder);
        pendingLength += remainder.length;
      }
    },
    flush() {
      if (pendingLength === 0) return;
      const line = Buffer.concat(pending, pendingLength);
      pending.length = 0;
      pendingLength = 0;
      onLine(line);
    },
  };
}

/**
 * Ordered writer that respects stream backpressure and never splits a line.
 * Accepts complete line Buffers and writes them in order.
 */
export function createBufferedWriter(stream) {
  const queue = [];
  const waiters = [];
  let draining = false;
  let ended = !stream;
  let endRequested = false;

  function resolveWaiters() {
    const pending = waiters.splice(0, waiters.length);
    for (const resolve of pending) resolve();
  }

  function finishIfReady() {
    if (ended) return;
    if (
      endRequested &&
      queue.length === 0 &&
      !draining &&
      typeof stream.end === "function"
    ) {
      ended = true;
      try {
        stream.end();
      } catch {
        // Ignore a stream that has already gone away.
      }
    }
  }

  function flush() {
    if (ended || draining) return;
    while (queue.length > 0) {
      const chunk = queue.shift();
      let ok = true;
      try {
        ok = stream.write(chunk);
      } catch {
        // Drop only this chunk on a broken pipe; keep draining safely.
        continue;
      }
      if (ok === false) {
        draining = true;
        break;
      }
    }

    if (queue.length === 0 && !draining) {
      resolveWaiters();
      finishIfReady();
    }
  }

  if (stream) {
    if (typeof stream.on === "function") {
      stream.on("drain", () => {
        if (ended) return;
        draining = false;
        flush();
      });
      stream.on("error", () => {
        ended = true;
        queue.length = 0;
        draining = false;
        resolveWaiters();
      });
      stream.on("close", () => {
        ended = true;
        queue.length = 0;
        draining = false;
        resolveWaiters();
      });
    }
  }

  return {
    push(data) {
      if (ended) return false;
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      queue.push(chunk);
      flush();
      return true;
    },
    end() {
      if (ended) return;
      endRequested = true;
      finishIfReady();
    },
    drained() {
      if (queue.length === 0 && !draining) return Promise.resolve();
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    get pending() {
      return queue.length;
    },
  };
}

function parseJsonLine(lineBuffer) {
  try {
    const text = lineBuffer.toString("utf8").trim();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function forEachMessage(parsed, callback) {
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object") callback(item);
    }
  } else if (parsed && typeof parsed === "object") {
    callback(parsed);
  }
}

function parseTimeoutMs(env) {
  const raw = env?.OMP_SUGGEST_TIMEOUT_MS;
  if (raw != null && String(raw).trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_SUGGEST_TIMEOUT_MS;
}

function createLinkedAbortController(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;

  const onParentAbort = () => {
    try {
      controller.abort(parentSignal.reason);
    } catch {
      controller.abort();
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      try {
        controller.abort(new Error("prompt suggestion request timed out"));
      } catch {
        controller.abort();
      }
    }, timeoutMs);
  }

  return {
    controller,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

async function requestSuggestion({
  env,
  messages,
  turnSignal,
  fetchImpl,
  debug,
}) {
  const baseUrl = (
    env.OMP_SUGGEST_BASE_URL || DEFAULT_SUGGEST_BASE_URL
  ).replace(/\/+$/, "");
  const url = `${baseUrl}/chat/completions`;
  const model = env.OMP_SUGGEST_MODEL || DEFAULT_SUGGEST_MODEL;
  const apiKey = env.OMP_SUGGEST_API_KEY ?? DEFAULT_SUGGEST_API_KEY;
  const timeoutMs = parseTimeoutMs(env);

  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const { controller, cleanup } = createLinkedAbortController(
    turnSignal,
    timeoutMs,
  );

  const doFetch = async (body) => {
    return fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  };

  try {
    if (turnSignal?.aborted || controller.signal.aborted) return null;

    const body = buildChatCompletionsBody({ model, messages });
    let response;
    try {
      response = await doFetch(body);
    } catch (error) {
      debug(`suggestion fetch failed: ${error?.message || String(error)}`);
      return null;
    }

    if (response.status === 400) {
      try {
        await response.text();
      } catch {
        // Ignore body read failures (e.g. abort).
      }
      if (controller.signal.aborted) return null;

      debug("server returned 400; retrying without reasoning_effort");
      const retryBody = { ...body };
      delete retryBody.reasoning_effort;
      try {
        response = await doFetch(retryBody);
      } catch (error) {
        debug(
          `suggestion retry fetch failed: ${error?.message || String(error)}`,
        );
        return null;
      }
    }

    if (!response.ok) {
      debug(`suggestion server returned HTTP ${response.status}`);
      try {
        await response.text();
      } catch {
        // Ignore.
      }
      return null;
    }

    let text;
    try {
      text = await response.text();
    } catch (error) {
      debug(`suggestion response read failed: ${error?.message || String(error)}`);
      return null;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      debug("suggestion response was not valid JSON");
      return null;
    }

    const message = data?.choices?.[0]?.message;
    let content = message?.content;
    if (Array.isArray(content)) {
      content = content
        .map((part) =>
          typeof part === "string"
            ? part
            : part && typeof part.text === "string"
              ? part.text
              : "",
        )
        .join("");
    }
    if (typeof content !== "string" || !content.trim()) {
      if (message?.reasoning_content) {
        debug(
          "suggestion model returned empty content with reasoning_content (token budget likely spent on reasoning)",
        );
      }
      return null;
    }
    if (controller.signal.aborted || turnSignal?.aborted) return null;
    return content;
  } finally {
    cleanup();
  }
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function resolveBinaryPath(target, pathEnv = process.env.PATH || "") {
  if (!target || typeof target !== "string") return null;
  if (target.includes("/") || target.includes(path.sep)) {
    return safeRealpath(target);
  }
  const dirs = String(pathEnv)
    .split(path.delimiter)
    .filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, target);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const resolved = safeRealpath(candidate);
      if (resolved) return resolved;
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
}

export function resolveNonSelfBinary(
  name,
  { pathEnv = process.env.PATH || "", selfRealpaths = [] } = {},
) {
  const selfSet = new Set(selfRealpaths.filter(Boolean));
  const dirs = String(pathEnv)
    .split(path.delimiter)
    .filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const resolved = safeRealpath(candidate);
      if (resolved && !selfSet.has(resolved)) return candidate;
    } catch {
      // Keep scanning PATH.
    }
  }
  return null;
}

const FAST_PATH_MIN_BYTES = 4096;
const CLIENT_INTEREST_TOKENS = [
  Buffer.from("initialize", "utf8"),
  Buffer.from("session/", "utf8"),
];
const AGENT_UPDATE_TOKEN = Buffer.from("session/update", "utf8");
const AGENT_RESULT_TOKENS = [
  Buffer.from('"result"', "utf8"),
  Buffer.from('"error"', "utf8"),
];

function shouldParseClientLine(lineBuffer) {
  if (lineBuffer.length < FAST_PATH_MIN_BYTES) return true;
  return CLIENT_INTEREST_TOKENS.some((token) => lineBuffer.includes(token));
}

function shouldParseAgentLine(lineBuffer, hasPendingPrompts) {
  if (lineBuffer.length < FAST_PATH_MIN_BYTES) return true;
  if (lineBuffer.includes(AGENT_UPDATE_TOKEN)) return true;
  if (!hasPendingPrompts) return false;
  return AGENT_RESULT_TOKENS.some((token) => lineBuffer.includes(token));
}

/**
 * Start the transparent ACP proxy. Returns a promise resolving to
 * `{ exitCode, signal }`.
 */
export function runProxy({
  env = process.env,
  realBin = env.ACP_REAL_BIN || env.OMP_REAL_BIN || DEFAULT_OMP_BIN,
  args = process.argv.slice(2),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  proc = process,
  spawnImpl = spawn,
  fetchImpl = globalThis.fetch,
  drainTimeoutMs = 2000,
} = {}) {
  const wrapperName = env.ACP_WRAPPER_NAME || "omp";
  const logPrefix = `[${wrapperName}-acp-wrapper]`;
  const debugEnabled = env.OMP_SUGGEST_DEBUG === "1" || env.ACP_SUGGEST_DEBUG === "1";
  const debug = (message) => {
    if (!debugEnabled) return;
    try {
      stderr.write(`${logPrefix} ${message}\n`);
    } catch {
      // Ignore stderr failures.
    }
  };

  if (stderr && typeof stderr.on === "function") {
    stderr.on("error", () => {});
  }

  const currentDepth = Number.parseInt(env[WRAPPER_DEPTH_ENV] || "0", 10);
  const nextDepth = Number.isFinite(currentDepth) && currentDepth > 0 ? currentDepth + 1 : 1;
  const childEnv = { ...env, [WRAPPER_DEPTH_ENV]: String(nextDepth) };
  delete childEnv.ACP_REAL_BIN;
  delete childEnv.ACP_WRAPPER_NAME;
  delete childEnv.ACP_WRAPPER_SELF;
  const child = spawnImpl(realBin, args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "inherit"],
  });

  const sessions = new Map();
  const pendingPrompts = new Map();
  const activeControllers = new Set();
  const inflightSuggestions = new Set();
  let clientSupportsPromptSuggestions = false;
  let shuttingDown = false;
  let exitInfo = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const settleExit = (info) => {
    if (exitInfo) return;
    exitInfo = info;
    resolveExit(info);
  };

  child.on("error", (error) => {
    if (child.pid == null) {
      settleExit({ error });
    } else {
      debug(`child process error while running: ${error?.message || String(error)}`);
    }
  });
  child.once("close", (code, signal) => settleExit({ code, signal }));

  const childStdin = child.stdin;
  const childStdout = child.stdout;
  const stdinWriter = createBufferedWriter(childStdin);
  const stdoutWriter = createBufferedWriter(stdout);

  const getOrCreateSession = (sessionId) => {
    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        turnGen: 0,
        history: [],
        currentAssistantText: "",
        currentTools: [],
        replayRole: null,
        pendingPromptKeys: new Set(),
        suggestionController: null,
      };
      sessions.set(sessionId, session);
    }
    return session;
  };

  const hasPendingPrompt = (session) => session.pendingPromptKeys.size > 0;

  const abortSessionSuggestion = (session) => {
    if (!session) return;
    const controller = session.suggestionController;
    session.suggestionController = null;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
    }
  };

  const appendReplay = (session, role, text) => {
    if (typeof text !== "string" || text.length === 0) return;
    const last = session.history[session.history.length - 1];
    if (session.replayRole === role && last && last.role === role) {
      last.text = appendCappedText(last.text, text, MAX_ASSISTANT_TURN_CHARS);
    } else {
      session.history.push({
        role,
        text: appendCappedText("", text, MAX_ASSISTANT_TURN_CHARS),
      });
      session.replayRole = role;
    }
    session.history = trimHistory(session.history);
  };

  const launchSuggestion = ({
    sessionId,
    session,
    turnController,
    capturedTurnGen,
  }) => {
    const messages = buildSuggestionMessages(session.history);
    if (messages.length < 2) {
      activeControllers.delete(turnController);
      if (session.suggestionController === turnController) {
        session.suggestionController = null;
      }
      return;
    }
    let promise = null;
    promise = (async () => {
      try {
        const raw = await requestSuggestion({
          env,
          messages,
          turnSignal: turnController.signal,
          fetchImpl,
          debug,
        });
        if (raw == null) return;
        const suggestion = sanitizeSuggestion(raw);
        if (!suggestion) return;

        if (
          shuttingDown ||
          turnController.signal.aborted ||
          session.turnGen !== capturedTurnGen ||
          !sessions.has(sessionId)
        ) {
          return;
        }

        const line = buildSuggestionUpdateLine(sessionId, suggestion);
        stdoutWriter.push(Buffer.from(line, "utf8"));
        debug(`emitted suggestion for session ${String(sessionId)}`);
      } catch (error) {
        debug(`suggestion generation failed: ${error?.message || String(error)}`);
      } finally {
        activeControllers.delete(turnController);
        if (promise) inflightSuggestions.delete(promise);
        if (session.suggestionController === turnController) {
          session.suggestionController = null;
        }
      }
    })();
    inflightSuggestions.add(promise);
  };

  const handleClientMessage = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method !== "string") return;

    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    if (msg.method === "initialize") {
      clientSupportsPromptSuggestions =
        params.clientCapabilities?.session?.promptSuggestions != null ||
        params.capabilities?.session?.promptSuggestions != null;
      debug(
        `initialize: promptSuggestions=${clientSupportsPromptSuggestions}`,
      );
      return;
    }

    if (msg.method === "session/load" || msg.method === "session/resume") {
      const sessionId = params.sessionId;
      if (sessionId == null) return;
      const session = sessions.get(sessionId);
      if (session) {
        session.turnGen += 1;
        abortSessionSuggestion(session);
        for (const [key, pending] of pendingPrompts) {
          if (pending.sessionId === sessionId) {
            pendingPrompts.delete(key);
            session.pendingPromptKeys.delete(key);
          }
        }
        session.history = [];
        session.currentAssistantText = "";
        session.currentTools = [];
        session.replayRole = null;
        debug(
          `${msg.method}: reset state for existing session ${String(sessionId)}`,
        );
      }
      return;
    }

    if (msg.method === "session/prompt") {
      if (!("id" in msg)) return;
      const sessionId = params.sessionId;
      if (sessionId == null) return;

      const session = getOrCreateSession(sessionId);
      session.turnGen += 1;
      abortSessionSuggestion(session);

      // Any earlier prompt in this session is superseded by this turn.
      for (const [key, pending] of pendingPrompts) {
        if (pending.sessionId === sessionId) {
          pendingPrompts.delete(key);
          session.pendingPromptKeys.delete(key);
        }
      }

      session.currentAssistantText = "";
      session.currentTools = [];
      session.replayRole = null;

      const userText = extractPromptText(params.prompt);
      if (userText.trim()) {
        session.history.push({ role: "user", text: userText });
        session.history = trimHistory(session.history);
      }

      const idKey = makeIdKey(msg.id);
      pendingPrompts.set(idKey, {
        sessionId,
        turnGen: session.turnGen,
        userText,
      });
      session.pendingPromptKeys.add(idKey);
      debug(
        `session/prompt ${idKey} session=${String(sessionId)} gen=${session.turnGen}`,
      );
      return;
    }

    if (msg.method === "session/cancel") {
      const sessionId = params.sessionId;
      if (sessionId == null) return;
      const session = sessions.get(sessionId);
      if (!session) return;
      session.turnGen += 1;
      abortSessionSuggestion(session);
      debug(`session/cancel session=${String(sessionId)} gen=${session.turnGen}`);
      return;
    }

    if (msg.method === "session/close" || msg.method === "session/delete") {
      const sessionId = params.sessionId;
      if (sessionId == null) return;
      const session = sessions.get(sessionId);
      if (session) {
        session.turnGen += 1;
        abortSessionSuggestion(session);
      }
      sessions.delete(sessionId);
      for (const [key, pending] of pendingPrompts) {
        if (pending.sessionId === sessionId) pendingPrompts.delete(key);
      }
      debug(`session removed (${msg.method}): ${String(sessionId)}`);
    }
  };

  const handleAgentResponse = (msg) => {
    if (!("id" in msg) || "method" in msg) return;
    const idKey = makeIdKey(msg.id);
    const pending = pendingPrompts.get(idKey);
    if (!pending) return;

    pendingPrompts.delete(idKey);
    const { sessionId, turnGen: recordedTurnGen, userText } = pending;
    const session = sessions.get(sessionId);
    if (!session) return;
    session.pendingPromptKeys.delete(idKey);

    // A newer prompt or a cancel superseded this turn; do not touch the
    // current turn state.
    if (session.turnGen !== recordedTurnGen) return;

    const tools = session.currentTools.slice();
    const formattedAssistant = formatAssistantTurn(
      session.currentAssistantText,
      tools,
    );
    if (formattedAssistant) {
      session.history.push({ role: "assistant", text: formattedAssistant });
      session.history = trimHistory(session.history);
    }
    session.currentAssistantText = "";
    session.currentTools = [];
    session.replayRole = null;

    const canSuggest =
      clientSupportsPromptSuggestions &&
      env.OMP_SUGGEST_DISABLED !== "1" &&
      env.ACP_SUGGEST_DISABLED !== "1" &&
      msg.error == null &&
      msg.result?.stopReason === "end_turn" &&
      Boolean(userText && userText.trim()) &&
      Boolean(formattedAssistant) &&
      session.turnGen === recordedTurnGen &&
      sessions.has(sessionId);

    if (!canSuggest) return;
    if (shuttingDown) return;

    abortSessionSuggestion(session);
    const turnController = new AbortController();
    session.suggestionController = turnController;
    activeControllers.add(turnController);
    launchSuggestion({
      sessionId,
      session,
      turnController,
      capturedTurnGen: recordedTurnGen,
    });
  };

  const handleSessionUpdate = (params) => {
    if (!params || typeof params !== "object") return;
    const { sessionId, update } = params;
    if (sessionId == null || !update || typeof update !== "object") return;

    const session = getOrCreateSession(sessionId);
    const pending = hasPendingPrompt(session);

    if (update.sessionUpdate === "user_message_chunk") {
      if (
        !pending &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        appendReplay(session, "user", update.content.text);
      }
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      if (
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        if (pending) {
          session.currentAssistantText = appendCappedText(
            session.currentAssistantText,
            update.content.text,
            MAX_ASSISTANT_TURN_CHARS,
          );
        } else {
          appendReplay(session, "assistant", update.content.text);
        }
      }
      return;
    }

    if (update.sessionUpdate === "tool_call") {
      if (pending && typeof update.title === "string") {
        const title = compactLabel(update.title, 120);
        if (title) {
          session.currentTools.push(title);
          if (session.currentTools.length > MAX_TOOLS_PER_TURN) {
            session.currentTools.splice(
              0,
              session.currentTools.length - MAX_TOOLS_PER_TURN,
            );
          }
        }
      }
    }
  };

  const handleAgentMessage = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.method === "session/update") {
        handleSessionUpdate(msg.params);
      }
      return;
    }
    if ("id" in msg) handleAgentResponse(msg);
  };

  const parentSplitter = createLineSplitter((line) => {
    try {
      if (shouldParseClientLine(line)) {
        const parsed = parseJsonLine(line);
        if (parsed != null) {
          forEachMessage(parsed, (msg) => {
            try {
              handleClientMessage(msg);
            } catch (error) {
              debug(`client message inspect error: ${error?.message || String(error)}`);
            }
          });
        }
      }
    } catch (error) {
      debug(`client line inspect error: ${error?.message || String(error)}`);
    }
    try {
      stdinWriter.push(line);
    } catch {
      // Never crash on forwarding.
    }
  });

  const childSplitter = createLineSplitter((line) => {
    try {
      stdoutWriter.push(line);
    } catch {
      // Never crash on forwarding.
    }
    try {
      if (shouldParseAgentLine(line, pendingPrompts.size > 0)) {
        const parsed = parseJsonLine(line);
        if (parsed != null) {
          forEachMessage(parsed, (msg) => {
            try {
              handleAgentMessage(msg);
            } catch (error) {
              debug(`agent message inspect error: ${error?.message || String(error)}`);
            }
          });
        }
      }
    } catch (error) {
      debug(`agent line inspect error: ${error?.message || String(error)}`);
    }
  });

  // Read parent stdin (already raw bytes from the ACP client).
  const parentLoop = (async () => {
    try {
      for await (const chunk of stdin) {
        if (shuttingDown) break;
        try {
          parentSplitter.push(
            Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"),
          );
        } catch {
          // Ignore splitter errors.
        }
      }
    } catch {
      // Ignore stream read errors.
    } finally {
      try {
        if (!shuttingDown) parentSplitter.flush();
      } catch {
        // Ignore.
      }
      try {
        stdinWriter.end();
      } catch {
        // Ignore.
      }
    }
  })();

  // Read child stdout and forward verbatim.
  const childStdoutLoop = (async () => {
    if (!childStdout) return;
    try {
      for await (const chunk of childStdout) {
        try {
          childSplitter.push(
            Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"),
          );
        } catch {
          // Ignore splitter errors.
        }
      }
    } catch {
      // Ignore stream errors (child may have exited).
    } finally {
      try {
        childSplitter.flush();
      } catch {
        // Ignore.
      }
    }
  })();

  const lastSignalTime = new Map();
  const signalHandlers = new Map();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const handler = () => {
      if (shuttingDown) return;
      const now = Date.now();
      const prev = lastSignalTime.get(sig) ?? 0;
      if (now - prev < 100) return;
      lastSignalTime.set(sig, now);
      try {
        child.kill(sig);
      } catch {
        // Child already gone.
      }
    };
    signalHandlers.set(sig, handler);
    try {
      proc.on(sig, handler);
    } catch {
      // Ignore if signal registration is not supported.
    }
  }

  return exitPromise.then(async (info) => {
    shuttingDown = true;

    for (const [sig, handler] of signalHandlers) {
      try {
        proc.removeListener(sig, handler);
      } catch {
        // Ignore.
      }
    }

    for (const session of sessions.values()) {
      abortSessionSuggestion(session);
    }
    for (const controller of activeControllers) {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
    }
    activeControllers.clear();

    try {
      stdinWriter.end();
    } catch {
      // Ignore.
    }
    try {
      if (typeof stdin.pause === "function") stdin.pause();
      if (typeof stdin.unref === "function") stdin.unref();
    } catch {
      // Ignore.
    }

    try {
      await childStdoutLoop;
    } catch {
      // Ignore.
    }
    try {
      let timer;
      await Promise.race([
        stdoutWriter.drained(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, drainTimeoutMs);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    } catch {
      // Ignore.
    }

    // If the parent never ended stdin, release it so the wrapper can exit.
    try {
      if (stdin && typeof stdin.destroy === "function" && !stdin.destroyed) {
        stdin.destroy();
      }
    } catch {
      // Ignore.
    }

    let exitCode = 1;
    let signal = null;
    if (info?.error) {
      try {
        stderr.write(
          `${logPrefix} failed to start ${wrapperName} (${realBin}): ${info.error.message || info.error}\n`,
        );
      } catch {
        // Ignore.
      }
      exitCode = 1;
    } else if (info) {
      if (info.code != null) {
        exitCode = info.code;
      } else if (info.signal) {
        signal = info.signal;
        const signalNumber = os.constants.signals[info.signal];
        exitCode = signalNumber ? 128 + signalNumber : 1;
      }
    }
    debug(`exiting with code ${exitCode}${signal ? ` signal=${signal}` : ""}`);
    return { exitCode, signal };
  });
}

export async function startProxy(options = {}) {
  const { exitCode } = await runProxy(options);
  return exitCode;
}

export async function main() {
  const wrapperName = process.env.ACP_WRAPPER_NAME || "omp";
  const logPrefix = `[${wrapperName}-acp-wrapper]`;

  const depth = Number.parseInt(process.env[WRAPPER_DEPTH_ENV] || "0", 10);
  if (Number.isFinite(depth) && depth >= MAX_WRAPPER_DEPTH) {
    process.stderr.write(
      `${logPrefix} refusing to spawn self (${WRAPPER_DEPTH_ENV}=${depth} reached limit ${MAX_WRAPPER_DEPTH})\n`,
    );
    process.exitCode = 1;
    return;
  }

  const wrapperModulePath = fileURLToPath(import.meta.url);
  const wrapperDir = path.dirname(wrapperModulePath);
  const selfCandidates = [
    path.join(wrapperDir, "omp"),
    path.join(wrapperDir, "agy"),
    wrapperModulePath,
    process.env.ACP_WRAPPER_SELF,
  ]
    .filter((candidate) => typeof candidate === "string" && candidate.length > 0)
    .map((candidate) => safeRealpath(candidate))
    .filter(Boolean);

  const explicitBin = process.env.ACP_REAL_BIN || process.env.OMP_REAL_BIN;
  let realBin = explicitBin || DEFAULT_OMP_BIN;
  if (!explicitBin && !safeRealpath(realBin)) {
    realBin =
      resolveNonSelfBinary("omp", {
        pathEnv: process.env.PATH,
        selfRealpaths: selfCandidates,
      }) || DEFAULT_OMP_BIN;
  }

  const realBinReal = resolveBinaryPath(realBin, process.env.PATH);

  if (realBinReal && selfCandidates.includes(realBinReal)) {
    process.stderr.write(
      `${logPrefix} refusing to spawn self (target resolves to wrapper: ${realBin})\n`,
    );
    process.exitCode = 1;
    return;
  }

  try {
    const { exitCode, signal } = await runProxy({
      realBin,
      args: process.argv.slice(2),
      env: process.env,
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      proc: process,
    });
    if (signal) {
      try {
        process.kill(process.pid, signal);
        return;
      } catch {
        // Fall through to exitCode if re-raising fails.
      }
    }
    process.exitCode = exitCode;
  } catch (error) {
    try {
      process.stderr.write(
        `${logPrefix} fatal error: ${error?.message || String(error)}\n`,
      );
    } catch {
      // Ignore.
    }
    process.exitCode = 1;
  }
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    const argvPath = safeRealpath(path.resolve(process.argv[1]));
    const modulePath = safeRealpath(fileURLToPath(import.meta.url));
    return Boolean(argvPath && modulePath && argvPath === modulePath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await main();
}

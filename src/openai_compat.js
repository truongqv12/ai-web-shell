/**
 * OpenAI-Compatible HTTP API layer (/v1/models, /v1/chat/completions) for AI Web Shell.
 *
 * Primary backend: AI Studio (Google AI Pro/Ultra subscription quota, exact token usage,
 * native system instructions, 15 live chat models). Also supports gemini/* and chatgpt/*
 * explicitly or via opt-in fallback (x-ai-fallback header or openai.json fallback).
 *
 * Architecture (v2 — True Real-Time SSE + Parallel Multi-Session on 1 Account):
 *  - Real-time Token SSE: streams `reasoning_content` and `content` tokens live as AI Studio's
 *    GenerateContent RPC produces each JSPB chunk (no more waiting for full completion before streaming).
 *  - Smart Streaming Tool-Call & Stop Filter: streams prose live right up to `<tool_call>` tags
 *    or `stop` sequences without ever leaking raw `<tool_call>` XML into `delta.content`.
 *  - Parallel Multi-Slot & Multi-Conversation LRU Prefix Cache: up to 20 concurrent conversations
 *    cached per account (paired with AIStudioChat's parallel BrowserWindow slot pool), so multiple
 *    Pi / OpenCode / Hermes / IDE agents run concurrently on 1 Google account without waiting for
 *    each other or evicting each other's warm chat tab.
 *  - Instant Abort Propagation: client TCP disconnect aborts the upstream slot XHR/Stop button immediately.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { normalizeModel, isChatModel } = require("./providers/aistudio_chat_manager");

const COOLDOWN_MS = 15 * 60 * 1000;
const PREFIX_TTL_MS = 30 * 60 * 1000;
const MAX_PREFIX_CONVS_PER_ACCOUNT = 20;
const KEEPALIVE_MS = 8 * 1000;
const SSE_INITIAL_FLUSH_MS = 2200;
const DEFAULT_MAX_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.AI_AISTUDIO_MAX_SLOTS || 4)));

const AISTUDIO_ALIASES = new Set([
  "neon",
  "helium",
  "hydrogen",
  "carbon",
  "flash",
  "flash-lite",
  "pro",
]);

const STATIC_GEMINI_MODELS = ["gemini/carbon", "gemini/neon", "gemini/helium", "gemini/auto"];
const STATIC_CHATGPT_MODELS = ["chatgpt/gpt-6.2", "chatgpt/gpt-6", "chatgpt/gpt-5.6-sol"];
const STATIC_AISTUDIO_FALLBACK = [
  "aistudio/helium",
  "aistudio/neon",
  "aistudio/carbon",
  "aistudio/gemini-helium",
  "aistudio/gemini-4-neon",
  "aistudio/gemini-4-carbon",
  "aistudio/gemini-3.8-flash",
  "aistudio/gemini-3.1-pro-preview",
  "aistudio/gemini-flash-latest",
  "aistudio/gemini-pro-latest",
];

// ------------------------------------------------------------------ Config & Key Store

function createOpenAIConfigStore(userDataDir) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const keyPath = path.join(userDataDir, "openai.key");
  const configPath = path.join(userDataDir, "openai.json");
  let cachedKey = null;
  let cachedConfig = null;

  function ensureKey() {
    if (process.env.AI_OPENAI_API_KEY && process.env.AI_OPENAI_API_KEY.trim()) {
      return process.env.AI_OPENAI_API_KEY.trim();
    }
    if (cachedKey) return cachedKey;
    try {
      if (fs.existsSync(keyPath)) {
        const k = fs.readFileSync(keyPath, "utf-8").trim();
        if (k) {
          cachedKey = k;
          return k;
        }
      }
    } catch {}
    const k = `sk-aiws-${crypto.randomBytes(24).toString("hex")}`;
    fs.writeFileSync(keyPath, k, { encoding: "utf-8", mode: 0o600 });
    cachedKey = k;
    return k;
  }

  function rotateKey() {
    const k = `sk-aiws-${crypto.randomBytes(24).toString("hex")}`;
    fs.writeFileSync(keyPath, k, { encoding: "utf-8", mode: 0o600 });
    cachedKey = k;
    return k;
  }

  function getConfig() {
    if (cachedConfig) return { ...cachedConfig };
    const def = {
      enabled: true,
      autostart: false,
      fallback: "",
      max_concurrency_per_account: DEFAULT_MAX_CONCURRENCY,
    };
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
        const mc = Number(parsed.max_concurrency_per_account);
        cachedConfig = {
          ...def,
          ...parsed,
          enabled: parsed.enabled !== false,
          max_concurrency_per_account: Number.isFinite(mc) && mc >= 1 ? Math.min(8, Math.floor(mc)) : def.max_concurrency_per_account,
        };
        return { ...cachedConfig };
      }
    } catch {}
    cachedConfig = def;
    return { ...cachedConfig };
  }

  function setConfig(patch = {}) {
    const cur = getConfig();
    const next = { ...cur };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (typeof patch.autostart === "boolean") next.autostart = patch.autostart;
    if (typeof patch.fallback === "string") next.fallback = patch.fallback.trim();
    if (patch.max_concurrency_per_account !== undefined) {
      const mc = Number(patch.max_concurrency_per_account);
      if (Number.isFinite(mc) && mc >= 1) next.max_concurrency_per_account = Math.min(8, Math.floor(mc));
    }
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2), { encoding: "utf-8", mode: 0o600 });
    cachedConfig = next;
    return { ...next };
  }

  return { keyPath, configPath, ensureKey, rotateKey, getConfig, setConfig };
}

// ------------------------------------------------------------------ Helpers

function sha256(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 24);
}

function canonicalTextForHash(s) {
  return String(s || "").replace(/\r\n/g, "\n").trim();
}

function openaiBaseHeaders(extra = {}) {
  return {
    "x-request-id": `req_${crypto.randomBytes(12).toString("hex")}`,
    "openai-version": "2020-10-01",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers":
      "x-request-id, x-aiws-provider, x-aiws-account, x-aiws-reused, x-aiws-slot, retry-after",
    ...extra,
  };
}

function sendOpenAIError(res, status, message, type = "api_error", code = null, param = null, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify({
    error: {
      message: String(message || "Unknown error"),
      type,
      param,
      code: code || type,
    },
  });
  const headers = openaiBaseHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...(status === 429 ? { "Retry-After": "60" } : {}),
    ...extraHeaders,
  });
  res.writeHead(status, headers);
  res.end(body);
}

function sendOpenAIJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    openaiBaseHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      ...extraHeaders,
    })
  );
  res.end(body);
}

/**
 * Parse OpenAI model string: `[<account>@][<provider>/]<model>[:<effort>]`
 */
function parseModelSpec(rawModel, bodyEffort = "", headerAccount = "") {
  let s = String(rawModel || "").trim();
  if (!s) s = "aistudio/helium";

  let account = String(headerAccount || "").trim();
  const atIdx = s.indexOf("@");
  if (atIdx > 0) {
    account = s.slice(0, atIdx).trim();
    s = s.slice(atIdx + 1).trim();
  }

  let effort = String(bodyEffort || "").trim().toLowerCase();
  const colonIdx = s.lastIndexOf(":");
  if (colonIdx > 0) {
    const tail = s.slice(colonIdx + 1).trim().toLowerCase();
    if (/^(minimal|low|medium|high|xhigh|max|instant)$/.test(tail)) {
      effort = tail;
      s = s.slice(0, colonIdx).trim();
    }
  }

  let provider = "";
  let model = s;
  const slashIdx = s.indexOf("/");
  if (slashIdx > 0) {
    const p = s.slice(0, slashIdx).trim().toLowerCase();
    if (["aistudio", "gemini", "chatgpt"].includes(p)) {
      provider = p;
      model = s.slice(slashIdx + 1).trim();
    }
  }

  if (!provider) {
    const low = model.toLowerCase();
    if (/^gpt-/.test(low)) provider = "chatgpt";
    else if (AISTUDIO_ALIASES.has(low) || /^gemini-|^gemma-/.test(low)) provider = "aistudio";
    else provider = "aistudio";
  }

  return {
    account,
    provider,
    model,
    normalizedModel: provider === "aistudio" ? normalizeModel(model) : model,
    effort,
  };
}

// ------------------------------------------------------------------ Message & Multimodal Normalization

function decodeDataUrlToTempFile(dataUrl) {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(String(dataUrl || "").trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const extMap = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "application/pdf": ".pdf",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "text/plain": ".txt",
  };
  const ext = extMap[mime] || ".bin";
  const dir = path.join(os.tmpdir(), "aiws-openai-uploads");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `upload_${Date.now()}_${crypto.randomBytes(6).toString("hex")}${ext}`);
  const buf = Buffer.from(m[2], "base64");
  fs.writeFileSync(fp, buf);
  return { path: fp, hash: sha256(buf) };
}

function normalizeMessageContent(content, tempFiles) {
  if (content === null || content === undefined) return { text: "", fileHashes: [] };
  if (typeof content === "string") return { text: content, fileHashes: [] };
  if (!Array.isArray(content)) return { text: String(content), fileHashes: [] };

  const textParts = [];
  const fileHashes = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" || part.type === "input_text") {
      if (part.text) textParts.push(String(part.text));
    } else if (part.type === "image_url" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
      if (url && /^data:/i.test(url)) {
        const saved = decodeDataUrlToTempFile(url);
        if (saved) {
          tempFiles.push(saved.path);
          fileHashes.push(saved.hash);
        }
      } else if (url) {
        textParts.push(`[Image URL: ${url}]`);
      }
    } else if (part.type === "file" && part.file?.file_data) {
      const saved = decodeDataUrlToTempFile(part.file.file_data);
      if (saved) {
        tempFiles.push(saved.path);
        fileHashes.push(saved.hash);
      }
    }
  }
  return { text: textParts.join("\n"), fileHashes };
}

function sortJsonKeysDeep(val) {
  if (Array.isArray(val)) return val.map(sortJsonKeysDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) out[k] = sortJsonKeysDeep(val[k]);
    return out;
  }
  return val;
}

function canonicalizeToolCalls(tcs) {
  if (!Array.isArray(tcs) || !tcs.length) return null;
  return tcs.map((tc) => {
    const fn = tc?.function || tc?.custom || {};
    let args = fn.arguments ?? fn.input ?? "";
    if (typeof args === "string") {
      try {
        args = JSON.stringify(sortJsonKeysDeep(JSON.parse(args)));
      } catch {
        args = args.trim();
      }
    } else {
      args = JSON.stringify(sortJsonKeysDeep(args));
    }
    return { name: String(fn.name || ""), arguments: args };
  });
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw Object.assign(new Error("`messages` must be a non-empty array"), { status: 400, type: "invalid_request_error" });
  }
  const systemParts = [];
  const turns = [];
  const tempFiles = [];
  let sawConversationTurn = false;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user").toLowerCase();
    if (role === "system" || role === "developer") {
      const { text } = normalizeMessageContent(msg.content, tempFiles);
      if (!text.trim()) continue;
      if (!sawConversationTurn) {
        // Leading system/developer instructions stay in native AI Studio System Instructions
        systemParts.push(text.trim());
      } else {
        // Mid-conversation system updates (injected by Pi / Cline / Roo Code / OpenCode) stay
        // in chronological turn order so they don't mutate systemHash and break Prefix Reuse!
        const sysTurnText = `[System Instruction Update]\n${text.trim()}`;
        const turn = {
          role: "user",
          text: sysTurnText,
          name: "",
          tool_call_id: "",
          tool_calls: null,
          files: [],
          fileHashes: [],
        };
        turn.hash = sha256(JSON.stringify({ r: "sys_update", t: canonicalTextForHash(sysTurnText) }));
        turns.push(turn);
      }
      continue;
    }

    sawConversationTurn = true;
    const { text, fileHashes } = normalizeMessageContent(msg.content, tempFiles);
    const turnFiles = fileHashes.length ? tempFiles.slice(tempFiles.length - fileHashes.length) : [];
    const turn = {
      role,
      text,
      name: msg.name ? String(msg.name) : "",
      tool_call_id: msg.tool_call_id ? String(msg.tool_call_id) : "",
      tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : null,
      files: turnFiles,
      fileHashes,
    };
    turn.hash = sha256(
      JSON.stringify({
        r: turn.role,
        t: canonicalTextForHash(turn.text),
        id: turn.tool_call_id,
        tc: canonicalizeToolCalls(turn.tool_calls),
        f: turn.fileHashes,
      })
    );
    turns.push(turn);
  }

  return {
    systemText: systemParts.join("\n\n"),
    turns,
    tempFiles,
  };
}

// ------------------------------------------------------------------ Tool-Call Shim & Response Format

/** Keep system tool schema stable across tool_choice changes so Round 2+ of tool loops hits Prefix Reuse. */
function buildToolSystemPrompt(tools, parallelToolCalls) {
  if (!Array.isArray(tools) || tools.length === 0) return "";

  const defs = tools
    .filter((t) => t && ((t.type === "function" && t.function?.name) || (t.type === "custom" && t.custom?.name)))
    .map((t) => {
      if (t.type === "custom" && t.custom) {
        return {
          name: t.custom.name,
          description: t.custom.description || "",
          parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
        };
      }
      return {
        name: t.function.name,
        description: t.function.description || "",
        parameters: t.function.parameters || { type: "object", properties: {} },
      };
    });
  if (!defs.length) return "";

  const parallelRule =
    parallelToolCalls === false
      ? "Call at most ONE tool per turn."
      : "If multiple independent tool calls are needed, you may emit multiple <tool_call> blocks in one response.";

  return [
    "# Tool Calling Protocol",
    "You may either answer the user directly OR call one or more of the tools below when needed.",
    parallelRule,
    'To call a tool, output ONLY valid JSON inside <tool_call>...</tool_call> tags with exact keys "name" and "arguments" (an object):',
    '<tool_call>{"name":"tool_name","arguments":{"param":"value"}}</tool_call>',
    "Do NOT wrap <tool_call> in markdown code fences. When a tool result is provided later inside <tool_result>...</tool_result>, use it to continue.",
    "",
    "Available tools (JSON):",
    JSON.stringify(defs),
  ].join("\n");
}

function buildToolChoiceDirective(toolChoice) {
  if (toolChoice === "none") {
    return "[Directive: Do NOT call any tools or emit <tool_call> tags in this turn. Answer directly in plain text.]";
  }
  if (toolChoice === "required") {
    return "[Directive: You MUST call at least one available tool in this turn using <tool_call>{...}</tool_call>.]";
  }
  if (toolChoice && typeof toolChoice === "object" && toolChoice.function?.name) {
    return `[Directive: You MUST call the tool named "${toolChoice.function.name}" in this turn using <tool_call>{...}</tool_call>.]`;
  }
  return "";
}

function buildResponseFormatPrompt(responseFormat) {
  if (!responseFormat || typeof responseFormat !== "object") return "";
  if (responseFormat.type === "json_object") {
    return "Output ONLY a single valid JSON object. Do not include markdown fences or any text outside the JSON.";
  }
  if (responseFormat.type === "json_schema" && responseFormat.json_schema) {
    const name = responseFormat.json_schema.name || "response";
    const schema = JSON.stringify(responseFormat.json_schema.schema || {});
    return `Output ONLY valid JSON conforming strictly to schema "${name}":\n${schema}\nDo not include markdown fences or any text outside the JSON.`;
  }
  return "";
}

function formatSingleTurn(turn) {
  if (turn.role === "tool") {
    const attrs = [
      turn.tool_call_id ? `id="${turn.tool_call_id}"` : "",
      turn.name ? `name="${turn.name}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `<tool_result${attrs ? " " + attrs : ""}>\n${turn.text}\n</tool_result>`;
  }
  if (turn.role === "assistant" && turn.tool_calls && turn.tool_calls.length) {
    const calls = turn.tool_calls
      .map((tc) => {
        const fn = tc.function || tc.custom || {};
        let args = fn.arguments ?? fn.input;
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {}
        }
        return `<tool_call>${JSON.stringify({ name: fn.name || "", arguments: args ?? {} })}</tool_call>`;
      })
      .join("\n");
    return [turn.text, calls].filter(Boolean).join("\n");
  }
  return turn.text;
}

function formatTurnsForPrompt(turns, isDelta = false) {
  if (turns.length === 1 && turns[0].role === "user" && !isDelta) {
    return turns[0].text;
  }
  if (isDelta) {
    if (turns.length === 1 && turns[0].role === "user") return turns[0].text;
    return turns.map((t) => formatSingleTurn(t)).join("\n\n");
  }
  return turns
    .map((t) => {
      const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User";
      return `[${label}]\n${formatSingleTurn(t)}`;
    })
    .join("\n\n");
}

/** Find end index (exclusive) of balanced JSON `{...}` or `[...]` starting at `openIdx` (respects strings & escapes). */
function findBalancedJsonEnd(str, openIdx) {
  const openCh = str[openIdx];
  const closeCh = openCh === "[" ? "]" : "}";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === openCh) depth++;
      else if (ch === closeCh) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  }
  return -1;
}

/**
 * Parse `<tool_call>{...}</tool_call>` (or `<tool_call>[...]</tool_call>`) blocks from model output.
 * Resilient to literal `</tool_call>` inside JSON string values, markdown fences, and unclosed tags.
 */
function parseToolCalls(rawText, tools = [], { parallelToolCalls = true } = {}) {
  const text = String(rawText || "");
  if (!tools || !tools.length || !text.includes("<tool_call>")) {
    return { content: text, tool_calls: [] };
  }

  const allowedNames = new Set(
    tools
      .map((t) => (t?.type === "function" ? t.function?.name : t?.type === "custom" ? t.custom?.name : ""))
      .filter(Boolean)
  );
  const calls = [];
  const ranges = [];

  const openTag = "<tool_call>";
  const closeTag = "</tool_call>";
  let pos = 0;

  while (pos < text.length) {
    const start = text.indexOf(openTag, pos);
    if (start < 0) break;
    const bodyStart = start + openTag.length;

    let scan = bodyStart;
    while (scan < text.length && /\s/.test(text[scan])) scan++;
    if (text.slice(scan, scan + 3) === "```") {
      const nl = text.indexOf("\n", scan);
      if (nl >= 0) scan = nl + 1;
      while (scan < text.length && /\s/.test(text[scan])) scan++;
    }

    let parsedItems = null;
    let blockEnd = -1;

    if (text[scan] === "{" || text[scan] === "[") {
      const jsonEnd = findBalancedJsonEnd(text, scan);
      if (jsonEnd > scan) {
        try {
          const val = JSON.parse(text.slice(scan, jsonEnd));
          parsedItems = Array.isArray(val) ? val : [val];
        } catch {}
        let after = jsonEnd;
        while (after < text.length && /\s/.test(text[after])) after++;
        if (text.slice(after, after + 3) === "```") {
          after += 3;
          while (after < text.length && /\s/.test(text[after])) after++;
        }
        if (text.startsWith(closeTag, after)) {
          blockEnd = after + closeTag.length;
        } else {
          blockEnd = after;
        }
      }
    }

    if (blockEnd < 0) {
      const closeIdx = text.indexOf(closeTag, bodyStart);
      pos = closeIdx >= 0 ? closeIdx + closeTag.length : bodyStart;
      continue;
    }

    let matchedInBlock = false;
    for (const parsed of parsedItems || []) {
      const rawName = parsed && typeof parsed === "object" ? parsed.name || parsed.tool || parsed.function : "";
      if (typeof rawName === "string" && rawName.trim()) {
        const fnName = rawName.trim();
        if (!allowedNames.size || allowedNames.has(fnName)) {
          const rawArgs = parsed.arguments ?? parsed.parameters ?? parsed.args ?? {};
          const argsStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
          calls.push({
            id: `call_${crypto.randomBytes(12).toString("hex")}`,
            type: "function",
            function: {
              name: fnName,
              arguments: argsStr,
            },
          });
          matchedInBlock = true;
        }
      }
    }
    if (matchedInBlock) {
      ranges.push([start, blockEnd]);
    }
    pos = blockEnd;
  }

  if (!calls.length) return { content: text, tool_calls: [] };

  const finalCalls = parallelToolCalls === false ? calls.slice(0, 1) : calls;
  const finalRanges = parallelToolCalls === false ? ranges.slice(0, 1) : ranges;

  let rem = "";
  let cur = 0;
  for (const [s, e] of finalRanges) {
    rem += text.slice(cur, s);
    cur = e;
  }
  rem += text.slice(cur);
  rem = rem.replace(/```(?:xml|json)?\s*```/g, "").trim();

  return {
    content: rem || null,
    tool_calls: finalCalls,
  };
}

function cleanJsonOutput(text, responseFormat) {
  if (!text || !responseFormat || !["json_object", "json_schema"].includes(responseFormat.type)) {
    return text;
  }
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced) return fenced[1].trim();
  return trimmed;
}

function applyStopSequences(text, stop) {
  if (!text || !stop) return text;
  const stops = Array.isArray(stop) ? stop.filter(Boolean).map(String) : [String(stop)];
  let earliest = -1;
  for (const s of stops) {
    if (!s) continue;
    const idx = text.indexOf(s);
    if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx;
  }
  return earliest >= 0 ? text.slice(0, earliest) : text;
}

function mapUsage(rawUsage) {
  const u = rawUsage && typeof rawUsage === "object" ? rawUsage : {};
  const prompt = Math.max(0, Number(u.prompt_tokens || 0));
  const output = Math.max(0, Number(u.output_tokens || u.completion_tokens || 0));
  const thoughts = Math.max(0, Number(u.thought_tokens || 0));
  const completion = output + thoughts;
  const total = Math.max(prompt + completion, Number(u.total_tokens || 0));
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: thoughts },
  };
}

// ------------------------------------------------------------------ Live Streaming SSE Controller

function writeSseChunk(res, obj) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function writeSseError(res, errObj) {
  if (res.writableEnded || res.destroyed) return;
  // `event: error` + `{ error: ... }` satisfies OpenAI JS/Python SDKs (`sse.event === 'error'` & `data.error`),
  // Vercel AI SDK, Pi, OpenCode, and Hermes simultaneously.
  res.write(`event: error\ndata: ${JSON.stringify({ error: errObj })}\n\n`);
}

/**
 * Compute how many trailing chars of `str` must be held back during live streaming so we never:
 *  - leak `<tool_call>` or an opening ```xml / ```json fence right before `<tool_call>`
 *  - leak trailing whitespace before `<tool_call>` (preserving exact match with trimmed `parseToolCalls.content`)
 *  - cross a partial `stop` sequence boundary
 */
function computeSafeFlushEnd(str, { hasActiveTools, stops, maxStopLen, isJsonFormat }) {
  let limit = str.length;

  // Hold back partial stop sequence window
  if (maxStopLen > 1) {
    limit = Math.min(limit, Math.max(0, str.length - (maxStopLen - 1)));
  }

  if (isJsonFormat) {
    // Hold back potential closing ``` fence + trailing whitespace
    const fenceTail = /\s*`{1,3}\s*$/.exec(str);
    if (fenceTail) limit = Math.min(limit, fenceTail.index);
  }

  if (hasActiveTools) {
    // Hold back trailing whitespace + optional partial ```xml/json fence + optional partial `<tool_call>` prefix
    const tailMatch = /\s*(?:`{1,3}(?:xml|json)?\s*)?(?:<(?:t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?)?)?$/.exec(
      str.slice(0, limit)
    );
    if (tailMatch && tailMatch[0].length > 0) {
      limit = Math.min(limit, tailMatch.index);
    }
  }

  return Math.max(0, limit);
}

/**
 * Real-time SSE output controller that streams `reasoning_content` and safe `content` deltas
 * immediately as AI Studio generates them, while holding back `<tool_call>` blocks and `stop`
 * sequences so `emittedContent` is guaranteed to remain an exact prefix of `finalContent`.
 */
function createStreamingOutputController({
  res,
  id,
  created,
  model,
  includeUsage,
  tools = [],
  toolChoice = "auto",
  parallelToolCalls = true,
  responseFormat = null,
  stop = null,
  ensureSseStarted,
}) {
  const hasActiveTools = Boolean(tools.length && toolChoice !== "none");
  const isJsonFormat = Boolean(responseFormat && ["json_object", "json_schema"].includes(responseFormat.type));
  const stops = !stop ? [] : (Array.isArray(stop) ? stop : [stop]).filter(Boolean).map(String);
  const maxStopLen = stops.reduce((m, s) => Math.max(m, s.length), 0);
  const rawFastPath = !hasActiveTools && stops.length === 0 && !isJsonFormat;

  const baseChunk = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    system_fingerprint: "fp_aiws",
    ...(includeUsage ? { usage: null } : {}),
  };

  let roleSent = false;
  let streamedThoughtsLen = 0;
  let rawTextAccum = "";
  let emittedContent = "";
  let jsonStartOffset = 0;
  let jsonPrefixResolved = !isJsonFormat;
  let hitToolTag = false;
  let hitStopSeq = false;

  function ensureRoleChunk(forceToolsOnly = null) {
    ensureSseStarted();
    if (roleSent || res.writableEnded || res.destroyed) return;
    roleSent = true;
    // When tools are active (or finalized as tool-only), content: null avoids creating empty text blocks in strict SDKs
    const useNullContent = forceToolsOnly !== null ? forceToolsOnly : hasActiveTools;
    writeSseChunk(res, {
      ...baseChunk,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: useNullContent ? null : "" },
          logprobs: null,
          finish_reason: null,
        },
      ],
    });
  }

  function emitReasoningSlice(slice) {
    if (!slice || res.writableEnded || res.destroyed) return;
    ensureRoleChunk();
    const step = 256;
    for (let i = 0; i < slice.length; i += step) {
      writeSseChunk(res, {
        ...baseChunk,
        choices: [{ index: 0, delta: { reasoning_content: slice.slice(i, i + step) }, logprobs: null, finish_reason: null }],
      });
    }
  }

  function emitContentSlice(slice) {
    if (!slice || res.writableEnded || res.destroyed) return;
    ensureRoleChunk();
    emittedContent += slice;
    const step = 256;
    for (let i = 0; i < slice.length; i += step) {
      writeSseChunk(res, {
        ...baseChunk,
        choices: [{ index: 0, delta: { content: slice.slice(i, i + step) }, logprobs: null, finish_reason: null }],
      });
    }
  }

  function onUpstreamDelta({ thoughtDelta = "", textDelta = "" } = {}) {
    if (res.writableEnded || res.destroyed) return;

    if (thoughtDelta) {
      streamedThoughtsLen += thoughtDelta.length;
      emitReasoningSlice(thoughtDelta);
    }

    if (!textDelta) return;

    if (rawFastPath) {
      rawTextAccum += textDelta;
      emitContentSlice(textDelta);
      return;
    }

    rawTextAccum += textDelta;
    if (hitToolTag || hitStopSeq) return;

    let working = rawTextAccum;

    // 1. Check stop sequences
    if (stops.length) {
      let earliest = -1;
      for (const s of stops) {
        const idx = working.indexOf(s);
        if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx;
      }
      if (earliest >= 0) {
        hitStopSeq = true;
        working = working.slice(0, earliest);
      }
    }

    // 2. Strip leading ```json fence once enough initial chars arrive
    if (!jsonPrefixResolved) {
      const trimmedLead = working.trimStart();
      if (!trimmedLead) return;
      if (trimmedLead.startsWith("`")) {
        const fenceMatch = /^\s*```(?:json)?\s*\n?/i.exec(working);
        if (!fenceMatch && working.length < 20 && !hitStopSeq) return;
        jsonStartOffset = fenceMatch ? fenceMatch[0].length : working.length - trimmedLead.length;
      } else {
        jsonStartOffset = working.length - trimmedLead.length;
      }
      jsonPrefixResolved = true;
    }

    const effective = working.slice(jsonStartOffset);

    // 3. Check if <tool_call> tag has started
    if (hasActiveTools) {
      const tagIdx = effective.indexOf("<tool_call>");
      if (tagIdx >= 0) {
        hitToolTag = true;
        // Strip optional ```xml / ```json fence + trailing whitespace immediately preceding <tool_call>
        const beforeTag = effective.slice(0, tagIdx).replace(/\s*(?:```(?:xml|json)?\s*)?$/i, "");
        if (beforeTag.trim().length > 0 && beforeTag.length > emittedContent.length && beforeTag.startsWith(emittedContent)) {
          emitContentSlice(beforeTag.slice(emittedContent.length));
        }
        return;
      }
      // If nothing emitted yet and effective is only whitespace, wait to see if <tool_call> follows
      if (!emittedContent && !effective.trim()) return;
    }

    // 4. Flush safe prefix immediately in real time
    const safeEnd = hitStopSeq
      ? effective.length
      : computeSafeFlushEnd(effective, { hasActiveTools, stops, maxStopLen, isJsonFormat });

    if (safeEnd > emittedContent.length) {
      const candidate = effective.slice(0, safeEnd);
      if (candidate.startsWith(emittedContent)) {
        emitContentSlice(candidate.slice(emittedContent.length));
      }
    }
  }

  function finalize({ finalContent, thoughts, toolCalls, finishReason, usage }) {
    if (res.writableEnded || res.destroyed) return;
    const hasToolsOnly = Boolean(toolCalls && toolCalls.length && !finalContent && !emittedContent);
    ensureRoleChunk(hasToolsOnly);

    // Emit any remaining thoughts (e.g. non-streaming provider or mock)
    if (thoughts && thoughts.length > streamedThoughtsLen) {
      emitReasoningSlice(thoughts.slice(streamedThoughtsLen));
    }

    // Emit any remaining held-back content tail
    if (finalContent) {
      if (!emittedContent) {
        emitContentSlice(finalContent);
      } else if (finalContent.length > emittedContent.length && finalContent.startsWith(emittedContent)) {
        emitContentSlice(finalContent.slice(emittedContent.length));
      }
    }

    // Emit tool_calls deltas (OpenAI streaming spec: id+name first, then arguments)
    if (toolCalls && toolCalls.length) {
      toolCalls.forEach((tc, idx) => {
        writeSseChunk(res, {
          ...baseChunk,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.function.name, arguments: "" },
                  },
                ],
              },
              logprobs: null,
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, {
          ...baseChunk,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    function: { arguments: tc.function.arguments },
                  },
                ],
              },
              logprobs: null,
              finish_reason: null,
            },
          ],
        });
      });
    }

    // Final finish_reason chunk
    writeSseChunk(res, {
      ...baseChunk,
      choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: finishReason }],
    });

    // Optional usage-only chunk
    if (includeUsage && usage) {
      writeSseChunk(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        system_fingerprint: "fp_aiws",
        choices: [],
        usage,
      });
    }

    res.write("data: [DONE]\n\n");
    res.end();
  }

  return {
    ensureRoleChunk,
    onUpstreamDelta,
    finalize,
    hasEmittedAnything: () => roleSent,
    getEmittedContent: () => emittedContent,
  };
}

// ------------------------------------------------------------------ Main Router Factory

function createOpenAIRouter({ userDataDir, pool, registry, readJsonBody, port, onConfigChanged = () => {} }) {
  const store = createOpenAIConfigStore(userDataDir);
  store.ensureKey();

  const cooldownUntil = new Map(); // accountName -> epochMs
  const inFlight = new Map(); // accountName -> active request count
  // Multi-conversation LRU prefix cache per account:
  // accountName -> Map<convKey, { convKey, chatUrl, navGen, slotId, modelId, effort, systemHash, turnHashes, updatedAt }>
  const prefixCache = new Map();

  function isCoolingDown(accountName) {
    const until = cooldownUntil.get(accountName) || 0;
    if (until > Date.now()) return true;
    if (until) cooldownUntil.delete(accountName);
    return false;
  }

  function markCooldown(accountName, ms = COOLDOWN_MS) {
    cooldownUntil.set(accountName, Date.now() + ms);
  }

  function getGoogleAccounts() {
    const list = registry.list()?.google?.accounts || [];
    return list.map((a) => a.name);
  }

  function hasLiveNavGen(accountName, navGen) {
    if (!navGen) return false;
    try {
      const mgr = pool.peek ? pool.peek("aistudio", accountName) : pool.get("aistudio", accountName);
      const chat = mgr && (mgr._chat || mgr.chat);
      if (!chat) return false;
      if (typeof chat.hasLiveNavGen === "function") {
        return chat.hasLiveNavGen(navGen);
      }
      if (typeof chat._navGen === "number") {
        if (chat._navGen !== navGen) return false;
        if (chat.chatWindow && typeof chat.chatWindow.isDestroyed === "function" && chat.chatWindow.isDestroyed()) return false;
        return true;
      }
      return true;
    } catch {
      return false;
    }
  }

  function getAccountPrefixMap(accountName) {
    let map = prefixCache.get(accountName);
    if (!map) {
      map = new Map();
      prefixCache.set(accountName, map);
    }
    return map;
  }

  /**
   * Find the best (longest prefix) matching conversation among all active conversations cached on `accountName`.
   */
  function findPrefixMatch(accountName, modelId, effort, systemHash, turns) {
    const map = prefixCache.get(accountName);
    if (!map || map.size === 0) return null;
    const now = Date.now();
    let best = null;

    for (const [convKey, entry] of [...map.entries()]) {
      if (now - entry.updatedAt > PREFIX_TTL_MS) {
        map.delete(convKey);
        continue;
      }
      const isLive = hasLiveNavGen(accountName, entry.navGen);
      if (!entry.chatUrl && !isLive) {
        map.delete(convKey);
        continue;
      }
      if (entry.modelId !== modelId || entry.effort !== effort || entry.systemHash !== systemHash) {
        continue;
      }
      const k = entry.turnHashes.length;
      if (k === 0 || turns.length <= k) continue;

      let matches = true;
      for (let i = 0; i < k; i++) {
        if (turns[i].hash !== entry.turnHashes[i]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;

      if (
        !best ||
        k > best.matchedLen ||
        (k === best.matchedLen && isLive && !best.isLive) ||
        (k === best.matchedLen && isLive === best.isLive && entry.updatedAt > best.updatedAt)
      ) {
        best = {
          convKey,
          chatUrl: entry.chatUrl || "",
          navGen: isLive ? entry.navGen || 0 : 0,
          slotId: entry.slotId ?? null,
          deltaTurns: turns.slice(k),
          matchedLen: k,
          isLive,
          updatedAt: entry.updatedAt,
        };
      }
    }

    if (map.size === 0) prefixCache.delete(accountName);
    return best;
  }

  function deletePrefixEntry(accountName, convKey) {
    const map = prefixCache.get(accountName);
    if (!map) return;
    if (convKey) map.delete(convKey);
    else map.clear();
    if (map.size === 0) prefixCache.delete(accountName);
  }

  function savePrefixEntry(
    accountName,
    { convKey = "", chatUrl = "", navGen = 0, slotId = null, modelId, effort, systemHash, turns, assistantText, assistantToolCalls }
  ) {
    if (!chatUrl && !navGen) return null;
    const map = getAccountPrefixMap(accountName);
    const key = convKey || `conv_${crypto.randomBytes(8).toString("hex")}`;
    const assistantTurnHash = sha256(
      JSON.stringify({
        r: "assistant",
        t: canonicalTextForHash(assistantText || ""),
        id: "",
        tc: canonicalizeToolCalls(assistantToolCalls),
        f: [],
      })
    );
    // Refresh insertion order for LRU
    if (map.has(key)) map.delete(key);
    map.set(key, {
      convKey: key,
      chatUrl: chatUrl || "",
      navGen: navGen || 0,
      slotId,
      modelId,
      effort,
      systemHash,
      turnHashes: [...turns.map((t) => t.hash), assistantTurnHash],
      updatedAt: Date.now(),
    });
    while (map.size > MAX_PREFIX_CONVS_PER_ACCOUNT) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
    return key;
  }

  function pickAccountOrder(requestedAccount, modelId, effort, systemHash, turns, maxConcurrency) {
    if (requestedAccount) return [requestedAccount];
    const all = getGoogleAccounts();
    if (!all.length) return ["main"];

    const active = all.filter((a) => !isCoolingDown(a));
    if (!active.length) return [];

    // 1. Prefer an account with available parallel slot capacity that has a prefix-reuse hit
    const reuseWinner = active.find(
      (a) => (inFlight.get(a) || 0) < maxConcurrency && findPrefixMatch(a, modelId, effort, systemHash, turns)
    );
    const rest = active
      .filter((a) => a !== reuseWinner)
      .sort((a, b) => (inFlight.get(a) || 0) - (inFlight.get(b) || 0));

    return reuseWinner ? [reuseWinner, ...rest] : rest;
  }

  async function buildModelList() {
    const created = Math.floor(Date.now() / 1000);
    const items = [];
    const seen = new Set();
    const push = (id, owned_by) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      items.push({ id, object: "model", created, owned_by });
    };

    for (const alias of ["aistudio/helium", "aistudio/neon", "aistudio/carbon"]) {
      push(alias, "aistudio");
    }

    let liveModels = null;
    try {
      const mgr = pool.peek ? pool.peek("aistudio") : pool.get("aistudio");
      const chat = mgr && (mgr._chat || mgr.chat);
      if (chat && Array.isArray(chat._models) && chat._models.length && (!chat._modelsAt || Date.now() - chat._modelsAt < 30 * 60 * 1000)) {
        liveModels = chat._models.filter((m) => !m.methods || isChatModel(m));
      }
    } catch {}

    if (liveModels && liveModels.length) {
      for (const m of liveModels) push(`aistudio/${m.id}`, "aistudio");
    } else {
      for (const id of STATIC_AISTUDIO_FALLBACK) push(id, "aistudio");
    }

    for (const id of STATIC_GEMINI_MODELS) push(id, "gemini");
    for (const id of STATIC_CHATGPT_MODELS) push(id, "chatgpt");
    return items;
  }

  function classifyErrorFromResult(r, fallbackMsg = "AI Studio returned empty response") {
    const rawCode = String((r && r.error_code) || "");
    const timedOut = Boolean(r?.timed_out || rawCode === "TIMEOUT" || rawCode === "AISTUDIO_RPC_TIMEOUT");
    const defaultMsg = timedOut ? "AI Studio request timed out" : fallbackMsg;
    const errMsg = (r && r.error) || defaultMsg;
    let code = rawCode || "UPSTREAM_ERROR";
    if (timedOut || /timed out|timeout/i.test(code)) code = "TIMEOUT";
    else if (code === "QUOTA_EXHAUSTED" || /QUOTA_EXHAUSTED|429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(errMsg)) code = "QUOTA_EXHAUSTED";
    else if (code === "AUTH_REQUIRED" || /AUTH_REQUIRED|sign-in|HTTP 401|HTTP 403/i.test(errMsg)) code = "AUTH_REQUIRED";
    else if (code === "AISTUDIO_PERMISSION_DENIED" || /does not have permission/i.test(errMsg)) code = "PERMISSION_DENIED";
    return Object.assign(new Error(errMsg), { code });
  }

  async function executeOnProvider({
    provider,
    account,
    model,
    effort,
    systemPrompt,
    fullPrompt,
    deltaPrompt,
    reuseConvKey,
    reuseChatUrl,
    reuseNavGen,
    allFiles,
    deltaFiles,
    timeoutSec,
    maxConcurrency,
    onLateChatUrl,
    onStream,
    signal,
  }) {
    if (provider === "aistudio") {
      const mgr = pool.get("aistudio", account);
      if (reuseChatUrl || reuseNavGen) {
        let streamedInReuse = false;
        const reuseStream =
          typeof onStream === "function"
            ? (d) => {
                if (d.thoughtDelta || d.textDelta) streamedInReuse = true;
                onStream(d);
              }
            : null;
        let r;
        try {
          r = await mgr.runTask({
            prompt: deltaPrompt,
            model,
            effort,
            chat_url: reuseChatUrl || "",
            continue_chat: true,
            expected_nav_gen: reuseNavGen || 0,
            files: deltaFiles,
            timeout_sec: timeoutSec,
            retries: 1,
            max_slots: maxConcurrency,
            onLateChatUrl,
            onStream: reuseStream,
            signal,
          });
        } catch (err) {
          deletePrefixEntry(mgr.accountName, reuseConvKey);
          if (streamedInReuse || signal?.aborted) throw err;
          if (err && /QUOTA_EXHAUSTED|AUTH_REQUIRED|TIMEOUT|PERMISSION_DENIED/.test(String(err.code || err.message || ""))) throw err;
          r = null;
        }
        if (r && r.ok !== false && r.text) return { ...r, reused: true, account: mgr.accountName };
        if (r && r.ok === false) {
          deletePrefixEntry(mgr.accountName, reuseConvKey);
          const classified = classifyErrorFromResult(r);
          if (streamedInReuse || signal?.aborted || /QUOTA_EXHAUSTED|AUTH_REQUIRED|TIMEOUT|PERMISSION_DENIED/.test(classified.code)) {
            throw classified;
          }
        }
      }
      const r = await mgr.runTask({
        prompt: fullPrompt,
        model,
        effort,
        system: systemPrompt,
        files: allFiles,
        timeout_sec: timeoutSec,
        retries: 2,
        max_slots: maxConcurrency,
        onLateChatUrl,
        onStream,
        signal,
      });
      return { ...r, reused: false, account: mgr.accountName };
    }

    const mgr = pool.get(provider, account);
    const combinedPrompt = systemPrompt ? `[System Instructions]\n${systemPrompt}\n\n${fullPrompt}` : fullPrompt;
    const r = await mgr.runTask({
      prompt: combinedPrompt,
      mode: "chat",
      model: model || (provider === "gemini" ? "auto" : "gpt-5.6-sol"),
      effort: effort || "",
      files: allFiles,
      timeout_sec: timeoutSec,
    });
    const text = r?.text || r?.last_assistant_text || "";
    return {
      ok: r?.ok !== false && Boolean(text),
      text,
      usage: r?.usage || null,
      chat_url: r?.chat_url || null,
      reused: false,
      account: mgr.accountName,
      error: r?.error || null,
      error_code: r?.error_code || null,
      timed_out: Boolean(r?.timed_out),
    };
  }

  async function handleChatCompletions(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err?.status || 400;
      return sendOpenAIError(res, status, err.message || "Invalid JSON body", status === 413 ? "request_too_large" : "invalid_request_error");
    }
    if (!body || typeof body !== "object") {
      return sendOpenAIError(res, 400, "Request body must be a JSON object", "invalid_request_error");
    }

    const headerAccount = req.headers["x-ai-account"] ? String(req.headers["x-ai-account"]).trim() : "";
    const spec = parseModelSpec(body.model, body.reasoning_effort || "", headerAccount);
    const isStream = Boolean(body.stream);
    const includeUsage = Boolean(body.stream_options && body.stream_options.include_usage);

    let tools = Array.isArray(body.tools) ? body.tools : [];
    if (!tools.length && Array.isArray(body.functions) && body.functions.length) {
      tools = body.functions.map((fn) => ({ type: "function", function: fn }));
    }
    let toolChoice = body.tool_choice;
    if (toolChoice === undefined && body.function_call !== undefined) {
      if (typeof body.function_call === "string") toolChoice = body.function_call;
      else if (body.function_call && typeof body.function_call === "object" && body.function_call.name) {
        toolChoice = { type: "function", function: { name: body.function_call.name } };
      }
    }
    if (toolChoice === undefined) toolChoice = "auto";
    const parallelToolCalls = body.parallel_tool_calls !== false;
    const responseFormat = body.response_format || null;
    const stop = body.stop || null;
    const timeoutSec = Math.max(30, Math.min(900, Number(req.headers["x-ai-timeout"] || 300)));

    let normalized;
    try {
      normalized = normalizeMessages(body.messages);
    } catch (err) {
      return sendOpenAIError(res, err.status || 400, err.message, err.type || "invalid_request_error");
    }

    const { systemText, turns, tempFiles } = normalized;
    if (!turns.length) {
      return sendOpenAIError(res, 400, "No user/assistant messages found", "invalid_request_error");
    }

    const toolPrompt = buildToolSystemPrompt(tools, parallelToolCalls);
    const toolDirective = tools.length ? buildToolChoiceDirective(toolChoice) : "";
    const fmtPrompt = buildResponseFormatPrompt(responseFormat);
    const systemPrompt = [systemText, toolPrompt, fmtPrompt].filter(Boolean).join("\n\n");
    const systemHash = sha256(systemPrompt);
    const baseFullPrompt = formatTurnsForPrompt(turns, false);
    const fullPrompt = toolDirective ? `${baseFullPrompt}\n\n${toolDirective}` : baseFullPrompt;
    const allFiles = turns.flatMap((t) => t.files || []);

    const cfg = store.getConfig();
    const maxConcurrency = cfg.max_concurrency_per_account || DEFAULT_MAX_CONCURRENCY;
    const fallbackRaw = String(req.headers["x-ai-fallback"] || cfg.fallback || "");
    const fallbackChain = fallbackRaw
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter((x) => ["gemini", "chatgpt", "aistudio"].includes(x) && x !== spec.provider);

    const abortController = new AbortController();
    let clientAborted = false;
    let keepaliveTimer = null;
    let sseDelayTimer = null;
    const clearSseTimers = () => {
      if (sseDelayTimer) {
        clearTimeout(sseDelayTimer);
        sseDelayTimer = null;
      }
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };
    res.on("close", () => {
      if (!res.writableEnded) {
        clientAborted = true;
        abortController.abort();
      }
      clearSseTimers();
    });

    const id = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    const initialModelOut = body.model || `${spec.provider}/${spec.normalizedModel || spec.model}`;

    let sseStarted = false;
    let pendingSseHeaders = {};
    let streamCtrl = null;

    const startSse = (headers = {}) => {
      if (sseStarted || clientAborted || res.writableEnded) return;
      if (sseDelayTimer) {
        clearTimeout(sseDelayTimer);
        sseDelayTimer = null;
      }
      sseStarted = true;
      try {
        res.socket?.setNoDelay?.(true);
      } catch {}
      res.writeHead(
        200,
        openaiBaseHeaders({
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...pendingSseHeaders,
          ...headers,
        })
      );
      res.flushHeaders?.();
      keepaliveTimer = setInterval(() => {
        if (clientAborted || res.writableEnded || res.destroyed) {
          clearSseTimers();
          return;
        }
        res.write(": keepalive\n\n");
      }, KEEPALIVE_MS);
    };

    if (isStream) {
      streamCtrl = createStreamingOutputController({
        res,
        id,
        created,
        model: initialModelOut,
        includeUsage,
        tools,
        toolChoice,
        parallelToolCalls,
        responseFormat,
        stop,
        ensureSseStarted: () => startSse(),
      });
    }

    const scheduleSse = (headers = {}) => {
      pendingSseHeaders = { ...pendingSseHeaders, ...headers };
      if (!isStream || sseStarted || sseDelayTimer || clientAborted) return;
      // Flush HTTP 200 + opening `role: "assistant"` JSON chunk after 2.2s if first token hasn't already flushed it,
      // while allowing <2.2s upstream 429/401 errors to return real HTTP status codes for SDK retry loops.
      sseDelayTimer = setTimeout(() => {
        sseDelayTimer = null;
        if (!clientAborted && !res.writableEnded) {
          streamCtrl.ensureRoleChunk();
        }
      }, SSE_INITIAL_FLUSH_MS);
    };

    let lateChatUrl = "";
    let savedPrefixAccount = "";
    let savedPrefixConvKey = "";
    let savedNavGen = 0;
    const onLateChatUrl = (u) => {
      lateChatUrl = u;
      if (savedPrefixAccount && savedPrefixConvKey) {
        const map = prefixCache.get(savedPrefixAccount);
        const curEntry = map && map.get(savedPrefixConvKey);
        if (curEntry && (!savedNavGen || curEntry.navGen === savedNavGen)) {
          curEntry.chatUrl = u;
        }
      }
    };

    try {
      let result = null;
      let usedProvider = spec.provider;
      let usedAccount = spec.account || "main";
      let matchedConvKey = "";
      let lastErr = null;

      if (spec.provider === "aistudio") {
        const candidates = pickAccountOrder(spec.account, spec.normalizedModel, spec.effort, systemHash, turns, maxConcurrency);
        if (!candidates.length) {
          lastErr = Object.assign(new Error("All Google AI Studio accounts are in quota cooldown (15 min)"), {
            status: 429,
            code: "QUOTA_EXHAUSTED",
          });
        } else {
          const firstMatch = findPrefixMatch(candidates[0], spec.normalizedModel, spec.effort, systemHash, turns);
          if (isStream) {
            scheduleSse({
              "x-aiws-provider": "aistudio",
              "x-aiws-account": candidates[0],
              "x-aiws-reused": firstMatch ? "true" : "false",
            });
          }

          for (const acc of candidates) {
            if (clientAborted) return;
            const match = findPrefixMatch(acc, spec.normalizedModel, spec.effort, systemHash, turns);
            const rawDelta = match ? formatTurnsForPrompt(match.deltaTurns, true) : "";
            const deltaPrompt = rawDelta && toolDirective ? `${rawDelta}\n\n${toolDirective}` : rawDelta;
            const deltaFiles = match ? match.deltaTurns.flatMap((t) => t.files || []) : [];

            pendingSseHeaders = {
              ...pendingSseHeaders,
              "x-aiws-provider": "aistudio",
              "x-aiws-account": acc,
              "x-aiws-reused": match ? "true" : "false",
            };

            let tokensEmittedOnAcc = false;
            const onStream = isStream
              ? (delta) => {
                  if (delta.thoughtDelta || delta.textDelta) tokensEmittedOnAcc = true;
                  streamCtrl.onUpstreamDelta(delta);
                }
              : null;

            inFlight.set(acc, (inFlight.get(acc) || 0) + 1);
            try {
              const r = await executeOnProvider({
                provider: "aistudio",
                account: acc,
                model: spec.model,
                effort: spec.effort,
                systemPrompt,
                fullPrompt,
                deltaPrompt,
                reuseConvKey: match ? match.convKey : "",
                reuseChatUrl: match ? match.chatUrl : "",
                reuseNavGen: match ? match.navGen : 0,
                allFiles,
                deltaFiles,
                timeoutSec,
                maxConcurrency,
                onLateChatUrl,
                onStream,
                signal: abortController.signal,
              });
              if (r && r.ok !== false && r.text) {
                result = r;
                usedProvider = "aistudio";
                usedAccount = r.account || acc;
                matchedConvKey = r.reused && match ? match.convKey : "";
                break;
              }
              throw classifyErrorFromResult(r);
            } catch (err) {
              lastErr = err;
              if (clientAborted) return;
              const code = String(err?.code || "");
              if (code === "QUOTA_EXHAUSTED" || /QUOTA_EXHAUSTED|429|RESOURCE_EXHAUSTED/i.test(err?.message || "")) {
                markCooldown(acc);
                if (!tokensEmittedOnAcc) continue;
              }
              break;
            } finally {
              inFlight.set(acc, Math.max(0, (inFlight.get(acc) || 1) - 1));
            }
          }
        }
      } else {
        if (isStream) {
          scheduleSse({ "x-aiws-provider": spec.provider, "x-aiws-account": spec.account || "main", "x-aiws-reused": "false" });
        }
        try {
          const r = await executeOnProvider({
            provider: spec.provider,
            account: spec.account,
            model: spec.model,
            effort: spec.effort,
            systemPrompt,
            fullPrompt,
            deltaPrompt: "",
            reuseConvKey: "",
            reuseChatUrl: "",
            reuseNavGen: 0,
            allFiles,
            deltaFiles: [],
            timeoutSec,
            maxConcurrency,
            signal: abortController.signal,
          });
          if (r && r.ok !== false && r.text) {
            result = r;
            usedProvider = spec.provider;
            usedAccount = r.account || spec.account || "main";
          } else {
            lastErr = classifyErrorFromResult(r, `${spec.provider} returned empty response`);
          }
        } catch (err) {
          lastErr = err;
        }
      }

      // Optional cross-provider fallback (only if no tokens were already streamed)
      const alreadyStreamedContent = Boolean(streamCtrl && streamCtrl.getEmittedContent());
      if (!result && !clientAborted && !alreadyStreamedContent && fallbackChain.length) {
        if (isStream && !sseStarted) {
          scheduleSse({ "x-aiws-provider": fallbackChain[0], "x-aiws-account": "main", "x-aiws-reused": "false" });
        }
        for (const fbProvider of fallbackChain) {
          if (clientAborted) return;
          try {
            const r = await executeOnProvider({
              provider: fbProvider,
              account: "",
              model: "",
              effort: spec.effort,
              systemPrompt,
              fullPrompt,
              deltaPrompt: "",
              reuseConvKey: "",
              reuseChatUrl: "",
              reuseNavGen: 0,
              allFiles,
              deltaFiles: [],
              timeoutSec,
              maxConcurrency,
              onStream: isStream && fbProvider === "aistudio" ? (d) => streamCtrl.onUpstreamDelta(d) : null,
              signal: abortController.signal,
            });
            if (r && r.ok !== false && r.text) {
              result = r;
              usedProvider = fbProvider;
              usedAccount = r.account || "main";
              break;
            }
          } catch (err) {
            lastErr = err;
          }
        }
      }

      clearSseTimers();
      if (clientAborted) return;

      if (!result) {
        const msg = lastErr?.message || "Upstream provider failed";
        const code = String(lastErr?.code || "");
        let status = lastErr?.status || 502;
        let type = "upstream_error";
        let errCode = "upstream_error";
        if (code === "QUOTA_EXHAUSTED" || /QUOTA_EXHAUSTED|429|rate limit/i.test(msg)) {
          status = 429;
          type = "rate_limit_exceeded";
          errCode = "rate_limit_exceeded";
        } else if (code === "AUTH_REQUIRED" || /AUTH_REQUIRED|sign-in/i.test(msg)) {
          status = 401;
          type = "authentication_error";
          errCode = "authentication_error";
        } else if (code === "PERMISSION_DENIED" || /does not have permission/i.test(msg)) {
          status = 403;
          type = "permission_error";
          errCode = "permission_denied";
        } else if (code === "TIMEOUT" || /timeout|timed out/i.test(msg)) {
          status = 504;
          type = "timeout";
          errCode = "timeout";
        }
        if (sseStarted) {
          writeSseError(res, { message: msg, type, param: null, code: errCode });
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        return sendOpenAIError(res, status, msg, type, errCode);
      }

      // Post-process complete output: stop sequences, tool-call parsing, JSON fence cleanup
      let rawText = applyStopSequences(String(result.text || ""), stop);
      let finalContent = rawText;
      let parsedToolCalls = [];
      if (tools.length && toolChoice !== "none") {
        const tc = parseToolCalls(rawText, tools, { parallelToolCalls });
        finalContent = tc.content;
        parsedToolCalls = tc.tool_calls;
      }
      if (!parsedToolCalls.length && finalContent) {
        finalContent = cleanJsonOutput(finalContent, responseFormat);
      }

      // Save multi-conversation prefix cache entry without clobbering sibling conversations on the same account!
      if (usedProvider === "aistudio") {
        const effectiveUrl = result.chat_url || lateChatUrl || "";
        const navGen = Number(result.nav_gen || 0);
        savedPrefixAccount = usedAccount;
        savedNavGen = navGen;
        savedPrefixConvKey =
          savePrefixEntry(usedAccount, {
            convKey: matchedConvKey,
            chatUrl: effectiveUrl,
            navGen,
            slotId: result.slot_id ?? null,
            modelId: spec.normalizedModel,
            effort: spec.effort,
            systemHash,
            turns,
            assistantText: finalContent,
            assistantToolCalls: parsedToolCalls,
          }) || "";
      }

      const finish_reason = parsedToolCalls.length ? "tool_calls" : "stop";
      const usage = mapUsage(result.usage);
      const modelOut = body.model || `${usedProvider}/${spec.normalizedModel || spec.model}`;
      const thoughts = result.thoughts ? String(result.thoughts) : "";
      const respHeaders = {
        "x-aiws-provider": usedProvider,
        "x-aiws-account": usedAccount,
        "x-aiws-reused": result.reused ? "true" : "false",
        ...(result.slot_id !== undefined && result.slot_id !== null ? { "x-aiws-slot": String(result.slot_id) } : {}),
      };

      if (isStream) {
        if (!sseStarted) {
          startSse(respHeaders);
          clearSseTimers();
        }
        return streamCtrl.finalize({
          finalContent,
          thoughts,
          toolCalls: parsedToolCalls,
          finishReason: finish_reason,
          usage,
        });
      }

      const message = {
        role: "assistant",
        content: finalContent,
        refusal: null,
      };
      if (thoughts) message.reasoning_content = thoughts;
      if (parsedToolCalls.length) message.tool_calls = parsedToolCalls;

      return sendOpenAIJson(
        res,
        200,
        {
          id,
          object: "chat.completion",
          created,
          model: modelOut,
          system_fingerprint: "fp_aiws",
          choices: [{ index: 0, message, logprobs: null, finish_reason }],
          usage,
        },
        respHeaders
      );
    } finally {
      clearSseTimers();
      for (const fp of tempFiles) {
        try {
          fs.unlinkSync(fp);
        } catch {}
      }
    }
  }

  /**
   * Main HTTP handler for `/v1/*` and `/openai/*` routes.
   */
  async function handleRequest(req, res, urlPath, { loopbackToken }) {
    if (req.method === "OPTIONS" && urlPath.startsWith("/v1/")) {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-AI-Account, X-AI-Fallback, X-AI-Timeout",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return true;
    }

    if (urlPath.startsWith("/openai/")) {
      const auth = req.headers.authorization || "";
      if (auth !== `Bearer ${loopbackToken}`) {
        sendOpenAIError(res, 401, "Unauthorized", "authentication_error");
        return true;
      }
      if (req.method === "GET" && urlPath === "/openai/status") {
        const cfg = store.getConfig();
        const cooldowns = {};
        for (const [acc, until] of cooldownUntil.entries()) {
          if (until > Date.now()) cooldowns[acc] = Math.ceil((until - Date.now()) / 1000);
        }
        const prefixSummary = {};
        for (const [acc, map] of prefixCache.entries()) {
          if (map.size > 0) prefixSummary[acc] = map.size;
        }
        const activeInFlight = {};
        for (const [acc, cnt] of inFlight.entries()) {
          if (cnt > 0) activeInFlight[acc] = cnt;
        }
        sendOpenAIJson(res, 200, {
          ok: true,
          enabled: cfg.enabled,
          autostart: cfg.autostart,
          fallback: cfg.fallback,
          max_concurrency_per_account: cfg.max_concurrency_per_account,
          streaming_mode: "realtime-jspb-rpc",
          base_url: `http://127.0.0.1:${port}/v1`,
          key_path: store.keyPath,
          api_key: store.ensureKey(),
          cooldowns_sec: cooldowns,
          in_flight_by_account: activeInFlight,
          prefix_cache_accounts: Object.keys(prefixSummary),
          prefix_cache_conversations: prefixSummary,
        });
        return true;
      }
      if (req.method === "POST" && urlPath === "/openai/config") {
        const body = await readJsonBody(req);
        const next = store.setConfig(body || {});
        try {
          for (const acc of getGoogleAccounts()) {
            const mgr = pool.peek ? pool.peek("aistudio", acc) : null;
            if (mgr && mgr._chat && typeof mgr._chat.setMaxSlots === "function") {
              mgr._chat.setMaxSlots(next.max_concurrency_per_account);
            }
          }
        } catch {}
        onConfigChanged(next);
        sendOpenAIJson(res, 200, { ok: true, ...next, base_url: `http://127.0.0.1:${port}/v1` });
        return true;
      }
      if (req.method === "POST" && urlPath === "/openai/rotate-key") {
        const api_key = store.rotateKey();
        sendOpenAIJson(res, 200, { ok: true, api_key, key_path: store.keyPath });
        return true;
      }
      return false;
    }

    if (!urlPath.startsWith("/v1/")) return false;

    const authMatch = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
    const providedKey = authMatch ? authMatch[1].trim() : "";
    const expectedKey = store.ensureKey();
    if (!providedKey || (providedKey !== expectedKey && providedKey !== loopbackToken)) {
      sendOpenAIError(res, 401, "Invalid API key provided.", "authentication_error", "invalid_api_key");
      return true;
    }

    const cfg = store.getConfig();
    if (!cfg.enabled) {
      sendOpenAIError(
        res,
        503,
        "OpenAI-compatible API is currently disabled. Enable it via System Tray or: ai-cli openai start",
        "service_unavailable",
        "openai_api_disabled"
      );
      return true;
    }

    if (req.method === "GET" && urlPath === "/v1/models") {
      const data = await buildModelList();
      sendOpenAIJson(res, 200, { object: "list", data });
      return true;
    }

    const modelMatch = req.method === "GET" && /^\/v1\/models\/(.+)$/.exec(urlPath);
    if (modelMatch) {
      const targetId = decodeURIComponent(modelMatch[1]);
      const data = await buildModelList();
      const found = data.find((m) => m.id === targetId || m.id === `aistudio/${targetId}`);
      if (!found) {
        sendOpenAIError(res, 404, `The model '${targetId}' does not exist`, "invalid_request_error", "model_not_found");
        return true;
      }
      sendOpenAIJson(res, 200, found);
      return true;
    }

    if (req.method === "POST" && urlPath === "/v1/chat/completions") {
      await handleChatCompletions(req, res);
      return true;
    }

    sendOpenAIError(res, 404, `Unknown OpenAI endpoint: ${req.method} ${urlPath}`, "invalid_request_error");
    return true;
  }

  return {
    store,
    handleRequest,
    markCooldown,
    clearPrefixCache: () => prefixCache.clear(),
  };
}

module.exports = {
  createOpenAIRouter,
  createOpenAIConfigStore,
  createStreamingOutputController,
  parseModelSpec,
  normalizeMessages,
  buildToolSystemPrompt,
  buildResponseFormatPrompt,
  parseToolCalls,
  cleanJsonOutput,
  applyStopSequences,
  mapUsage,
};

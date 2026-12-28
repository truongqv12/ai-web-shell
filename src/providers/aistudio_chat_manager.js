/**
 * AI Studio chat (Playground) without an API key — runs on the signed-in Google account,
 * so Google AI Pro/Ultra accounts use their subscription tier (request header X-AIStudio-G1-Tier).
 *
 * Architecture (v2 — True Real-Time Streaming + Multi-Slot Parallel Pool per Account):
 *  - Real-time Streaming RPC: hooks XMLHttpRequest + fetch in-page via CDP Runtime.addBinding
 *    and parses progressive gRPC-Web JSPB chunks (`[[chunk0, chunk1, ...]]`) as bytes arrive,
 *    streaming `thoughtDelta` and `textDelta` live (<1ms latency) and resolving the instant the
 *    outer JSPB envelope closes (`depth: 1 -> 0`) without hanging on lingering HTTP/2 streams.
 *  - Parallel Multi-Slot Pool on 1 Account: up to `maxSlots` (default 4, env AI_AISTUDIO_MAX_SLOTS)
 *    hidden BrowserWindows share the same Electron partition (`persist:gemini` / `persist:google-<acc>`).
 *    Concurrent requests run simultaneously in parallel without waiting for each other, and
 *    interleaved sessions keep per-conversation slot affinity (`expected_nav_gen` / `chat_url`)
 *    without clobbering each other's active tab. Extra idle slots auto-evict after 5 minutes.
 *  - Decoupled from TTS: AIStudioChat manages its own slot pool & never blocks on AIStudioTTSManager.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pageHelpers } = require("./aistudio_selectors");
const { upsertSession } = require("../session_store");

const RPC_GENERATE = "MakerSuiteService/GenerateContent";
const RPC_LIST_MODELS = "MakerSuiteService/ListModels";
const NEW_CHAT_URL = "https://aistudio.google.com/prompts/new_chat";
const DEFAULT_MAX_SLOTS = Math.max(1, Math.min(8, Number(process.env.AI_AISTUDIO_MAX_SLOTS || 4)));
const MAX_SLOT_TURNS_BEFORE_RECYCLE = Math.max(4, Number(process.env.AI_AISTUDIO_MAX_SLOT_TURNS || 12));
const EXTRA_SLOT_IDLE_MS = Math.max(60_000, Number(process.env.AI_AISTUDIO_EXTRA_SLOT_IDLE_MS || 5 * 60 * 1000));
const HOT_CONVERSATION_PROTECT_MS = 90_000;

const EFFORT_LABELS = {
  minimal: "Minimal",
  min: "Minimal",
  low: "Low",
  medium: "Medium",
  med: "Medium",
  high: "High",
  xhigh: "Extra High",
  "extra-high": "Extra High",
  extra_high: "Extra High",
  "extra high": "Extra High",
  max: "Extra High",
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

class AIStudioError extends Error {
  constructor(code, message, { retryable = false, tier = null, dailyQuota = false } = {}) {
    super(`${code}: ${message}`);
    this.code = code;
    this.retryable = retryable;
    this.tier = tier;
    this.dailyQuota = dailyQuota;
  }
}

function isDailyQuotaMessage(msg) {
  return /per[\s_-]*day|requests_per_model_per_user|per_day/i.test(String(msg || ""));
}

/** Normalize model names: "neon" -> "gemini-4-neon", "models/x" -> "x". */
function normalizeModel(model) {
  let m = String(model || "").trim().toLowerCase();
  if (!m || m === "auto" || m === "default") return "";
  m = m.replace(/^models\//, "");
  const alias = {
    neon: "gemini-4-neon",
    hydrogen: "gemini-4-hydrogen",
    helium: "gemini-helium",
    carbon: "gemini-4-carbon",
    flash: "gemini-flash-latest",
    "flash-lite": "gemini-flash-lite-latest",
    pro: "gemini-pro-latest",
  };
  return alias[m] || m;
}

/**
 * Convert sparse Google JSPB array syntax (e.g. `[,[7,"msg"]]` or `[1,,3]`) into strict JSON
 * without modifying anything inside string literals.
 */
function normalizeSparseJspbJson(raw) {
  const s = String(raw || "");
  let out = "";
  let inStr = false;
  let esc = false;
  let prevSig = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') {
        inStr = false;
        prevSig = '"';
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === "," && (prevSig === "[" || prevSig === ",")) {
      out += "null,";
      prevSig = ",";
      continue;
    }
    if (ch === "]" && prevSig === ",") {
      out += "null]";
      prevSig = "]";
      continue;
    }
    out += ch;
    prevSig = ch;
  }
  return out;
}

function parseJspbSafe(raw) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(normalizeSparseJspbJson(raw));
  }
}

function isThoughtPart(p) {
  return p[12] === 1 || p[12] === true || p[13] === 1 || p[13] === true;
}

/** Extract `{ thoughtDelta, textDelta, usage, finishReason }` from a single GenerateContent chunk array. */
function extractChunkFields(chunk) {
  let textDelta = "";
  let thoughtDelta = "";
  let usage = null;
  let finishReason = null;
  if (!Array.isArray(chunk)) return { textDelta, thoughtDelta, usage, finishReason };
  for (const cand of Array.isArray(chunk[0]) ? chunk[0] : []) {
    const parts = cand?.[0]?.[0];
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (!Array.isArray(p) || typeof p[1] !== "string" || !p[1]) continue;
        if (isThoughtPart(p)) thoughtDelta += p[1];
        else textDelta += p[1];
      }
    }
    if (cand?.[1] != null) finishReason = cand[1];
  }
  const u = chunk[2];
  if (Array.isArray(u) && typeof u[0] === "number") {
    usage = {
      prompt_tokens: u[0],
      output_tokens: u[1] ?? null,
      total_tokens: u[2] ?? null,
      thought_tokens: u[9] ?? null,
    };
  }
  return { textDelta, thoughtDelta, usage, finishReason };
}

/**
 * Parse a complete GenerateContent JSPB payload (`[[chunk0, chunk1, ...], [grpcCode, grpcMsg]?]`).
 */
function parseGenerateResponse(raw) {
  let data;
  try {
    data = parseJspbSafe(raw);
  } catch {
    return { text: "", thoughts: "", usage: null, finish_reason: null, grpc_error: null, parse_error: true };
  }
  let grpcError = null;
  if (Array.isArray(data) && Array.isArray(data[1]) && typeof data[1][0] === "number") {
    grpcError = { code: data[1][0], message: String(data[1][1] || `gRPC error ${data[1][0]}`) };
  }
  const chunks =
    Array.isArray(data) && Array.isArray(data[0]) && Array.isArray(data[0][0]) && Array.isArray(data[0][0][0])
      ? data[0]
      : Array.isArray(data) && data[0] === null
        ? []
        : data;
  let text = "";
  let thoughts = "";
  let usage = null;
  let finish = null;
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    const f = extractChunkFields(chunk);
    text += f.textDelta;
    thoughts += f.thoughtDelta;
    if (f.usage) usage = f.usage;
    if (f.finishReason != null) finish = f.finishReason;
  }
  return { text, thoughts, usage, finish_reason: finish, grpc_error: grpcError };
}

/**
 * O(N) single-pass incremental parser for gRPC-Web JSPB streaming responses:
 *   `[ [ chunk_0, chunk_1, ..., chunk_N ], [ grpcCode, grpcMessage ]? ]`
 * Emits `onDelta({ thoughtDelta, textDelta, usage, finishReason })` immediately whenever each
 * `chunk_k` closes (`depth: 3 -> 2`), and sets `envelopeClosed = true` the instant the outer
 * envelope closes (`depth: 1 -> 0`).
 */
function createIncrementalGenerateParser(onDelta = null) {
  let buf = "";
  let cursor = 0;
  let started = false;
  let nonJspb = false;
  let envelopeClosed = false;
  let inStr = false;
  let esc = false;
  let depth = 0;
  let topElemIdx = 0;
  let inMessagesArray = false;
  let chunkStart = -1;
  let trailerStart = -1;

  let text = "";
  let thoughts = "";
  let usage = null;
  let finishReason = null;
  let grpcError = null;
  let chunksParsed = 0;

  function processChunkSlice(rawSlice) {
    let parsed;
    try {
      parsed = parseJspbSafe(rawSlice);
    } catch {
      return;
    }
    chunksParsed++;
    const f = extractChunkFields(parsed);
    text += f.textDelta;
    thoughts += f.thoughtDelta;
    if (f.usage) usage = f.usage;
    if (f.finishReason != null) finishReason = f.finishReason;
    if (onDelta && (f.thoughtDelta || f.textDelta || f.usage || f.finishReason != null)) {
      try {
        onDelta({
          thoughtDelta: f.thoughtDelta,
          textDelta: f.textDelta,
          usage,
          finishReason,
          chunksParsed,
        });
      } catch {}
    }
  }

  function processTrailerSlice(rawSlice) {
    try {
      const arr = parseJspbSafe(rawSlice);
      if (Array.isArray(arr) && typeof arr[0] === "number" && arr[0] !== 0) {
        grpcError = { code: arr[0], message: String(arr[1] || `gRPC status ${arr[0]}`) };
      }
    } catch {}
  }

  function feed(delta) {
    if (!delta || nonJspb || envelopeClosed) {
      if (delta) buf += delta;
      return;
    }
    buf += delta;
    for (; cursor < buf.length; cursor++) {
      const ch = buf[cursor];
      if (!started) {
        if (/\s/.test(ch)) continue;
        // Skip optional XSSI prefix )]}'\n if ever present
        if (ch === ")" && buf.slice(cursor, cursor + 4) === ")]}'") {
          cursor += 3;
          continue;
        }
        if (ch !== "[") {
          nonJspb = true;
          return;
        }
        started = true;
        depth = 1;
        topElemIdx = 0;
        continue;
      }

      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }

      if (ch === '"') {
        inStr = true;
        continue;
      }

      if (ch === "[") {
        if (depth === 1) {
          depth = 2;
          if (topElemIdx === 0) {
            inMessagesArray = true;
          } else {
            trailerStart = cursor;
          }
        } else if (depth === 2 && inMessagesArray) {
          depth = 3;
          chunkStart = cursor;
        } else {
          depth++;
        }
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth = Math.max(1, depth - 1);
      } else if (ch === "]") {
        if (depth === 3 && inMessagesArray) {
          depth = 2;
          if (chunkStart >= 0) {
            const slice = buf.slice(chunkStart, cursor + 1);
            chunkStart = -1;
            processChunkSlice(slice);
          }
        } else if (depth === 2) {
          depth = 1;
          if (inMessagesArray) {
            inMessagesArray = false;
          } else if (trailerStart >= 0) {
            const slice = buf.slice(trailerStart, cursor + 1);
            trailerStart = -1;
            processTrailerSlice(slice);
          }
        } else if (depth === 1) {
          depth = 0;
          envelopeClosed = true;
          cursor++;
          break;
        } else {
          depth = Math.max(0, depth - 1);
        }
      } else if (ch === "," && depth === 1) {
        topElemIdx++;
        inMessagesArray = false;
      }
    }
  }

  function snapshot() {
    if ((nonJspb || (!chunksParsed && !grpcError)) && buf.trim()) {
      const fallback = parseGenerateResponse(buf);
      if (fallback.text || fallback.thoughts || fallback.grpc_error) {
        return {
          text: fallback.text,
          thoughts: fallback.thoughts,
          usage: fallback.usage,
          finishReason: fallback.finish_reason,
          grpcError: fallback.grpc_error,
          rawBody: buf,
          envelopeClosed,
          chunksParsed,
        };
      }
    }
    return {
      text,
      thoughts,
      usage,
      finishReason,
      grpcError,
      rawBody: buf,
      envelopeClosed,
      chunksParsed,
    };
  }

  return {
    feed,
    snapshot,
    isComplete: () => envelopeClosed,
  };
}

/** Parse ListModels JSPB → [{ id, name, description, input_tokens, output_tokens, methods }] */
function parseListModels(raw) {
  let data;
  try {
    data = parseJspbSafe(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(data?.[0]) ? data[0] : [];
  return list
    .filter((m) => Array.isArray(m) && typeof m[0] === "string")
    .map((m) => ({
      id: m[0].replace(/^models\//, ""),
      name: m[3] || null,
      description: m[4] || null,
      input_tokens: m[5] ?? null,
      output_tokens: m[6] ?? null,
      methods: Array.isArray(m[7]) ? m[7] : [],
    }));
}

/** Text-chat capable models (excludes TTS, image, live, music, decision...). */
function isChatModel(m) {
  return (
    m.methods.includes("generateContent") &&
    !/tts|image|banana|live|lyria|transcribe|decision|genie|robotics|omni|antigravity|deep-research/i.test(`${m.id} ${m.name || ""}`)
  );
}

function classifyGrpcError(grpcErr, accountName = "", tier = null) {
  if (!grpcErr) return null;
  const { code, message } = grpcErr;
  // gRPC canonical codes: 8=RESOURCE_EXHAUSTED, 16=UNAUTHENTICATED, 7=PERMISSION_DENIED, 4=DEADLINE_EXHAUSTED, 13=INTERNAL, 14=UNAVAILABLE
  if (code === 8 || /RESOURCE_EXHAUSTED|quota|rate limit|429/i.test(message)) {
    return new AIStudioError("QUOTA_EXHAUSTED", `AI Studio quota/rate limit for account '${accountName}': ${message}`, {
      retryable: false,
      tier,
      dailyQuota: isDailyQuotaMessage(message),
    });
  }
  if (code === 16 || /UNAUTHENTICATED|sign-in|login/i.test(message)) {
    return new AIStudioError("AUTH_REQUIRED", `AI Studio authentication required: ${message}`);
  }
  if (code === 7) {
    // Expired SAPISIDHASH / stale tab or cold BrowserWindow permission race: dispose slot & retry cleanly
    return new AIStudioError("AISTUDIO_PERMISSION_DENIED", message, { retryable: true, tier });
  }
  if (code === 3) {
    return new AIStudioError("AISTUDIO_GRPC_3", message, { retryable: true, tier });
  }
  const retryable = code === 4 || code === 13 || code === 14;
  return new AIStudioError(`AISTUDIO_GRPC_${code}`, message, { retryable });
}

/**
 * In-page main-world hook installed via CDP Page.addScriptToEvaluateOnNewDocument + Runtime.addBinding.
 * Streams XHR / fetch chunks for GenerateContent and ListModels in real time with 0 MB DevTools Network buffer.
 */
const AISTUDIO_RPC_HOOK_SCRIPT = `
(() => {
  if (window.__aiwsStreamHookInstalled) return;
  window.__aiwsStreamHookInstalled = true;
  let activeXhr = null;
  let activeFetchAbort = null;

  const emit = (payload) => {
    try {
      if (typeof window.__aiwsRpcBinding === "function") {
        window.__aiwsRpcBinding(JSON.stringify(payload));
      }
    } catch {}
  };

  window.__aiwsAbortActiveRpc = () => {
    let aborted = false;
    try {
      if (activeXhr) {
        activeXhr.abort();
        activeXhr = null;
        aborted = true;
      }
    } catch {}
    try {
      if (activeFetchAbort) {
        activeFetchAbort.abort();
        activeFetchAbort = null;
        aborted = true;
      }
    } catch {}
    try {
      const stopBtn = [...document.querySelectorAll("ms-prompt-box button, button")]
        .find((b) => {
          const r = b.getBoundingClientRect();
          const label = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
          return r.width > 0 && r.height > 0 && /\\b(stop|dừng)\\b/i.test(label);
        });
      if (stopBtn) {
        stopBtn.click();
        aborted = true;
      }
    } catch {}
    return aborted;
  };

  const matchRpcKind = (method, url) => {
    if (String(method || "").toUpperCase() !== "POST") return "";
    const u = String(url || "");
    if (u.includes("MakerSuiteService/GenerateContent")) return "generate";
    if (u.includes("MakerSuiteService/ListModels")) return "models";
    return "";
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__aiwsMethod = String(method || "");
    this.__aiwsUrl = String(url || "");
    this.__aiwsHeaders = {};
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
    try {
      if (this.__aiwsHeaders && name) this.__aiwsHeaders[String(name).toLowerCase()] = String(value || "");
    } catch {}
    return origSetHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function(body) {
    const kind = matchRpcKind(this.__aiwsMethod, this.__aiwsUrl);
    if (kind) {
      const rpcId = kind + "_xhr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      let offset = 0;
      let ended = false;
      if (kind === "generate") activeXhr = this;
      const tier = (this.__aiwsHeaders && this.__aiwsHeaders["x-aistudio-g1-tier"]) || null;
      emit({ type: "start", kind, rpcId, tier });

      const flush = (isDone, via) => {
        if (ended) return;
        let txt = "";
        try {
          txt = typeof this.responseText === "string" ? this.responseText : "";
        } catch {}
        const delta = txt.slice(offset);
        offset = txt.length;
        const status = Number(this.status || 0);
        if (delta) {
          emit({ type: "chunk", kind, rpcId, status, delta, via });
        }
        if (isDone) {
          ended = true;
          if (activeXhr === this) activeXhr = null;
          emit({ type: "end", kind, rpcId, status, totalLen: offset, via });
        }
      };

      this.addEventListener("progress", () => flush(false, "progress"));
      this.addEventListener("readystatechange", () => {
        if (this.readyState === 3) flush(false, "rs3");
        else if (this.readyState === 4) flush(true, "rs4");
      });
      this.addEventListener("load", () => flush(true, "load"));
      this.addEventListener("loadend", () => flush(true, "loadend"));
      this.addEventListener("abort", () => {
        if (!ended) {
          ended = true;
          if (activeXhr === this) activeXhr = null;
          emit({ type: "abort", kind, rpcId, status: Number(this.status || 0) });
        }
      });
      this.addEventListener("error", () => {
        if (!ended) {
          ended = true;
          if (activeXhr === this) activeXhr = null;
          emit({ type: "error", kind, rpcId, status: Number(this.status || 0), error: "xhr network error" });
        }
      });
    }
    return origSend.call(this, body);
  };

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function(input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = (init && init.method) || (input && input.method) || "GET";
      const kind = matchRpcKind(method, url);
      if (!kind) return origFetch.call(this, input, init);

      const rpcId = kind + "_fetch_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      let tier = null;
      try {
        const hdrs = (init && init.headers) || (input && input.headers);
        if (hdrs && typeof hdrs.get === "function") tier = hdrs.get("x-aistudio-g1-tier") || hdrs.get("X-AIStudio-G1-Tier");
        else if (hdrs && typeof hdrs === "object") tier = hdrs["x-aistudio-g1-tier"] || hdrs["X-AIStudio-G1-Tier"] || null;
      } catch {}

      const ac = new AbortController();
      if (kind === "generate") activeFetchAbort = ac;
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => ac.abort(), { once: true });
      }
      emit({ type: "start", kind, rpcId, tier });
      let res;
      try {
        res = await origFetch.call(this, input, { ...(init || {}), signal: ac.signal });
      } catch (err) {
        if (activeFetchAbort === ac) activeFetchAbort = null;
        emit({ type: ac.signal.aborted ? "abort" : "error", kind, rpcId, status: 0, error: String(err) });
        throw err;
      }

      if (res && res.body) {
        const clone = res.clone();
        (async () => {
          const reader = clone.body.getReader();
          const dec = new TextDecoder();
          let totalLen = 0;
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              const delta = dec.decode(value, { stream: true });
              totalLen += delta.length;
              if (delta) emit({ type: "chunk", kind, rpcId, status: res.status, delta, via: "fetch" });
            }
            const tail = dec.decode();
            totalLen += tail.length;
            if (tail) emit({ type: "chunk", kind, rpcId, status: res.status, delta: tail, via: "fetch" });
            emit({ type: "end", kind, rpcId, status: res.status, totalLen, via: "fetch" });
          } catch (err) {
            emit({ type: ac.signal.aborted ? "abort" : "error", kind, rpcId, status: res.status, error: String(err) });
          } finally {
            if (activeFetchAbort === ac) activeFetchAbort = null;
          }
        })();
      } else {
        if (activeFetchAbort === ac) activeFetchAbort = null;
        emit({ type: "end", kind, rpcId, status: res ? res.status : 0, totalLen: 0, via: "fetch_nobody" });
      }
      return res;
    };
  }
})();
`;

class ChatSlot {
  /**
   * @param {AIStudioChat} manager
   * @param {number} slotId
   */
  constructor(manager, slotId) {
    this.manager = manager;
    this.slotId = slotId;
    this.win = null;
    this.busy = false;
    this.navGen = 0;
    this.lastChatUrl = "";
    this.appliedSettings = null;
    this.lastUsedAt = Date.now();
    this.turnsCompleted = 0;
    this.modelsSeenAt = 0;
    this._hookAttached = false;
    this._rpcListeners = new Set();
    this._passiveModelsChunks = new Map();
    this._windowReady = null;
    this._onDebuggerMessage = (_e, method, params) => this._handleDebuggerMessage(method, params);
    this._onDebuggerDetach = () => {
      this._hookAttached = false;
    };
  }

  isAlive() {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  currentUrl() {
    if (!this.isAlive()) return "";
    try {
      return this.win.webContents.getURL() || "";
    } catch {
      return "";
    }
  }

  ensureWindow() {
    const o = this.manager.owner;
    if (this.isAlive()) return this.win;
    const { BrowserWindow, shell } = require("electron");
    const suffix = this.slotId === 0 ? "" : ` #${this.slotId + 1}`;
    const win = new BrowserWindow({
      width: 1360,
      height: 920,
      show: false,
      title: `${o.windowTitle || "AI Studio"} — Chat${suffix}`,
      webPreferences: {
        partition: o.partitionName,
        preload: path.join(__dirname, "..", "purge_preload.js"),
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url).catch(() => {});
      return { action: "deny" };
    });
    win.webContents.on("will-prevent-unload", (e) => e.preventDefault());
    win.webContents.on("render-process-gone", () => {
      this._hookAttached = false;
      if (this.win === win) this.win = null;
      try {
        win.destroy();
      } catch {}
    });
    win.on("close", (e) => {
      if (!o.quitting) {
        e.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      this._hookAttached = false;
      if (this.win === win) this.win = null;
    });
    this._hookAttached = false;
    this.appliedSettings = null;
    this.turnsCompleted = 0;
    this.modelsSeenAt = 0;
    this.lastChatUrl = "";
    this._windowReady = win.loadURL("about:blank").catch(() => {});
    this.win = win;
    return win;
  }

  async ensureStreamHook() {
    const win = this.ensureWindow();
    if (this._windowReady) await this._windowReady;
    const wc = win.webContents;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) {
      dbg.attach("1.3");
      this._hookAttached = false;
    }
    if (!this._hookAttached) {
      dbg.removeListener("message", this._onDebuggerMessage);
      dbg.removeListener("detach", this._onDebuggerDetach);
      dbg.on("message", this._onDebuggerMessage);
      dbg.on("detach", this._onDebuggerDetach);
      await this.manager._cdp(dbg, "Page.enable");
      await this.manager._cdp(dbg, "Runtime.enable");
      await this.manager._cdp(dbg, "Runtime.addBinding", { name: "__aiwsRpcBinding" });
      await this.manager._cdp(dbg, "Page.addScriptToEvaluateOnNewDocument", { source: AISTUDIO_RPC_HOOK_SCRIPT });
      this._hookAttached = true;
    }
    // Also ensure hook is active on already-loaded document (e.g. if debugger was detached & re-attached by CaptureSession)
    const curUrl = wc.getURL() || "";
    if (curUrl && curUrl !== "about:blank") {
      await wc.executeJavaScript(AISTUDIO_RPC_HOOK_SCRIPT, true).catch(() => {});
    }
  }

  _handleDebuggerMessage(method, params) {
    if (method !== "Runtime.bindingCalled" || params?.name !== "__aiwsRpcBinding") return;
    let ev;
    try {
      ev = JSON.parse(params.payload);
    } catch {
      return;
    }
    // Passively update cached ListModels whenever any slot loads AI Studio!
    if (ev.kind === "models") {
      if (ev.type === "start") this._passiveModelsChunks.set(ev.rpcId, []);
      else if (ev.type === "chunk" && ev.delta && this._passiveModelsChunks.has(ev.rpcId)) {
        this._passiveModelsChunks.get(ev.rpcId).push(ev.delta);
      } else if (ev.type === "end" && this._passiveModelsChunks.has(ev.rpcId)) {
        this.modelsSeenAt = Date.now();
        const raw = this._passiveModelsChunks.get(ev.rpcId).join("");
        this._passiveModelsChunks.delete(ev.rpcId);
        const models = parseListModels(raw);
        if (models.length) {
          this.manager._models = models;
          this.manager._modelsAt = Date.now();
        }
      }
    }
    for (const fn of this._rpcListeners) {
      try {
        fn(ev);
      } catch {}
    }
  }

  async abortActiveRpc() {
    if (!this.isAlive()) return false;
    return this.win.webContents
      .executeJavaScript("typeof window.__aiwsAbortActiveRpc === 'function' ? window.__aiwsAbortActiveRpc() : false;", true)
      .catch(() => false);
  }

  async dispose() {
    this._rpcListeners.clear();
    this._passiveModelsChunks.clear();
    this._hookAttached = false;
    this.appliedSettings = null;
    this.turnsCompleted = 0;
    this.modelsSeenAt = 0;
    this.lastChatUrl = "";
    if (this.win && !this.win.isDestroyed()) {
      try {
        if (this.win.webContents.debugger.isAttached()) {
          this.win.webContents.debugger.detach();
        }
      } catch {}
      try {
        this.win.destroy();
      } catch {}
    }
    this.win = null;
  }
}

class AIStudioChat {
  /** @param {import('./aistudio_tts_manager').AIStudioTTSManager} owner */
  constructor(owner) {
    this.owner = owner;
    this.slots = [];
    this.maxSlots = DEFAULT_MAX_SLOTS;
    this._nextSlotId = 0;
    this._slotWaiters = [];
    this.jobs = new Map();
    this._models = null;
    this._modelsAt = 0;
    this._globalNavGen = 0;
    this._lastChatUrl = "";
  }

  /** Legacy compatibility getter (`mgr._chat.chatWindow` / Tray "Show Chat Window"). */
  get chatWindow() {
    const first = this.slots.find((s) => s.isAlive());
    return first ? first.win : null;
  }

  /** Ensure primary slot window exists (used by Tray "Show Chat Window"). */
  _window() {
    let slot = this.slots.find((s) => s.isAlive()) || this.slots[0];
    if (!slot) {
      slot = new ChatSlot(this, this._nextSlotId++);
      this.slots.push(slot);
    }
    return slot.ensureWindow();
  }

  setMaxSlots(n) {
    const parsed = Number(n);
    if (Number.isFinite(parsed) && parsed >= 1) {
      this.maxSlots = Math.max(1, Math.min(8, Math.floor(parsed)));
    }
    return this.maxSlots;
  }

  hasLiveNavGen(navGen) {
    if (!navGen) return false;
    return this.slots.some((s) => s.isAlive() && s.navGen === navGen);
  }

  getPoolStats() {
    const alive = this.slots.filter((s) => s.isAlive());
    return {
      max_slots: this.maxSlots,
      open_slots: alive.length,
      busy_slots: alive.filter((s) => s.busy).length,
      queued_waiters: this._slotWaiters.length,
    };
  }

  /**
   * Acquire an available ChatSlot for parallel execution on 1 Google account:
   *  1. Exact live `expectedNavGen` hit -> 0ms continuation on the exact tab holding that chat.
   *  2. Idle slot already on `chatUrl` -> 0ms continuation.
   *  3. Cold idle slot (or spawn a fresh slot up to `maxSlots` so active sessions don't clobber each other).
   *  4. If all `maxSlots` are busy, wait in fair FIFO order (with AbortSignal cancellation).
   */
  async _acquireSlot({ expectedNavGen = 0, chatUrl = "", signal = null } = {}) {
    if (signal?.aborted) {
      throw new AIStudioError("AISTUDIO_ABORTED", "Request aborted before slot acquisition", { retryable: false });
    }

    // Clean up any dead slot wrappers whose BrowserWindow crashed while idle
    this.slots = this.slots.filter((s) => s.busy || s.isAlive());

    const tryPickImmediate = () => {
      // 1. Exact live navGen match
      if (expectedNavGen > 0) {
        const exact = this.slots.find((s) => !s.busy && s.isAlive() && s.navGen === expectedNavGen);
        if (exact) return exact;
      }

      // 2. Same chatUrl match
      if (chatUrl) {
        const normTarget = String(chatUrl).replace(/\/$/, "");
        const urlHit = this.slots.find(
          (s) =>
            !s.busy &&
            s.isAlive() &&
            (s.currentUrl().replace(/\/$/, "") === normTarget || s.lastChatUrl.replace(/\/$/, "") === normTarget)
        );
        if (urlHit) return urlHit;
      }

      const idle = this.slots.filter((s) => !s.busy);
      if (idle.length > 0) {
        const now = Date.now();
        const isHotLiveChat = (s) =>
          s.isAlive() &&
          s.navGen > 0 &&
          now - s.lastUsedAt < HOT_CONVERSATION_PROTECT_MS &&
          /aistudio\.google\.com\/prompts\//.test(s.currentUrl());

        const coldIdle = idle.filter((s) => !isHotLiveChat(s));
        if (coldIdle.length > 0) {
          coldIdle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
          return coldIdle[0];
        }

        // All idle slots hold hot (<90s) conversations from other active sessions:
        // spawn a dedicated slot if pool has room so interleaved agents don't evict each other!
        if (this.slots.length < this.maxSlots) {
          const fresh = new ChatSlot(this, this._nextSlotId++);
          this.slots.push(fresh);
          return fresh;
        }

        // Pool full: reuse least-recently-used idle slot
        idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        return idle[0];
      }

      // All existing slots are busy -> spawn a new parallel slot if under maxSlots!
      if (this.slots.length < this.maxSlots) {
        const fresh = new ChatSlot(this, this._nextSlotId++);
        this.slots.push(fresh);
        return fresh;
      }

      return null;
    };

    const immediate = tryPickImmediate();
    if (immediate) {
      immediate.busy = true;
      immediate.lastUsedAt = Date.now();
      return immediate;
    }

    // All maxSlots are concurrently busy: wait for the first one to finish
    return new Promise((resolve, reject) => {
      const waiter = {
        expectedNavGen,
        chatUrl,
        resolve: (slot) => {
          cleanup();
          resolve(slot);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this._slotWaiters.indexOf(waiter);
        if (idx >= 0) this._slotWaiters.splice(idx, 1);
        waiter.reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted while waiting for free slot", { retryable: false }));
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this._slotWaiters.push(waiter);
    });
  }

  _releaseSlot(slot) {
    slot.lastUsedAt = Date.now();
    if (this._slotWaiters.length > 0) {
      // Prefer waking a waiter that has affinity to this exact slot (navGen / chatUrl), else FIFO
      let idx = this._slotWaiters.findIndex(
        (w) =>
          (w.expectedNavGen > 0 && w.expectedNavGen === slot.navGen) ||
          (w.chatUrl && slot.lastChatUrl && w.chatUrl.replace(/\/$/, "") === slot.lastChatUrl.replace(/\/$/, ""))
      );
      if (idx < 0) idx = 0;
      const next = this._slotWaiters.splice(idx, 1)[0];
      slot.busy = true;
      next.resolve(slot);
      return;
    }
    slot.busy = false;
  }

  async pruneIdleSlots({ evictAll = false } = {}) {
    const now = Date.now();
    const keep = [];
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot.busy) {
        keep.push(slot);
        continue;
      }
      if (!slot.isAlive()) continue;
      const isExtra = keep.length > 0;
      if (evictAll || (isExtra && now - slot.lastUsedAt >= EXTRA_SLOT_IDLE_MS)) {
        await slot.dispose();
        continue;
      }
      keep.push(slot);
    }
    this.slots = keep;
  }

  // ---------------------------------------------------------------- CDP / DOM helpers

  /** CDP command with a hard timeout (a wedged renderer must not hang a slot). */
  async _cdp(dbg, method, params = {}, timeoutMs = 15000) {
    let t;
    try {
      return await Promise.race([
        dbg.sendCommand(method, params),
        new Promise((_, rej) => {
          t = setTimeout(() => rej(new AIStudioError("AISTUDIO_PAGE_UNRESPONSIVE", `CDP ${method} timed out`, { retryable: true })), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(t);
    }
  }

  async _eval(wc, js, timeoutMs = 15000) {
    let t;
    try {
      return await Promise.race([
        wc.executeJavaScript(js, true),
        new Promise((_, rej) => {
          t = setTimeout(() => rej(new AIStudioError("AISTUDIO_PAGE_UNRESPONSIVE", "page script timed out", { retryable: true })), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(t);
    }
  }

  _js(body) {
    return `(async () => { ${pageHelpers("aistudio")} ${body} })()`;
  }

  async _waitFor(wc, exprBody, timeoutMs, label) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const ok = await this._eval(wc, this._js(`return Boolean(${exprBody});`), 5000).catch(() => false);
      if (ok) return true;
      await delay(200);
    }
    throw new AIStudioError("AISTUDIO_TIMEOUT", `waiting for ${label}`, { retryable: true });
  }

  async _load(slot, url) {
    await slot.ensureStreamHook();
    const wc = slot.win.webContents;
    const cur = wc.getURL() || "";
    const isNewChat = /\/prompts\/new_chat\b/.test(String(url));
    const isFirstWindowLoad = slot.modelsSeenAt === 0 && (!cur || cur === "about:blank");
    if (cur && cur !== "about:blank") {
      await wc.executeJavaScript("window.__aiwsOldDoc = true;", true).catch(() => {});
      // Always hop through about:blank before loading new_chat (or reloading the exact same URL)
      // so any previous /prompts/<id> Angular component tree, editor buffer, and stale G1 state unmount cleanly.
      if (isNewChat || cur.replace(/\/$/, "") === String(url).replace(/\/$/, "")) {
        await Promise.race([wc.loadURL("about:blank").catch(() => {}), delay(3000)]);
      }
    }
    await Promise.race([wc.loadURL(url).catch(() => {}), delay(30000)]);
    if (/accounts\.google\.com/.test(wc.getURL())) {
      throw new AIStudioError("AUTH_REQUIRED", `AI Studio redirected to Google sign-in. Run: ai-cli login gemini ${this.owner.accountName || ""}`.trim());
    }
    const readyExpr = isNewChat
      ? `!window.__aiwsOldDoc && Boolean($q('promptBox')) && $qa('turn').length === 0`
      : `!window.__aiwsOldDoc && Boolean($q('promptBox'))`;
    await this._waitFor(wc, readyExpr, 30000, isNewChat ? "clean new_chat prompt box" : "prompt box");
    await wc.executeJavaScript(AISTUDIO_RPC_HOOK_SCRIPT, true).catch(() => {});
    if (isFirstWindowLoad) {
      // Allow ListModels + X-AIStudio-G1-Tier entitlement bootstrap to finish on a brand-new renderer (breaks early as soon as ListModels ends)
      const waitEnd = Date.now() + 3500;
      while (!slot.modelsSeenAt && Date.now() < waitEnd) {
        await delay(100);
      }
    }
  }

  async _setThinking(wc, label) {
    return this._eval(
      wc,
      this._js(`
        const s = $q('thinkingSelect');
        if (!s) return { ok: false, reason: 'no thinking select for this model' };
        const want = ${JSON.stringify(label)};
        if ((s.innerText || '').trim() === want) return { ok: true, value: want };
        (s.querySelector('.mat-mdc-select-trigger') || s).click();
        for (let i = 0; i < 20 && !$q('selectOption'); i++) await new Promise(r => setTimeout(r, 100));
        const ORDER = ['Minimal', 'Low', 'Medium', 'High', 'Extra High'];
        const opts = $qa('selectOption');
        let opt = opts.find(o => (o.innerText || '').trim() === want);
        if (!opt && ORDER.includes(want)) {
          const wi = ORDER.indexOf(want);
          opt = opts.map(o => ({ o, i: ORDER.indexOf((o.innerText || '').trim()) })).filter(x => x.i >= 0)
            .sort((a, b) => (Math.abs(a.i - wi) - Math.abs(b.i - wi)) || (b.i - a.i))[0]?.o;
        }
        if (!opt) { $q('overlayBackdrop')?.click(); return { ok: false, reason: 'option not found' }; }
        const picked = (opt.innerText || '').trim();
        opt.click();
        await new Promise(r => setTimeout(r, 250));
        $q('overlayBackdrop')?.click();
        return { ok: (s.innerText || '').trim() === picked, value: (s.innerText || '').trim(), requested: want };
      `)
    );
  }

  async _setGrounding(wc, on) {
    return this._eval(
      wc,
      this._js(`
        const b = $q('groundingSwitch');
        if (!b) return { ok: false, reason: 'switch not found' };
        if ((b.getAttribute('aria-checked') === 'true') !== ${Boolean(on)}) { b.click(); await new Promise(r => setTimeout(r, 250)); }
        return { ok: (b.getAttribute('aria-checked') === 'true') === ${Boolean(on)} };
      `)
    );
  }

  async _setSystem(wc, text) {
    return this._eval(
      wc,
      this._js(`
        const card = $q('systemCard');
        if (!card) return { ok: false, reason: 'system instructions card not found' };
        card.click();
        let ta = null;
        for (let i = 0; i < 25 && !ta; i++) { await new Promise(r => setTimeout(r, 120)); ta = $q('systemTextarea'); }
        if (!ta) return { ok: false, reason: 'system instructions editor not found' };
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        ta.blur();
        await new Promise(r => setTimeout(r, 200));
        const close = [...document.querySelectorAll('.cdk-overlay-container button, mat-dialog-container button')]
          .find(b => /^close$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
        close?.click();
        $q('overlayBackdrop')?.click();
        return { ok: true };
      `)
    );
  }

  async _ackDialogs(wc) {
    return this._eval(
      wc,
      this._js(`
        const d = $q('dialog');
        if (!d) return null;
        const b = $btnText('dialog', 'ackButtonText') || [...d.querySelectorAll('button')].find(b => (__S.ackButtonText || []).some(r => new RegExp(r, 'i').test((b.innerText || '').trim())));
        if (!b) return null;
        const title = (d.innerText || '').split('\\n')[0].slice(0, 80);
        b.click();
        return title;
      `),
      5000
    ).catch(() => null);
  }

  async _attachFiles(slot, files) {
    const wc = slot.win.webContents;
    const resolved = files.map((f) => path.resolve(String(f)));
    for (const f of resolved) if (!fs.existsSync(f)) throw new AIStudioError("AISTUDIO_FILE_NOT_FOUND", f);
    const before = await this._eval(wc, this._js(`return $qa('attachmentChip').length;`)).catch(() => 0);
    const sel = await this._eval(
      wc,
      this._js(`for (const s of __S.fileInput) { try { if (document.querySelector(s)) return s; } catch {} } return null;`)
    );
    if (!sel) throw new AIStudioError("AISTUDIO_UI_CHANGED", "file input not found (update selectors.override.json → aistudio.fileInput)");
    await slot.ensureStreamHook();
    const dbg = wc.debugger;
    const { root } = await this._cdp(dbg, "DOM.getDocument", { depth: 0 });
    const { nodeId } = await this._cdp(dbg, "DOM.querySelector", { nodeId: root.nodeId, selector: sel });
    if (!nodeId) throw new AIStudioError("AISTUDIO_UI_CHANGED", `file input node not found for ${sel}`);
    await this._cdp(dbg, "DOM.setFileInputFiles", { nodeId, files: resolved });

    const acknowledged = [];
    const end = Date.now() + Math.max(60_000, resolved.length * 45_000);
    let last = null;
    while (Date.now() < end) {
      const ack = await this._ackDialogs(wc);
      if (ack) acknowledged.push(ack);
      last = await this._eval(
        wc,
        this._js(`
          const chips = $qa('attachmentChip').map(c => (c.innerText || '').replace(/\\s+/g, ' ').trim());
          const err = $qa('errorText').map(e => (e.innerText || '').trim()).filter(Boolean).join(' | ');
          return { chips, err };
        `)
      ).catch(() => null);
      if (last) {
        const fresh = last.chips.slice(before);
        const ready = fresh.length >= resolved.length && fresh.every((c) => /tokens?/i.test(c) && !/loading|uploading/i.test(c));
        if (ready) return { attached: fresh.length, chips: fresh, acknowledged };
        if (/fail|error|too large|unsupported/i.test(last.err || "")) throw new AIStudioError("AISTUDIO_UPLOAD_FAILED", last.err);
      }
      await delay(400);
    }
    throw new AIStudioError("AISTUDIO_UPLOAD_TIMEOUT", `files not ready: ${JSON.stringify(last && last.chips)}`, { retryable: true });
  }

  /**
   * Real-time streaming RPC capture over the slot's XHR/fetch hook:
   *  - Streams incremental `{ thoughtDelta, textDelta, usage, finishReason }` to `onStream`
   *  - Resolves immediately when the outer JSPB array closes (`depth: 1 -> 0`) OR XHR finishes
   *  - Supports `AbortSignal` to cancel active generation instantly
   */
  async _captureStreamingRpc(
    slot,
    kind,
    trigger,
    timeoutMs,
    { retry = null, onStream = null, onRpcStart = null, shouldEarlyStopText = null, signal = null, progress = null } = {}
  ) {
    await slot.ensureStreamHook();
    const wc = slot.win.webContents;

    let activeRpcId = null;
    let tier = null;
    let lastStatus = 0;
    let earlyStopInfo = null;
    let parser = kind === "generate" ? createIncrementalGenerateParser(onStream) : null;
    const rawChunks = [];

    const syncProgress = () => {
      if (!progress) return;
      progress.rpc_started = Boolean(activeRpcId);
      progress.last_status = lastStatus;
      if (kind === "generate" && parser) {
        const snap = parser.snapshot();
        progress.chunks_received = snap.chunksParsed;
        progress.thought_chars = snap.thoughts.length;
        progress.text_chars = snap.text.length;
      } else {
        progress.chunks_received = rawChunks.length;
      }
    };

    let timer = null;
    let watchdog = null;
    let onGone = null;
    let onAbort = null;
    let listener = null;

    const done = new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted by client", { retryable: false }));
      }
      timer = setTimeout(() => {
        syncProgress();
        const diag = progress
          ? ` (rpc_started=${progress.rpc_started}, chunks=${progress.chunks_received}, thought_chars=${progress.thought_chars}, text_chars=${progress.text_chars})`
          : "";
        reject(
          new AIStudioError(
            "AISTUDIO_RPC_TIMEOUT",
            `no ${kind} response after ${Math.round(timeoutMs / 1000)}s${diag}`,
            { retryable: !activeRpcId, progress: progress ? { ...progress } : undefined }
          )
        );
      }, timeoutMs);
      onGone = () => reject(new AIStudioError("AISTUDIO_PAGE_UNRESPONSIVE", "renderer exited during RPC", { retryable: true }));
      wc.once("render-process-gone", onGone);

      if (signal) {
        onAbort = () => {
          slot.abortActiveRpc().catch(() => {});
          reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted by client", { retryable: false }));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const finishNow = () => {
        if (kind === "generate" && parser) {
          const snap = parser.snapshot();
          const finalText =
            earlyStopInfo && earlyStopInfo.cutoffIdx > 0 ? snap.text.slice(0, earlyStopInfo.cutoffIdx) : snap.text;
          resolve({
            status: lastStatus || 200,
            tier,
            body: snap.rawBody,
            earlyStopped: Boolean(earlyStopInfo),
            earlyStopReason: earlyStopInfo ? earlyStopInfo.reason : null,
            parsed: {
              text: finalText,
              thoughts: snap.thoughts,
              usage: snap.usage,
              finish_reason: snap.finishReason || (earlyStopInfo ? 1 : null),
              grpc_error: earlyStopInfo ? null : snap.grpcError,
            },
          });
        } else {
          resolve({ status: lastStatus || 200, tier, body: rawChunks.join("") });
        }
      };

      listener = (ev) => {
        if (ev.kind !== kind) return;
        if (ev.type === "start") {
          activeRpcId = ev.rpcId;
          tier = ev.tier || tier;
          rawChunks.length = 0;
          if (kind === "generate") parser = createIncrementalGenerateParser(onStream);
          if (progress) {
            progress.rpc_started = true;
            progress.rpc_started_at = Date.now();
            progress.last_chunk_at = null;
            progress.chunks_received = 0;
            progress.thought_chars = 0;
            progress.text_chars = 0;
            progress.last_status = 0;
          }
          if (onRpcStart) {
            try {
              onRpcStart({ rpcId: ev.rpcId, tier });
            } catch {}
          }
          return;
        }
        if (!activeRpcId || ev.rpcId !== activeRpcId) return;
        if (ev.status) lastStatus = ev.status;

        if (ev.type === "chunk" && ev.delta) {
          if (progress) progress.last_chunk_at = Date.now();
          if (kind === "generate" && parser) {
            parser.feed(ev.delta);
            syncProgress();
            if (shouldEarlyStopText && !earlyStopInfo) {
              const snapNow = parser.snapshot();
              if (snapNow.text && snapNow.text.includes("</tool_call>")) {
                try {
                  const check = shouldEarlyStopText(snapNow.text);
                  if (check && check.shouldEarlyStop) {
                    earlyStopInfo = check;
                    slot.abortActiveRpc().catch(() => {});
                    finishNow();
                    return;
                  }
                } catch {}
              }
            }
            // Instant completion the moment gRPC-Web JSPB envelope closes `]]]`!
            if (parser.isComplete()) {
              finishNow();
              return;
            }
          } else {
            rawChunks.push(ev.delta);
          }
        } else if (ev.type === "end") {
          finishNow();
        } else if (ev.type === "abort") {
          if (signal?.aborted) {
            reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted by client", { retryable: false }));
          } else if (kind === "generate" && parser && parser.snapshot().text) {
            // Closure XhrIo may abort stream socket right after receiving closing `]]]`
            finishNow();
          } else {
            reject(new AIStudioError("AISTUDIO_RPC_FAILED", "RPC aborted by page", { retryable: true }));
          }
        } else if (ev.type === "error") {
          reject(new AIStudioError("AISTUDIO_RPC_FAILED", ev.error || "XHR network error", { retryable: true }));
        }
      };

      slot._rpcListeners.add(listener);
    });

    done.catch(() => {});
    try {
      await trigger();
      if (retry) {
        watchdog = setTimeout(() => {
          if (!activeRpcId && !signal?.aborted) retry().catch(() => {});
        }, 8000);
      }
      return await done;
    } finally {
      clearTimeout(timer);
      if (watchdog) clearTimeout(watchdog);
      if (listener) slot._rpcListeners.delete(listener);
      if (onGone) wc.removeListener("render-process-gone", onGone);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  // ---------------------------------------------------------------- single attempt on a slot

  async _attemptOnSlot(slot, opts, attemptNo, state) {
    const { text, modelId, effort, system, grounding, files, rpcTimeoutMs, onStream, onRpcStart, shouldEarlyStopText, signal } = opts;
    if (signal?.aborted) throw new AIStudioError("AISTUDIO_ABORTED", "Request aborted", { retryable: false });

    const continueUrl = opts.chat_url || (opts.continue_chat ? state.chatUrl || slot.lastChatUrl || "" : "");
    if (slot.isAlive()) {
      const preCur = slot.currentUrl();
      const preOnTarget = continueUrl ? preCur.replace(/\/$/, "") === continueUrl.replace(/\/$/, "") : false;
      const preSameLiveTurn =
        Boolean(opts.continue_chat && opts.expected_nav_gen && slot.navGen === opts.expected_nav_gen) &&
        /aistudio\.google\.com\/prompts\//.test(preCur);
      const willKeepCurrent =
        attemptNo === 0 &&
        (preSameLiveTurn ||
          (opts.continue_chat && !opts.chat_url && !opts.expected_nav_gen && /aistudio\.google\.com\/prompts\/(?!new_chat)/.test(preCur)) ||
          preOnTarget);
      // Periodically recycle long-lived renderers between separate chats so Angular/G1 entitlement state never goes stale
      if (!willKeepCurrent && slot.turnsCompleted >= MAX_SLOT_TURNS_BEFORE_RECYCLE) {
        await slot.dispose();
        this.owner.rendererRecycles = (this.owner.rendererRecycles || 0) + 1;
      }
    }

    slot.ensureWindow();
    const wc = slot.win.webContents;
    const cur = slot.currentUrl();
    const prevSlotNavGen = slot.navGen;
    const navGen = ++this._globalNavGen;
    slot.navGen = navGen;

    let target = NEW_CHAT_URL + (modelId ? `?model=${encodeURIComponent(modelId)}` : "");
    if (continueUrl) target = continueUrl;
    const onTarget = continueUrl ? cur.replace(/\/$/, "") === continueUrl.replace(/\/$/, "") : false;
    const sameLiveTurn =
      Boolean(opts.continue_chat && opts.expected_nav_gen && prevSlotNavGen === opts.expected_nav_gen) &&
      /aistudio\.google\.com\/prompts\//.test(cur);
    const keepCurrent =
      attemptNo === 0 &&
      (sameLiveTurn ||
        (opts.continue_chat && !opts.chat_url && !opts.expected_nav_gen && /aistudio\.google\.com\/prompts\/(?!new_chat)/.test(cur)) ||
        onTarget);

    if (!keepCurrent) {
      slot.appliedSettings = null;
      await this._load(slot, target);
    } else {
      await slot.ensureStreamHook();
    }

    const settings = {};
    const wantEffort = effort ? EFFORT_LABELS[String(effort).toLowerCase()] || String(effort) : "";
    const wantGrounding = grounding !== null && grounding !== undefined && grounding !== "" ? Boolean(grounding) : null;
    const prev = keepCurrent ? slot.appliedSettings : null;

    if (wantEffort && (!prev || prev.effort !== wantEffort)) {
      settings.thinking = await this._setThinking(wc, wantEffort).catch((e) => ({ ok: false, reason: e.message }));
    }
    if (wantGrounding !== null && (!prev || prev.grounding !== wantGrounding)) {
      settings.grounding = await this._setGrounding(wc, wantGrounding).catch((e) => ({ ok: false, reason: e.message }));
    }
    if (system && !keepCurrent) {
      settings.system = await this._setSystem(wc, String(system)).catch((e) => ({ ok: false, reason: e.message }));
    }
    if (files.length) settings.files = await this._attachFiles(slot, files);

    const submit = async (isRetry) => {
      const r = await this._eval(
        wc,
        this._js(`
          $q('overlayBackdrop')?.click();
          const ta = $q('promptBox');
          if (!ta) return 'no prompt box';
          const want = ${JSON.stringify(text)};
          if (${isRetry} && ta.value === '') return 'already sent';
          if (${isRetry} && ta.value !== want) return 'skip';
          ta.focus();
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, want);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
          let btn = null;
          for (let i = 0; i < 40 && !(btn = $btnText('runButtonScope', 'runButtonText')); i++) await new Promise(r => setTimeout(r, 100));
          if (!btn) return 'run button not enabled';
          btn.click();
          return 'ok';
        `)
      );
      if (!isRetry && r !== "ok") {
        throw new AIStudioError(
          r === "no prompt box" || r === "run button not enabled" ? "AISTUDIO_UI_CHANGED" : "AISTUDIO_SUBMIT_FAILED",
          r,
          { retryable: true }
        );
      }
      if (isRetry && r === "run button not enabled") {
        wc.sendInputEvent({ type: "keyDown", keyCode: "Enter", modifiers: ["control"] });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Enter", modifiers: ["control"] });
      }
      return r;
    };

    state.phase = "generating";
    state.progress = {
      rpc_started: false,
      rpc_started_at: null,
      last_chunk_at: null,
      chunks_received: 0,
      thought_chars: 0,
      text_chars: 0,
      last_status: 0,
    };
    const tSubmit = Date.now();
    let streamedAny = false;
    const wrappedStream =
      typeof onStream === "function"
        ? (delta) => {
            if (delta.thoughtDelta || delta.textDelta) streamedAny = true;
            onStream(delta);
          }
        : null;

    let cap;
    try {
      cap = await this._captureStreamingRpc(slot, "generate", () => submit(false), rpcTimeoutMs, {
        retry: () => submit(true),
        onStream: wrappedStream,
        onRpcStart,
        shouldEarlyStopText,
        signal,
        progress: state.progress,
      });
    } catch (err) {
      // Never retry on top of an attempt that already streamed partial tokens to the caller!
      if (err instanceof AIStudioError) {
        err.streamedAny = streamedAny;
        if (streamedAny) err.retryable = false;
      }
      throw err;
    }

    const body = String(cap.body || "");
    const parsed = cap.parsed || parseGenerateResponse(body);
    if (cap.status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(cap.status !== 200 ? body : "")) {
      const qErr = new AIStudioError(
        "QUOTA_EXHAUSTED",
        `AI Studio quota/rate limit for account '${this.owner.accountName}': ${body.slice(0, 500)}`,
        { retryable: false, tier: cap.tier || null, dailyQuota: isDailyQuotaMessage(body) }
      );
      qErr.streamedAny = streamedAny;
      throw qErr;
    }
    if (parsed.grpc_error && !parsed.text) {
      const grpcClassified = classifyGrpcError(parsed.grpc_error, this.owner.accountName, cap.tier || null);
      if (grpcClassified) {
        grpcClassified.streamedAny = streamedAny;
        if (streamedAny) grpcClassified.retryable = false;
        throw grpcClassified;
      }
    }
    if (cap.status === 401) {
      throw new AIStudioError("AUTH_REQUIRED", `HTTP ${cap.status}: ${body.slice(0, 200)}`);
    }
    if (cap.status === 403) {
      throw new AIStudioError("AISTUDIO_PERMISSION_DENIED", `HTTP 403: ${body.slice(0, 300)}`, {
        retryable: !streamedAny,
        tier: cap.tier || null,
      });
    }
    if (cap.status && cap.status !== 200) {
      throw new AIStudioError(`AISTUDIO_HTTP_${cap.status}`, body.slice(0, 300), { retryable: !streamedAny && cap.status >= 500 });
    }

    if (!parsed.text) {
      const alert = await this._eval(
        wc,
        this._js(`return $qa('errorText').map(e => (e.innerText||'').trim()).filter(Boolean).join(' | ').slice(0, 400);`)
      ).catch(() => "");
      if (/quota|rate limit|exhausted/i.test(alert)) {
        const qErr = new AIStudioError("QUOTA_EXHAUSTED", alert, { retryable: false, tier: cap.tier || null });
        qErr.streamedAny = streamedAny;
        throw qErr;
      }
      const thoughtNote = parsed.thoughts ? ` [thoughts_chars=${parsed.thoughts.length}, no final text]` : "";
      throw new AIStudioError("AISTUDIO_EMPTY_RESPONSE", `${alert || "no text"}${thoughtNote} (raw: ${body.slice(0, 200)})`, {
        retryable: !streamedAny || !parsed.text,
      });
    }

    // Brief 600ms check for fast CreatePrompt URL update; otherwise _watchChatUrl backfills asynchronously without delaying response!
    let chatUrl = slot.currentUrl();
    for (let i = 0; i < 4 && /new_chat/.test(chatUrl); i++) {
      await delay(150);
      chatUrl = slot.currentUrl();
    }

    slot.appliedSettings = {
      effort: wantEffort || (prev ? prev.effort : ""),
      grounding: wantGrounding !== null ? wantGrounding : prev ? prev.grounding : null,
    };
    slot.turnsCompleted++;
    const savedChatUrl = /new_chat/.test(chatUrl) ? null : chatUrl;
    if (savedChatUrl) {
      slot.lastChatUrl = savedChatUrl;
      this._lastChatUrl = savedChatUrl;
    }

    return {
      text: parsed.text,
      thoughts: parsed.thoughts || undefined,
      usage: parsed.usage,
      finish_reason: parsed.finish_reason,
      early_stopped: Boolean(cap.earlyStopped),
      early_stop_reason: cap.earlyStopReason || undefined,
      subscription_tier: cap.tier || null,
      billing: cap.tier ? "google-ai-subscription" : "free-tier",
      chat_url: savedChatUrl,
      nav_gen: navGen,
      slot_id: slot.slotId,
      settings,
      rpc_ms: Date.now() - tSubmit,
    };
  }

  // ---------------------------------------------------------------- public API (jobs)

  /** Start a chat job; runs immediately in parallel across up to `maxSlots` slots on the account! */
  submit(input = {}) {
    const text = String(input.prompt || "").trim();
    if (!text) throw new Error("Prompt is required");
    if (input.max_slots) this.setMaxSlots(input.max_slots);

    const opts = {
      text,
      modelId: normalizeModel(input.model),
      effort: input.effort || "",
      system: input.system || "",
      grounding: input.grounding,
      files: Array.isArray(input.files) ? input.files.filter(Boolean) : [],
      chat_url: input.chat_url || "",
      continue_chat: Boolean(input.continue_chat),
      expected_nav_gen: Number(input.expected_nav_gen || 0),
      retries: Math.max(0, Math.min(5, Number(input.retries ?? 2))),
      quotaBackoff: input.quota_backoff !== false && !input.continue_chat,
      quotaBackoffMs: Array.isArray(input.quota_backoff_ms) ? input.quota_backoff_ms : [15000, 30000],
      // Decouple underlying RPC lifetime from collect()'s wait timeout:
      // Unless rpc_timeout_sec is explicitly set (e.g. /v1 HTTP gateway), keep the RPC alive up to 900s (15m)
      // so a timed-out `run`/`collect` genuinely stays in_progress and can be resumed via `collect`/`fetch`.
      rpcTimeoutMs:
        (input.rpc_timeout_sec
          ? Math.max(30, Number(input.rpc_timeout_sec))
          : Math.max(900, Number(input.timeout_sec || 0))) * 1000,
      tag: input.tag || "",
      onLateChatUrl: typeof input.onLateChatUrl === "function" ? input.onLateChatUrl : null,
      onStream: typeof input.onStream === "function" ? input.onStream : null,
      onRpcStart: typeof input.onRpcStart === "function" ? input.onRpcStart : null,
      onRetryBeforeStream: typeof input.onRetryBeforeStream === "function" ? input.onRetryBeforeStream : null,
      shouldEarlyStopText: typeof input.shouldEarlyStopText === "function" ? input.shouldEarlyStopText : null,
      signal: input.signal || null,
    };

    const abortableDelay = (ms, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          return reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted during retry backoff", { retryable: false }));
        }
        const t = setTimeout(() => {
          if (signal) signal.removeEventListener("abort", onAb);
          resolve();
        }, ms);
        const onAb = () => {
          clearTimeout(t);
          reject(new AIStudioError("AISTUDIO_ABORTED", "Request aborted during retry backoff", { retryable: false }));
        };
        if (signal) signal.addEventListener("abort", onAb, { once: true });
      });

    const job = {
      id: crypto.randomUUID(),
      status: "queued",
      phase: "acquiring_slot",
      attempts: [],
      createdAt: Date.now(),
      model: opts.modelId || null,
      chatUrl: "",
      slotId: null,
      rpcTimeoutSec: Math.round(opts.rpcTimeoutMs / 1000),
      progress: {
        rpc_started: false,
        rpc_started_at: null,
        last_chunk_at: null,
        chunks_received: 0,
        thought_chars: 0,
        text_chars: 0,
        last_status: 0,
      },
    };
    this.jobs.set(job.id, job);
    this._pruneJobs();

    job.promise = (async () => {
      const slot = await this._acquireSlot({
        expectedNavGen: opts.expected_nav_gen,
        chatUrl: opts.chat_url || (opts.continue_chat ? this._lastChatUrl : ""),
        signal: opts.signal,
      });
      job.slotId = slot.slotId;
      job.status = "running";
      const t0 = Date.now();
      let quotaRetriesUsed = 0;
      const maxQuotaRetries = opts.quotaBackoff ? Math.min(2, opts.quotaBackoffMs.length) : 0;
      try {
        for (let i = 0; i <= opts.retries + maxQuotaRetries; i++) {
          try {
            const r = await this._attemptOnSlot(slot, opts, i, job);
            job.chatUrl = r.chat_url || job.chatUrl;
            this.owner.totalJobsCompleted++;
            this.owner.lastTaskFinishedAt = Date.now();
            this.owner.lastActivityAt = Date.now();
            const result = {
              ok: true,
              provider: "aistudio",
              mode: "chat",
              job_id: job.id,
              model: opts.modelId || null,
              ...r,
              attempts: i + 1,
              elapsed_ms: Date.now() - t0,
            };
            if (i > 0) result.recovered_from = job.attempts.map((a) => a.error);
            job.status = "done";
            job.result = result;
            upsertSession({
              job_id: job.id,
              provider: "aistudio",
              mode: "chat",
              chat_url: r.chat_url || undefined,
              status: "completed",
              tag: opts.tag || undefined,
              account: this.owner.accountName,
            });
            if (!r.chat_url) this._watchChatUrl(slot, job, opts, r.nav_gen);
            return result;
          } catch (err) {
            const e = err instanceof AIStudioError ? err : new AIStudioError("AISTUDIO_ERROR", err?.message || String(err), { retryable: true });
            job.attempts.push({ attempt: i + 1, error: e.message, tier: e.tier || null });

            if (e.code === "QUOTA_EXHAUSTED") {
              // Genuine TIER2 per-day per-model cap (e.g. 100 RPD on gemini-4-neon): slot is healthy, do NOT waste 45s sleeping on same model!
              if (e.dailyQuota && e.tier) {
                job.status = "error";
                job.error = e;
                throw e;
              }
              // Stale renderer (missing X-AIStudio-G1-Tier) or transient per-minute TPM spike: dispose slot so fresh renderer hydrates TIER2
              await slot.dispose();
              this.owner.rendererRecycles = (this.owner.rendererRecycles || 0) + 1;
              if (!e.streamedAny && !opts.signal?.aborted && quotaRetriesUsed < maxQuotaRetries) {
                const waitMs = !e.tier && quotaRetriesUsed === 0 ? 2000 : opts.quotaBackoffMs[quotaRetriesUsed] || 15000;
                quotaRetriesUsed++;
                if (opts.onRetryBeforeStream) {
                  try {
                    opts.onRetryBeforeStream({ reason: "QUOTA_EXHAUSTED", waitMs, attempt: i + 1, tier: e.tier || null });
                  } catch {}
                }
                await abortableDelay(waitMs, opts.signal);
                continue;
              }
              job.status = "error";
              job.error = e;
              throw e;
            }

            const regularAttemptsLeft = i - quotaRetriesUsed < opts.retries;
            if (!e.retryable || !regularAttemptsLeft || opts.signal?.aborted) {
              job.status = "error";
              job.error = e;
              throw e;
            }
            if (!e.streamedAny && opts.onRetryBeforeStream) {
              try {
                opts.onRetryBeforeStream({ reason: e.code, attempt: i + 1 });
              } catch {}
            }
            if (/UNRESPONSIVE|UI_CHANGED|PERMISSION_DENIED|GRPC_3|EMPTY_RESPONSE/.test(e.code)) {
              await slot.dispose();
              this.owner.rendererRecycles = (this.owner.rendererRecycles || 0) + 1;
            }
            const delayLadder = e.code === "AISTUDIO_GRPC_14" ? [4000, 10000, 20000, 30000, 40000] : [1500, 4000, 8000, 15000, 20000];
            await abortableDelay(delayLadder[Math.max(0, i - quotaRetriesUsed)] || delayLadder[delayLadder.length - 1], opts.signal);
          }
        }
        throw new Error("unreachable");
      } finally {
        this._releaseSlot(slot);
      }
    })().catch((err) => {
      job.status = "error";
      job.error = job.error || err;
      throw err;
    });

    job.promise.catch(() => {});
    upsertSession({
      job_id: job.id,
      provider: "aistudio",
      mode: "chat",
      status: "submitted",
      tag: opts.tag || undefined,
      account: this.owner.accountName,
    });
    return {
      ok: true,
      provider: "aistudio",
      job_id: job.id,
      status: job.status,
      model: job.model,
      resume_hint: `ai-cli aistudio collect --job-id ${job.id}`,
    };
  }

  /** Late save: watch the specific slot for `/prompts/<id>` up to 60 s (guarded by `slot.navGen === navGen`). */
  _watchChatUrl(slot, job, opts, navGen) {
    const end = Date.now() + 60_000;
    const tick = () => {
      if (!slot.isAlive() || Date.now() > end || slot.navGen !== navGen) return;
      const u = slot.currentUrl();
      if (/aistudio\.google\.com\/prompts\/(?!new_chat)/.test(u)) {
        job.chatUrl = u;
        if (job.result) job.result.chat_url = u;
        slot.lastChatUrl = u;
        this._lastChatUrl = u;
        upsertSession({
          job_id: job.id,
          provider: "aistudio",
          mode: "chat",
          chat_url: u,
          status: "completed",
          tag: opts.tag || undefined,
          account: this.owner.accountName,
        });
        if (opts.onLateChatUrl) {
          try {
            opts.onLateChatUrl(u);
          } catch {}
        }
        return;
      }
      setTimeout(tick, 300);
    };
    setTimeout(tick, 300);
  }

  _formatJobProgress(job) {
    const p = job && job.progress;
    const now = Date.now();
    if (!p) return null;
    return {
      rpc_started: Boolean(p.rpc_started),
      chunks_received: Number(p.chunks_received || 0),
      thought_chars: Number(p.thought_chars || 0),
      text_chars: Number(p.text_chars || 0),
      last_status: Number(p.last_status || 0),
      elapsed_sec: job.createdAt ? Math.round((now - job.createdAt) / 1000) : null,
      idle_sec: p.last_chunk_at
        ? Math.round((now - p.last_chunk_at) / 1000)
        : p.rpc_started_at
          ? Math.round((now - p.rpc_started_at) / 1000)
          : null,
    };
  }

  async collect({ job_id = "", timeout_sec = 180 } = {}) {
    const job = this.jobs.get(job_id);
    if (!job) {
      return {
        ok: false,
        provider: "aistudio",
        error: `Unknown job_id '${job_id}' (jobs live in memory; for finished chats use: ai-cli aistudio read <chat_url>)`,
      };
    }
    const timeoutMs = Math.max(1, Number(timeout_sec) || 180) * 1000;
    let t;
    const outcome = await Promise.race([
      job.promise.then(
        (r) => ({ r }),
        (e) => ({ e })
      ),
      new Promise((res) => {
        t = setTimeout(() => res({ timeout: true }), timeoutMs);
      }),
    ]);
    clearTimeout(t);
    if (outcome.r) return outcome.r;
    if (outcome.e) {
      const e = outcome.e;
      return {
        ok: false,
        provider: "aistudio",
        job_id,
        error: e.message,
        error_code: e.code || "AISTUDIO_ERROR",
        attempts: job.attempts,
        retryable: Boolean(e.retryable),
        daily_quota: Boolean(e.dailyQuota),
        progress: this._formatJobProgress(job),
      };
    }
    upsertSession({ job_id, provider: "aistudio", mode: "chat", status: "timed_out", chat_url: job.chatUrl || undefined });
    return {
      ok: false,
      timed_out: true,
      status: "in_progress",
      provider: "aistudio",
      job_id,
      error: `AI Studio request timed out after ${Math.round(timeoutMs / 1000)}s (phase: ${job.phase})`,
      error_code: "TIMEOUT",
      phase: job.phase,
      slot_id: job.slotId,
      rpc_timeout_sec: job.rpcTimeoutSec || 900,
      progress: this._formatJobProgress(job),
      attempts: job.attempts,
      chat_url: job.chatUrl || null,
      resume_hint: `ai-cli aistudio collect --job-id ${job_id} --timeout 600`,
    };
  }

  async run(input = {}) {
    const sub = this.submit(input);
    return this.collect({ job_id: sub.job_id, timeout_sec: input.timeout_sec || 300 });
  }

  listJobs() {
    return [...this.jobs.values()].map((j) => ({
      job_id: j.id,
      status: j.status,
      phase: j.phase,
      slot_id: j.slotId,
      model: j.model,
      attempts: j.attempts.length,
      progress: this._formatJobProgress(j),
      created_at: new Date(j.createdAt).toISOString(),
    }));
  }

  _pruneJobs() {
    const cutoff = Date.now() - 6 * 3600 * 1000;
    for (const [id, j] of this.jobs) if (j.createdAt < cutoff && j.status !== "running") this.jobs.delete(id);
  }

  // ---------------------------------------------------------------- models / read / doctor

  async listModels({ refresh = false, all = false } = {}) {
    if (!refresh && this._models && Date.now() - this._modelsAt < 30 * 60 * 1000) {
      return { ok: true, provider: "aistudio", cached: true, models: all ? this._models : this._models.filter(isChatModel) };
    }
    const slot = await this._acquireSlot({});
    try {
      const cap = await this._captureStreamingRpc(slot, "models", () => this._load(slot, NEW_CHAT_URL), 45000);
      const models = parseListModels(cap.body);
      if (!models.length) throw new AIStudioError("AISTUDIO_EMPTY_RESPONSE", "ListModels returned no models");
      this._models = models;
      this._modelsAt = Date.now();
      return { ok: true, provider: "aistudio", cached: false, models: all ? models : models.filter(isChatModel) };
    } finally {
      this._releaseSlot(slot);
    }
  }

  async read(chatUrl) {
    if (!/aistudio\.google\.com\/prompts\//.test(String(chatUrl))) {
      throw new Error("Usage: ai-cli aistudio read <https://aistudio.google.com/prompts/...>");
    }
    const slot = await this._acquireSlot({ chatUrl });
    try {
      const onPage = slot.currentUrl().replace(/\/$/, "") === String(chatUrl).replace(/\/$/, "");
      if (!onPage) await this._load(slot, chatUrl);
      const wc = slot.win.webContents;
      await this._waitFor(wc, `$qa('turnText').some(n => (n.innerText || '').trim().length > 0)`, 20000, "chat turns").catch(() => {});
      const turns = await this._eval(
        wc,
        this._js(`
          return $qa('turn').map(t => {
            const nodes = $qa('turnText', t);
            const top = nodes.filter(n => !nodes.some(other => other !== n && other.contains(n)));
            return {
              role: ($q('turnRole', t)?.getAttribute('data-turn-role') || (/agent-turn|model/.test(t.className) ? 'Model' : 'User')).toLowerCase(),
              text: (top.map(n => (n.innerText || '').trim()).filter(Boolean).join('\\n')).trim(),
            };
          }).filter(x => x.text);
        `)
      );
      const lastModel = [...turns].reverse().find((t) => t.role === "model");
      slot.lastChatUrl = slot.currentUrl();
      return {
        ok: true,
        provider: "aistudio",
        chat_url: slot.currentUrl(),
        turns,
        last_assistant_text: lastModel ? lastModel.text : "",
      };
    } finally {
      this._releaseSlot(slot);
    }
  }

  async doctor() {
    const slot = await this._acquireSlot({});
    try {
      await this._load(slot, NEW_CHAT_URL);
      const wc = slot.win.webContents;
      const report = await this._eval(
        wc,
        this._js(`
          const out = {};
          for (const k of Object.keys(__S)) {
            if (/Text$/.test(k) && k !== 'turnText' && k !== 'errorText') continue;
            out[k] = __S[k].findIndex(s => { try { return !!document.querySelector(s); } catch { return false; } });
          }
          out.runButton = $btnText('runButtonScope', 'runButtonText', { any: true }) ? 0 : -1;
          return out;
        `)
      );
      const optional = new Set([
        "attachmentChip",
        "selectOption",
        "overlayBackdrop",
        "systemTextarea",
        "turn",
        "turnRole",
        "turnText",
        "dialog",
        "errorText",
      ]);
      const broken = Object.entries(report)
        .filter(([k, i]) => i < 0 && !optional.has(k))
        .map(([k]) => k);
      return {
        ok: broken.length === 0,
        provider: "aistudio",
        matched_candidate_index: report,
        broken,
        pool: this.getPoolStats(),
        hint: broken.length
          ? 'Add working selectors to <userData>/selectors.override.json → { "aistudio": { "<key>": ["..."] } }'
          : undefined,
      };
    } finally {
      this._releaseSlot(slot);
    }
  }

  async dispose() {
    while (this._slotWaiters.length) {
      const w = this._slotWaiters.shift();
      w.reject(new AIStudioError("AISTUDIO_DISPOSED", "AIStudioChat disposed", { retryable: false }));
    }
    const all = [...this.slots];
    this.slots = [];
    for (const s of all) {
      await s.dispose();
    }
  }
}

module.exports = {
  AIStudioChat,
  AIStudioError,
  parseGenerateResponse,
  createIncrementalGenerateParser,
  normalizeSparseJspbJson,
  parseListModels,
  normalizeModel,
  isChatModel,
};

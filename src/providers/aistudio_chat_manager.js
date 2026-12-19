/**
 * AI Studio chat (Playground) without an API key — runs on the signed-in Google account,
 * so Google AI Pro/Ultra accounts use their subscription tier (request header X-AIStudio-G1-Tier).
 *
 * Why DOM submit + CDP read (instead of calling the RPC directly):
 *  - MakerSuiteService/GenerateContent carries a per-request BotGuard token ("!xMel...") generated
 *    by page JS; forging it is not possible/allowed, so the page must send the request itself.
 *  - The answer is read from the raw JSPB response via the DevTools protocol (Network.getResponseBody):
 *    exact text + token usage, no DOM scraping, no waiting for animations.
 */

const RPC_GENERATE = "MakerSuiteService/GenerateContent";
const NEW_CHAT_URL = "https://aistudio.google.com/prompts/new_chat";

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
  };
  return alias[m] || m;
}

/**
 * Parse the GenerateContent JSPB (array of streamed chunks).
 * chunk = [candidates, promptFeedback?, usage?, ..., responseId]
 * candidate = [content, finishReason?, ...]; content = [parts, role]; part = [null, text, ...]
 */
function parseGenerateResponse(raw) {
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { text: "", thoughts: "", usage: null, finish_reason: null, parse_error: true };
  }
  const chunks = Array.isArray(data) && Array.isArray(data[0]) && Array.isArray(data[0][0]) && Array.isArray(data[0][0][0]) ? data[0] : data;
  let text = "";
  let thoughts = "";
  let usage = null;
  let finish = null;
  const isThought = (p) => p[12] === 1 || p[12] === true || p[13] === 1 || p[13] === true;
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    if (!Array.isArray(chunk)) continue;
    for (const cand of Array.isArray(chunk[0]) ? chunk[0] : []) {
      const parts = cand?.[0]?.[0];
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (!Array.isArray(p) || typeof p[1] !== "string" || !p[1]) continue;
          if (isThought(p)) thoughts += p[1];
          else text += p[1];
        }
      }
      if (cand?.[1] != null) finish = cand[1];
    }
    const u = chunk[2];
    if (Array.isArray(u) && typeof u[0] === "number") {
      usage = { prompt_tokens: u[0], output_tokens: u[1] ?? null, total_tokens: u[2] ?? null, thought_tokens: u[9] ?? null };
    }
  }
  return { text, thoughts, usage, finish_reason: finish };
}

class AIStudioChat {
  /** @param {import('./aistudio_tts_manager').AIStudioTTSManager} owner (shares partition + queue) */
  constructor(owner) {
    this.owner = owner;
    this.chatWindow = null;
  }

  _window() {
    // Dedicated hidden window (separate from the TTS one) so chat + TTS never clobber each other's page.
    const o = this.owner;
    if (this.chatWindow && !this.chatWindow.isDestroyed()) return this.chatWindow;
    const { BrowserWindow, shell } = require("electron");
    const path = require("node:path");
    const win = new BrowserWindow({
      width: 1360,
      height: 920,
      show: false,
      title: `${o.windowTitle || "AI Studio"} — Chat`,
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
    win.on("close", (e) => {
      if (!o.quitting) {
        e.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      if (this.chatWindow === win) this.chatWindow = null;
    });
    this.chatWindow = win;
    return win;
  }

  async _eval(wc, js, timeoutMs = 15000) {
    return Promise.race([wc.executeJavaScript(js, true), delay(timeoutMs).then(() => Promise.reject(new Error("eval timeout")))]);
  }

  async _waitFor(wc, expr, timeoutMs, label) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const ok = await this._eval(wc, `Boolean(${expr})`, 5000).catch(() => false);
      if (ok) return true;
      await delay(200);
    }
    throw new Error(`AISTUDIO_TIMEOUT waiting for ${label}`);
  }

  async _load(wc, url) {
    await wc.loadURL(url).catch(() => {});
    const cur = wc.getURL();
    if (/accounts\.google\.com/.test(cur)) {
      throw new Error("AUTH_REQUIRED: AI Studio redirected to Google sign-in. Run: ai-cli login gemini " + (this.owner.accountName || ""));
    }
    await this._waitFor(wc, `document.querySelector('textarea[formcontrolname=promptText]')`, 30000, "prompt box");
  }

  async _setThinking(wc, label) {
    return this._eval(
      wc,
      `(async () => {
        const s = document.querySelector('mat-select[aria-label="Thinking Level"]');
        if (!s) return { ok: false, reason: 'no thinking select for this model' };
        if ((s.innerText || '').trim() === ${JSON.stringify(label)}) return { ok: true, value: ${JSON.stringify(label)} };
        (s.querySelector('.mat-mdc-select-trigger') || s).click();
        for (let i = 0; i < 20 && !document.querySelector('mat-option'); i++) await new Promise(r => setTimeout(r, 100));
        const ORDER = ['Minimal', 'Low', 'Medium', 'High', 'Extra High'];
        const want = ${JSON.stringify(label)};
        const opts = [...document.querySelectorAll('mat-option')];
        let opt = opts.find(o => (o.innerText || '').trim() === want);
        if (!opt && ORDER.includes(want)) {
          // Nearest available level (prefer the next higher one)
          const wi = ORDER.indexOf(want);
          opt = opts.map(o => ({ o, i: ORDER.indexOf((o.innerText || '').trim()) })).filter(x => x.i >= 0)
            .sort((a, b) => (Math.abs(a.i - wi) - Math.abs(b.i - wi)) || (b.i - a.i))[0]?.o;
        }
        if (!opt) { document.querySelector('.cdk-overlay-backdrop')?.click(); return { ok: false, reason: 'option not found' }; }
        const picked = (opt.innerText || '').trim();
        opt.click();
        await new Promise(r => setTimeout(r, 250));
        document.querySelector('.cdk-overlay-backdrop')?.click();
        return { ok: (s.innerText || '').trim() === picked, value: (s.innerText || '').trim(), requested: want };
      })()`
    );
  }

  async _setSwitch(wc, aria, on) {
    return this._eval(
      wc,
      `(async () => {
        const b = document.querySelector('button[role=switch][aria-label=${JSON.stringify(aria)}]');
        if (!b) return { ok: false, reason: 'switch not found' };
        const cur = b.getAttribute('aria-checked') === 'true';
        if (cur !== ${Boolean(on)}) { b.click(); await new Promise(r => setTimeout(r, 250)); }
        return { ok: (b.getAttribute('aria-checked') === 'true') === ${Boolean(on)} };
      })()`
    );
  }

  async _setSystem(wc, text) {
    return this._eval(
      wc,
      `(async () => {
        const card = document.querySelector('button.system-instructions-card') ||
          [...document.querySelectorAll('ms-run-settings button')].find(b => /^System instructions/.test((b.innerText || '').trim()));
        if (!card) return { ok: false, reason: 'system instructions card not found' };
        card.click();
        let ta = null;
        for (let i = 0; i < 25 && !ta; i++) {
          await new Promise(r => setTimeout(r, 120));
          ta = document.querySelector('textarea[aria-label="System instructions"]');
        }
        if (!ta) return { ok: false, reason: 'system instructions editor not found' };
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        ta.blur();
        await new Promise(r => setTimeout(r, 200));
        const close = [...document.querySelectorAll('.cdk-overlay-container button, mat-dialog-container button')].find(b => /close/i.test((b.getAttribute('aria-label') || b.innerText || '')));
        close?.click();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { ok: true };
      })()`
    );
  }

  /** Attach CDP, run trigger(), resolve with the GenerateContent request headers + raw body. */
  async _captureGenerate(wc, trigger, timeoutMs, retry = null) {
    const dbg = wc.debugger;
    const wasAttached = dbg.isAttached();
    if (!wasAttached) dbg.attach("1.3");
    await dbg.sendCommand("Network.enable", { maxResourceBufferSize: 64 * 1024 * 1024, maxTotalBufferSize: 128 * 1024 * 1024 }).catch(() => {});
    const pending = new Map();
    let onMsg;
    let watchdog = null;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`AISTUDIO_TIMEOUT: no GenerateContent response after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      onMsg = async (_e, method, params) => {
        try {
          if (method === "Network.requestWillBeSent") {
            const r = params.request || {};
            if (r.method === "POST" && String(r.url || "").endsWith(RPC_GENERATE)) {
              pending.set(params.requestId, { headers: r.headers || {}, t0: Date.now() });
            }
          } else if (method === "Network.responseReceived" && pending.has(params.requestId)) {
            pending.get(params.requestId).status = params.response?.status;
          } else if (method === "Network.loadingFinished" && pending.has(params.requestId)) {
            const meta = pending.get(params.requestId);
            const body = await dbg.sendCommand("Network.getResponseBody", { requestId: params.requestId });
            clearTimeout(timer);
            resolve({ ...meta, body: body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf-8") : body.body });
          } else if (method === "Network.loadingFailed" && pending.has(params.requestId)) {
            clearTimeout(timer);
            reject(new Error(`AISTUDIO_RPC_FAILED: ${params.errorText || "loading failed"}`));
          }
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      };
      dbg.on("message", onMsg);
    });
    try {
      await trigger();
      if (retry) {
        watchdog = setTimeout(() => {
          if (pending.size === 0) retry().catch(() => {});
        }, 8000);
      }
      return await done;
    } finally {
      if (watchdog) clearTimeout(watchdog);
      dbg.removeListener("message", onMsg);
      if (!wasAttached) {
        try {
          dbg.detach();
        } catch {}
      }
    }
  }

  async run({ prompt = "", model = "", effort = "", system = "", grounding = null, chat_url = "", continue_chat = false, timeout_sec = 300, files = [] } = {}) {
    const o = this.owner;
    return o._enqueue(async () => {
      const t0 = Date.now();
      const text = String(prompt || "").trim();
      if (!text) throw new Error("Prompt is required");
      if (Array.isArray(files) && files.length) throw new Error("AI Studio chat: file attachments are not supported yet (inline the content in the prompt)");

      const win = this._window();
      const wc = win.webContents;
      const modelId = normalizeModel(model);
      const cur = wc.getURL();
      let target = NEW_CHAT_URL + (modelId ? `?model=${encodeURIComponent(modelId)}` : "");
      if (chat_url) target = chat_url;
      else if (continue_chat && /aistudio\.google\.com\/prompts\//.test(cur)) target = "";
      if (target) await this._load(wc, target);

      const settings = {};
      if (effort) {
        const label = EFFORT_LABELS[String(effort).toLowerCase()] || String(effort);
        settings.thinking = await this._setThinking(wc, label).catch((e) => ({ ok: false, reason: e.message }));
      }
      if (grounding !== null && grounding !== undefined && grounding !== "") {
        settings.grounding = await this._setSwitch(wc, "Grounding with Google Search", Boolean(grounding)).catch((e) => ({ ok: false, reason: e.message }));
      }
      if (system) settings.system = await this._setSystem(wc, String(system)).catch((e) => ({ ok: false, reason: e.message }));

      // Fill the prompt (only if the box is empty or holds our text) and click Run.
      const submit = async (isRetry) => {
        const ok = await this._eval(
          wc,
          `(async () => {
            document.querySelector('.cdk-overlay-backdrop')?.click();
            const ta = document.querySelector('textarea[formcontrolname=promptText]');
            if (!ta) return 'no prompt box';
            const want = ${JSON.stringify(text)};
            if (${isRetry ? "true" : "false"} && ta.value !== want && ta.value !== '') return 'skip';
            if (${isRetry ? "true" : "false"} && ta.value === '') return 'already sent';
            ta.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, want);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            let btn = null;
            for (let i = 0; i < 30; i++) {
              btn = [...document.querySelectorAll('ms-prompt-box button, button.ms-button-primary')]
                .find(b => /^Run/.test((b.innerText || '').trim()) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
              if (btn) break;
              await new Promise(r => setTimeout(r, 100));
            }
            if (!btn) return 'run button not enabled';
            btn.click();
            return 'ok';
          })()`
        );
        if (!isRetry && ok !== "ok") throw new Error(`AISTUDIO_SUBMIT_FAILED: ${ok}`);
        return ok;
      };

      const tSubmit = Date.now();
      const cap = await this._captureGenerate(wc, () => submit(false), Math.max(30, Number(timeout_sec) || 300) * 1000, () => submit(true));

      const parsed = parseGenerateResponse(cap.body);
      if (cap.status && cap.status !== 200) {
        throw new Error(`AISTUDIO_HTTP_${cap.status}: ${String(cap.body || "").slice(0, 400)}`);
      }
      if (!parsed.text) {
        const alert = await this._eval(
          wc,
          `[...document.querySelectorAll('.mat-mdc-snack-bar-container, [role=alert], ms-callout, .error')].map(e => (e.innerText||'').trim()).filter(Boolean).join(' | ').slice(0, 400)`
        ).catch(() => "");
        throw new Error(`AISTUDIO_EMPTY_RESPONSE${alert ? ": " + alert : ""} (raw: ${String(cap.body || "").slice(0, 300)})`);
      }

      // Give the page a moment to persist the prompt (CreatePrompt -> /prompts/<id>)
      let chatUrl = wc.getURL();
      for (let i = 0; i < 20 && /new_chat/.test(chatUrl); i++) {
        await delay(200);
        chatUrl = wc.getURL();
      }
      const h = cap.headers || {};
      const tier = h["X-AIStudio-G1-Tier"] || h["x-aistudio-g1-tier"] || null;
      o.totalJobsCompleted++;
      o.lastTaskFinishedAt = Date.now();
      return {
        ok: true,
        provider: "aistudio",
        mode: "chat",
        model: modelId || null,
        text: parsed.text,
        thoughts: parsed.thoughts || undefined,
        usage: parsed.usage,
        finish_reason: parsed.finish_reason,
        subscription_tier: tier,
        billing: tier ? "google-ai-subscription" : "free-tier",
        chat_url: /new_chat/.test(chatUrl) ? null : chatUrl,
        settings,
        rpc_ms: Date.now() - tSubmit,
        elapsed_ms: Date.now() - t0,
      };
    });
  }

  async dispose() {
    if (this.chatWindow && !this.chatWindow.isDestroyed()) {
      try {
        this.chatWindow.destroy();
      } catch {}
    }
    this.chatWindow = null;
  }
}

module.exports = { AIStudioChat, parseGenerateResponse, normalizeModel };

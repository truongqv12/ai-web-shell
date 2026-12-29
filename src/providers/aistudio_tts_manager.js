const { app, BrowserWindow, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const AISTUDIO_TTS_URL = "https://aistudio.google.com/generate-speech";

const CURATED_VOICES = Object.freeze([
  { voice: "Cruz", style: "Poised and professional", pitch: "Deep", use_case: "Professional" },
  { voice: "Neno", style: "Deep and velvety", pitch: "Deep", use_case: "Digital Assistant" },
  { voice: "Riko", style: "Confident and clear", pitch: "Deep", use_case: "Storyteller" },
  { voice: "Jett", style: "Warm and empathetic", pitch: "Deep", use_case: "Tech Support" },
  { voice: "Arlo", style: "Confident and clear", pitch: "Deep", use_case: "Concierge" },
  { voice: "Koda", style: "Direct and helpful", pitch: "Medium-low", use_case: "Commercial Voiceover" },
  { voice: "Tova", style: "Resonant and soothing", pitch: "Medium-low", use_case: "Professional" },
  { voice: "Brio", style: "Quiet and intimate", pitch: "Medium-low", use_case: "Podcast" },
  { voice: "Jori", style: "Warm and approachable", pitch: "Medium-low", use_case: "Podcast" },
  { voice: "Bodi", style: "Quiet and intimate", pitch: "Low", use_case: "Tutor" },
  { voice: "Lumi", style: "Warm and approachable", pitch: "Low", use_case: "Tutor" },
  { voice: "Ludo", style: "Confident and clear", pitch: "Low", use_case: "Instructional" },
  { voice: "Mako", style: "Energetic and colorful", pitch: "Low", use_case: "Instructional" },
  { voice: "Rami", style: "Warm and approachable", pitch: "Low", use_case: "Podcast" },
  { voice: "Enzo", style: "Crisp and eager", pitch: "Low", use_case: "Storyteller" },
  { voice: "Sami", style: "Cool and confident", pitch: "Low", use_case: "Storyteller" },
  { voice: "Gero", style: "Clear and friendly", pitch: "Low", use_case: "Digital Assistant" },
  { voice: "Olin", style: "Light and precise", pitch: "Low", use_case: "Digital Assistant" },
  { voice: "Daro", style: "Confident and clear", pitch: "Low", use_case: "Call Center" },
  { voice: "Finn", style: "Warm and approachable", pitch: "Low", use_case: "Concierge" },
  { voice: "Knox", style: "Warm and conversational", pitch: "Low", use_case: "Tech Support" },
  { voice: "Fola", style: "Clear and friendly", pitch: "Medium", use_case: "Call Center" },
  { voice: "Nika", style: "Warm and approachable", pitch: "Medium", use_case: "Commercial Voiceover" },
  { voice: "Kira", style: "Cool and confident", pitch: "Medium", use_case: "Instructional" },
  { voice: "Enya", style: "Direct and professional", pitch: "Medium", use_case: "Tech Support" },
  { voice: "Elio", style: "Calm and comforting", pitch: "Medium", use_case: "Professional" },
  { voice: "Tavi", style: "Quiet and intimate", pitch: "Medium-high", use_case: "Commercial Voiceover" },
  { voice: "Hali", style: "Calm and comforting", pitch: "Medium-high", use_case: "Call Center" },
  { voice: "Cleo", style: "Warm and engaging", pitch: "Medium-high", use_case: "Concierge" },
  { voice: "Sola", style: "Gentle and relaxed", pitch: "Very high", use_case: "Tutor" },
  { voice: "Charon", style: "Informative", pitch: "Lower", use_case: "Documentary" },
  { voice: "Algenib", style: "Gravelly", pitch: "Lower", use_case: "Elder / Character" },
  { voice: "Enceladus", style: "Breathy", pitch: "Lower", use_case: "Storyteller" },
  { voice: "Algieba", style: "Smooth", pitch: "Lower", use_case: "Documentary" },
  { voice: "Gacrux", style: "Mature", pitch: "Middle", use_case: "Documentary" },
]);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// If "Stop" never appears this long after clicking Run, the click was swallowed and Run is clicked once more.
const RUN_RECLICK_AFTER_MS = 10000;

function round1(n) {
  return Math.round(n * 10) / 10;
}

function getWavDurationSec(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WAVE") {
      return null;
    }
    let byteRate = 0;
    let dataSize = 0;
    let off = 12;
    while (off + 8 <= buf.length) {
      const id = buf.subarray(off, off + 4).toString("ascii");
      const size = buf.readUInt32LE(off + 4);
      if (id === "fmt " && off + 24 <= buf.length) {
        const audioFormat = buf.readUInt16LE(off + 8);
        const channels = buf.readUInt16LE(off + 10);
        const sampleRate = buf.readUInt32LE(off + 12);
        const hdrByteRate = buf.readUInt32LE(off + 16);
        const bitsPerSample = buf.readUInt16LE(off + 22);
        // Compute true PCM byteRate (Google AI Studio's WAV encoder occasionally doubles hdrByteRate)
        byteRate =
          audioFormat === 1 && channels > 0 && sampleRate > 0 && bitsPerSample > 0
            ? sampleRate * channels * (bitsPerSample / 8)
            : hdrByteRate;
      } else if (id === "data") {
        dataSize = size;
      }
      off += 8 + size + (size % 2);
    }
    if (byteRate > 0 && dataSize > 0) return Math.round((dataSize / byteRate) * 100) / 100;
  } catch {}
  return null;
}

class AIStudioTTSManager {
  constructor(partitionName = "persist:gemini", defaultOutDir = "", minIntervalMs = 4000, options = {}) {
    this.partitionName = partitionName;
    this.defaultOutDir = defaultOutDir;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.appUrl = AISTUDIO_TTS_URL;

    this.idleEvictMs = Math.max(0, Number(options.idleEvictMs ?? 30 * 60 * 1000));
    this.maintenanceIntervalMs = Math.max(5_000, Number(options.maintenanceIntervalMs ?? 60 * 1000));

    this.mainWindow = null;
    this.jobs = new Map();
    this.quitting = false;
    this.startedAt = Date.now();
    this.lastTaskFinishedAt = 0;
    this.lastActivityAt = Date.now();
    this.isUnresponsive = false;
    this.totalJobsCompleted = 0;
    this.rendererRecycles = 0;
    this.idleEvictions = 0;
    this.crashRecoveries = 0;
    this.childProcessRestarts = 0;

    this._queueTail = Promise.resolve();
    this._queuedCount = 0;
    this._activeTasks = 0;
    this._maintenanceTimer = setInterval(() => this._runMaintenanceTick().catch(() => {}), this.maintenanceIntervalMs);
    this._maintenanceTimer.unref?.();
  }

  _enqueue(fn) {
    this._queuedCount++;
    const run = this._queueTail.then(async () => {
      this._activeTasks++;
      this.lastActivityAt = Date.now();
      try {
        return await fn();
      } finally {
        this._activeTasks = Math.max(0, this._activeTasks - 1);
        this._queuedCount = Math.max(0, this._queuedCount - 1);
        this.lastActivityAt = Date.now();
      }
    });
    this._queueTail = run.catch(() => {});
    return run;
  }

  getSession() {
    return session.fromPartition(this.partitionName);
  }

  async flushSession() {
    const ses = this.getSession();
    try {
      await ses.cookies.flushStore();
    } catch {}
    try {
      ses.flushStorageData();
    } catch {}
  }

  recordChildProcessGone(details) {
    if (details && details.reason !== "clean-exit") this.childProcessRestarts++;
  }

  async _runMaintenanceTick() {
    if (this.quitting) return;
    if (this._chat && typeof this._chat.pruneIdleSlots === "function") {
      await this._chat.pruneIdleSlots().catch(() => {});
    }
    const chatBusy = Boolean(this._chat && this._chat.getPoolStats().busy_slots > 0);
    if (this._activeTasks > 0 || this._queuedCount > 0 || chatBusy) return;
    const win = this.mainWindow;
    const chatWin = this._chat && this._chat.chatWindow && !this._chat.chatWindow.isDestroyed() ? this._chat.chatWindow : null;
    const hasHiddenWin = (win && !win.isDestroyed() && !win.isVisible()) || (chatWin && !chatWin.isVisible());
    if (!hasHiddenWin) return;
    if (this.idleEvictMs > 0 && Date.now() - this.lastActivityAt >= this.idleEvictMs) {
      await this.recycleRenderer({ recreate: false, reason: "idle_evict" });
      this.idleEvictions++;
    }
  }

  ensureMainWindow({ show = false, loadUrl = this.appUrl } = {}) {
    this.lastActivityAt = Date.now();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (show) {
        if (this.mainWindow.isMinimized()) this.mainWindow.restore();
        this.mainWindow.show();
        this.mainWindow.focus();
      }
      return this.mainWindow;
    }

    const win = new BrowserWindow({
      width: 1360,
      height: 920,
      show,
      title: this.windowTitle || "AI Studio TTS (Gemini 3.8 Flash TTS)",
      webPreferences: {
        partition: this.partitionName,
        preload: path.join(__dirname, "..", "purge_preload.js"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });

    const wc = win.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url).catch(() => {});
      return { action: "deny" };
    });
    wc.on("render-process-gone", (_e, details) => {
      if (details?.reason !== "clean-exit") this.crashRecoveries++;
      this.isUnresponsive = false;
      if (this.mainWindow === win) this.mainWindow = null;
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {}
      }
    });
    wc.on("unresponsive", () => {
      this.isUnresponsive = true;
    });
    wc.on("responsive", () => {
      this.isUnresponsive = false;
    });
    win.on("close", (e) => {
      if (!this.quitting) {
        e.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      if (this.mainWindow === win) this.mainWindow = null;
      this.isUnresponsive = false;
    });

    this.mainWindow = win;
    if (loadUrl) win.loadURL(loadUrl).catch(() => {});
    return win;
  }

  hideMainWindow() {
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible()) {
      this.mainWindow.hide();
    }
  }

  async recycleRenderer({ recreate = false, reason = "manual" } = {}) {
    await this.flushSession();
    const hadWindow = Boolean(this.mainWindow && !this.mainWindow.isDestroyed());
    const hadChatWindow = Boolean(this._chat && this._chat.chatWindow && !this._chat.chatWindow.isDestroyed());
    const wasVisible = Boolean(hadWindow && this.mainWindow.isVisible());
    if (hadWindow) {
      const oldWin = this.mainWindow;
      this.mainWindow = null;
      try {
        oldWin.destroy();
      } catch {}
    }
    if (hadChatWindow && this._chat) {
      await this._chat.dispose().catch(() => {});
    }
    this.isUnresponsive = false;
    this.rendererRecycles++;
    if (recreate && !this.quitting) this.ensureMainWindow({ show: wasVisible });
    await delay(200);
    return { ok: true, recycled: hadWindow || hadChatWindow, recreated: Boolean(recreate && !this.quitting), reason };
  }

  async purgeMemory(options = {}) {
    const evict = Boolean(options.evict || options.evict_renderer);
    const chatBusy = Boolean(this._chat && this._chat.getPoolStats().busy_slots > 0);
    if (evict && this._activeTasks === 0 && !chatBusy) {
      const rec = await this.recycleRenderer({ recreate: false, reason: "explicit_evict" });
      return { purged: true, evicted: rec.recycled };
    }
    let purged = false;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.webContents.send("shell:purge-memory");
        purged = true;
      } catch {}
    }
    if (this._chat && Array.isArray(this._chat.slots)) {
      for (const slot of this._chat.slots) {
        if (slot.isAlive()) {
          try {
            slot.win.webContents.send("shell:purge-memory");
            purged = true;
          } catch {}
        }
      }
    }
    return { purged, evicted: false };
  }

  async getStatus() {
    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
    const chatWin = this._chat && this._chat.chatWindow && !this._chat.chatWindow.isDestroyed() ? this._chat.chatWindow : null;
    const chatPool = this._chat ? this._chat.getPoolStats() : { max_slots: 4, open_slots: 0, busy_slots: 0, queued_waiters: 0 };
    let url = null;
    let noApiKey = null;
    let model = null;
    if (win) {
      url = win.webContents.getURL();
      if (!win.webContents.isLoadingMainFrame() && !this.isUnresponsive) {
        const probe = await Promise.race([
          win.webContents
            .executeJavaScript(
              `(() => ({
                noApiKey: Boolean(document.querySelector('button[aria-label="No API key selected"]')),
                model: (document.body?.innerText || '').match(/gemini-[\\d.]+-[a-z-]+tts/i)?.[0] || null,
              }))()`,
              true
            )
            .catch(() => null),
          delay(1200).then(() => null),
        ]);
        if (probe) {
          noApiKey = probe.noApiKey;
          model = probe.model;
        }
      }
    }
    return {
      ok: true,
      architecture: "multi-slot-parallel-streaming",
      partition: this.partitionName,
      main_window_open: Boolean(win || chatWin),
      tts_window_open: Boolean(win),
      chat_window_open: Boolean(chatWin),
      chat_pool: chatPool,
      main_window_visible: Boolean((win && win.isVisible()) || (chatWin && chatWin.isVisible())),
      url: url || (chatWin ? chatWin.webContents.getURL() : null),
      no_api_key_free_playground: noApiKey,
      detected_model: model,
      queued_tasks: this._queuedCount + chatPool.queued_waiters,
      active_tasks: this._activeTasks + chatPool.busy_slots,
      tracked_jobs: this._chat ? this._chat.jobs.size : 0,
      total_jobs_completed: this.totalJobsCompleted,
      renderer_recycles: this.rendererRecycles,
      idle_evictions: this.idleEvictions,
      crash_recoveries: this.crashRecoveries,
    };
  }

  listJobs() {
    return this._chat ? this._chat.listJobs() : [];
  }

  async listVoices({ lang = "", query = "", limit = 60 } = {}) {
    const filterLang = String(lang || "").trim();
    const filterQuery = String(query || "").trim();
    if (!filterLang && !filterQuery) {
      return {
        ok: true,
        provider: "aistudio",
        model: "gemini-3.8-flash-tts",
        free_voices_count: 70,
        extended_catalog: "2,000+ language-specific voices + Voice Design (requires Paid API Key via --allow-api-key)",
        languages: ["English (US)", "French", "German", "Italian", "Korean", "Spanish", "Japanese", "Hindi", "Portuguese", "Chinese"],
        multilingual_note: "All 70 free $0 voices (40 Gemini 3.8 Flash + 30 classic star voices) are natively multilingual (French, Japanese, Vietnamese, English, etc.). Pass --lang \"English (US)\" --limit 70 to fetch the full live free list.",
        styles: [
          "Approachable", "Articulate", "Authoritative", "Calm", "Casual", "Clear", "Confident",
          "Crisp", "Direct", "Empathetic", "Energetic", "Even", "Firm", "Friendly", "Gravelly",
          "Informative", "Intimate", "Resonant", "Smooth", "Soft", "Soothing", "Upbeat", "Warm", "Witty",
        ],
        curated_voices: CURATED_VOICES,
      };
    }

    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      await this._openFreshDialog(win);

      // Open Speaker 1 voice drawer
      const opened = await wc
        .executeJavaScript(
          `(() => {
            const btn = Array.from(document.querySelectorAll('button')).find(b => /speaker\\s*1/i.test(b.innerText || '') && b.getBoundingClientRect().width > 0);
            if (!btn) return false;
            btn.scrollIntoView({ block: 'center' });
            btn.click();
            return true;
          })()`,
          true
        )
        .catch(() => false);
      if (!opened) throw new Error("Could not open AI Studio voice library drawer");
      await delay(800);

      let langApplied = null;
      if (filterLang) {
        langApplied = await this._applyLanguageFilter(wc, filterLang);
        await delay(900);
      }

      if (filterQuery) {
        await wc.executeJavaScript(
          `(async () => {
            const inp = document.querySelector('input[aria-label="Search voices"], input[placeholder*="Search" i]');
            if (!inp) return false;
            inp.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(inp, ${JSON.stringify(filterQuery)});
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 700));
            return true;
          })()`,
          true
        );
      }

      const maxItems = Math.max(1, Math.min(200, Number(limit) || 60));
      // Close ONLY dropdown menus (mat-menu/listbox), never the voice drawer itself
      await wc
        .executeJavaScript(
          `(() => {
            if (document.querySelector('.cdk-overlay-container [role="listbox"], .cdk-overlay-container [role="menu"]')) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            }
          })()`,
          true
        )
        .catch(() => {});
      await delay(500);

      const voices = await wc.executeJavaScript(
        `(async () => {
          const found = new Map();
          const collect = () => {
            const btns = Array.from(document.querySelectorAll('button')).filter(el => {
              const r = el.getBoundingClientRect();
              const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
              return r.width > 100 && r.height > 28 && /pitch/i.test(t) && !/current voice/i.test(t);
            });
            for (const b of btns) {
              const raw = (b.innerText || '').replace(/\\s+/g, ' ').trim();
              const name = raw.split(/\\s+/)[0];
              if (name && name.length >= 2 && !found.has(name)) found.set(name, { voice: name, label: raw });
            }
            return btns[0] || null;
          };
          const first = collect();
          let scroller = first?.parentElement || null;
          while (scroller && scroller.scrollHeight <= scroller.clientHeight + 20) scroller = scroller.parentElement;
          if (scroller) {
            for (let step = 0; step < 18 && found.size < ${maxItems}; step++) {
              const prevTop = scroller.scrollTop;
              scroller.scrollTop += 600;
              await new Promise(r => setTimeout(r, 220));
              collect();
              if (scroller.scrollTop === prevTop) break;
            }
          }
          if (found.size === 0) {
            const rightEls = Array.from(document.querySelectorAll('section, aside, mat-sidenav, [class*="drawer" i], [class*="voice" i], [class*="panel" i]'))
              .filter(el => {
                const r = el.getBoundingClientRect();
                return r.left > 650 && r.width > 200 && r.height > 200;
              })
              .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
            const panelText = rightEls.length ? (rightEls[rightEls.length - 1].innerText || '').trim().slice(0, 600) : '';
            return { requires_paid_key: /link a paid key/i.test(panelText), notice: panelText };
          }
          return Array.from(found.values()).slice(0, ${maxItems});
        })()`,
        true
      );

      // Close drawer cleanly
      await wc
        .executeJavaScript(
          `(() => {
            const closeBtn = Array.from(document.querySelectorAll('button'))
              .find(b => b.getBoundingClientRect().left > 900 && /^close$/i.test((b.innerText || '').trim()));
            closeBtn?.click();
          })()`,
          true
        )
        .catch(() => {});

      const list = Array.isArray(voices) ? voices : [];
      return {
        ok: true,
        provider: "aistudio",
        model: "gemini-3.8-flash-tts",
        live: true,
        filter_lang: filterLang || null,
        lang_applied: langApplied,
        filter_query: filterQuery || null,
        count: list.length,
        elapsed_ms: Date.now() - t0,
        voices: list,
        ...(Array.isArray(voices)
          ? {}
          : {
              requires_paid_key: Boolean(voices?.requires_paid_key),
              notice: voices?.notice || null,
            }),
      };
    });
  }

  async _applyLanguageFilter(wc, langName) {
    const target = String(langName || "").trim();
    if (!target) return null;
    const clicked = await wc
      .executeJavaScript(
        `(() => {
          const btn = Array.from(document.querySelectorAll('button, [role="combobox"], mat-select')).find(el => {
            const r = el.getBoundingClientRect();
            const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
            const a = el.getAttribute('aria-label') || '';
            return r.width > 20 && r.left > 750 && (/language/i.test(t) || /language/i.test(a) || /english|french|japanese|german|spanish|italian|korean|hindi|portuguese|chinese/i.test(t));
          });
          if (!btn) return null;
          btn.click();
          return (btn.innerText || btn.getAttribute('aria-label') || '').trim();
        })()`,
        true
      )
      .catch(() => null);
    if (!clicked) return { ok: false, reason: "lang_dropdown_not_found" };
    await delay(500);

    const chosen = await wc
      .executeJavaScript(
        `(() => {
          const q = ${JSON.stringify(target.toLowerCase())};
          const opts = Array.from(document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container mat-option, .cdk-overlay-container .mat-mdc-menu-content button'))
            .filter(el => el.getBoundingClientRect().width > 0);
          const match = opts.find(el => (el.innerText || '').trim().toLowerCase() === q)
            || opts.find(el => (el.innerText || '').trim().toLowerCase().includes(q));
          if (!match) return { ok: false, available: opts.map(o => (o.innerText || '').replace(/\\s+/g, ' ').trim()).slice(0, 20) };
          match.click();
          return { ok: true, selected: (match.innerText || '').replace(/\\s+/g, ' ').trim() };
        })()`,
        true
      )
      .catch(() => ({ ok: false }));
    return chosen;
  }

  async waitForCondition(wc, jsExpr, timeoutMs = 20000, intervalMs = 200, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (wc.isDestroyed()) throw new Error("AI Studio window was destroyed");
      const curUrl = wc.getURL() || "";
      if (curUrl.startsWith("https://accounts.google.com/")) {
        throw new Error("AUTH_REQUIRED: Google session not signed in for AI Studio. Run 'ai-cli gemini show' or import Google cookies.");
      }
      const val = await wc.executeJavaScript(jsExpr, true).catch(() => null);
      if (val) return val;
      await delay(intervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for [aistudio:${label}]`);
  }

  async _openFreshDialog(win) {
    const wc = win.webContents;
    const curUrl = wc.getURL() || "";

    if (!curUrl.startsWith(this.appUrl)) {
      await win.loadURL(this.appUrl).catch(() => {});
    } else {
      // Reset to clean dialog cleanly via top-bar "+" ("New chat") or reload if needed
      const clickedNew = await wc
        .executeJavaScript(
          `(() => {
            const addBtn = document.querySelector('button[aria-label="New chat"]');
            if (addBtn && addBtn.getBoundingClientRect().width > 0) {
              addBtn.click();
              return true;
            }
            return false;
          })()`,
          true
        )
        .catch(() => false);
      if (!clickedNew) {
        await win.loadURL(this.appUrl).catch(() => {});
      } else {
        await delay(900);
      }
    }

    // Wait for either the editor textarea OR the "Create new dialog" card
    const landed = await this.waitForCondition(
      wc,
      `(() => {
        if (document.querySelector('textarea[aria-label="Speech block text"]')) return 'editor';
        const card = Array.from(document.querySelectorAll('mat-card, button, [role="button"]'))
          .find(el => /create new dialog/i.test(el.innerText || '') && el.getBoundingClientRect().width > 0);
        if (card) { card.click(); return 'clicked_card'; }
        return null;
      })()`,
      25000,
      250,
      "open_dialog"
    );

    if (landed === "clicked_card") {
      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('textarea[aria-label="Speech block text"]'))`,
        15000,
        200,
        "editor_mounted"
      );
    }
    await delay(400);

    // Ensure there is strictly 1 blank speech block (delete any extra blocks if New chat didn't clear them)
    await wc
      .executeJavaScript(
        `(() => {
          const delBtns = Array.from(document.querySelectorAll('button[aria-label="Delete speech block"]'))
            .filter(b => b.getBoundingClientRect().width > 0);
          for (let i = delBtns.length - 1; i >= 1; i--) delBtns[i].click();
        })()`,
        true
      )
      .catch(() => {});
    await delay(250);
  }

  async _selectVoiceForSpeaker(wc, speakerNum, voiceQuery, langFilter = "") {
    const query = String(voiceQuery || "").trim();
    if (!query) return null;

    // Check if speaker already uses this exact voice
    const current = await wc
      .executeJavaScript(
        `(() => {
          const rx = new RegExp('speaker\\\\s*' + ${speakerNum}, 'i');
          const btn = Array.from(document.querySelectorAll('button')).find(b => rx.test(b.innerText || '') && b.getBoundingClientRect().width > 0);
          return btn ? (btn.innerText || '').replace(/\\s+/g, ' ').trim() : '';
        })()`,
        true
      )
      .catch(() => "");
    if (current && current.toLowerCase().includes(query.toLowerCase())) {
      return { voice: query, smart_skipped: true };
    }

    const opened = await wc
      .executeJavaScript(
        `(() => {
          const rx = new RegExp('speaker\\\\s*' + ${speakerNum}, 'i');
          const btn = Array.from(document.querySelectorAll('button')).find(b => rx.test(b.innerText || '') && b.getBoundingClientRect().width > 0);
          if (!btn) return false;
          btn.scrollIntoView({ block: 'center' });
          btn.click();
          return true;
        })()`,
        true
      )
      .catch(() => false);
    if (!opened) return { voice: query, ok: false, reason: "speaker_btn_not_found" };
    await delay(650);

    if (langFilter) {
      await this._applyLanguageFilter(wc, langFilter).catch(() => {});
      await delay(750);
    }

    const picked = await wc
      .executeJavaScript(
        `(async () => {
          const q = ${JSON.stringify(query)};
          const qLow = q.toLowerCase();
          const findVoiceBtn = () => {
            const btns = Array.from(document.querySelectorAll('button')).filter(el => {
              const r = el.getBoundingClientRect();
              const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
              return r.width > 100 && r.left > 800 && /pitch/i.test(t) && !/current voice/i.test(t);
            });
            return (
              btns.find(b => ((b.innerText || '').trim().split(/\\s+/)[0] || '').toLowerCase() === qLow) ||
              btns.find(b => (b.innerText || '').toLowerCase().includes(qLow)) ||
              null
            );
          };

          let btn = findVoiceBtn();
          if (!btn) {
            const inp = document.querySelector('input[aria-label="Search voices"], input[placeholder*="Search" i]');
            if (inp) {
              inp.focus();
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(inp, q);
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              await new Promise(r => setTimeout(r, 750));
              btn = findVoiceBtn();
            }
          }
          if (!btn) return null;
          const label = (btn.innerText || '').replace(/\\s+/g, ' ').trim();
          btn.click();
          return { voice: label.split(/\\s+/)[0] || q, label };
        })()`,
        true
      )
      .catch(() => null);

    await delay(350);
    // Close Speaker settings drawer
    await wc
      .executeJavaScript(
        `(() => {
          const closeBtn = Array.from(document.querySelectorAll('button'))
            .find(b => b.getBoundingClientRect().left > 900 && /^close$/i.test((b.innerText || '').trim()));
          closeBtn?.click();
        })()`,
        true
      )
      .catch(() => {});
    await delay(300);
    return picked || { voice: query, ok: false, reason: "voice_not_found" };
  }

  async _enforceCooldown() {
    if (this.minIntervalMs <= 0 || this.lastTaskFinishedAt === 0) return;
    const elapsed = Date.now() - this.lastTaskFinishedAt;
    if (elapsed < this.minIntervalMs) await delay(this.minIntervalMs - elapsed);
  }

  async synthesize({
    text = "",
    voice = "",
    lang = "",
    style = "",
    blocks = null,
    speaker1_voice = "",
    speaker2_voice = "",
    output_path = "",
    timeout_sec = 90,
    allow_api_key = false,
  } = {}) {
    return this._enqueue(async () => {
      await this._enforceCooldown();
      const t0 = Date.now();
      if (this.isUnresponsive) await this.recycleRenderer({ recreate: true, reason: "pre_task_unresponsive" });

      // Normalize into 1 or more speech blocks
      const blockList =
        Array.isArray(blocks) && blocks.length > 0
          ? blocks.map((b, idx) => ({
              speaker: Number(b.speaker || (idx % 2 === 0 ? 1 : 2)) === 2 ? 2 : 1,
              voice: String(b.voice || "").trim(),
              style: String(b.style || "").trim(),
              text: String(b.text || "").trim(),
            }))
          : [
              {
                speaker: 1,
                voice: String(voice || speaker1_voice || "").trim(),
                style: String(style || "").trim(),
                text: String(text || "").trim(),
              },
            ];

      const validBlocks = blockList.filter((b) => b.text.length > 0);
      if (validBlocks.length === 0) throw new Error("TTS text or non-empty blocks[] is required");

      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      await this._openFreshDialog(win);

      // Hard $0 Free Playground safety guard
      if (!allow_api_key) {
        const noApiKey = await wc
          .executeJavaScript(`Boolean(document.querySelector('button[aria-label="No API key selected"]'))`, true)
          .catch(() => false);
        if (!noApiKey) {
          throw new Error(
            "BILLING_SAFETY_ABORT: AI Studio does not show 'No API key selected'. Refusing to run to avoid API charges (pass allow_api_key=true to override)."
          );
        }
      }

      // Add extra speech blocks if > 1
      for (let i = 1; i < validBlocks.length; i++) {
        await wc.executeJavaScript(
          `(() => {
            const b = Array.from(document.querySelectorAll('button')).find(el => /add speech block/i.test(el.innerText || '') && el.getBoundingClientRect().width > 0);
            b?.click();
          })()`,
          true
        );
        await delay(300);
      }

      // Ensure each block's speaker matches (1 or 2) — AI Studio auto-alternates 1, 2, 1, 2; adjust if caller has consecutive same-speaker blocks
      const sp1TargetVoice = speaker1_voice || validBlocks.find((b) => b.speaker === 1 && b.voice)?.voice || voice || "";
      const sp2TargetVoice = speaker2_voice || validBlocks.find((b) => b.speaker === 2 && b.voice)?.voice || "";

      const speakerMeta = {};
      if (sp1TargetVoice) speakerMeta.speaker1 = await this._selectVoiceForSpeaker(wc, 1, sp1TargetVoice, lang);
      if (sp2TargetVoice && validBlocks.some((b) => b.speaker === 2)) {
        speakerMeta.speaker2 = await this._selectVoiceForSpeaker(wc, 2, sp2TargetVoice, lang);
      }

      // Fill text and per-block Style prompt on every block
      let stylesApplied = 0;
      for (let i = 0; i < validBlocks.length; i++) {
        const blk = validBlocks[i];
        await wc.executeJavaScript(
          `(() => {
            const tas = Array.from(document.querySelectorAll('textarea[aria-label="Speech block text"]'));
            const ta = tas[${i}];
            if (!ta) return false;
            ta.scrollIntoView({ block: 'center' });
            ta.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, ${JSON.stringify(blk.text)});
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`,
          true
        );
        await delay(150);

        if (blk.style) {
          const ok = await wc
            .executeJavaScript(
              `(async () => {
                const styleBtns = Array.from(document.querySelectorAll('button[aria-label="Style"]'));
                const btn = styleBtns[${i}];
                if (!btn) return false;
                btn.scrollIntoView({ block: 'center' });
                btn.click();
                await new Promise(r => setTimeout(r, 320));
                const ta = document.querySelector('.cdk-overlay-container textarea');
                if (!ta) return false;
                ta.focus();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                setter.call(ta, ${JSON.stringify(blk.style)});
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                ta.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              })()`,
              true
            )
            .catch(() => false);
          if (ok) stylesApplied++;
          wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
          wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
          await delay(200);
        }
      }

      // Capture existing audio src hash (if any) before clicking Run so we never return stale audio
      const prevSrc = await wc
        .executeJavaScript(
          `(() => {
            const a = Array.from(document.querySelectorAll('audio')).find(x => x.src && (x.src.startsWith('blob:') || x.src.startsWith('data:audio')));
            return a ? a.src.slice(0, 120) : '';
          })()`,
          true
        )
        .catch(() => "");

      // An enabled "Run" button only exists while nothing is generating (it turns into "Stop"), so clicking it
      // again can never start a second generation on top of a running one.
      const clickRun = () =>
        wc.executeJavaScript(
          `(() => {
            const btn = Array.from(document.querySelectorAll('button'))
              .find(b => !b.disabled && b.getBoundingClientRect().width > 0 && /^run\\b/i.test((b.innerText || '').trim()));
            if (!btn) return false;
            btn.click();
            return true;
          })()`,
          true
        );
      const clickedRun = await clickRun();
      if (!clickedRun) throw new Error("Could not find enabled 'Run' button in AI Studio TTS editor");

      const timeoutMs = Math.max(15, Number(timeout_sec) || 90) * 1000;
      const deadline = Date.now() + timeoutMs;
      let sawRunning = false;
      let audioRes = null;
      let reclicks = 0;
      let lastAlerts = [];
      const runClickedAt = Date.now();
      await delay(1800);

      while (Date.now() < deadline) {
        const probe = await wc
          .executeJavaScript(
            `(async () => {
              const isRunning = Array.from(document.querySelectorAll('button'))
                .some(b => b.getBoundingClientRect().width > 0 && /\\bstop\\b/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
              const alerts = Array.from(document.querySelectorAll('.mat-mdc-snack-bar-container, .mdc-snackbar__label, [role="alert"], mat-error'))
                .map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim())
                .filter(Boolean);
              if (isRunning) return { state: 'running', alerts };

              const auds = Array.from(document.querySelectorAll('audio'))
                .filter(a => a.src && (a.src.startsWith('blob:') || a.src.startsWith('data:audio')));
              let best = null;
              for (const aud of auds) {
                try {
                  const resp = await fetch(aud.src);
                  const ct = resp.headers.get('content-type') || 'audio/wav';
                  const buf = await resp.arrayBuffer();
                  if (buf.byteLength > (best?.bytes || 0)) best = { aud, ct, buf, bytes: buf.byteLength };
                } catch {}
              }
              if (best && best.bytes >= 8000) {
                const head = best.aud.src.slice(0, 120);
                if (head !== ${JSON.stringify(prevSrc)} || ${sawRunning}) {
                  const bytes = new Uint8Array(best.buf);
                  let bin = '';
                  for (let i = 0; i < bytes.length; i += 0x8000) {
                    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
                  }
                  return {
                    state: 'done',
                    ct: best.ct,
                    bytes: best.bytes,
                    duration: Number.isFinite(best.aud.duration) ? best.aud.duration : null,
                    b64: btoa(bin),
                  };
                }
              }
              return { state: 'pending', alerts };
            })()`,
            true
          )
          .catch(() => ({ state: "pending", alerts: [] }));

        if (probe.alerts && probe.alerts.length > 0) lastAlerts = probe.alerts;
        if (probe.state === "running") {
          sawRunning = true;
        } else if (probe.state === "done" && probe.b64) {
          audioRes = probe;
          break;
        } else if (probe.alerts && probe.alerts.length > 0) {
          const errMsg = probe.alerts.join(" | ");
          if (/quota|limit|exceeded|error|failed|blocked/i.test(errMsg) && (sawRunning || reclicks > 0)) {
            throw new Error(`AISTUDIO_TTS_ERROR: ${errMsg}`);
          }
        }

        // Run was clicked but generation never started (no "Stop" seen): the click was swallowed, so click again once.
        if (
          !sawRunning &&
          probe.state === "pending" &&
          reclicks < 1 &&
          Date.now() - runClickedAt > RUN_RECLICK_AFTER_MS
        ) {
          reclicks++;
          await clickRun().catch(() => false);
          await delay(1800);
          continue;
        }
        await delay(900);
      }

      if (!audioRes || !audioRes.b64) {
        const pageText = await wc
          .executeJavaScript(
            `(() => Array.from(document.querySelectorAll('.cdk-overlay-container [role="dialog"], .cdk-overlay-container mat-dialog-container, .mat-mdc-snack-bar-container, [role="alert"]'))
              .map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).join(' | ').slice(0, 400))()`,
            true
          )
          .catch(() => "");
        const runBtn = await wc
          .executeJavaScript(
            `(() => { const b = Array.from(document.querySelectorAll('button')).find(x => x.getBoundingClientRect().width > 0 && /^(run|stop)\\b/i.test((x.innerText || '').trim())); return b ? ((b.innerText || '').trim().split(/\\s+/)[0] + (b.disabled ? ' (disabled)' : '')) : 'none'; })()`,
            true
          )
          .catch(() => "unknown");
        const diag = [
          `saw_running=${sawRunning}`,
          `reclicks=${reclicks}`,
          `button=${runBtn}`,
          pageText ? `page="${pageText}"` : lastAlerts.length ? `alerts="${lastAlerts.join(" | ").slice(0, 300)}"` : "",
        ]
          .filter(Boolean)
          .join(", ");
        throw new Error(`AI Studio TTS timed out after ${Math.round(timeoutMs / 1000)}s (${diag})`);
      }

      const buf = Buffer.from(audioRes.b64, "base64");
      const ext = buf.subarray(0, 4).toString("ascii") === "RIFF" ? ".wav" : ".mp3";
      const outDir = this.defaultOutDir || path.join(app.getPath("temp"), "ai-web-shell", "tts");
      const finalPath = output_path ? path.resolve(output_path) : path.join(outDir, `aistudio_tts_${Date.now()}${ext}`);
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, buf);

      const dur = getWavDurationSec(buf) ?? (audioRes.duration ? Math.round(audioRes.duration * 100) / 100 : null);
      this.totalJobsCompleted++;
      this.lastTaskFinishedAt = Date.now();
      await this.flushSession();

      return {
        ok: true,
        provider: "aistudio",
        model: "gemini-3.8-flash-tts",
        cost_usd: 0,
        file_path: finalPath,
        bytes: buf.length,
        duration_sec: dur,
        blocks_count: validBlocks.length,
        styles_applied: stylesApplied,
        speakers: speakerMeta,
        elapsed_ms: Date.now() - t0,
      };
    });
  }

  async warmUp() {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      await this._openFreshDialog(win);
      const st = await this.getStatus();
      return { ok: true, provider: "aistudio", warm_elapsed_ms: Date.now() - t0, ...st };
    });
  }

  /** AI Studio Playground chat (no API key; Google AI Pro/Ultra accounts use subscription quota). */
  get chat() {
    if (!this._chat) {
      const { AIStudioChat } = require("./aistudio_chat_manager");
      this._chat = new AIStudioChat(this);
    }
    return this._chat;
  }

  _chatInput(body) {
    const mode = String(body.mode || "chat").toLowerCase();
    if (mode !== "chat") throw new Error(`AI Studio supports mode 'chat' only (got '${mode}')`);
    return {
      prompt: body.prompt,
      model: body.model,
      effort: body.effort,
      system: body.system || "",
      grounding: body.grounding,
      files: body.files || [],
      chat_url: body.chat_url || "",
      continue_chat: Boolean(body.continue_chat),
      expected_nav_gen: Number(body.expected_nav_gen || 0),
      retries: body.retries,
      quota_backoff: body.quota_backoff,
      quota_backoff_ms: body.quota_backoff_ms,
      rpc_timeout_sec: body.rpc_timeout_sec,
      timeout_sec: body.timeout_sec,
      tag: body.tag || "",
      onLateChatUrl: body.onLateChatUrl,
      onStream: body.onStream,
      onRpcStart: body.onRpcStart,
      onRetryBeforeStream: body.onRetryBeforeStream,
      shouldEarlyStopText: body.shouldEarlyStopText,
      signal: body.signal,
      max_slots: body.max_slots,
    };
  }

  async runTask(body = {}) {
    if (body.dry_run) return { ok: true, provider: "aistudio", dry_run: true, would_send: { model: body.model || null, effort: body.effort || null, files: body.files || [] } };
    return this.chat.run(this._chatInput(body));
  }

  async submitTask(body = {}) {
    if (body.dry_run) return this.runTask(body);
    return this.chat.submit(this._chatInput(body));
  }

  async collectJob(body = {}) {
    return this.chat.collect({ job_id: body.job_id || "", timeout_sec: body.timeout_sec });
  }

  async readConversation(chatUrl) {
    return this.chat.read(chatUrl);
  }

  async listModels(opts = {}) {
    return this.chat.listModels(opts);
  }

  async doctor() {
    return this.chat.doctor();
  }

  async disposeAll() {
    this.quitting = true;
    clearInterval(this._maintenanceTimer);
    if (this._chat) await this._chat.dispose();
    await this.flushSession();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.destroy();
      } catch {}
      this.mainWindow = null;
    }
  }
}

module.exports = { AIStudioTTSManager, CURATED_VOICES, getWavDurationSec };

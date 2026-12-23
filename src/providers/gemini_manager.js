const { app, BrowserWindow, session, shell } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const {
  GEMINI_APP_URL,
  EDITOR_SELECTOR,
  USER_TURN_SELECTOR,
  MODEL_TURN_SELECTOR,
  MODEL_BODY_SELECTOR,
  MODEL_TURN_BUSY_SELECTOR,
  ATTACHMENT_TILE_SELECTOR,
  ATTACHMENT_REMOVE_SELECTOR,
  PLUS_MENU_BUTTON_SELECTOR,
  PLAN_PILL_SELECTOR,
  TASK_THREAD_SELECTOR,
  MODEL_TEST_IDS,
  EFFORT_LABELS,
  EFFORT_MENU_LABELS,
  TOOL_SPECS,
  TASK_TAB_LABELS,
  CONSENT_BUTTON_TEXTS,
  START_RESEARCH_TEXTS,
  APPROVAL_ALLOW_LABELS,
  APPROVAL_DENY_LABELS,
} = require("./gemini_selectors");
const EDITOR_SEL_JSON = JSON.stringify(EDITOR_SELECTOR);
const USER_TURN_SEL_JSON = JSON.stringify(USER_TURN_SELECTOR);
const MODEL_TURN_SEL_JSON = JSON.stringify(MODEL_TURN_SELECTOR);
const MODEL_BODY_SEL_JSON = JSON.stringify(MODEL_BODY_SELECTOR);
const ATTACH_TILE_SEL_JSON = JSON.stringify(ATTACHMENT_TILE_SELECTOR);
const ATTACH_REMOVE_SEL_JSON = JSON.stringify(ATTACHMENT_REMOVE_SELECTOR);
const PLUS_BTN_SEL_JSON = JSON.stringify(PLUS_MENU_BUTTON_SELECTOR);
const PLAN_PILL_SEL_JSON = JSON.stringify(PLAN_PILL_SELECTOR);
const TASK_THREAD_SEL_JSON = JSON.stringify(TASK_THREAD_SELECTOR);
const MODEL_BUSY_SEL_JSON = JSON.stringify(MODEL_TURN_BUSY_SELECTOR);
// In-page helpers: "turn N" is the Nth div.conversation-container (legacy UI) or the Nth model turn (flat new UI).
const PAGE_TURN_HELPERS = `
  const getTurn = (n) => document.querySelectorAll('div.conversation-container')[n] || document.querySelectorAll(${MODEL_TURN_SEL_JSON})[n];
  const modelOf = (c) => !c ? null : (c.matches(${MODEL_TURN_SEL_JSON}) ? c : (c.querySelector(${MODEL_TURN_SEL_JSON}) || c));
`;
const { upsertSession, extractConversationId } = require("../session_store");

function parseCookiesInput(input) {
  if (Array.isArray(input)) return input;
  if (input && typeof input === "object" && Array.isArray(input.cookies)) return input.cookies;
  if (typeof input !== "string") {
    throw new Error("cookies must be a JSON array or Netscape cookies.txt string");
  }
  const trimmed = input.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cookies) ? parsed.cookies : [];
  }

  // Parse Netscape HTTP Cookie File format (including #HttpOnly_ prefix)
  const cookies = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [domain, includeSubdomains, cookiePath, secureStr, expStr, name, ...valParts] = parts;
    const value = valParts.join("\t");
    const expNum = Number(expStr);
    const isSubdomain = String(includeSubdomains).toUpperCase() === "TRUE";
    cookies.push({
      domain,
      hostOnly: !isSubdomain && !domain.startsWith("."),
      path: cookiePath || "/",
      secure: String(secureStr).toUpperCase() === "TRUE",
      httpOnly,
      session: !Number.isFinite(expNum) || expNum <= 0,
      expirationDate: Number.isFinite(expNum) && expNum > 0 ? expNum : undefined,
      name,
      value,
      sameSite: "unspecified",
    });
  }
  return cookies;
}

const TRUSTED_AUTH_HOSTS = new Set([
  "gemini.google.com",
  "accounts.google.com",
  "accounts.youtube.com",
  "myaccount.google.com",
]);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function isTrustedAuthUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      (TRUSTED_AUTH_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith(".google.com"))
    );
  } catch {
    return false;
  }
}

/**
 * Single-window persistent Electron manager modeled after Gemini.exe's architecture:
 * - Reuses ONE BrowserWindow & ONE persistent session (keeps cookies & SPA hydration warm).
 * - Serializes tasks through an async mutex + cooldown to avoid anti-bot bursts.
 * - Flushes cookie/storage state after imports, jobs, idle maintenance, and graceful shutdown.
 * - 3-tier memory hygiene (matching Gemini.exe):
 *   1) Post-task trim: navigationHistory.clear() + webFrame.clearCache()
 *   2) Bounded jobs map + RAM/turn-cap renderer recycle (prevents V8/Angular SPA leak over 100s of turns)
 *   3) Deep-idle renderer eviction when hidden (drops RAM to minimal main process while keeping persist:gemini)
 * - Self-healing crash/hang watchdog (render-process-gone, unresponsive, child-process-gone).
 */
class WorkerManager {
  constructor(
    partitionName = "persist:gemini",
    defaultOutDir = "",
    minIntervalMs = 4000,
    options = {}
  ) {
    this.partitionName = partitionName;
    this.defaultOutDir = defaultOutDir;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    const customUrl = typeof options.appUrl === "string" ? options.appUrl.trim() : "";
    this.appUrl = customUrl.startsWith("http://127.0.0.1:") ? customUrl.replace(/\/$/, "") : GEMINI_APP_URL;

    // Memory hygiene & long-term stability thresholds
    this.maxTrackedJobs = Math.max(10, Number(options.maxTrackedJobs ?? 100));
    this.jobTtlMs = Math.max(60_000, Number(options.jobTtlMs ?? 24 * 60 * 60 * 1000));
    this.maxTurnsBeforeRecycle = Math.max(0, Number(options.maxTurnsBeforeRecycle ?? 20));
    this.maxRendererMb = Math.max(0, Number(options.maxRendererMb ?? 650));
    this.idlePurgeMs = Math.max(0, Number(options.idlePurgeMs ?? 3 * 60 * 1000));
    this.idleEvictMs = Math.max(0, Number(options.idleEvictMs ?? 15 * 60 * 1000));
    this.maintenanceIntervalMs = Math.max(5_000, Number(options.maintenanceIntervalMs ?? 60 * 1000));

    this.mainWindow = null;
    this.jobs = new Map();
    this.downloadWaiters = new Map();
    this.downloadHookInstalled = false;
    this.quitting = false;
    this.startedAt = Date.now();
    this.lastTaskFinishedAt = 0;
    this.lastActivityAt = Date.now();
    this.lastIdlePurgeAt = 0;
    this.lastPassiveRefreshAt = 0;
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;

    // Lifetime telemetry counters
    this.totalJobsCompleted = 0;
    this.turnsSinceRecycle = 0;
    this.rendererRecycles = 0;
    this.idleEvictions = 0;
    this.crashRecoveries = 0;
    this.childProcessRestarts = 0;
    this.lastRecycleReason = null;

    this._queueTail = Promise.resolve();
    this._queuedCount = 0;
    this._activeTasks = 0;
    this._maintenanceTimer = null;
    this._startMaintenanceLoop();
  }

  _startMaintenanceLoop() {
    if (this._maintenanceTimer) return;
    this._maintenanceTimer = setInterval(() => {
      this._runMaintenanceTick().catch(() => {});
    }, this.maintenanceIntervalMs);
    this._maintenanceTimer.unref?.();
  }

  _stopMaintenanceLoop() {
    if (this._maintenanceTimer) {
      clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = null;
    }
  }

  async _runMaintenanceTick() {
    if (this.quitting) return;

    // Always persist rotated cookies to SQLite every 60s, even during long Video/Deep Research runs!
    await this.flushSession();

    if (this._activeTasks > 0 || this._queuedCount > 0) return;

    this._pruneJobs();

    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return;

    const now = Date.now();
    const idleMs = now - this.lastActivityAt;
    const isHidden = !win.isVisible();

    // Auto-recover if renderer has been unresponsive for > 30s while idle
    if (this.isUnresponsive && this.unresponsiveSince > 0 && now - this.unresponsiveSince > 30_000) {
      await this.recycleRenderer({ recreate: false, reason: "unresponsive_timeout" });
      return;
    }

    // Tier 3: Deep-idle renderer eviction when hidden (mirrors Gemini.exe xC())
    if (isHidden && this.idleEvictMs > 0 && idleMs >= this.idleEvictMs) {
      let isAudible = false;
      try {
        isAudible = Boolean(win.webContents.isCurrentlyAudible?.());
      } catch {}
      if (!isAudible) {
        await this.recycleRenderer({ recreate: false, reason: "idle_evict" });
        this.idleEvictions++;
        return;
      }
    }

    // Tier 1/2: Periodic idle purge + HTTP cache clear + cookie flush
    if (isHidden && this.idlePurgeMs > 0 && idleMs >= this.idlePurgeMs && now - this.lastIdlePurgeAt >= this.idlePurgeMs) {
      this.lastIdlePurgeAt = now;
      await this.flushSession();
      await this.purgeMemory({ clearHttpCache: true, evict: false });
    }
  }

  _pruneJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (now - job.createdAt > this.jobTtlMs) {
        this.jobs.delete(id);
      }
    }
    while (this.jobs.size > this.maxTrackedJobs) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey === undefined) break;
      this.jobs.delete(oldestKey);
    }
  }

  _rejectDownloadWaiter(wcId, reason) {
    const waiter = this.downloadWaiters.get(wcId);
    if (!waiter) return;
    this.downloadWaiters.delete(wcId);
    try {
      clearTimeout(waiter.timer);
    } catch {}
    try {
      waiter.reject(new Error(reason));
    } catch {}
  }

  _rejectAllDownloadWaiters(reason) {
    for (const wcId of Array.from(this.downloadWaiters.keys())) {
      this._rejectDownloadWaiter(wcId, reason);
    }
  }

  recordChildProcessGone(details) {
    if (details && details.reason !== "clean-exit") {
      this.childProcessRestarts++;
    }
  }

  getMemoryMetrics() {
    const nodeMem = process.memoryUsage();
    const metrics = typeof app?.getAppMetrics === "function" ? app.getAppMetrics() : [];
    const rendererPid =
      this.mainWindow && !this.mainWindow.isDestroyed()
        ? this.mainWindow.webContents.getOSProcessId?.() ?? null
        : null;

    let totalWorkingSetKb = 0;
    let totalPrivateKb = 0;
    let hasPrivateBytes = false;
    let browserKb = 0;
    let rendererKb = 0;
    let gpuKb = 0;
    let utilityKb = 0;
    let otherKb = 0;
    let mainRendererKb = 0;

    const processes = [];
    for (const m of metrics) {
      const wsKb = Number(m?.memory?.workingSetSize || 0);
      const privKb = Number(m?.memory?.privateBytes || 0);
      totalWorkingSetKb += wsKb;
      if (privKb > 0) {
        totalPrivateKb += privKb;
        hasPrivateBytes = true;
      }

      const type = String(m?.type || "Unknown");
      if (type === "Browser") browserKb += wsKb;
      else if (type === "Tab") rendererKb += wsKb;
      else if (type === "GPU") gpuKb += wsKb;
      else if (type === "Utility") utilityKb += wsKb;
      else otherKb += wsKb;

      if (rendererPid && m.pid === rendererPid) {
        mainRendererKb = wsKb;
      }

      processes.push({
        pid: m.pid,
        type,
        name: m.name || m.serviceName || undefined,
        working_set_mb: round1(wsKb / 1024),
      });
    }

    return {
      process_count: metrics.length,
      total_working_set_mb: round1(totalWorkingSetKb / 1024),
      total_private_mb: hasPrivateBytes ? round1(totalPrivateKb / 1024) : null,
      browser_mb: round1(browserKb / 1024),
      renderer_mb: round1(rendererKb / 1024),
      main_renderer_mb: round1(mainRendererKb / 1024),
      gpu_mb: round1(gpuKb / 1024),
      utility_mb: round1(utilityKb / 1024),
      other_mb: round1(otherKb / 1024),
      main_rss_mb: round1(nodeMem.rss / (1024 * 1024)),
      main_heap_used_mb: round1(nodeMem.heapUsed / (1024 * 1024)),
      main_heap_total_mb: round1(nodeMem.heapTotal / (1024 * 1024)),
      processes,
    };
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

  installDownloadHook(ses) {
    if (this.downloadHookInstalled) return;
    this.downloadHookInstalled = true;

    // Deny unused camera/mic/media-device probes so Chromium doesn't spawn ~200 MB Video Capture / Audio Service processes
    try {
      ses.setPermissionRequestHandler((_wc, permission, callback) => {
        const allow = permission === "clipboard-read" || permission === "clipboard-sanitized-write";
        callback(allow);
      });
      ses.setPermissionCheckHandler((_wc, permission) => {
        if (permission === "media" || permission === "mediaKeySystem" || permission === "geolocation" || permission === "notifications") {
          return false;
        }
        return true;
      });
    } catch {}

    ses.on("will-download", (_event, item, webContents) => {
      let waiterKey = webContents.id;
      let waiter = this.downloadWaiters.get(waiterKey);
      if (!waiter && this.downloadWaiters.size === 1) {
        const first = this.downloadWaiters.entries().next().value;
        if (first) {
          waiterKey = first[0];
          waiter = first[1];
        }
      }
      if (!waiter) return;

      this.downloadWaiters.delete(waiterKey);
      try {
        fs.mkdirSync(waiter.outDir, { recursive: true });
        const filename = item.getFilename() || `gemini_asset_${Date.now()}.bin`;
        const destPath = path.join(waiter.outDir, filename);
        item.setSavePath(destPath);

        item.once("done", (_e, state) => {
          if (state === "completed") {
            try {
              const stat = fs.statSync(destPath);
              waiter.resolve({ file_path: destPath, size_bytes: stat.size });
            } catch (err) {
              waiter.reject(err);
            }
          } else {
            waiter.reject(new Error(`Download failed with state: ${state}`));
          }
        });
      } catch (err) {
        waiter.reject(err);
      }
    });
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
      width: 1180,
      height: 820,
      show,
      title: this.windowTitle || "Gemini Clean Shell",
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
    const wcId = wc.id;
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;
    this.turnsSinceRecycle = 0;

    this.installDownloadHook(wc.session);
    this._lastNetEvents = [];
    this._lastConsoleErrors = [];
    if (!wc.session.__aiShellNetHookInstalled) {
      wc.session.__aiShellNetHookInstalled = true;
      const sgFilter = { urls: ["https://*.google.com/*", "https://*.googleapis.com/*"] };
      wc.session.webRequest.onBeforeRequest(sgFilter, (details, cb) => {
        if (details.method === "POST") {
          const shortUrl = String(details.url || "").replace(/^https:\/\/gemini\.google\.com\/_\/BardChatUi\/data\//, "").slice(0, 95);
          this._lastNetEvents.push({ ts: Date.now(), ev: "POST", url: shortUrl });
          if (this._lastNetEvents.length > 20) this._lastNetEvents.shift();
        }
        cb({});
      });
      wc.session.webRequest.onHeadersReceived(sgFilter, (details, cb) => {
        if (details.method === "POST" && !String(details.url || "").includes("batchexecute") && !String(details.url || "").includes("log?")) {
          const shortUrl = String(details.url || "").replace(/^https:\/\/gemini\.google\.com\/_\/BardChatUi\/data\//, "").slice(0, 75);
          this._lastNetEvents.push({ ts: Date.now(), ev: "HDR", status: details.statusCode, url: shortUrl });
          if (this._lastNetEvents.length > 20) this._lastNetEvents.shift();
        }
        cb({});
      });
      wc.session.webRequest.onErrorOccurred(sgFilter, (details) => {
        this._lastNetEvents.push({ ts: Date.now(), ev: "ERR", err: details.error, url: String(details.url || "").slice(0, 80) });
        if (this._lastNetEvents.length > 20) this._lastNetEvents.shift();
      });
    }
    wc.on("console-message", (_ev, level, message) => {
      if (level >= 2) {
        this._lastConsoleErrors.push(String(message || "").slice(0, 200));
        if (this._lastConsoleErrors.length > 10) this._lastConsoleErrors.shift();
      }
    });

    wc.setWindowOpenHandler(({ url }) => {
      // Intercept Google file/video/zip downloads triggered via window.open so will-download fires on main webContents!
      if (/contribution\.usercontent\.google\.com\/download|googleusercontent\.com\/.*download/i.test(url)) {
        try {
          wc.downloadURL(url);
        } catch {}
        return { action: "deny" };
      }
      if (isTrustedAuthUrl(url)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 560,
            height: 700,
            webPreferences: {
              partition: this.partitionName,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
            },
          },
        };
      }
      shell.openExternal(url).catch(() => {});
      return { action: "deny" };
    });

    // Self-healing watchdog: auto-recover from renderer crashes/OOM
    wc.on("render-process-gone", (_event, details) => {
      this._rejectDownloadWaiter(wcId, `Renderer process gone: ${details?.reason || "unknown"}`);
      if (details?.reason !== "clean-exit") {
        this.crashRecoveries++;
      }
      this.isUnresponsive = false;
      this.unresponsiveSince = 0;
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {}
      }
    });

    wc.on("unresponsive", () => {
      this.isUnresponsive = true;
      this.unresponsiveSince = Date.now();
    });

    wc.on("responsive", () => {
      this.isUnresponsive = false;
      this.unresponsiveSince = 0;
    });

    wc.once("destroyed", () => {
      this._rejectDownloadWaiter(wcId, "WebContents destroyed");
    });

    win.on("close", (e) => {
      if (!this.quitting) {
        e.preventDefault();
        win.hide();
        this.purgeMemory({ clearHttpCache: false, evict: false }).catch(() => {});
      }
    });

    win.on("closed", () => {
      this._rejectDownloadWaiter(wcId, "Main window closed");
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
      this.isUnresponsive = false;
      this.unresponsiveSince = 0;
    });

    this.mainWindow = win;
    if (loadUrl) {
      win.loadURL(loadUrl).catch(() => {});
    }
    return win;
  }

  hideMainWindow() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const wasVisible = this.mainWindow.isVisible();
      if (wasVisible) {
        this.mainWindow.hide();
      }
      if (!this.mainWindow.webContents.isLoadingMainFrame()) {
        this.purgeMemory({ clearHttpCache: false, evict: false }).catch(() => {});
      }
    }
  }

  async recycleRenderer({ recreate = false, reason = "manual" } = {}) {
    await this.flushSession();
    const hadWindow = Boolean(this.mainWindow && !this.mainWindow.isDestroyed());
    const wasVisible = Boolean(hadWindow && this.mainWindow.isVisible());

    if (hadWindow) {
      const oldWin = this.mainWindow;
      const oldId = oldWin.webContents.id;
      this.mainWindow = null;
      this._rejectDownloadWaiter(oldId, `Renderer recycled (${reason})`);
      try {
        oldWin.destroy();
      } catch {}
    }

    // Clear HTTP cache only (never touches cookies/IndexedDB/localStorage)
    try {
      await this.getSession().clearCache();
    } catch {}

    this.turnsSinceRecycle = 0;
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;
    this.rendererRecycles++;
    this.lastRecycleReason = reason;

    if (recreate && !this.quitting) {
      this.ensureMainWindow({ show: wasVisible });
    }

    // Let Chromium release renderer process cleanly before sampling metrics
    await delay(250);
    return {
      ok: true,
      recycled: hadWindow,
      recreated: Boolean(recreate && !this.quitting),
      reason,
      memory: this.getMemoryMetrics(),
    };
  }

  async purgeMemory(options = {}) {
    const clearHttpCache = Boolean(options.clearHttpCache || options.clear_http_cache);
    const evict = Boolean(options.evict || options.evict_renderer);

    const before = this.getMemoryMetrics();

    if (evict && this._activeTasks === 0) {
      const rec = await this.recycleRenderer({ recreate: false, reason: "explicit_evict" });
      return {
        purged: true,
        evicted: rec.recycled,
        clear_http_cache: true,
        before_total_mb: before.total_working_set_mb,
        after_total_mb: rec.memory.total_working_set_mb,
        main_rss_mb: rec.memory.main_rss_mb,
        memory: rec.memory,
      };
    }

    let purged = false;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const wc = this.mainWindow.webContents;
      try {
        wc.navigationHistory?.clear?.();
      } catch {}
      try {
        wc.send("shell:purge-memory");
        purged = true;
      } catch {}
    }

    if (clearHttpCache) {
      try {
        await this.getSession().clearCache();
        purged = true;
      } catch {}
    }

    await delay(100);
    const after = this.getMemoryMetrics();
    return {
      purged,
      evicted: false,
      clear_http_cache: clearHttpCache,
      before_total_mb: before.total_working_set_mb,
      after_total_mb: after.total_working_set_mb,
      main_rss_mb: after.main_rss_mb,
      memory: after,
    };
  }

  async _checkMemoryHealthAfterTask() {
    this.turnsSinceRecycle++;
    const mem = this.getMemoryMetrics();
    const hitTurnCap = this.maxTurnsBeforeRecycle > 0 && this.turnsSinceRecycle >= this.maxTurnsBeforeRecycle;
    const hitRamCap = this.maxRendererMb > 0 && mem.renderer_mb >= this.maxRendererMb;

    if (hitTurnCap || hitRamCap) {
      const reason = hitRamCap ? `renderer_ram_cap_${mem.renderer_mb}mb` : `turn_cap_${this.turnsSinceRecycle}`;
      // Recreate immediately only if visible; if hidden, destroy cleanly and respawn lazily on next task!
      const isVisible = Boolean(this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible());
      await this.recycleRenderer({ recreate: isVisible, reason });
    }
  }

  assertNotBlocked(webContents) {
    if (webContents.isDestroyed()) throw new Error("Main window was destroyed");
    const currentUrl = webContents.getURL() || "";
    if (currentUrl.includes("google.com/sorry")) {
      throw new Error("CAPTCHA_REQUIRED: Google triggered /sorry/index verification. Pause automated requests or verify manually.");
    }
    if (currentUrl.startsWith("https://accounts.google.com/")) {
      throw new Error("AUTH_REQUIRED: Session expired or not signed in. Import fresh cookies via gemini_import_cookies or Sign-In dialog.");
    }
  }

  async waitForCondition(webContents, jsExpr, timeoutMs = 20000, intervalMs = 200, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.assertNotBlocked(webContents);
      const val = await webContents.executeJavaScript(jsExpr, true);
      if (val) return val;
      await delay(intervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for [${label}]`);
  }

  // Close any open Base UI menu and wait until it has fully left the DOM (the close animation keeps it
  // visible for a moment, which makes an immediate re-open look like "already open" and then vanish).
  async _closeOpenMenus(webContents, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    const anyOpen = `Array.from(document.querySelectorAll('[role="menu"]')).some((m) => m.getBoundingClientRect().width > 0)`;
    let escapes = 0;
    while (Date.now() < deadline) {
      const open = await webContents.executeJavaScript(anyOpen, true).catch(() => false);
      if (!open) return true;
      if (escapes < 3) {
        webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
        escapes++;
      }
      await delay(250);
    }
    return false;
  }

  async _tryPassiveSessionRefresh(win) {
    if (Date.now() - this.lastPassiveRefreshAt < 5 * 60 * 1000) return false;
    const ses = this.getSession();
    const accountsCookies = await ses.cookies.get({ url: "https://accounts.google.com/" }).catch(() => []);
    const hasLsid = accountsCookies.some(
      (c) => c.name === "LSID" || c.name === "__Host-1PLSID" || c.name === "__Host-3PLSID"
    );
    if (!hasLsid) return false;

    this.lastPassiveRefreshAt = Date.now();
    const passiveUrl =
      "https://accounts.google.com/ServiceLogin?passive=1209600&continue=https%3A%2F%2Fgemini.google.com%2Fapp&followup=https%3A%2F%2Fgemini.google.com%2Fapp";
    try {
      await win.loadURL(passiveUrl);
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (win.isDestroyed()) return false;
        const cur = win.webContents.getURL() || "";
        if (cur.includes("google.com/sorry")) return false;
        if (cur.startsWith("https://gemini.google.com/")) {
          const ok = await win.webContents
            .executeJavaScript(`Boolean(window.WIZ_global_data && window.WIZ_global_data['S06Grb'])`, true)
            .catch(() => false);
          if (ok) {
            await this.flushSession();
            return true;
          }
        }
        await delay(300);
      }
    } catch {}
    return false;
  }

  async warmUp() {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const resetPath = await this._prepareFreshChat(win);
      const st = await this.getStatus();
      if (!st.signed_in && st.has_accounts_lsid) {
        const refreshed = await this._tryPassiveSessionRefresh(win);
        if (refreshed) await this._prepareFreshChat(win);
      }
      // Pre-hydrate model switcher during warm-up so first real call has 0ms hydration wait
      const finder = await this._findModelSwitcherExpr();
      const hasSw = await win.webContents.executeJavaScript(`Boolean(${finder})`, true).catch(() => false);
      if (!hasSw) {
        await win.webContents.executeJavaScript(`document.querySelector(${EDITOR_SEL_JSON})?.click(); document.querySelector(${EDITOR_SEL_JSON})?.focus();`, true).catch(() => {});
      }
      await this.waitForCondition(win.webContents, `Boolean(${finder})`, 8000, 200, "warmUp:model_switcher").catch(() => false);
      const after = await this.getStatus();
      return {
        ok: true,
        provider: "gemini",
        reset_path: resetPath,
        signed_in: after.signed_in,
        url: after.url,
        warm_elapsed_ms: Date.now() - t0,
        renderer_mb: after.renderer_mb,
      };
    });
  }

  async _prepareFreshChat(win) {
    const wc = win.webContents;
    const url = wc.getURL() || "";

    // Fast path: already on clean blank /app with editor ready and NO stuck turn (0ms reload!)
    if (url.replace(/\/$/, "") === this.appUrl) {
      const isCleanBlank = await wc
        .executeJavaScript(
          `(() => {
            const hasEditor = Boolean(document.querySelector(${EDITOR_SEL_JSON}));
            const hasTurns = document.querySelectorAll(${USER_TURN_SEL_JSON} + ',' + ${MODEL_TURN_SEL_JSON}).length > 0;
            const hasUploads = document.querySelectorAll(${ATTACH_TILE_SEL_JSON}).length > 0;
            const hasStop = Array.from(document.querySelectorAll('button[aria-label="Ngừng tạo câu trả lời"], button[aria-label="Ngừng trả lời"], button[aria-label="Stop response"]'))
              .some(b => b.getBoundingClientRect().width > 0);
            return hasEditor && !hasTurns && !hasUploads && !hasStop;
          })()`,
          true
        )
        .catch(() => false);
      if (isCleanBlank) {
        // Deselect any leftover tool chip and clear any leftover draft text cleanly
        await wc.executeJavaScript(
          `(() => {
            document.querySelectorAll('toolbox-drawer gem-button[data-test-id="deselect-drawer-item-gem-button"] button, form button[aria-label*="Bỏ chọn công cụ" i], form button[aria-label*="Deselect tool" i]').forEach(b => b.click());
            const ed = document.querySelector(${EDITOR_SEL_JSON});
            if (ed && (ed.innerText || '').trim().length > 0) {
              ed.focus();
              document.execCommand('selectAll', false, null);
              document.execCommand('delete', false, null);
            }
          })()`,
          true
        ).catch(() => {});
        return "already_ready";
      }
    }

    // SPA fast reset: click "New chat" inside Gemini SPA so Angular stays hydrated
    const originPrefix = new URL(this.appUrl).origin + "/";
    if (url.startsWith(originPrefix)) {
      const clickedNew = await wc
        .executeJavaScript(
          `(() => {
            const link = document.querySelector('a[href="/app"]');
            if (!link) return false;
            link.click();
            return true;
          })()`,
          true
        )
        .catch(() => false);
      if (clickedNew) {
        const ok = await this.waitForCondition(
          wc,
          `location.pathname === '/app' && Boolean(document.querySelector(${EDITOR_SEL_JSON}))`,
          6000,
          150
        ).catch(() => false);
        if (ok) return "spa_reset";
      }
    }

    // Fallback: full navigation to /app
    await win.loadURL(this.appUrl);
    await this.waitForCondition(wc, `Boolean(document.querySelector(${EDITOR_SEL_JSON}))`, 25000, 150);
    return "full_load";
  }

  async importCookies(rawCookies, reloadMain = true) {
    return this._enqueue(async () => {
      const cookies = parseCookiesInput(rawCookies);
      if (!Array.isArray(cookies) || cookies.length === 0) {
        throw new Error("No valid cookies parsed (provide Cookie-Editor JSON or Netscape cookies.txt)");
      }
      const ses = this.getSession();
      const validSameSite = new Set(["unspecified", "no_restriction", "lax", "strict"]);
      let imported = 0;
      const failed = [];

      for (const c of cookies) {
        if (!c || typeof c.name !== "string" || typeof c.value !== "string" || typeof c.domain !== "string") {
          continue;
        }
        const cleanHost = c.domain.replace(/^\./, "");
        const isSecurePrefix = c.name.startsWith("__Secure-") || c.name.startsWith("__Host-");
        let sameSite = typeof c.sameSite === "string" ? c.sameSite.toLowerCase() : "unspecified";
        if (!validSameSite.has(sameSite)) sameSite = "unspecified";
        const secure = Boolean(c.secure) || isSecurePrefix || sameSite === "no_restriction";
        const cookiePath = typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/";

        const details = {
          url: `https://${cleanHost}${cookiePath}`,
          name: c.name,
          value: c.value,
          path: cookiePath,
          secure,
          httpOnly: Boolean(c.httpOnly),
          sameSite,
        };

        const isHostOnly = c.hostOnly === true || !c.domain.startsWith(".");
        if (!isHostOnly && !c.name.startsWith("__Host-")) {
          details.domain = c.domain;
        }
        if (!c.session && typeof c.expirationDate === "number" && Number.isFinite(c.expirationDate)) {
          details.expirationDate = c.expirationDate;
        }

        try {
          await ses.cookies.set(details);
          imported++;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Netscape cookies.txt exports often omit #HttpOnly_, which causes Chromium to reject overwriting an existing HttpOnly cookie.
          // Preserve HttpOnly from existing cookie, remove old entry cleanly, and retry.
          if (msg.includes("EXCLUDE_OVERWRITE_HTTP_ONLY") || msg.includes("HttpOnly")) {
            try {
              const existing = await ses.cookies.get({ url: details.url, name: details.name }).catch(() => []);
              if (existing.some((e) => e.httpOnly)) details.httpOnly = true;
              await ses.cookies.remove(details.url, details.name).catch(() => {});
              await ses.cookies.set(details);
              imported++;
              continue;
            } catch (err2) {
              failed.push({ name: c.name, domain: c.domain, error: err2 instanceof Error ? err2.message : String(err2) });
              continue;
            }
          }
          failed.push({ name: c.name, domain: c.domain, error: msg });
        }
      }

      await this.flushSession();

      if (reloadMain && this.mainWindow && !this.mainWindow.isDestroyed()) {
        await this.mainWindow.loadURL(this.appUrl);
        await this.waitForCondition(
          this.mainWindow.webContents,
          `Boolean(document.querySelector(${EDITOR_SEL_JSON}))`,
          15000,
          200
        ).catch(() => {});
      }

      const status = await this.getStatus();
      return {
        ok: true,
        imported,
        failed,
        signed_in: status.signed_in,
        active_model: status.active_model,
        has_accounts_lsid: status.has_accounts_lsid,
        session_durability: status.session_durability,
      };
    });
  }

  async getStatus() {
    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
    let signedIn = false;
    let activeModel = null;
    let hasEditor = false;
    let url = null;
    let blockedReason = null;

    if (win) {
      url = win.webContents.getURL();
      if (url.includes("google.com/sorry")) {
        blockedReason = "CAPTCHA_REQUIRED";
      } else if (url.startsWith("https://accounts.google.com/")) {
        blockedReason = "AUTH_REQUIRED";
      }

      if (!win.webContents.isLoadingMainFrame() && !this.isUnresponsive) {
        const probe = await Promise.race([
          win.webContents
            .executeJavaScript(
              `(() => ({
                signedIn: Boolean(window.WIZ_global_data && window.WIZ_global_data['S06Grb']),
                hasEditor: Boolean(document.querySelector(${EDITOR_SEL_JSON})),
                activeModel: (document.querySelector('[data-test-id="bard-mode-menu-button"], bard-mode-switcher button')?.innerText || '').trim() || null
              }))()`,
              true
            )
            .catch(() => null),
          delay(1200).then(() => null),
        ]);
        if (probe) {
          signedIn = probe.signedIn;
          hasEditor = probe.hasEditor;
          activeModel = probe.activeModel;
        }
      }
    }

    const ses = this.getSession();
    const googleCookies = await ses.cookies.get({ domain: "google.com" }).catch(() => []);
    const accountsCookies = await ses.cookies.get({ url: "https://accounts.google.com/" }).catch(() => []);
    const hasGeminiSid = googleCookies.some((c) => c.name === "__Secure-1PSID" || c.name === "SID");
    const hasAccountsLsid = accountsCookies.some(
      (c) => c.name === "LSID" || c.name === "__Host-1PLSID" || c.name === "__Host-3PLSID"
    );
    const sessionDurability =
      hasGeminiSid && hasAccountsLsid
        ? "long_lived_rotatable"
        : hasGeminiSid
          ? "short_lived_no_lsid"
          : "none";
    const memory = this.getMemoryMetrics();

    // Without a live window nothing was probed, so the login state is unknown rather than false.
    // Cookies only prove a session was stored, not that the server still accepts it.
    const signedInSource = win ? "window" : "unknown_no_window";
    if (!win) signedIn = null;

    return {
      ok: true,
      architecture: "single-window-persistent",
      partition: this.partitionName,
      uptime_sec: Math.round((Date.now() - this.startedAt) / 1000),
      main_window_open: Boolean(win),
      main_window_visible: Boolean(win && win.isVisible()),
      url,
      signed_in: signedIn,
      signed_in_source: signedInSource,
      session_cookies_present: hasGeminiSid,
      has_editor: hasEditor,
      blocked_reason: blockedReason,
      active_model: activeModel,
      google_cookie_count: googleCookies.length,
      has_gemini_sid: hasGeminiSid,
      has_accounts_lsid: hasAccountsLsid,
      session_durability: sessionDurability,
      tracked_jobs: this.jobs.size,
      max_tracked_jobs: this.maxTrackedJobs,
      queued_tasks: this._queuedCount,
      active_tasks: this._activeTasks,
      pending_downloads: this.downloadWaiters.size,
      total_jobs_completed: this.totalJobsCompleted,
      turns_since_recycle: this.turnsSinceRecycle,
      renderer_recycles: this.rendererRecycles,
      idle_evictions: this.idleEvictions,
      crash_recoveries: this.crashRecoveries,
      child_process_restarts: this.childProcessRestarts,
      last_recycle_reason: this.lastRecycleReason,
      main_rss_mb: memory.main_rss_mb,
      total_working_set_mb: memory.total_working_set_mb,
      renderer_mb: memory.renderer_mb,
      memory,
    };
  }

  async hasCookie(domain, name) {
    const list = await this.getSession().cookies.get({ domain, name });
    return list.length > 0;
  }

  async dismissModals(webContents) {
    const texts = JSON.stringify(CONSENT_BUTTON_TEXTS);
    await webContents.executeJavaScript(
      `(() => {
        const targets = ${texts};
        for (const btn of document.querySelectorAll('mat-dialog-container button')) {
          const t = (btn.innerText || '').trim();
          if (targets.some(x => t.includes(x))) {
            btn.click();
            return true;
          }
        }
        return false;
      })()`,
      true
    );
  }

  async _findModelSwitcherExpr() {
    return `(() => {
      const direct = document.querySelector(
        '[data-test-id="bard-mode-menu-button"], bard-mode-switcher button, ' +
        'button[aria-label*="chọn chế độ" i], button[aria-label*="mode picker" i], button[aria-label*="select mode" i], button[aria-label*="model" i]'
      );
      if (direct) return direct;
      const rx = /^(tự động|auto|nhanh|fast|pro|thinking|tư duy|(?:[\\d.]+\\s+)?(?:carbon|neon|hydrogen|argon|flash|flash-lite))(?:\\s+(?:thấp|trung bình|cao|tối đa|low|medium|high|max))?$/i;
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const t = (btn.innerText || '').trim();
        if (rx.test(t)) return btn;
      }
      return null;
    })()`;
  }

  async selectModel(webContents, model) {
    const key = String(model || "").trim().toLowerCase();
    if (!key) return null;
    const testId = MODEL_TEST_IDS[key];
    if (!testId) {
      throw new Error(`Unknown model '${model}'. Valid: ${Object.keys(MODEL_TEST_IDS).join(", ")}`);
    }

    const finder = await this._findModelSwitcherExpr();
    // On Gemini 2026 clean home screen (/app), bard-mode-menu-button stays hidden until .ql-editor is clicked/focused!
    const revealSwitcher = async () => {
      await webContents.focus();
      const edRect = await webContents
        .executeJavaScript(
          `(() => {
            const ed = document.querySelector(${EDITOR_SEL_JSON} + ', rich-textarea, input-area-v2');
            if (!ed) return null;
            ed.click();
            ed.focus?.();
            const r = ed.getBoundingClientRect();
            return r.width > 0 ? { x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + r.height / 2) } : null;
          })()`,
          true
        )
        .catch(() => null);
      if (edRect) {
        webContents.sendInputEvent({ type: "mouseMove", x: edRect.x, y: edRect.y });
        await delay(60);
        webContents.sendInputEvent({ type: "mouseDown", x: edRect.x, y: edRect.y, button: "left", clickCount: 1 });
        webContents.sendInputEvent({ type: "mouseUp", x: edRect.x, y: edRect.y, button: "left", clickCount: 1 });
        await delay(250);
      }
    };
    const alreadyVisibleBtn = await webContents.executeJavaScript(`Boolean(${finder})`, true).catch(() => false);
    if (!alreadyVisibleBtn) {
      // Wait passively first so Angular finishes hydrating cleanly without premature coordinate clicks
      let foundBtn = await this.waitForCondition(webContents, `Boolean(${finder})`, 8000, 200, "selectModel:button_passive").catch(() => false);
      if (!foundBtn) {
        const revealDeadline = Date.now() + 18000;
        while (Date.now() < revealDeadline) {
          this.assertNotBlocked(webContents);
          await revealSwitcher();
          const ok = await this.waitForCondition(webContents, `Boolean(${finder})`, 3000, 200, "selectModel:button_poll").catch(() => false);
          if (ok) {
            foundBtn = true;
            break;
          }
        }
      }
      if (!foundBtn) {
        const diag = await webContents
          .executeJavaScript(
            `Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => b.getBoundingClientRect().width > 0).map(b => ({tid: b.getAttribute('data-test-id'), aria: b.getAttribute('aria-label'), txt: (b.innerText || '').trim().slice(0, 40)})).slice(0, 35)`,
            true
          )
          .catch(() => []);
        throw new Error(`Timed out after 25000ms waiting for [selectModel:button] | buttons=${JSON.stringify(diag)}`);
      }
    }

    // Smart-Skip: if button ALREADY shows the requested model, return immediately (0ms!)
    const currentLabel = await webContents
      .executeJavaScript(`((${finder})?.innerText || '').replace(/\\s+/g, ' ').trim()`, true)
      .catch(() => "");
    const curLow = currentLabel.toLowerCase();
    const token = key.replace(/^[\d.]+-/, "");
    const alreadyMatches =
      (token === "auto" || token === "flash-lite")
        ? /^(tự động|auto|nhanh|fast|3\.5\s*flash\s*lite)$/i.test(currentLabel)
        : curLow.includes(token);
    if (alreadyMatches && currentLabel) {
      return currentLabel;
    }

    // "auto" / "flash-lite" no longer appear in the 2026 model menu (Helium / Neon / Carbon only):
    // keep whichever model is currently selected instead of failing the whole request.
    const optionOptional = token === "auto" || token === "flash-lite";
    const pickScript = `(() => {
        const byId = document.querySelectorAll('[data-test-id="${testId}"]');
        if (byId.length > 0) {
          const el = byId[byId.length - 1];
          if (el.getAttribute('aria-checked') !== 'true') {
            (el.querySelector('button') || el).click();
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }
          return true;
        }
        const radios = Array.from(document.querySelectorAll('bard-mode-switcher [role="menuitemradio"], [role="menuitemradio"], .mat-mdc-menu-item'));
        const match = radios.reverse().find(el => (el.innerText || '').toLowerCase().includes(${JSON.stringify(token)}));
        if (match) {
          if (match.getAttribute('aria-checked') !== 'true') {
            (match.querySelector('button') || match).click();
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }
          return true;
        }
        return false;
      })()`;

    // The menu is a toggle: clicking the trigger while a stale menu is still open would close it,
    // and a click on a not-yet-hydrated trigger can be swallowed. Only click when it is collapsed,
    // and retry the open → pick cycle a few times before giving up.
    const maxAttempts = 3;
    let optionPicked = false;
    for (let attempt = 1; attempt <= maxAttempts && !optionPicked; attempt++) {
      this.assertNotBlocked(webContents);
      // aria-expanded can be stale (menu closed by a page re-render): trust only visible menu items.
      const trigger = await webContents
        .executeJavaScript(
          `(async () => {
            const b = (${finder});
            if (!b) return null;
            const menuVisible = () => Array.from(document.querySelectorAll('[role="menuitemradio"]')).some((e) => e.getBoundingClientRect().width > 0);
            if (menuVisible()) return { open: true };
            if (b.getAttribute('aria-expanded') === 'true') {
              b.click();
              await new Promise((r) => setTimeout(r, 250));
            }
            if (${attempt === 1}) b.click();
            const r = b.getBoundingClientRect();
            return { open: false, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true
        )
        .catch(() => null);
      if (attempt > 1 && trigger && !trigger.open && trigger.x > 0 && trigger.y > 0) {
        // Synthetic click did not open the menu earlier: fall back to a trusted pointer click.
        await webContents.focus();
        webContents.sendInputEvent({ type: "mouseMove", x: trigger.x, y: trigger.y });
        await delay(60);
        webContents.sendInputEvent({ type: "mouseDown", x: trigger.x, y: trigger.y, button: "left", clickCount: 1 });
        webContents.sendInputEvent({ type: "mouseUp", x: trigger.x, y: trigger.y, button: "left", clickCount: 1 });
      }
      try {
        optionPicked = await this.waitForCondition(
          webContents,
          pickScript,
          attempt === maxAttempts ? 6000 : 3500,
          100,
          `selectModel:option:${key}`
        );
      } catch (err) {
        if (attempt < maxAttempts) {
          webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
          webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
          await delay(400);
          continue;
        }
        if (!optionOptional) {
          const menu = await webContents
            .executeJavaScript(
              `Array.from(document.querySelectorAll('[role="menuitemradio"]')).map(e => ({tid: e.getAttribute('data-test-id'), checked: e.getAttribute('aria-checked'), txt: (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50)}))`,
              true
            )
            .catch(() => []);
          throw new Error(`${err instanceof Error ? err.message : err} | menu=${JSON.stringify(menu)}`);
        }
      }
    }
    if (!optionPicked && optionOptional) {
      webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    }
    await this._closeOpenMenus(webContents);
    return webContents
      .executeJavaScript(`((${finder})?.innerText || '').trim() || null`, true)
      .catch(() => null);
  }

  async selectEffort(webContents, effort) {
    const key = String(effort || "").trim().toLowerCase();
    if (!key || key === "none" || key === "skip" || key === "default") return null;
    const labels = EFFORT_LABELS[key];
    if (!labels) {
      throw new Error(`Unknown thinking effort '${effort}'. Valid: ${Object.keys(EFFORT_LABELS).join(", ")}`);
    }

    const finder = await this._findModelSwitcherExpr();
    // Focus .ql-editor first so Gemini reveals the inline model/effort button on fresh /app
    await webContents.executeJavaScript(`document.querySelector(${EDITOR_SEL_JSON})?.click(); document.querySelector(${EDITOR_SEL_JSON})?.focus();`, true).catch(() => {});
    await this.waitForCondition(webContents, `Boolean(${finder})`, 25000, 200, "selectEffort:mode_button");

    // Smart-Skip if button label/aria ALREADY displays the requested effort!
    const effortLabelsJson = JSON.stringify(labels);
    const alreadySet = await webContents
      .executeJavaScript(
        `(() => {
          const btn = ${finder};
          if (!btn) return null;
          const combined = ((btn.innerText || '') + ' ' + (btn.getAttribute('aria-label') || '')).toLowerCase();
          const wanted = ${effortLabelsJson};
          return wanted.some(w => new RegExp('(^|[\\\\s,])' + w.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '($|[\\\\s,])', 'i').test(combined))
            ? (btn.innerText || '').replace(/\\s+/g, ' ').trim()
            : null;
        })()`,
        true
      )
      .catch(() => null);
    if (alreadySet) return alreadySet;

    let picked = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      // Start from a fully closed menu (the model step may still be animating its menu away), then open it.
      await this._closeOpenMenus(webContents);
      await webContents.executeJavaScript(`(${finder})?.click()`, true);

      const menuLabelsJson = JSON.stringify(EFFORT_MENU_LABELS);
      const subInfo = await this.waitForCondition(
        webContents,
        `(() => {
          const wanted = ${menuLabelsJson};
          const items = Array.from(document.querySelectorAll('bard-mode-switcher [role="menuitem"], [role="menu"] [role="menuitem"], gem-menu-item[role="menuitem"]'));
          const el = items.find(i => wanted.some(w => (i.innerText || '').trim().toLowerCase().includes(w)));
          if (!el) return null;
          const target = el.querySelector('button') || el;
          const r = target.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          for (const ev of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
            target.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
          }
          target.focus?.();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
        5000,
        150,
        "selectEffort:submenu_trigger"
      );

      webContents.sendInputEvent({ type: "mouseMove", x: subInfo.x, y: subInfo.y });
      await delay(400);

      // The hover may need a moment to open the submenu; clicking the trigger too early would toggle it shut.
      const opened = await this.waitForCondition(
        webContents,
        `(() => {
          const wanted = ${effortLabelsJson};
          return Array.from(document.querySelectorAll('[role="menuitemradio"], gem-menu-item[role="menuitemradio"]'))
            .some(el => {
              const r = el.getBoundingClientRect();
              const t = (el.innerText || '').trim().toLowerCase();
              return r.width > 0 && r.height > 0 && wanted.some(w => t.startsWith(w) || t.includes('\\n' + w) || t.includes(w));
            });
        })()`,
        1500,
        100,
        "selectEffort:submenu_open"
      ).catch(() => false);

      if (!opened) {
        webContents.sendInputEvent({ type: "mouseDown", x: subInfo.x, y: subInfo.y, button: "left", clickCount: 1 });
        webContents.sendInputEvent({ type: "mouseUp", x: subInfo.x, y: subInfo.y, button: "left", clickCount: 1 });
        await delay(350);
      }

      let optRect;
      try {
        optRect = await this.waitForCondition(
        webContents,
        `(() => {
          const wanted = ${effortLabelsJson};
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"], gem-menu-item[role="menuitemradio"]'));
          for (const el of items) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            // The currently selected radio starts with a check icon line ("check_small"), so skip it to reach the real label
            const lines = (el.innerText || '').trim().split(/\\r?\\n/).map(l => l.trim()).filter(Boolean);
            const labelLine = (el.getAttribute('aria-checked') === 'true' && lines.length > 1 ? lines[1] : lines[0]) || '';
            const firstLine = labelLine.toLowerCase();
            if (wanted.some(w => firstLine === w || firstLine.includes(w))) {
              const target = el.querySelector('button') || el;
              const tr = target.getBoundingClientRect();
              target.click();
              return {
                label: labelLine,
                x: Math.round(tr.left + tr.width / 2),
                y: Math.round(tr.top + tr.height / 2),
              };
            }
          }
          return null;
        })()`,
        attempt === 0 ? 2500 : 5000,
        100,
        `selectEffort:option:${key}`
        );
      } catch (err) {
        if (attempt === 0) {
          // Submenu did not stay open: close everything and reopen from scratch.
          webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
          webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
          await delay(400);
          continue;
        }
        const diag = await webContents
          .executeJavaScript(
            `JSON.stringify({btn: ((${finder})?.innerText || '').replace(/\\s+/g, ' ').trim(), menus: Array.from(document.querySelectorAll('[role="menu"]')).map(m => ({w: Math.round(m.getBoundingClientRect().width), items: Array.from(m.querySelectorAll('[role^="menuitem"]')).map(e => (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 30) + '|' + e.getAttribute('aria-checked'))}))})`,
            true
          )
          .catch(() => "");
        throw new Error(`${err instanceof Error ? err.message : err} | diag=${diag}`);
      }
      picked = optRect.label;

      // Also verify button label updated; if menu still open, use trusted pointer click
      await delay(250);
      const stillOpen = await webContents
        .executeJavaScript(`document.querySelectorAll('.cdk-overlay-container [role="menuitemradio"]').length > 0`, true)
        .catch(() => false);
      if (stillOpen && optRect.x > 0 && optRect.y > 0) {
        webContents.sendInputEvent({ type: "mouseMove", x: optRect.x, y: optRect.y });
        await delay(80);
        webContents.sendInputEvent({ type: "mouseDown", x: optRect.x, y: optRect.y, button: "left", clickCount: 1 });
        webContents.sendInputEvent({ type: "mouseUp", x: optRect.x, y: optRect.y, button: "left", clickCount: 1 });
        await delay(250);
      }

      await this._closeOpenMenus(webContents);

      // Post-click verification: check if button label/aria now matches requested effort!
      const verified = await webContents
        .executeJavaScript(
          `(() => {
            const btn = ${finder};
            if (!btn) return false;
            const combined = ((btn.innerText || '') + ' ' + (btn.getAttribute('aria-label') || '')).toLowerCase();
            const wanted = ${effortLabelsJson};
            return wanted.some(w => combined.includes(w));
          })()`,
          true
        )
        .catch(() => false);
      if (verified) break;
    }
    return picked;
  }

  async attachFiles(webContents, files) {
    if (!Array.isArray(files) || files.length === 0) return;
    const resolved = files.map((f) => path.resolve(f));
    for (const fp of resolved) {
      if (!fs.existsSync(fp)) throw new Error(`Attachment not found: ${fp}`);
    }

    const mediaExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".mp4", ".mov", ".webm", ".mkv", ".avi"]);
    const allMedia = resolved.every((fp) => mediaExts.has(path.extname(fp).toLowerCase()));

    // On Gemini 2026 clean home screen (/app), hidden input[type="file"] is lazy-mounted ONLY after clicking the "+" button!
    let openedPlusMenu = false;
    const hasFileInput = await webContents
      .executeJavaScript(`Boolean(document.querySelector('input[type="file"]'))`, true)
      .catch(() => false);
    if (!hasFileInput) {
      const plusRect = await webContents
        .executeJavaScript(
          `(() => {
            const btn = document.querySelector(${PLUS_BTN_SEL_JSON});
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true
        )
        .catch(() => null);
      if (plusRect) {
        await webContents.focus();
        webContents.sendInputEvent({ type: "mouseMove", x: plusRect.x, y: plusRect.y });
        await delay(60);
        webContents.sendInputEvent({ type: "mouseDown", x: plusRect.x, y: plusRect.y, button: "left", clickCount: 1 });
        webContents.sendInputEvent({ type: "mouseUp", x: plusRect.x, y: plusRect.y, button: "left", clickCount: 1 });
        openedPlusMenu = true;
        await delay(500);
      } else {
        await webContents
          .executeJavaScript(`document.querySelector(${PLUS_BTN_SEL_JSON})?.click()`, true)
          .catch(() => {});
        openedPlusMenu = true;
        await delay(500);
      }
    }

    const selector = await this.waitForCondition(
      webContents,
      `(() => {
        if (${allMedia}) {
          if (document.querySelector('input.hidden-file-input[accept*="image"]')) return 'input.hidden-file-input[accept*="image"]';
        } else {
          if (document.querySelector('input.hidden-file-input[accept*=".md"]')) return 'input.hidden-file-input[accept*=".md"]';
          if (document.querySelector('input.hidden-file-input[accept*=".txt"]')) return 'input.hidden-file-input[accept*=".txt"]';
        }
        if (document.querySelector('.simplified-file-uploader input[type="file"]')) return '.simplified-file-uploader input[type="file"]';
        if (document.querySelector('input[type="file"]')) return 'input[type="file"]';
        return null;
      })()`,
      10000,
      150,
      "attachFiles:input"
    );

    const dbg = webContents.debugger;
    // Capture sessions may already hold the debugger: share it instead of failing / detaching it
    const dbgWasAttached = dbg.isAttached();
    if (!dbgWasAttached) dbg.attach("1.3");
    try {
      const { root } = await dbg.sendCommand("DOM.getDocument", { depth: -1 });
      const { nodeId } = await dbg.sendCommand("DOM.querySelector", {
        nodeId: root.nodeId,
        selector,
      });
      if (!nodeId) throw new Error(`File input node not found for selector: ${selector}`);
      await dbg.sendCommand("DOM.setFileInputFiles", { nodeId, files: resolved });
    } finally {
      try {
        if (!dbgWasAttached) dbg.detach();
      } catch {}
    }

    if (openedPlusMenu) {
      await delay(200);
      webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    }

    await delay(800);
    await this.dismissModals(webContents);

    // Wait until upload previews settle (attachment tiles mount immediately; progress indicators vanish when the upload ends)
    await this.waitForCondition(
      webContents,
      `(() => {
        const previews = document.querySelectorAll(${ATTACH_TILE_SEL_JSON});
        const closeBtns = document.querySelectorAll(${ATTACH_REMOVE_SEL_JSON});
        const spinning = document.querySelectorAll('uploader-file-preview mat-spinner, uploader-file-preview mat-progress-bar, uploader-file-preview [role="progressbar"], gem-media-attachment mat-spinner, gem-media-attachment mat-progress-bar, [data-test-id="attachment-tile"] [role="progressbar"], [data-test-id="attachment-tile"] progress, [data-test-id="attachment-tile"] mat-spinner').length > 0;
        const alerts = Array.from(document.querySelectorAll('.mat-mdc-snack-bar-container, .mdc-snackbar__label, [role="alert"], mat-dialog-container'))
          .map(el => (el.innerText || '').trim())
          .filter(t => t && !/^đang tải/i.test(t) && !/^uploading/i.test(t));
        if ((closeBtns.length >= ${resolved.length} || previews.length >= ${resolved.length}) && !spinning) return true;
        if (alerts.length > 0 && !spinning) return true;
        return false;
      })()`,
      45000,
      400,
      "attachFiles:upload_settle"
    ).catch(() => {});

    // Give batch uploads 1s extra to stabilize final chip count & any limit snackbar
    await delay(1000);
    return webContents
      .executeJavaScript(
        `(() => {
          const closeBtns = Array.from(document.querySelectorAll(${ATTACH_REMOVE_SEL_JSON}));
          const previews = Array.from(document.querySelectorAll(${ATTACH_TILE_SEL_JSON}));
          const warnings = Array.from(document.querySelectorAll('.mat-mdc-snack-bar-container, .mdc-snackbar__label, [role="alert"], mat-dialog-container, .error-message, .warning-banner'))
            .map(el => (el.innerText || '').trim())
            .filter(t => t && !/^đang tải/i.test(t) && !/^uploading/i.test(t));
          const activeTools = Array.from(document.querySelectorAll('toolbox-drawer button[aria-label*="Bỏ chọn" i], toolbox-drawer button[aria-label*="Deselect" i], button[aria-label*="Bỏ chọn" i]'))
            .map(el => (el.innerText || el.getAttribute('aria-label') || '').trim())
            .filter(Boolean);
          const chipLabels = previews.map(el => ({
            text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80),
            hasImg: Boolean(el.querySelector('img')),
            hasVideo: Boolean(el.querySelector('video')),
          }));
          return {
            requested_count: ${resolved.length},
            attached_count: closeBtns.length || previews.length,
            preview_elements: previews.length,
            chip_labels: chipLabels,
            warnings: [...new Set(warnings)],
            active_tools: activeTools,
          };
        })()`,
        true
      )
      .catch(() => ({ requested_count: resolved.length, attached_count: 0, warnings: [], active_tools: [] }));
  }

  async selectTool(webContents, mode) {
    const spec = TOOL_SPECS[mode];
    if (!spec) return;

    await this.waitForCondition(
      webContents,
      `(() => {
        const items = document.querySelectorAll('[role="menuitemcheckbox"]');
        if (items.length > 0) return true;
        const menuOpen = document.querySelector('.cdk-overlay-container [role="menu"]');
        if (menuOpen) {
          document.querySelector('.cdk-overlay-backdrop')?.click();
          return false;
        }
        const btn = document.querySelector(${PLUS_BTN_SEL_JSON});
        btn?.click();
        return false;
      })()`,
      20000,
      400
    );

    const labelsJson = JSON.stringify(spec.labels);
    const alreadyVisible = await webContents
      .executeJavaScript(
        `(() => {
          const labels = ${labelsJson};
          for (const el of document.querySelectorAll('[role="menuitemcheckbox"], [role="menuitem"], .toolbox-drawer-item-list-button')) {
            const t = (el.innerText || '').trim().toLowerCase();
            if (labels.some(l => t.includes(l.toLowerCase()))) return true;
          }
          return false;
        })()`,
        true
      )
      .catch(() => false);

    if (spec.submenu && !alreadyVisible) {
      const subInfo = await this.waitForCondition(
        webContents,
        `(() => {
          const submenuLabels = ['các công cụ khác', 'thêm công cụ', 'công cụ khác', 'more tools', 'other tools'];
          let m = document.querySelector('[data-test-id="more-tools-button"]');
          if (!m) {
            const root = document.querySelector('[role="menu"]') || document.querySelector('.cdk-overlay-container') || document;
            for (const el of root.querySelectorAll('gem-menu-item, [role="menuitem"], [role="menuitemcheckbox"], button')) {
              const t = (el.innerText || '').trim().toLowerCase();
              if (submenuLabels.some(l => t.includes(l))) {
                m = el;
                break;
              }
            }
          }
          if (!m) return null;
          m.scrollIntoView({ block: 'center' });
          const target = m.querySelector('button') || m;
          const r = target.getBoundingClientRect();
          // Hover via DOM events + focus first (works reliably on hidden windows too)
          for (const ev of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
            target.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
          }
          target.focus?.();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: (m.innerText || '').trim() };
        })()`,
        6000,
        150,
        "selectTool:submenu_trigger"
      );

      // Step A: real mouseMove hover only (do NOT click yet — clicking an already-hovered Angular submenu can close it!)
      webContents.sendInputEvent({ type: "mouseMove", x: subInfo.x, y: subInfo.y });
      await delay(500);

      const openedByHover = await webContents
        .executeJavaScript(
          `(() => {
            const labels = ${labelsJson};
            const root = document.querySelector('[role="menu"]') || document.querySelector('.cdk-overlay-container') || document;
            return Array.from(root.querySelectorAll('gem-menu-item, [role="menuitemcheckbox"], [role="menuitem"], button'))
              .some(el => labels.some(l => (el.innerText || '').toLowerCase().includes(l.toLowerCase())));
          })()`,
          true
        )
        .catch(() => false);

      if (!openedByHover) {
        // Step B: try keyboard ArrowRight on focused submenu trigger, then DOM click
        webContents.sendInputEvent({ type: "keyDown", keyCode: "Right" });
        webContents.sendInputEvent({ type: "keyUp", keyCode: "Right" });
        await delay(350);
        await webContents
          .executeJavaScript(
            `(() => {
              const submenuLabels = ['các công cụ khác', 'thêm công cụ', 'công cụ khác', 'more tools', 'other tools'];
              const root = document.querySelector('[role="menu"]') || document.querySelector('.cdk-overlay-container') || document;
              for (const el of root.querySelectorAll('gem-menu-item, [role="menuitem"], button')) {
                const t = (el.innerText || '').trim().toLowerCase();
                if (submenuLabels.some(l => t.includes(l))) {
                  const target = el.querySelector('button') || el;
                  target.click();
                  return true;
                }
              }
              return false;
            })()`,
            true
          )
          .catch(() => {});
        await delay(350);
      }
    }

    let itemRect;
    try {
      itemRect = await this.waitForCondition(
        webContents,
        `(() => {
          const labels = ${labelsJson};
          const root = document.querySelector('[role="menu"]') || document.querySelector('.cdk-overlay-container') || document;
          for (const el of root.querySelectorAll('gem-menu-item, [role="menuitemcheckbox"], [role="menuitem"], button, .toolbox-drawer-item-list-button')) {
            const t = (el.innerText || '').trim();
            if (labels.some(l => t.toLowerCase().includes(l.toLowerCase()))) {
              const target = el.querySelector('button') || el;
              const r = target.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              }
              target.click();
              return { clickedDom: true };
            }
          }
          return null;
        })()`,
        6000,
        150,
        `selectTool:item:${mode}`
      );
    } catch (err) {
      const diag = await webContents
        .executeJavaScript(
          `(() => {
            const root = document.querySelector('.cdk-overlay-container');
            if (!root) return 'no-overlay';
            return Array.from(root.querySelectorAll('[role="menu"], gem-menu-item, [role="menuitem"], [role="menuitemcheckbox"], button'))
              .map(el => el.tagName + ':' + (el.getAttribute('role') || '') + '=' + JSON.stringify((el.innerText || '').trim().slice(0, 60)))
              .slice(0, 30)
              .join(' | ');
          })()`,
          true
        )
        .catch(() => "diag-err");
      throw new Error(`${err.message} | overlay_dump=${diag}`);
    }
    if (itemRect && !itemRect.clickedDom) {
      webContents.sendInputEvent({ type: "mouseMove", x: itemRect.x, y: itemRect.y });
      await delay(80);
      webContents.sendInputEvent({ type: "mouseDown", x: itemRect.x, y: itemRect.y, button: "left", clickCount: 1 });
      webContents.sendInputEvent({ type: "mouseUp", x: itemRect.x, y: itemRect.y, button: "left", clickCount: 1 });
    }
    await delay(300);
    await this.dismissModals(webContents);
  }

  async selectTaskMode(webContents) {
    const labelsJson = JSON.stringify(TASK_TAB_LABELS);
    const res = await this.waitForCondition(
      webContents,
      `(() => {
        const labels = ${labelsJson};
        const btns = Array.from(document.querySelectorAll('button.gem-segmented-button-action, button, [role="tab"]'))
          .filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
        const target = btns.find(el => {
          const t = (el.innerText || '').trim().toLowerCase();
          return labels.some(l => t === l.toLowerCase());
        });
        if (!target) return null;
        const already = target.getAttribute('aria-pressed') === 'true' || target.getAttribute('aria-selected') === 'true';
        if (!already) target.click();
        return { clicked: !already, label: (target.innerText || '').trim() };
      })()`,
      12000,
      200,
      "selectTaskMode:tab"
    );
    await delay(500);
    return res?.label || "Nhiệm vụ";
  }

  async _enforceCooldown() {
    if (this.minIntervalMs <= 0 || this.lastTaskFinishedAt === 0) return;
    const elapsed = Date.now() - this.lastTaskFinishedAt;
    if (elapsed < this.minIntervalMs) {
      await delay(this.minIntervalMs - elapsed);
    }
  }

  async _prepareChatSession(win, { chat_url = "", continue_chat = false } = {}) {
    const wc = win.webContents;
    const currentUrl = (wc.getURL() || "").replace(/\/$/, "");
    const targetSession = String(chat_url || "").trim().replace(/\/$/, "");

    // Multi-turn same-session mode: stay on (or load) the specified conversation instead of resetting to /app
    if (targetSession && targetSession !== this.appUrl) {
      if (currentUrl === targetSession) {
        const hasEditor = await wc.executeJavaScript(`Boolean(document.querySelector(${EDITOR_SEL_JSON}))`, true).catch(() => false);
        if (hasEditor) return "same_session";
      }
      await win.loadURL(targetSession);
      await this.waitForCondition(wc, `Boolean(document.querySelector(${EDITOR_SEL_JSON}))`, 25000, 150, "load_session:editor");
      return "load_session";
    }

    if (continue_chat && /\/app\/[a-zA-Z0-9_-]+/.test(currentUrl)) {
      const hasEditor = await wc.executeJavaScript(`Boolean(document.querySelector(${EDITOR_SEL_JSON}))`, true).catch(() => false);
      if (hasEditor) return "same_session";
    }

    return this._prepareFreshChat(win);
  }

  async _submitInternal({ prompt, mode = "chat", files = [], model = "", effort = "", chat_url = "", continue_chat = false, dry_run = false, tag = "", _retryAttempt = 0 }) {
    await this._enforceCooldown();
    const t0 = Date.now();

    if (this.isUnresponsive) {
      await this.recycleRenderer({ recreate: true, reason: "pre_task_unresponsive" });
    }

    const win = this.ensureMainWindow({ show: false });
    const wc = win.webContents;

    const resetPath = await this._prepareChatSession(win, { chat_url, continue_chat });
    this.assertNotBlocked(wc);
    const tPage = Date.now();

    let signedIn = await wc.executeJavaScript(
      `Boolean(window.WIZ_global_data && window.WIZ_global_data['S06Grb'])`,
      true
    );
    if (!signedIn) {
      const refreshed = await this._tryPassiveSessionRefresh(win);
      if (refreshed) {
        await this._prepareChatSession(win, { chat_url, continue_chat });
        signedIn = await wc.executeJavaScript(
          `Boolean(window.WIZ_global_data && window.WIZ_global_data['S06Grb'])`,
          true
        );
      }
    }
    if (!signedIn) {
      throw new Error("AUTH_REQUIRED: Not signed in. Import fresh cookies via gemini_import_cookies or Tray Sign-In dialog.");
    }

    // Detect Gemini Task / Computer ("Nhiệm vụ" / "Máy tính") mode — no model switcher exists in Task mode!
    const isTaskMode = mode === "task" || mode === "computer";
    const isExistingComputerThread = Boolean(
      (chat_url || continue_chat) &&
        (await wc
          .executeJavaScript(`Boolean(document.querySelector(${TASK_THREAD_SEL_JSON}))`, true)
          .catch(() => false))
    );

    let selectedModel = null;
    let selectedEffort = null;
    let selectedTaskTab = null;

    if (isTaskMode && !chat_url && !continue_chat) {
      selectedTaskTab = await this.selectTaskMode(wc);
    } else if (!isTaskMode && !isExistingComputerThread) {
      if (model) selectedModel = await this.selectModel(wc, model);
      const modelNorm = String(model || "").trim().toLowerCase();
      const isAutoLikeModel = modelNorm === "auto" || modelNorm === "flash-lite" || modelNorm === "3.5-flash-lite";
      if (effort && !isAutoLikeModel) selectedEffort = await this.selectEffort(wc, effort);
    }
    const tModel = Date.now();

    // Select tool mode BEFORE attaching files so mode-specific upload slots/rules apply cleanly
    await this.selectTool(wc, mode);
    const tTool = Date.now();

    let uploadMeta = null;
    if (files && files.length > 0) uploadMeta = await this.attachFiles(wc, files);
    const tAttach = Date.now();

    if (dry_run) {
      const uiState = await wc
        .executeJavaScript(
          `(() => {
            const sendBtn = document.querySelector('button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"]');
            const edEl = document.querySelector(${EDITOR_SEL_JSON});
            const placeholder = edEl?.getAttribute('data-placeholder') || edEl?.getAttribute('aria-placeholder') || '';
            const extraBtns = Array.from(document.querySelectorAll('input-area-v2 button, toolbox-drawer button'))
              .filter(b => b.getBoundingClientRect().width > 0)
              .map(b => ({ aria: b.getAttribute('aria-label'), text: (b.innerText || '').trim().slice(0, 60), disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true') }));
            return {
              placeholder,
              send_present: Boolean(sendBtn),
              send_disabled: sendBtn ? Boolean(sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') : null,
              prompt_bar_buttons: extraBtns,
            };
          })()`,
          true
        )
        .catch(() => ({}));
      return {
        ok: true,
        dry_run: true,
        mode,
        reset_path: resetPath,
        upload_meta: uploadMeta,
        ui_state: uiState,
      };
    }

    // Count existing responses BEFORE sending so multi-turn follow-ups wait strictly for the NEW turn!
    const prevResponseCount = await wc
      .executeJavaScript(`document.querySelectorAll(${MODEL_TURN_SEL_JSON}).length`, true)
      .catch(() => 0);

    await wc.focus();
    const normalizedPrompt = String(prompt).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    // IMPORTANT: Never call wc.insertText() with newlines on Gemini's Quill (.ql-editor) — Electron's raw
    // insertText with '\n' corrupts Quill/Angular submit state on 2026 Gemini Web builds (hanging forever at /app).
    // Use Quill-native ClipboardEvent('paste') + structured <p> block fallback without touching the OS clipboard!
    const insertedViaQuill = await wc
      .executeJavaScript(
        `(() => {
          const text = ${JSON.stringify(normalizedPrompt)};
          const ed = document.querySelector(${EDITOR_SEL_JSON});
          if (!ed) return false;
          ed.scrollIntoView({ block: 'center' });
          ed.click();
          ed.focus();
          // Clear any leftover content first
          if ((ed.innerText || '').trim().length > 0) {
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
          }
          // Primary path: synthetic ClipboardEvent('paste') — handled natively by the Lexical and legacy Quill editors
          try {
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
            ed.dispatchEvent(ev);
          } catch {}
          const enoughText = () => (ed.innerText || '').trim().length >= Math.min(16, text.trim().length);
          // Fallback 1 (any editor): execCommand('insertText') goes through the editor's own beforeinput pipeline
          if (!enoughText()) {
            ed.focus();
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
            document.execCommand('insertText', false, text);
          }
          // Fallback 2 (legacy Quill only): construct exact <p> lines without innerHTML (Trusted Types safe!) & dispatch InputEvent
          if (!enoughText() && ed.classList.contains('ql-editor')) {
            ed.replaceChildren();
            for (const line of text.split('\\n')) {
              const p = document.createElement('p');
              if (line === '') p.appendChild(document.createElement('br'));
              else p.textContent = line;
              ed.appendChild(p);
            }
            ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
          }
          return (ed.innerText || '').trim().length > 0;
        })()`,
        true
      )
      .catch(() => false);
    await delay(200);

    if (!insertedViaQuill) {
      const singleLineFallback = normalizedPrompt.replace(/\n+/g, " ");
      await wc.insertText(singleLineFallback);
      await delay(150);
    }

    // Track whether backend generation RPC actually fired after Send (Gemini 2026 uses processSession or StreamGenerate)
    const submitStartedAt = Date.now();

    await this.waitForCondition(
      wc,
      `(() => {
        const btn = document.querySelector('button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"]');
        if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        btn.click();
        return true;
      })()`,
      5000,
      100,
      "submit:send_button"
    );

    // Poll up to 3.5s for post-send consent dialogs (e.g. "Lời nhắc về việc tạo video" -> "Đồng ý")
    const consentDeadline = Date.now() + 3500;
    let consentRect = null;
    while (Date.now() < consentDeadline) {
      consentRect = await wc
        .executeJavaScript(
          `(() => {
            const targets = ${JSON.stringify(CONSENT_BUTTON_TEXTS)};
            const roots = [
              ...document.querySelectorAll('mat-dialog-container, [role="dialog"], [role="alertdialog"], [role="alert"], .cdk-overlay-container'),
              document.body,
            ];
            for (const root of roots) {
              if (!root) continue;
              for (const btn of root.querySelectorAll('button, [role="button"], .mdc-button')) {
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || btn.disabled) continue;
                const t = (btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim();
                if (targets.some(x => t.toLowerCase() === x.toLowerCase())) {
                  btn.click();
                  return { text: t, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                }
              }
            }
            return null;
          })()`,
          true
        )
        .catch(() => null);
      if (consentRect) break;
      // Stop polling early if turn already started (no consent dialog needed)
      const alreadyStarted = await wc
        .executeJavaScript(
          `document.querySelectorAll(${MODEL_TURN_SEL_JSON}).length > ${prevResponseCount} || /\\/app\\/[a-zA-Z0-9_-]+/.test(location.pathname)`,
          true
        )
        .catch(() => false);
      if (alreadyStarted) break;
      await delay(250);
    }
    if (consentRect) {
      await delay(300);
      wc.sendInputEvent({ type: "mouseMove", x: consentRect.x, y: consentRect.y });
      wc.sendInputEvent({ type: "mouseDown", x: consentRect.x, y: consentRect.y, button: "left", clickCount: 1 });
      wc.sendInputEvent({ type: "mouseUp", x: consentRect.x, y: consentRect.y, button: "left", clickCount: 1 });
      await delay(900);
      // If clicking "Đồng ý" only closed the disclaimer without auto-sending, click Send once more
      await wc
        .executeJavaScript(
          `(() => {
            const ed = (document.querySelector(${EDITOR_SEL_JSON})?.innerText || '').trim();
            const btn = document.querySelector('button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"]');
            if (ed && btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
              btn.click();
              return true;
            }
            return false;
          })()`,
          true
        )
        .catch(() => {});
    }

    const turnStarted = await this.waitForCondition(
      wc,
      `document.querySelectorAll(${MODEL_TURN_SEL_JSON}).length > ${prevResponseCount} || /\\/app\\/[a-zA-Z0-9_-]+/.test(location.pathname) || Boolean(document.querySelector('button[aria-label="Ngừng tạo câu trả lời"], button[aria-label="Stop response"]'))`,
      6000,
      150,
      "submit:turn_started"
    ).catch(() => false);

    let submitWarnings = [];
    if (!turnStarted) {
      submitWarnings = await wc
        .executeJavaScript(
          `(() => {
            const texts = Array.from(document.querySelectorAll('.mat-mdc-snack-bar-container, .mdc-snackbar__label, [role="alert"], mat-dialog-container, .error-message, .warning-banner, .error-container, [data-test-id*="error"]'))
              .map(el => (el.innerText || '').trim())
              .filter(Boolean);
            const ed = (document.querySelector(${EDITOR_SEL_JSON})?.innerText || '').trim().slice(0, 80);
            const sendBtn = document.querySelector('button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"]');
            return {
              alerts: [...new Set(texts)],
              editor_still_has_text: Boolean(ed),
              send_btn_disabled: sendBtn ? Boolean(sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') : null,
            };
          })()`,
          true
        )
        .catch(() => ({ alerts: [] }));
    }

    // Wait up to 15s for Gemini URL to settle from /app to /app/<conversation_id> (or new model-response to mount)
    if (!/\/app\/[a-zA-Z0-9_-]{8,}/.test(wc.getURL() || "")) {
      await this.waitForCondition(
        wc,
        `/\\/app\\/[a-zA-Z0-9_-]{8,}/.test(location.pathname) || document.querySelectorAll(${MODEL_TURN_SEL_JSON}).length > ${prevResponseCount}`,
        15000,
        250,
        "submit:chat_url"
      ).catch(() => false);
      // Give URL 4s extra if model-response mounted just before history.pushState updated /app/<id>
      if (!/\/app\/[a-zA-Z0-9_-]{8,}/.test(wc.getURL() || "")) {
        await this.waitForCondition(wc, `/\\/app\\/[a-zA-Z0-9_-]{8,}/.test(location.pathname)`, 4000, 200, "submit:chat_url_settle").catch(() => false);
      }
    }

    // Auto-recover if Gemini frontend silently hung after Send (stayed at /app with 0 new model-response after 19s;
    // healthy turns ALWAYS mint /app/<id> or mount a thinking model-response within ~4-12s!)
    const curUrlAfterSend = wc.getURL() || "";
    const curRespCount = await wc.executeJavaScript(`document.querySelectorAll(${MODEL_TURN_SEL_JSON}).length`, true).catch(() => 0);
    const isSilentFrontendStall =
      !chat_url &&
      !continue_chat &&
      _retryAttempt < 2 &&
      curUrlAfterSend.replace(/\/$/, "") === this.appUrl &&
      curRespCount <= prevResponseCount;

    if (isSilentFrontendStall) {
      await win.loadURL(this.appUrl);
      await this.waitForCondition(wc, `Boolean(document.querySelector(${EDITOR_SEL_JSON}))`, 25000, 150, "retry_stall:editor");
      await delay(1500);
      return this._submitInternal({ prompt, mode, files, model, effort, chat_url, continue_chat, dry_run, tag, _retryAttempt: _retryAttempt + 1 });
    }

    const tSubmit = Date.now();
    const jobId = crypto.randomUUID();
    const chatUrl = wc.getURL();
    const effMode = isTaskMode || isExistingComputerThread ? "task" : mode;
    this.jobs.set(jobId, { id: jobId, mode: effMode, chatUrl, prevResponseCount, createdAt: tSubmit });
    this._pruneJobs();
    this.lastTaskFinishedAt = tSubmit;
    const cleanTag = String(tag || "").trim();
    upsertSession({
      job_id: jobId,
      provider: "gemini",
      mode: effMode,
      tag: cleanTag || undefined,
      model: selectedModel || model || (effMode === "task" ? "computer-task" : ""),
      effort: selectedEffort || effort || "",
      chat_url: chatUrl,
      status: "submitted",
      prompt_preview: String(prompt || "").replace(/\s+/g, " ").trim().slice(0, 140),
    });

    return {
      ok: true,
      job_id: jobId,
      mode: effMode,
      tag: cleanTag || null,
      chat_url: chatUrl,
      reset_path: resetPath,
      turn_started: Boolean(turnStarted),
      submit_warnings: submitWarnings,
      prev_response_count: prevResponseCount,
      selected_model: selectedModel,
      selected_effort: selectedEffort,
      selected_task_tab: selectedTaskTab,
      upload_meta: uploadMeta,
      timings_ms: {
        page_ready: tPage - t0,
        model_select: tModel - tPage,
        tool_select: tTool - tModel,
        file_attach: tAttach - tTool,
        prompt_submit: tSubmit - tAttach,
        total_submit_overhead: tSubmit - t0,
      },
    };
  }

  submitTask(params) {
    return this._enqueue(() => this._submitInternal(params));
  }

  async saveMediaUrl(webContents, mediaUrl, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (mediaUrl.startsWith("https://") || mediaUrl.startsWith("http://")) {
      const resp = await webContents.session.fetch(mediaUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching media URL`);
      const ct = String(resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) throw new Error(`Unexpected HTML response (${ct}) fetching media URL`);
      if (resp.body) {
        // Stream directly to disk to avoid Node heap spikes on large videos
        await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(destPath));
        const stat = fs.statSync(destPath);
        return { file_path: destPath, size_bytes: stat.size };
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      return { file_path: destPath, size_bytes: buf.length };
    }

    const b64 = await webContents.executeJavaScript(
      `(async () => {
        const resp = await fetch(${JSON.stringify(mediaUrl)});
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
      })()`,
      true
    );
    const buf = Buffer.from(b64, "base64");
    fs.writeFileSync(destPath, buf);
    return { file_path: destPath, size_bytes: buf.length };
  }

  async triggerDownload(webContents, outDir, clickExpr, timeoutMs = 30000) {
    const wcId = webContents.id;
    // Clear any stale waiter for this webContents before registering a new one
    this._rejectDownloadWaiter(wcId, "Replaced by newer download request");

    const dlPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.downloadWaiters.delete(wcId);
        reject(new Error("Timed out waiting for Electron download event"));
      }, timeoutMs);
      this.downloadWaiters.set(wcId, {
        outDir,
        timer,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });

    const clicked = await webContents.executeJavaScript(clickExpr, true);
    if (!clicked) {
      const w = this.downloadWaiters.get(wcId);
      if (w) {
        clearTimeout(w.timer);
        this.downloadWaiters.delete(wcId);
      }
      return null;
    }
    return dlPromise;
  }

  async _detectAndClickApproval(webContents, { click = false } = {}) {
    const allowJson = JSON.stringify(APPROVAL_ALLOW_LABELS);
    const denyJson = JSON.stringify(APPROVAL_DENY_LABELS);
    const found = await webContents
      .executeJavaScript(
        `(() => {
          const allowLabels = ${allowJson};
          const denyLabels = ${denyJson};
          const isVisible = (el) => {
            if (!el) return false;
            const s = window.getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const norm = (el) => (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
          const matchesList = (txt, list) => list.some(l => txt === l);

          const modelTurns = Array.from(document.querySelectorAll(${MODEL_TURN_SEL_JSON}));
          const lastMr = modelTurns.length ? modelTurns[modelTurns.length - 1] : null;
          const dialogs = Array.from(document.querySelectorAll('mat-dialog-container, [role="dialog"], [role="alertdialog"]')).filter(isVisible);
          const cards = Array.from(document.querySelectorAll('[data-test-id="confirmation-action-card"]')).filter(isVisible);
          const scopes = [...dialogs, ...cards, ...(lastMr ? [lastMr] : [])];

          for (const scope of scopes) {
            const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(b => isVisible(b) && isEnabled(b));
            const allowBtn = btns.find(b => matchesList(norm(b), allowLabels));
            if (!allowBtn) continue;
            // Require a paired Skip/Deny/Cancel button nearby so we never false-trigger on unrelated buttons
            let card = allowBtn.parentElement;
            let denyBtn = null;
            for (let depth = 0; depth < 6 && card && card !== document.body; depth++) {
              const sibs = Array.from(card.querySelectorAll('button, [role="button"]')).filter(b => b !== allowBtn && isVisible(b));
              denyBtn = sibs.find(b => matchesList(norm(b), denyLabels)) || null;
              if (denyBtn) break;
              card = card.parentElement;
            }
            if (!denyBtn) continue;

            allowBtn.scrollIntoView({ block: 'center', inline: 'center' });
            const r = allowBtn.getBoundingClientRect();
            const promptCard = allowBtn.closest('[data-test-id="confirmation-action-card"]') || (card && (card.parentElement || card)) || scope;
            const promptText = ((promptCard.innerText || '').replace(/\\s+/g, ' ').trim()).slice(0, 320);
            if (${Boolean(click)}) {
              allowBtn.click();
            }
            return {
              pending: true,
              allow_label: (allowBtn.innerText || allowBtn.getAttribute('aria-label') || '').trim(),
              deny_label: (denyBtn.innerText || denyBtn.getAttribute('aria-label') || '').trim(),
              prompt: promptText,
              rect: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
            };
          }
          return null;
        })()`,
        true
      )
      .catch(() => null);

    if (!found || !click) return found;

    // Verify click took effect; if same approval button is still visible, fire trusted Chromium pointer click
    await delay(450);
    const stillThere = await this._detectAndClickApproval(webContents, { click: false });
    if (stillThere && found.rect && found.rect.x > 0 && found.rect.y > 0) {
      await webContents.focus();
      webContents.sendInputEvent({ type: "mouseMove", x: found.rect.x, y: found.rect.y });
      await delay(80);
      webContents.sendInputEvent({ type: "mouseDown", x: found.rect.x, y: found.rect.y, button: "left", clickCount: 1 });
      webContents.sendInputEvent({ type: "mouseUp", x: found.rect.x, y: found.rect.y, button: "left", clickCount: 1 });
    }
    await delay(1400);
    return {
      approved: true,
      allow_label: found.allow_label,
      deny_label: found.deny_label,
      prompt: found.prompt,
    };
  }

  async waitGenerationIdle(webContents, timeoutMs, mode = "chat", prevResponseCount = 0, { autoApprove = true } = {}) {
    const researchTexts = JSON.stringify(START_RESEARCH_TEXTS);
    const tStart = Date.now();
    const deadline = tStart + timeoutMs;
    const isResearch = mode === "deep_research";
    const minResponses = Math.max(0, Number(prevResponseCount) || 0);
    let sawActive = false;
    let startedResearchAt = 0;
    let confirmClicked = false;
    let confirmClicks = 0;
    const autoApprovals = [];
    let lastReportLen = 0;
    let stableCount = 0;
    await delay(1000);

    while (Date.now() < deadline) {
      this.assertNotBlocked(webContents);

      // Check for Gemini Skill/Tool/Permission confirmation cards ([Bỏ qua] [Cho phép] / [Skip] [Allow])
      const pendingApproval = await this._detectAndClickApproval(webContents, { click: false });
      if (pendingApproval && pendingApproval.pending) {
        if (autoApprove && autoApprovals.length < 10) {
          const clicked = await this._detectAndClickApproval(webContents, { click: true });
          if (clicked) autoApprovals.push({ allow_label: clicked.allow_label, prompt: clicked.prompt });
          sawActive = true;
          stableCount = 0;
          await delay(1500);
          continue;
        }
        return {
          confirm_clicked: confirmClicked,
          waiting_approval: true,
          pending_approval: {
            allow_label: pendingApproval.allow_label,
            deny_label: pendingApproval.deny_label,
            prompt: pendingApproval.prompt,
          },
          auto_approvals: autoApprovals,
        };
      }
      const probe = await webContents.executeJavaScript(
        `(() => {
          const starts = ${researchTexts};
          const minResp = ${minResponses};
          const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };

          // 1) Look for Deep Research confirmation button ("Bắt đầu nghiên cứu" / "Start research")
          if (${isResearch}) {
            const confirmCandidates = [
              ...document.querySelectorAll(
                'button[aria-label="Bắt đầu nghiên cứu"], button[aria-label="Start research"], ' +
                '[data-test-id="confirm-button"], deep-research-confirmation-widget button, button, [role="button"]'
              )
            ];
            for (const btn of confirmCandidates) {
              if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
              const isTestId = btn.getAttribute('data-test-id') === 'confirm-button';
              const aria = (btn.getAttribute('aria-label') || '').trim();
              const t = (btn.innerText || '').trim();
              if (
                isTestId ||
                starts.some(s => aria.toLowerCase().includes(s.toLowerCase()) || t.toLowerCase().includes(s.toLowerCase()))
              ) {
                btn.scrollIntoView({ block: 'center', inline: 'center' });
                // If bottom composer still occludes the button, nudge scrollable ancestor upward
                let r = btn.getBoundingClientRect();
                let cx = Math.round(r.left + r.width / 2);
                let cy = Math.round(r.top + r.height / 2);
                let hit = document.elementFromPoint(cx, cy);
                if (hit && !btn.contains(hit) && hit !== btn) {
                  let p = btn.parentElement;
                  while (p && p !== document.body) {
                    if (p.scrollHeight > p.clientHeight + 20) {
                      p.scrollTop += 260;
                      break;
                    }
                    p = p.parentElement;
                  }
                  r = btn.getBoundingClientRect();
                  cx = Math.round(r.left + r.width / 2);
                  cy = Math.round(r.top + r.height / 2);
                  hit = document.elementFromPoint(cx, cy);
                }
                const occluded = Boolean(hit && !btn.contains(hit) && hit !== btn);
                return {
                  state: 'need_confirm_click',
                  rect: { x: cx, y: cy, occluded },
                  len: 0,
                  hasExport: false,
                  hasResearchPanel: false,
                  hasPlanUi: true,
                };
              }
            }
          }

          // 2) Active generation indicators (ONLY visible elements!)
          const stop = Array.from(
            document.querySelectorAll('button[aria-label="Ngừng tạo câu trả lời"], button[aria-label="Ngừng trả lời"], button[aria-label="Stop response"]')
          ).find(isVisible);
          const thinking = Array.from(
            document.querySelectorAll(
              ${MODEL_BUSY_SEL_JSON} + ', model-response thinking-dots-animation, model-response .thinking-dots, ' +
              'deep-research-immersive-panel mat-progress-bar, deep-research-immersive-panel mat-spinner, ' +
              'extended-response-panel mat-progress-bar, extended-response-panel mat-spinner, ' +
              'assistant-messages-primary mat-progress-bar, response-container mat-progress-bar, ' +
              'deep-research-progress-indicator, research-progress'
            )
          ).find(isVisible);

          // Check if Research Plan UI ("Chỉnh sửa kế hoạch" / "Edit plan") is still ACTIVE (enabled!) without immersive report
          const bodyButtons = Array.from(document.querySelectorAll('button, [role="button"]'))
            .filter(isVisible)
            .map(b => ({
              disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true'),
              text: ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim().toLowerCase(),
            }));
          const hasEditPlan = bodyButtons.some(
            b => !b.disabled && (b.text.includes('chỉnh sửa kế hoạch') || b.text.includes('edit plan'))
          );
          const hasExport =
            Boolean(document.querySelector('[data-test-id="export-menu-button"], #extended-response-markdown-content')) ||
            bodyButtons.some(
              b =>
                !b.disabled &&
                (b.text.includes('xuất sang tài liệu') ||
                  b.text.includes('export to docs') ||
                  b.text.includes('chia sẻ và xuất') ||
                  b.text.includes('share & export') ||
                  b.text.includes('xuất sang trang tính'))
            );

          const researchEls = [
            ...document.querySelectorAll('deep-research-immersive-panel, extended-response-panel, immersive-panel, .immersive-editor, research-report')
          ];
          const hasResearchPanel = researchEls.some(el => isVisible(el) && ((el.innerText || '').trim().length > 100));

          const reportCandidates = [
            ...document.querySelectorAll(
              'deep-research-immersive-panel .markdown, extended-response-panel .markdown, immersive-panel .markdown, ' +
              'deep-research-immersive-panel, extended-response-panel, .immersive-editor, ' + ${MODEL_BODY_SEL_JSON}
            )
          ].map(el => (el.innerText || '').trim().length);
          const maxLen = reportCandidates.length ? Math.max(...reportCandidates) : 0;

          if (stop || thinking) {
            return { state: 'generating', len: maxLen, hasExport, hasResearchPanel, hasPlanUi: hasEditPlan };
          }

          const allResponses = document.querySelectorAll(${MODEL_TURN_SEL_JSON});
          const hasNewResponse = allResponses.length > minResp;
          const hasContent =
            minResp > 0
              ? hasNewResponse && Boolean((allResponses[allResponses.length - 1]?.innerText || '').trim().length > 0)
              : document.querySelectorAll(${MODEL_BODY_SEL_JSON} + ', video, audio').length > 0;
          if (${isResearch}) {
            if (hasEditPlan && !hasResearchPanel && !hasExport) {
              return { state: 'awaiting_confirm', len: maxLen, hasExport, hasResearchPanel, hasPlanUi: true };
            }
            if (!hasResearchPanel && !hasExport && !hasContent) {
              return { state: 'pending', len: maxLen, hasExport, hasResearchPanel, hasPlanUi: hasEditPlan };
            }
            return { state: 'done', len: maxLen, hasExport, hasResearchPanel, hasPlanUi: hasEditPlan };
          }

          return { state: (hasResearchPanel || hasContent) ? 'done' : 'pending', len: maxLen, hasExport, hasResearchPanel, hasPlanUi: false };
        })()`,
        true
      );

      const state = probe?.state || "pending";
      const curLen = Number(probe?.len || 0);

      if (state === "need_confirm_click") {
        // Click using trusted Chromium pointer input first; if still present on retry (or occluded), also trigger full pointer+click+Enter sequence
        const r = probe.rect;
        if (r && !r.occluded && r.x > 0 && r.y > 0) {
          webContents.sendInputEvent({ type: "mouseMove", x: r.x, y: r.y });
          await delay(100);
          webContents.sendInputEvent({ type: "mouseDown", x: r.x, y: r.y, button: "left", clickCount: 1 });
          webContents.sendInputEvent({ type: "mouseUp", x: r.x, y: r.y, button: "left", clickCount: 1 });
        }
        if ((r && r.occluded) || confirmClicks >= 1) {
          await webContents
            .executeJavaScript(
              `(() => {
                const starts = ${researchTexts};
                const btn = Array.from(document.querySelectorAll('button[aria-label="Bắt đầu nghiên cứu"], button[aria-label="Start research"], [data-test-id="confirm-button"], button'))
                  .find(b => !b.disabled && starts.some(s => ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase().includes(s.toLowerCase())));
                if (!btn) return false;
                btn.scrollIntoView({ block: 'center' });
                btn.focus();
                btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
                btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
                btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
                btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
                btn.click();
                return true;
              })()`,
              true
            )
            .catch(() => {});
          webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
          webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
        }
        confirmClicks++;
        confirmClicked = true;
        sawActive = true;
        if (startedResearchAt === 0) startedResearchAt = Date.now();
        stableCount = 0;
        lastReportLen = 0;
        await delay(3000);
        continue;
      } else if (state === "generating") {
        sawActive = true;
        stableCount = 0;
        lastReportLen = curLen;
      } else if (state === "done") {
        if (!isResearch) {
          if (sawActive || Date.now() - tStart > 2500) {
            await delay(500);
            return { confirm_clicked: false, auto_approvals: autoApprovals };
          }
        } else {
          const elapsedSinceStart = Date.now() - tStart;
          const elapsedSinceConfirm = startedResearchAt > 0 ? Date.now() - startedResearchAt : 0;
          const confirmSatisfied =
            (confirmClicked && elapsedSinceConfirm >= 12000) ||
            (!confirmClicked && probe.hasExport && elapsedSinceStart >= 3000) ||
            (!confirmClicked && probe.hasResearchPanel && elapsedSinceStart >= 35000);

          if (confirmSatisfied && curLen >= 400) {
            if (curLen === lastReportLen) {
              stableCount++;
            } else {
              lastReportLen = curLen;
              stableCount = 0;
            }
            const neededPolls = probe.hasExport ? 2 : 3;
            if (stableCount >= neededPolls) {
              await delay(500);
              return {
                confirm_clicked: confirmClicked,
                confirm_clicks: confirmClicks,
                confirm_at_ms: startedResearchAt > 0 ? startedResearchAt - tStart : null,
                has_export_button: Boolean(probe.hasExport),
                has_research_panel: Boolean(probe.hasResearchPanel),
              };
            }
          } else {
            lastReportLen = curLen;
            stableCount = 0;
          }
        }
      }
      await delay(isResearch ? 2000 : 1000);
    }
    const diag = await webContents
      .executeJavaScript(
        `(() => {
          const alerts = Array.from(document.querySelectorAll('.mat-mdc-snack-bar-container, .mdc-snackbar__label, [role="alert"], mat-dialog-container, .error-message, .warning-banner, .error-container, [data-test-id*="error"]'))
            .map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean);
          const ed = (document.querySelector(${EDITOR_SEL_JSON})?.innerText || '').trim();
          const resps = Array.from(document.querySelectorAll(${MODEL_TURN_SEL_JSON})).map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120));
          const userQueries = Array.from(document.querySelectorAll(${USER_TURN_SEL_JSON})).map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120));
          const stopBtns = Array.from(document.querySelectorAll('button[aria-label*="Ngừng" i], button[aria-label*="Stop" i]')).map(b => b.getAttribute('aria-label'));
          const mainTail = (document.querySelector('main')?.innerText || '').replace(/\\s+/g, ' ').trim().slice(-400);
          return { url: location.href, editor_len: ed.length, editor_head: ed.slice(0, 80), user_queries: userQueries.length, model_responses: resps, stop_btns: stopBtns, alerts: [...new Set(alerts)], main_tail: mainTail };
        })()`,
        true
      )
      .catch(() => null);
    let shotPath = null;
    if (process.env.AI_DEBUG_SHOT === "1") {
      try {
        const img = await webContents.capturePage();
        const debugDir = this.defaultOutDir || path.join(app.getPath("temp"), "ai-web-shell");
        fs.mkdirSync(debugDir, { recursive: true });
        shotPath = path.join(debugDir, "gemini_timeout_debug.png");
        fs.writeFileSync(shotPath, img.toPNG());
      } catch {}
    }
    throw new Error(
      `Generation timed out after ${Math.round(timeoutMs / 1000)}s (confirm_clicks=${confirmClicks}, saw_active=${sawActive}, last_len=${lastReportLen}${shotPath ? `, shot=${shotPath}` : ""}, diag=${JSON.stringify({ ...diag, net: (this._lastNetEvents || []).slice(-8), console_err: (this._lastConsoleErrors || []).slice(-5) })})`
    );
  }

  async _collectInternal({ job_id, chat_url, mode = "chat", output_dir = "", timeout_sec = 180, auto_approve = true }) {
    const t0 = Date.now();
    const outDir = output_dir ? path.resolve(output_dir) : this.defaultOutDir;
    const timeoutMs = Math.max(10, Number(timeout_sec) || 180) * 1000;

    const job = job_id ? this.jobs.get(job_id) : null;
    const targetUrl = chat_url || (job && job.chatUrl) || "";
    const effMode = (job && job.mode) || mode;

    const win = this.ensureMainWindow({ show: false });
    const wc = win.webContents;

    // Only navigate if single window is currently on a different conversation URL
    if (targetUrl && targetUrl !== this.appUrl && wc.getURL().replace(/\/$/, "") !== targetUrl.replace(/\/$/, "")) {
      await win.loadURL(targetUrl);
      await delay(1500);
    }
    this.assertNotBlocked(wc);

    // If session dropped to guest mode while we have accounts.google.com LSID, passively refresh and return to targetUrl
    const signedInOnCollect = await wc
      .executeJavaScript(`Boolean(window.WIZ_global_data && window.WIZ_global_data['S06Grb'])`, true)
      .catch(() => false);
    if (!signedInOnCollect) {
      const refreshed = await this._tryPassiveSessionRefresh(win);
      if (refreshed && targetUrl && targetUrl !== this.appUrl) {
        await win.loadURL(targetUrl);
        await delay(1500);
      }
    }
    this.assertNotBlocked(wc);

    let artifact = {};
    let idleMeta;
    if (effMode === "image") {
      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('generated-image single-image button.image-button img.image.animate.loaded'))`,
        timeoutMs,
        400
      );
      const dlRes = await this.triggerDownload(
        wc,
        outDir,
        `(() => {
          const imgs = document.querySelectorAll('generated-image');
          const c = imgs[imgs.length - 1];
          c?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          const btn = c?.querySelector('button[aria-label="Tải hình ảnh có kích thước đầy đủ xuống"], button[aria-label*="Download full size" i]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
        30000
      );
      if (!dlRes) throw new Error("Image download button not found");
      artifact = dlRes;
    } else {
      const prevResponseCount = (job && Number(job.prevResponseCount)) || 0;
      try {
        idleMeta = await this.waitGenerationIdle(wc, timeoutMs, effMode, prevResponseCount, { autoApprove: auto_approve !== false });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timed out/i.test(msg)) {
          const curUrl = wc.getURL() || targetUrl;
          const convId = extractConversationId(curUrl);
          upsertSession({
            job_id: job_id || undefined,
            provider: "gemini",
            mode: effMode,
            chat_url: curUrl,
            status: "timed_out",
          });
          await this.flushSession();
          return {
            ok: false,
            timed_out: true,
            status: "in_progress",
            provider: "gemini",
            mode: effMode,
            job_id: job_id || null,
            chat_url: curUrl,
            conversation_id: convId || null,
            collect_elapsed_ms: Date.now() - t0,
            error: msg,
            resume_hint: `ai-cli fetch "${curUrl}" --provider gemini --mode ${effMode} --out-md output.md`,
          };
        }
        throw err;
      }
      if (effMode === "video") {
        // If Gemini returned a text error/refusal (e.g. high load or policy) with no video player, don't hang for full timeoutMs
        const hasTextReplyOnly = await wc
          .executeJavaScript(
            `(() => {
              const hasVid = Boolean(document.querySelector('[data-test-id="generated-file-video-player"], model-response video[src], model-response video source[src], generated-video, ' + ${MODEL_TURN_SEL_JSON} + ' video[src]'));
              const resps = document.querySelectorAll(${MODEL_BODY_SEL_JSON});
              const lastTxt = resps.length ? (resps[resps.length - 1].innerText || '').trim() : '';
              return !hasVid && lastTxt.length > 15;
            })()`,
            true
          )
          .catch(() => false);
        const videoWaitMs = hasTextReplyOnly ? 8000 : timeoutMs;
        await this.waitForCondition(
          wc,
          `Boolean(document.querySelector('[data-test-id="generated-file-video-player"] video[src], model-response video[src], model-response video source[src], video[src], video source[src], button[aria-label*="Tải video" i], button[aria-label*="Download video" i]'))`,
          videoWaitMs,
          600,
          "collect:video_element"
        ).catch(() => {});
        const src = await wc.executeJavaScript(
          `(() => {
            const v = document.querySelectorAll('video[src], video source[src]');
            const last = v.length ? v[v.length - 1] : null;
            return last ? (last.src || last.getAttribute('src')) : null;
          })()`,
          true
        );
        if (src) {
          artifact = await this.saveMediaUrl(wc, src, path.join(outDir, `gemini_video_${Date.now()}.mp4`));
        } else {
          const dlRes = await this.triggerDownload(
            wc,
            outDir,
            `(() => {
              const btns = document.querySelectorAll('button[aria-label*="Tải video" i], button[aria-label*="Download video" i], button[aria-label*="Tải xuống" i]');
              const btn = btns[btns.length - 1];
              if (!btn) return false;
              btn.click();
              return true;
            })()`,
            30000
          ).catch(() => null);
          if (dlRes) artifact = dlRes;
        }
      } else if (effMode === "music") {
        await this.waitForCondition(
          wc,
          `Boolean(document.querySelector('generated-music video[src], audio[src], generated-music button[aria-label="Tải bản nhạc xuống"]'))`,
          20000,
          400
        ).catch(() => {});
        const src = await wc.executeJavaScript(
          `(() => {
            const m = document.querySelectorAll('generated-music video[src], audio[src], audio source[src]');
            const last = m.length ? m[m.length - 1] : null;
            return last ? (last.src || last.getAttribute('src')) : null;
          })()`,
          true
        );
        if (src) {
          artifact = await this.saveMediaUrl(wc, src, path.join(outDir, `gemini_music_${Date.now()}.mp4`));
        } else {
          const dlRes = await this.triggerDownload(
            wc,
            outDir,
            `(() => {
              const btns = document.querySelectorAll('generated-music button[aria-label="Tải bản nhạc xuống"], button[aria-label*="Tải bản nhạc" i], generated-music button[aria-label*="Download" i]');
              const btn = btns[btns.length - 1];
              if (!btn) return false;
              btn.click();
              return true;
            })()`,
            15000
          ).catch(() => null);
          if (dlRes) artifact = dlRes;
        }
      }

      if (!artifact.file_path) {
        if (effMode === "deep_research") {
          // If the immersive report panel isn't open yet, try clicking the report entry chip ("immersive-entry-chip")
          await wc
            .executeJavaScript(
              `(() => {
                const openPanel = document.querySelector('deep-research-immersive-panel .markdown, extended-response-panel .markdown, .immersive-editor');
                if (openPanel && (openPanel.innerText || '').trim().length > 400) return true;
                const entry = document.querySelector('immersive-entry-chip button, immersive-entry-chip, deep-research-entry-chip button, [data-test-id="open-research-report-button"]');
                if (entry) { entry.click(); return true; }
                return false;
              })()`,
              true
            )
            .catch(() => {});
          await delay(600);
        }

        const text = await wc.executeJavaScript(
          `(() => {
            if (${effMode !== "deep_research"}) {
              // For chat/multi-turn: ALWAYS read strictly from the LAST model-response so follow-up turns never grab an older longer turn!
              const responses = Array.from(document.querySelectorAll(${MODEL_TURN_SEL_JSON}));
              if (responses.length > 0) {
                const lastResp = responses[responses.length - 1];
                const lastContent = lastResp.querySelector('[data-model-response-turn-id], message-content, .model-response-text');
                const t = ((lastContent || lastResp).innerText || '').trim();
                if (t) return t;
              }
            }
            const preferred = ${effMode === "deep_research"}
              ? [
                  '#extended-response-markdown-content',
                  'deep-research-immersive-panel .markdown',
                  'extended-response-panel .markdown',
                  'immersive-panel .markdown',
                  '.immersive-editor',
                  'deep-research-immersive-panel',
                  'extended-response-panel',
                  ${MODEL_BODY_SEL_JSON},
                ]
              : [
                  ${MODEL_BODY_SEL_JSON},
                  'deep-research-immersive-panel',
                  '.immersive-editor',
                ];
            for (const sel of preferred) {
              const items = [...document.querySelectorAll(sel)]
                .map(el => (el.innerText || '').trim())
                .filter(t => t.length > 0);
              if (items.length) {
                const best = ${effMode === "deep_research"}
                  ? items.sort((a, b) => b.length - a.length)[0]
                  : items[items.length - 1];
                if (!${effMode === "deep_research"} || best.length >= 400) return best;
              }
            }
            const fallback = [
              ...document.querySelectorAll('deep-research-immersive-panel, extended-response-panel, .immersive-editor, ' + ${MODEL_BODY_SEL_JSON})
            ].map(el => (el.innerText || '').trim()).filter(Boolean);
            return fallback.length
              ? (${effMode === "deep_research"} ? fallback.sort((a, b) => b.length - a.length)[0] : fallback[fallback.length - 1])
              : '';
          })()`,
          true
        );
        if (effMode === "deep_research") {
          fs.mkdirSync(outDir, { recursive: true });
          const dest = path.join(outDir, `deep_research_${Date.now()}.md`);
          fs.writeFileSync(dest, text, "utf-8");
          artifact = {
            file_path: dest,
            size_bytes: Buffer.byteLength(text, "utf-8"),
            char_count: text.length,
            research_meta: idleMeta || {},
            preview: text.slice(0, 600),
          };
        } else {
          artifact = { ...artifact, text };
        }
      }
    }

    const finalUrl = wc.getURL();
    if (job) job.chatUrl = finalUrl;
    this.totalJobsCompleted++;
    this.lastTaskFinishedAt = Date.now();
    upsertSession({
      job_id: job_id || undefined,
      provider: "gemini",
      mode: effMode,
      chat_url: finalUrl,
      status: "completed",
      file_path: artifact.file_path || undefined,
    });

    // Persist rotated session cookies, trim renderer cache, and enforce RAM/turn caps
    await this.flushSession();
    await this.purgeMemory({ clearHttpCache: false, evict: false });
    await this._checkMemoryHealthAfterTask();
    const memory = this.getMemoryMetrics();

    return {
      ok: true,
      mode: effMode,
      chat_url: finalUrl,
      collect_elapsed_ms: Date.now() - t0,
      ...(idleMeta && idleMeta.waiting_approval ? { status: "waiting_approval", pending_approval: idleMeta.pending_approval } : {}),
      ...(idleMeta && Array.isArray(idleMeta.auto_approvals) && idleMeta.auto_approvals.length > 0 ? { auto_approvals: idleMeta.auto_approvals } : {}),
      memory_snapshot: {
        total_working_set_mb: memory.total_working_set_mb,
        renderer_mb: memory.renderer_mb,
        main_rss_mb: memory.main_rss_mb,
        process_count: memory.process_count,
      },
      ...artifact,
    };
  }

  collectJob(params) {
    return this._enqueue(() => this._collectInternal(params));
  }

  runTask(params) {
    return this._enqueue(async () => {
      const submitted = await this._submitInternal(params);
      const collected = await this._collectInternal({
        job_id: submitted.job_id,
        chat_url: submitted.chat_url,
        mode: params.mode || "chat",
        output_dir: params.output_dir || "",
        timeout_sec: params.timeout_sec || 180,
        auto_approve: params.auto_approve !== false,
      });
      return {
        ...collected,
        reset_path: submitted.reset_path,
        selected_model: submitted.selected_model,
        selected_effort: submitted.selected_effort,
        upload_meta: submitted.upload_meta,
        submit_timings_ms: submitted.timings_ms,
      };
    });
  }

  synthesizeText({ text = "", lang = "vi-VN", format = "mp3", output_path = "" } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const rawText = String(text || "").trim();
      if (!rawText) throw new Error("TTS text is required");
      const fmt = String(format || "mp3").toLowerCase() === "ogg" ? "ogg" : "mp3";
      const arg4 = fmt === "ogg" ? 2 : 0; // verified live: 0/1 = MP3, 2 = Ogg Opus
      const locale = String(lang || "vi-VN").trim();
      const hl = locale.split("-")[0].toLowerCase() || "vi";

      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      if (!(wc.getURL() || "").startsWith("https://gemini.google.com/")) {
        await win.loadURL(this.appUrl);
        await this.waitForCondition(wc, `Boolean(window.WIZ_global_data && window.WIZ_global_data['SNlM0e'])`, 20000, 200, "tts:wiz");
      }

      const res = await wc.executeJavaScript(
        `(async () => {
          const wiz = window.WIZ_global_data || {};
          const at = wiz['SNlM0e'] || '';
          const bl = wiz['cfb2h'] || '';
          const fsid = wiz['FdrFJe'] || '';
          if (!at) return { ok: false, error: 'AUTH_REQUIRED: Missing SNlM0e token on Gemini Web' };

          const inner = JSON.stringify([null, ${JSON.stringify(rawText)}, ${JSON.stringify(locale)}, null, ${arg4}]);
          const fReq = JSON.stringify([[["XqA3Ic", inner, null, "generic"]]]);
          const qs = new URLSearchParams({ rpcids: "XqA3Ic", "source-path": "/app", bl, "f.sid": fsid, hl: ${JSON.stringify(hl)}, rt: "c" });
          const body = new URLSearchParams({ "f.req": fReq, at }).toString();
          const r = await fetch("/_/BardChatUi/data/batchexecute?" + qs.toString(), {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
            body,
            credentials: "include",
          });
          if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
          const raw = await r.text();
          for (const ln of raw.split(/\\r?\\n/)) {
            if (!ln.includes("XqA3Ic")) continue;
            try {
              const arr = JSON.parse(ln);
              const payloadStr = arr?.[0]?.[2];
              if (typeof payloadStr === "string") {
                const parsed = JSON.parse(payloadStr);
                if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].length > 100) {
                  return { ok: true, b64: parsed[0] };
                }
              }
            } catch {}
          }
          return { ok: false, error: 'No audio payload returned by XqA3Ic' };
        })()`,
        true
      );

      if (!res || !res.ok || !res.b64) {
        throw new Error(`Gemini direct TTS failed: ${res?.error || "unknown"}`);
      }

      const buf = Buffer.from(res.b64, "base64");
      const outDir = this.defaultOutDir || path.join(app.getPath("temp"), "ai-web-shell", "tts");
      const finalPath = output_path ? path.resolve(output_path) : path.join(outDir, `gemini_tts_${Date.now()}.${fmt}`);
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, buf);

      return {
        ok: true,
        provider: "gemini",
        rpc: "XqA3Ic",
        cost_usd: 0,
        lang: locale,
        format: fmt,
        file_path: finalPath,
        bytes: buf.length,
        elapsed_ms: Date.now() - t0,
      };
    });
  }

  _normalizeChatUrl(chatUrlOrId) {
    let target = String(chatUrlOrId || "").trim();
    if (!target) throw new Error("chat_url, tag, or conversation id is required");
    if (!/^https?:\/\//i.test(target)) {
      target = `https://gemini.google.com/app/${target.replace(/^\/+/, "")}`;
    }
    return target;
  }

  async _loadAndHydrateThread(chatUrlOrId, { scrollAll = true } = {}) {
    const target = this._normalizeChatUrl(chatUrlOrId);
    const win = this.ensureMainWindow({ show: false });
    const wc = win.webContents;
    const cur = (wc.getURL() || "").replace(/\/$/, "");
    if (cur !== target.replace(/\/$/, "")) {
      await win.loadURL(target);
    }
    await this.waitForCondition(
      wc,
      `document.querySelectorAll(${USER_TURN_SEL_JSON} + ',' + ${MODEL_TURN_SEL_JSON} + ', div.conversation-container').length > 0`,
      20000,
      250,
      "gemini:thread:mount"
    ).catch(() => false);
    await delay(scrollAll ? 1000 : 600);

    if (scrollAll) {
      await wc
        .executeJavaScript(
          `(async () => {
            const scroller = document.querySelector('infinite-scroller, .chat-history, main [class*="scroll"]') || document.scrollingElement || document.documentElement;
            if (!scroller) return;
            for (let i = 0; i < 10; i++) {
              const prev = scroller.scrollTop;
              scroller.scrollTop = 0;
              await new Promise(r => setTimeout(r, 250));
              if (scroller.scrollTop === prev && i >= 2) break;
            }
            // Dynamically step all the way to the true bottom even as lazy turns expand scrollHeight
            for (let step = 0; step < 60; step++) {
              const maxScroll = Math.max(0, (scroller.scrollHeight || 0) - (scroller.clientHeight || 0));
              if (scroller.scrollTop >= maxScroll - 10) break;
              scroller.scrollTop = Math.min(maxScroll, scroller.scrollTop + 700);
              await new Promise(r => setTimeout(r, 150));
            }
            scroller.scrollTop = scroller.scrollHeight || 0;
          })()`,
          true
        )
        .catch(() => {});
      await delay(1400);
    }
    return { win, wc, target };
  }

  async _extractThreadSnapshot(wc) {
    return wc.executeJavaScript(
      `(() => {
        const isVisible = (el) => {
          if (!el) return false;
          const s = window.getComputedStyle(el);
          if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        // [data-test-id="conversation-title"] only exists in the sidebar history list on the 2026 UI (first hit = newest chat,
        // not this one), so prefer the legacy header class and otherwise the page title, which carries the open chat's name.
        const pageTitle = (document.title || '').replace(/\\s*-\\s*Google Gemini$/i, '').trim();
        const title = ((document.querySelector('.conversation-title')?.innerText || '').trim() || (/^Google Gemini$/i.test(pageTitle) ? '' : pageTitle)).trim();
        const planPillEl = document.querySelector(${PLAN_PILL_SEL_JSON});
        const planPill = planPillEl ? (planPillEl.innerText || '').replace(/\\s+/g, ' ').trim() : null;
        const isComputerTask = Boolean(document.querySelector(${TASK_THREAD_SEL_JSON}));

        const stopBtn = Array.from(document.querySelectorAll('button')).find(b =>
          isVisible(b) && /ngừng tạo câu trả lời|ngừng trả lời|stop response|stop generating/i.test((b.getAttribute('aria-label') || b.innerText || '').trim())
        );
        const thinking = Array.from(document.querySelectorAll(${MODEL_BUSY_SEL_JSON} + ', model-response thinking-dots-animation, model-response .thinking-dots, mat-progress-bar')).find(isVisible);
        const planRunning = Boolean(planPill && /đang|running|in progress|working|thinking|executing|planning/i.test(planPill));
        const isGenerating = Boolean(stopBtn || thinking || planRunning);

        const headerChips = Array.from(document.querySelectorAll('header button, ' + ${TASK_THREAD_SEL_JSON}))
          .filter(isVisible)
          .map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim())
          .filter(t => t.length > 0 && t.length < 60);

        const extractNodeText = (root) => {
          if (!root) return '';
          const clone = root.cloneNode(true);
          for (const rem of clone.querySelectorAll('button, mat-icon, gem-icon, .thoughts-header, .response-footer, .actions-container, [aria-hidden="true"]')) {
            rem.remove();
          }
          // innerText on a detached node degrades to textContent and drops every line break, so render the
          // clone off-screen (kept at the original width) before reading it.
          clone.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none;width:' + Math.max(Math.round(root.getBoundingClientRect().width), 600) + 'px;';
          document.body.appendChild(clone);
          const text = clone.innerText || '';
          clone.remove();
          return text.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
        };

        const isRealGeneratedImage = (img) => {
          if (!img) return false;
          // The 2026 UI puts an "avatar" class on <body>, so ignore page-level ancestors when testing for icon/avatar wrappers
          const iconWrap = img.closest('gem-icon, mat-icon, .step-icon, .avatar, [class*="avatar"]');
          if (iconWrap && iconWrap !== document.body && iconWrap !== document.documentElement) return false;
          const src = img.src || '';
          if (!src || /gstatic\\.com\\/images\\/branding|productlogos|lh3\\.googleusercontent\\.com\\/a\\//i.test(src)) return false;
          return (img.naturalWidth >= 180 && img.naturalHeight >= 120) || (img.width >= 180 && img.height >= 120);
        };

        const collectMedia = (root) => {
          if (!root) return { videos: [], image_urls: [], attachments: [], image_download_buttons: 0, video_download_buttons: 0, images: 0, videos_count: 0, files_count: 0 };
          const videos = Array.from(root.querySelectorAll('video'))
            .map((v, vi) => {
              const src = v.src || v.currentSrc || v.querySelector('source')?.src || '';
              return { index: vi, src, width: v.videoWidth || 0, height: v.videoHeight || 0 };
            })
            .filter(v => Boolean(v.src));
          const imageUrls = Array.from(root.querySelectorAll('img'))
            .filter(isRealGeneratedImage)
            .map(i => ({ src: i.src, alt: (i.alt || '').trim().slice(0, 80), width: i.naturalWidth || i.width || 0, height: i.naturalHeight || i.height || 0 }));
          const imgDlBtns = Array.from(root.querySelectorAll('button[data-test-id="download-button"], button[aria-label*="Tải hình ảnh" i], button[aria-label*="Download image" i], button[aria-label*="Download full size" i]')).length;
          const vidDlBtns = Array.from(root.querySelectorAll('button[aria-label*="Tải video" i], button[aria-label*="Download video" i]')).length;

          // Capture general downloadable file attachments (.zip, .mp4, .pdf, .wav, .json, etc. inside .attachment-container or "Tải <name> xuống" / "Download <name>")
          const isAttachmentDownloadBtn = (btn) => {
            const aria = (btn.getAttribute('aria-label') || '').trim();
            if (!aria) return false;
            if (/tải mã xuống|download code|tải hình ảnh|download image|download full size|tải video|download video/i.test(aria)) return false;
            return /^tải\\s+.+\\s+xuống$/i.test(aria) || /^download\\s+.+$/i.test(aria);
          };
          const attachments = Array.from(root.querySelectorAll('button'))
            .filter(isAttachmentDownloadBtn)
            .map((btn, idx) => {
              const aria = (btn.getAttribute('aria-label') || '').trim();
              const container = btn.closest('.attachment-container, [class*="attachment"], [class*="file"]') || btn.parentElement;
              const nameEl = container?.querySelector('.file-name-lr, [class*="file-name"]');
              const typeEl = container?.querySelector('.file-type-lr, [class*="file-type"]');
              const fallbackName = aria.replace(/^tải\\s+/i, '').replace(/\\s+xuống$/i, '').replace(/^download\\s+/i, '').trim();
              return {
                index: idx,
                aria,
                name: (nameEl?.innerText || fallbackName || ('attachment_' + (idx + 1))).trim(),
                file_type: (typeEl?.innerText || '').trim().toUpperCase() || null,
              };
            });

          return {
            videos,
            image_urls: imageUrls,
            attachments,
            image_download_buttons: imgDlBtns,
            video_download_buttons: vidDlBtns,
            images: Math.max(imageUrls.length, imgDlBtns),
            videos_count: Math.max(videos.length, vidDlBtns),
            files_count: attachments.length,
          };
        };

        const containers = Array.from(document.querySelectorAll('div.conversation-container'));
        const turns = [];
        if (containers.length > 0) {
          containers.forEach((c, idx) => {
            const turnNum = idx + 1;
            const uq = c.querySelector('user-query');
            const mr = c.querySelector('model-response');
            if (uq) {
              const uText = (uq.querySelector('.query-text, .query-text-line')?.innerText || extractNodeText(uq) || '').trim();
              if (uText) turns.push({ turn: turnNum, role: 'user', text: uText, images: 0, videos_count: 0, files_count: 0, videos: [], image_urls: [], attachments: [], image_download_buttons: 0, video_download_buttons: 0 });
            }
            if (mr) {
              const body = mr.querySelector('message-content .markdown, .markdown, message-content') || mr;
              const aText = extractNodeText(body);
              const media = collectMedia(mr);
              if (aText || media.images > 0 || media.videos_count > 0 || media.files_count > 0) {
                turns.push({ turn: turnNum, role: 'assistant', text: aText, ...media });
              }
            }
          });
        } else {
          // Flat layout: a user turn shares its number with the first model turn that answers it
          // (matches the Nth model response used by pull/read), extra model turns get the next numbers.
          const nodes = Array.from(document.querySelectorAll(${USER_TURN_SEL_JSON} + ',' + ${MODEL_TURN_SEL_JSON}));
          let modelCount = 0;
          nodes.forEach((n) => {
            const role = n.matches(${USER_TURN_SEL_JSON}) ? 'user' : 'assistant';
            if (role === 'assistant') modelCount++;
            const turnNum = role === 'assistant' ? modelCount : modelCount + 1;
            const body = role === 'assistant'
              ? (n.querySelector('[data-model-response-turn-id], message-content .markdown, .markdown, message-content') || n)
              : (n.querySelector('[data-testid="user-prompt-content"], .query-text') || n);
            const media = role === 'assistant' ? collectMedia(n) : { images: 0, videos_count: 0, files_count: 0, videos: [], image_urls: [], attachments: [], image_download_buttons: 0, video_download_buttons: 0 };
            turns.push({ turn: turnNum, role, text: extractNodeText(body), ...media });
          });
        }

        return {
          title,
          url: location.href,
          is_computer_task: isComputerTask,
          plan_pill: planPill,
          is_generating: isGenerating,
          is_complete: !isGenerating,
          header_chips: [...new Set(headerChips)],
          container_count: containers.length,
          turn_count: turns.length,
          turns,
        };
      })()`,
      true
    );
  }

  _buildThreadMarkdown(extracted) {
    const mdParts = [
      `# ${extracted.title || "Gemini Conversation"}\n`,
      `- URL: ${extracted.url}`,
      `- Mode: ${extracted.is_computer_task ? "Nhiệm vụ (Computer Task)" : "Chat"}`,
      ...(extracted.plan_pill ? [`- Task Status: ${extracted.plan_pill}`] : []),
      `- Turns: ${extracted.container_count || extracted.turn_count}`,
      `- Complete: ${extracted.is_complete}\n`,
    ];
    for (const t of extracted.turns || []) {
      const who = t.role === "user" ? "User" : "Gemini";
      const meta = [];
      if (t.videos_count) meta.push(`videos:${t.videos_count}`);
      if (t.images) meta.push(`images:${t.images}`);
      mdParts.push(`## Turn ${t.turn} — ${who}${meta.length ? ` (${meta.join("; ")})` : ""}\n\n${t.text || "(no text)"}\n`);
    }
    return mdParts.join("\n");
  }

  readConversation(chatUrlOrId, { tag = "" } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const { wc } = await this._loadAndHydrateThread(chatUrlOrId, { scrollAll: true });
      const extracted = await this._extractThreadSnapshot(wc);
      const pendingApproval = await this._detectAndClickApproval(wc, { click: false });
      const fullMarkdown = this._buildThreadMarkdown(extracted);
      const lastAssistant = [...(extracted.turns || [])].reverse().find((t) => t.role === "assistant")?.text || "";

      const status = extracted.is_generating ? "running" : pendingApproval ? "waiting_approval" : "completed";
      const cleanTag = String(tag || "").trim();
      upsertSession({
        provider: "gemini",
        mode: extracted.is_computer_task ? "task" : "chat",
        tag: cleanTag || undefined,
        chat_url: extracted.url,
        title: extracted.title || undefined,
        status,
      });

      return {
        ok: true,
        provider: "gemini",
        elapsed_ms: Date.now() - t0,
        title: extracted.title,
        chat_url: extracted.url,
        conversation_id: extractConversationId(extracted.url),
        tag: cleanTag || null,
        is_computer_task: extracted.is_computer_task,
        plan_pill: extracted.plan_pill,
        status,
        is_complete: status === "completed",
        pending_approval: pendingApproval ? { allow_label: pendingApproval.allow_label, deny_label: pendingApproval.deny_label, prompt: pendingApproval.prompt } : null,
        header_chips: extracted.header_chips,
        turn_count: extracted.container_count || extracted.turn_count,
        full_markdown: fullMarkdown,
        text: fullMarkdown,
        last_assistant_text: lastAssistant,
        turns: extracted.turns,
      };
    });
  }

  checkTask(chatUrlOrId, { tag = "", auto_approve = false } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const { wc } = await this._loadAndHydrateThread(chatUrlOrId, { scrollAll: true });

      const autoApproved = [];
      if (auto_approve) {
        for (let i = 0; i < 3; i++) {
          const res = await this._detectAndClickApproval(wc, { click: true });
          if (!res) break;
          autoApproved.push({ allow_label: res.allow_label, deny_label: res.deny_label, prompt: res.prompt });
          await delay(800);
        }
      }

      const extracted = await this._extractThreadSnapshot(wc);
      const pendingApproval = await this._detectAndClickApproval(wc, { click: false });
      const assistantTurns = (extracted.turns || []).filter((t) => t.role === "assistant");
      const lastAsst = assistantTurns[assistantTurns.length - 1] || null;
      const turnsWithMedia = assistantTurns
        .filter((t) => t.videos_count > 0 || t.images > 0 || t.files_count > 0)
        .map((t) => ({
          turn: t.turn,
          videos: t.videos_count,
          images: t.images,
          files: t.files_count || 0,
          video_names: (t.videos || []).map((v) => {
            try {
              return new URL(v.src).searchParams.get("filename") || "video.mp4";
            } catch {
              return "video.mp4";
            }
          }),
          file_names: (t.attachments || []).map((a) => (a.file_type ? `${a.name} (${a.file_type})` : a.name)),
        }));

      const cleanTag = String(tag || "").trim();
      const status = extracted.is_generating ? "running" : pendingApproval ? "waiting_approval" : "completed";
      upsertSession({
        provider: "gemini",
        mode: extracted.is_computer_task ? "task" : "chat",
        tag: cleanTag || undefined,
        chat_url: extracted.url,
        title: extracted.title || undefined,
        status,
      });

      return {
        ok: true,
        provider: "gemini",
        status,
        is_computer_task: extracted.is_computer_task,
        plan_pill: extracted.plan_pill,
        is_generating: extracted.is_generating,
        pending_approval: pendingApproval ? { allow_label: pendingApproval.allow_label, deny_label: pendingApproval.deny_label, prompt: pendingApproval.prompt } : null,
        ...(autoApproved.length > 0 ? { auto_approved: autoApproved, approved_count: autoApproved.length } : {}),
        title: extracted.title,
        chat_url: extracted.url,
        conversation_id: extractConversationId(extracted.url),
        tag: cleanTag || null,
        turn_count: extracted.container_count || assistantTurns.length,
        last_turn: lastAsst
          ? {
              turn: lastAsst.turn,
              chars: (lastAsst.text || "").length,
              videos: lastAsst.videos_count,
              images: lastAsst.images,
              files: lastAsst.files_count || 0,
              file_names: (lastAsst.attachments || []).map((a) => (a.file_type ? `${a.name} (${a.file_type})` : a.name)),
              preview: (lastAsst.text || "").slice(0, 400),
            }
          : null,
        turns_with_media: turnsWithMedia,
        elapsed_ms: Date.now() - t0,
      };
    });
  }

  approveTask(chatUrlOrId, { tag = "", max_clicks = 3 } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const { wc } = await this._loadAndHydrateThread(chatUrlOrId, { scrollAll: false });
      await wc
        .executeJavaScript(
          `(() => {
            const scroller = document.querySelector('infinite-scroller, .chat-history, main [class*="scroll"]') || document.scrollingElement || document.documentElement;
            if (scroller) scroller.scrollTop = scroller.scrollHeight || 0;
          })()`,
          true
        )
        .catch(() => {});
      await delay(500);

      const approvals = [];
      const cap = Math.max(1, Math.min(10, Number(max_clicks) || 3));
      for (let i = 0; i < cap; i++) {
        const res = await this._detectAndClickApproval(wc, { click: true });
        if (!res) break;
        approvals.push({ allow_label: res.allow_label, deny_label: res.deny_label, prompt: res.prompt });
        await delay(1000);
      }

      const extracted = await this._extractThreadSnapshot(wc);
      const pendingApproval = await this._detectAndClickApproval(wc, { click: false });
      const status = extracted.is_generating ? "running" : pendingApproval ? "waiting_approval" : "completed";
      const cleanTag = String(tag || "").trim();
      upsertSession({
        provider: "gemini",
        mode: extracted.is_computer_task ? "task" : "chat",
        tag: cleanTag || undefined,
        chat_url: extracted.url,
        title: extracted.title || undefined,
        status,
      });

      return {
        ok: true,
        provider: "gemini",
        approved_count: approvals.length,
        approvals,
        status,
        is_generating: extracted.is_generating,
        is_computer_task: extracted.is_computer_task,
        plan_pill: extracted.plan_pill,
        pending_approval: pendingApproval ? { allow_label: pendingApproval.allow_label, deny_label: pendingApproval.deny_label, prompt: pendingApproval.prompt } : null,
        title: extracted.title,
        chat_url: extracted.url,
        conversation_id: extractConversationId(extracted.url),
        tag: cleanTag || null,
        elapsed_ms: Date.now() - t0,
      };
    });
  }

  pullTask(chatUrlOrId, { turn = "auto", output_dir = "", out_md = "", download_media = true, tag = "" } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const { wc } = await this._loadAndHydrateThread(chatUrlOrId, { scrollAll: true });
      const extracted = await this._extractThreadSnapshot(wc);
      const convId = extractConversationId(extracted.url) || `task_${Date.now()}`;
      const outDir = output_dir
        ? path.resolve(output_dir)
        : path.join(this.defaultOutDir || path.join(app.getPath("temp"), "ai-web-shell", "gemini"), `pull_${convId}`);
      fs.mkdirSync(outDir, { recursive: true });

      const assistantTurns = (extracted.turns || []).filter((t) => t.role === "assistant");
      const lastAsst = assistantTurns[assistantTurns.length - 1] || null;
      const fullMarkdown = this._buildThreadMarkdown(extracted);

      // Save full thread & last response markdown cleanly
      const fullMdPath = path.join(outDir, "full_thread.md");
      fs.writeFileSync(fullMdPath, fullMarkdown, "utf-8");

      const turnSpec = String(turn || "auto").trim().toLowerCase();
      let selectedMdTurn = lastAsst;
      if (/^\d+$/.test(turnSpec)) {
        const n = Number(turnSpec);
        selectedMdTurn = assistantTurns.find((t) => t.turn === n) || lastAsst;
      }

      const lastMdPath = path.join(outDir, "last_response.md");
      const primaryText = selectedMdTurn ? selectedMdTurn.text || "" : "";
      if (primaryText) fs.writeFileSync(lastMdPath, primaryText, "utf-8");

      let extraOutMd = null;
      if (out_md) {
        extraOutMd = path.resolve(out_md);
        fs.mkdirSync(path.dirname(extraOutMd), { recursive: true });
        fs.writeFileSync(extraOutMd, turnSpec === "all" ? fullMarkdown : primaryText || fullMarkdown, "utf-8");
      }

      // Resolve which turn(s) to pull media/files from
      const hasPullableArtifacts = (t) => t.videos_count > 0 || t.images > 0 || (t.files_count || 0) > 0;
      let mediaTurnNums = [];
      if (download_media) {
        if (turnSpec === "all") {
          mediaTurnNums = assistantTurns.filter(hasPullableArtifacts).map((t) => t.turn);
        } else if (/^\d+$/.test(turnSpec)) {
          mediaTurnNums = [Number(turnSpec)];
        } else if (turnSpec === "last") {
          if (lastAsst) mediaTurnNums = [lastAsst.turn];
        } else {
          // "auto": prefer last turn if it has media/files, otherwise latest turn containing media/files!
          const latestMediaTurn = [...assistantTurns].reverse().find(hasPullableArtifacts);
          if (latestMediaTurn) mediaTurnNums = [latestMediaTurn.turn];
        }
      }

      const downloadedFiles = [];
      const seenNames = new Set();
      const uniquePath = (baseName) => {
        const safe = String(baseName || "artifact.bin").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "artifact.bin";
        const ext = path.extname(safe);
        const stem = ext ? safe.slice(0, -ext.length) : safe;
        let candidate = safe;
        let k = 2;
        while (seenNames.has(candidate.toLowerCase())) {
          candidate = `${stem}_${k++}${ext}`;
        }
        seenNames.add(candidate.toLowerCase());
        return path.join(outDir, candidate);
      };

      for (const turnNum of mediaTurnNums) {
        let tObj = assistantTurns.find((t) => t.turn === turnNum);
        if (!tObj) continue;

        // Scroll through top, middle & bottom of this exact turn so lazy <video> players & attachment cards mount cleanly
        await wc
          .executeJavaScript(
            `(async () => {
              ${PAGE_TURN_HELPERS}
              const c = getTurn(${turnNum - 1});
              if (!c) return;
              c.scrollIntoView({ block: 'start' });
              await new Promise(r => setTimeout(r, 600));
              const mr = modelOf(c);
              const children = Array.from(mr.querySelectorAll('video, .attachment-container, button[data-test-id="download-button"], button[aria-label*="Tải" i], button[aria-label*="Download" i]'));
              for (const el of children.slice(0, 6)) {
                el.scrollIntoView({ block: 'center' });
                await new Promise(r => setTimeout(r, 250));
              }
              mr.scrollIntoView({ block: 'center' });
              await new Promise(r => setTimeout(r, 600));
              mr.scrollIntoView({ block: 'end' });
              // Wait up to 2.5s if a <video> element exists without src yet
              const deadline = Date.now() + 2500;
              while (Date.now() < deadline) {
                const vids = Array.from(mr.querySelectorAll('video'));
                if (vids.length > 0 && vids.every(v => Boolean(v.src || v.currentSrc || v.querySelector('source')?.src))) break;
                await new Promise(r => setTimeout(r, 250));
              }
            })()`,
            true
          )
          .catch(() => {});

        // Refresh this turn's live media/attachment list right after scrolling it into view
        const refreshedSnap = await this._extractThreadSnapshot(wc).catch(() => null);
        if (refreshedSnap && Array.isArray(refreshedSnap.turns)) {
          const fresh = refreshedSnap.turns.find((t) => t.role === "assistant" && t.turn === turnNum);
          if (fresh) tObj = fresh;
        }

        // 1) Download videos (direct authenticated session.fetch preserving original filename, plus fallback button click!)
        const videos = tObj.videos || [];
        let downloadedVidCount = 0;
        for (let vi = 0; vi < videos.length; vi++) {
          const v = videos[vi];
          let fname = `turn${turnNum}_video_${vi + 1}.mp4`;
          try {
            const u = new URL(v.src);
            const qName = u.searchParams.get("filename");
            if (qName) fname = qName;
          } catch {}
          const dest = uniquePath(fname);
          try {
            const saved = await this.saveMediaUrl(wc, v.src, dest);
            downloadedVidCount++;
            downloadedFiles.push({ turn: turnNum, kind: "video", ...saved });
          } catch (err) {
            const dl = await this.triggerDownload(
              wc,
              outDir,
              `(() => {
                ${PAGE_TURN_HELPERS}
                const c = getTurn(${turnNum - 1});
                const btns = c ? Array.from(modelOf(c).querySelectorAll('button[aria-label*="Tải video" i], button[aria-label*="Download video" i]')) : [];
                const b = btns[${vi}];
                if (!b) return false;
                b.scrollIntoView({ block: 'center' });
                b.click();
                return true;
              })()`,
              90000
            ).catch(() => null);
            if (dl && dl.file_path) {
              downloadedVidCount++;
              downloadedFiles.push({ turn: turnNum, kind: "video", ...dl });
            } else {
              downloadedFiles.push({ turn: turnNum, kind: "video", error: err instanceof Error ? err.message : String(err) });
            }
          }
        }

        // If <video src> wasn't exposed directly but "Tải video xuống" button(s) exist, click them directly!
        const vidBtnCount = Number(tObj.video_download_buttons || 0);
        if (downloadedVidCount === 0 && vidBtnCount > 0) {
          for (let vi = 0; vi < vidBtnCount; vi++) {
            const dl = await this.triggerDownload(
              wc,
              outDir,
              `(() => {
                ${PAGE_TURN_HELPERS}
                const c = getTurn(${turnNum - 1});
                const btns = c ? Array.from(modelOf(c).querySelectorAll('button[aria-label*="Tải video" i], button[aria-label*="Download video" i]')) : [];
                const b = btns[${vi}];
                if (!b) return false;
                b.scrollIntoView({ block: 'center' });
                b.click();
                return true;
              })()`,
              90000
            ).catch(() => null);
            if (dl && dl.file_path) {
              downloadedFiles.push({ turn: turnNum, kind: "video", ...dl });
              await delay(300);
            }
          }
        }

        // 2) Download generated images via official download buttons (full resolution + real filename!)
        const imgBtnCount = Number(tObj.image_download_buttons || 0);
        let downloadedImgCount = 0;
        for (let bi = 0; bi < imgBtnCount; bi++) {
          const dl = await this.triggerDownload(
            wc,
            outDir,
            `(() => {
              ${PAGE_TURN_HELPERS}
              const c = getTurn(${turnNum - 1});
              const btns = c ? Array.from(modelOf(c).querySelectorAll('button[data-test-id="download-button"], button[aria-label*="Tải hình ảnh" i], button[aria-label*="Download image" i], button[aria-label*="Download full size" i]')) : [];
              const b = btns[${bi}];
              if (!b) return false;
              b.scrollIntoView({ block: 'center' });
              b.click();
              return true;
            })()`,
            30000
          ).catch(() => null);
          if (dl && dl.file_path) {
            downloadedImgCount++;
            downloadedFiles.push({ turn: turnNum, kind: "image", ...dl });
            await delay(300);
          }
        }

        // Fallback if no download buttons worked: save real non-icon <img> URLs directly
        if (downloadedImgCount === 0 && Array.isArray(tObj.image_urls) && tObj.image_urls.length > 0) {
          for (let ii = 0; ii < tObj.image_urls.length; ii++) {
            const img = tObj.image_urls[ii];
            // The 2026 UI exposes the real file name (e.g. ep23_thumb.jpg) as the <img> alt text
            const altName = /^[^\\/:*?"<>|]+\.(png|jpe?g|webp|gif)$/i.test(img.alt || "") ? img.alt : "";
            const dest = uniquePath(altName || `turn${turnNum}_image_${ii + 1}.png`);
            try {
              const saved = await this.saveMediaUrl(wc, img.src, dest);
              downloadedFiles.push({ turn: turnNum, kind: "image", ...saved });
            } catch {}
          }
        }

        // 3) Download attached files (.zip, .mp4, .pdf, .wav, .json, etc. inside .attachment-container / "Tải <name> xuống")
        const attachments = Array.isArray(tObj.attachments) ? tObj.attachments : [];
        for (let ai = 0; ai < attachments.length; ai++) {
          const att = attachments[ai];
          const dl = await this.triggerDownload(
            wc,
            outDir,
            `(() => {
              ${PAGE_TURN_HELPERS}
              const c = getTurn(${turnNum - 1});
              if (!c) return false;
              const isAttBtn = (btn) => {
                const aria = (btn.getAttribute('aria-label') || '').trim();
                if (!aria) return false;
                if (/tải mã xuống|download code|tải hình ảnh|download image|download full size|tải video|download video/i.test(aria)) return false;
                return /^tải\\s+.+\\s+xuống$/i.test(aria) || /^download\\s+.+$/i.test(aria);
              };
              const btns = Array.from(modelOf(c).querySelectorAll('button')).filter(isAttBtn);
              const b = btns[${ai}];
              if (!b) return false;
              b.scrollIntoView({ block: 'center' });
              b.click();
              return true;
            })()`,
            120000
          ).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
          if (dl && dl.file_path) {
            downloadedFiles.push({ turn: turnNum, kind: (att.file_type || "file").toLowerCase(), attachment_name: att.name, ...dl });
            await delay(400);
          } else if (dl && dl.error) {
            downloadedFiles.push({ turn: turnNum, kind: (att.file_type || "file").toLowerCase(), attachment_name: att.name, error: dl.error });
          }
        }
      }

      const cleanTag = String(tag || "").trim();
      const status = extracted.is_generating ? "running" : "completed";
      upsertSession({
        provider: "gemini",
        mode: extracted.is_computer_task ? "task" : "chat",
        tag: cleanTag || undefined,
        chat_url: extracted.url,
        title: extracted.title || undefined,
        status,
        file_path: downloadedFiles.find((f) => f.file_path)?.file_path || lastMdPath,
      });

      const manifest = {
        ok: true,
        provider: "gemini",
        status,
        is_computer_task: extracted.is_computer_task,
        plan_pill: extracted.plan_pill,
        title: extracted.title,
        chat_url: extracted.url,
        conversation_id: convId,
        tag: cleanTag || null,
        turn_count: extracted.container_count || assistantTurns.length,
        pulled_media_turns: mediaTurnNums,
        out_dir: outDir,
        last_response_md: primaryText ? lastMdPath : null,
        full_thread_md: fullMdPath,
        saved_md_path: extraOutMd || (primaryText ? lastMdPath : fullMdPath),
        downloaded_files: downloadedFiles,
        elapsed_ms: Date.now() - t0,
      };
      const manifestPath = path.join(outDir, "pull_manifest.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
      return { ...manifest, manifest_path: manifestPath };
    });
  }

  listChats({ limit = 15 } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      await win.loadURL("https://gemini.google.com/search");
      await this.waitForCondition(wc, `document.querySelectorAll('a[href*="/app/"]').length > 0`, 12000, 250, "gemini:listChats").catch(() => false);
      const lim = Math.min(50, Math.max(1, Number(limit) || 15));
      const chats = await wc.executeJavaScript(
        `(() => {
          const seen = new Set();
          const out = [];
          for (const a of document.querySelectorAll('a[href*="/app/"]')) {
            const href = a.getAttribute('href') || '';
            const m = href.match(/\\/app\\/([a-zA-Z0-9_-]{8,})/);
            if (!m || seen.has(m[1])) continue;
            seen.add(m[1]);
            const title = (a.innerText || '').replace(/^chat_bubble\\s*/i, '').replace(/\\s+/g, ' ').trim();
            out.push({ id: m[1], title: title || m[1], chat_url: 'https://gemini.google.com/app/' + m[1] });
          }
          return out.slice(0, ${lim});
        })()`,
        true
      );
      return { ok: true, provider: "gemini", elapsed_ms: Date.now() - t0, count: chats.length, chats };
    });
  }

  listJobs() {
    this._pruneJobs();
    return Array.from(this.jobs.values()).map((j) => ({
      job_id: j.id,
      mode: j.mode,
      chat_url: j.chatUrl,
      created_at: j.createdAt,
    }));
  }

  closeJob(jobId) {
    const deleted = this.jobs.delete(jobId);
    return { closed: deleted, job_id: jobId };
  }

  async disposeAll() {
    this.quitting = true;
    this._stopMaintenanceLoop();
    this._rejectAllDownloadWaiters("Application shutting down");
    await this.flushSession();
    this.jobs.clear();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.destroy();
      } catch {}
      this.mainWindow = null;
    }
  }
}

module.exports = { WorkerManager };

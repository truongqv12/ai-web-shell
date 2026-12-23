const { app, BrowserWindow, session, shell } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  CHATGPT_HOME_URL,
  MODEL_ALIASES,
  MODEL_DISPLAY_NAMES,
  EFFORT_SLIDER_VALUES,
  EFFORT_DISPLAY_NAMES,
  TOOL_SPECS,
} = require("./chatgpt_selectors");
const { upsertSession, extractConversationId } = require("../session_store");

const TRUSTED_AUTH_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "auth.openai.com",
  "auth0.openai.com",
  "login.openai.com",
  "accounts.google.com",
  "appleid.apple.com",
  "login.microsoftonline.com",
]);

// Locale-agnostic (EN + VI + structural) in-page DOM finders for ChatGPT Web 2026
const FIND_MODEL_BUTTON_EXPR = `(() => {
  const isVis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const direct = [
    document.querySelector('button[data-testid="model-switcher-dropdown-button"]'),
    document.querySelector('button[aria-label="Select ChatGPT model"]'),
    ...Array.from(document.querySelectorAll('button[aria-label*="ChatGPT" i][aria-haspopup], button[aria-label*="model" i][aria-haspopup], button[aria-label*="mô hình" i][aria-haspopup]')),
    ...Array.from(document.querySelectorAll('button[aria-label*="mô hình" i], button[aria-label*="Select ChatGPT" i]')),
  ].find(isVis);
  if (direct) return direct;
  const scopeBtns = Array.from(document.querySelectorAll('form button, main button, header button'));
  const modelTextRx = /^(?:instant|medium|high|thinking|extended|tức thì|nhanh|trung bình|cao|suy luận|tối đa)$|(?:\\bgpt\\b|\\b6\\.2\\b|\\b5\\.6\\b|\\bsol\\b|\\bchatgpt\\b)/i;
  return scopeBtns.find((b) => {
    if (!isVis(b)) return false;
    if (b.closest('[role="menu"], [role="dialog"]')) return false;
    const hasPopup = b.hasAttribute('aria-haspopup') || b.hasAttribute('aria-expanded');
    const txt = (b.innerText || '').replace(/\\s+/g, ' ').trim();
    return hasPopup && txt.length > 0 && txt.length <= 48 && modelTextRx.test(txt);
  }) || null;
})()`;

const FIND_PLUS_BUTTON_EXPR = `(() => {
  const isVis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const direct = [
    document.querySelector('button[data-testid="composer-plus-btn"]'),
    document.querySelector('button#composer-plus-btn'),
    document.querySelector('button[aria-label="Add files and more"]'),
    document.querySelector('button[aria-label*="Add files" i]'),
    document.querySelector('button[aria-label*="Thêm tệp" i]'),
    document.querySelector('button[aria-label*="Đính kèm" i]'),
    document.querySelector('button[aria-label*="Attach" i]'),
  ].find(isVis);
  if (direct) return direct;
  const form = document.querySelector('form');
  if (!form) return null;
  const candidates = Array.from(form.querySelectorAll('button')).filter((b) => {
    if (!isVis(b)) return false;
    if (b.type === 'submit') return false;
    const txt = (b.innerText || '').trim();
    if (txt.length > 0) return false;
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    if (/voice|dictat|mic|giọng nói|đọc chính tả|send|gửi|stop|dừng|model|mô hình/.test(aria)) return false;
    return b.hasAttribute('aria-haspopup') || b.hasAttribute('aria-expanded') || Boolean(b.querySelector('svg'));
  });
  candidates.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  return candidates[0] || null;
})()`;

const CHECK_AUTH_DOM_EXPR = `(() => {
  const title = (document.title || '').toLowerCase();
  const hasCf = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-stage, .cf-turnstile')) || title.includes('just a moment');
  const hasProfile = Boolean(
    document.querySelector(
      'button[data-testid="profile-button"], button[aria-label="Open profile menu"], button[aria-label*="profile" i], button[aria-label*="hồ sơ" i], button[aria-label*="tài khoản" i]'
    )
  );
  const hasSidebarSections = document.querySelectorAll('button[data-app-action-sidebar-section-toggle]').length > 0;
  const hasUserNavLinks = Boolean(document.querySelector('nav a[href*="/c/"], nav a[href*="/g/g-p-"], aside a[href*="/c/"], aside a[href*="/g/g-p-"]'));
  const hasLoginBtn = Boolean(
    document.querySelector('button[data-testid="login-button"], button[data-testid="welcome-login-button"]')
  ) || Array.from(document.querySelectorAll('header button, header a, main button, main a')).some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && /^(log in|sign in|đăng nhập)$/i.test((el.innerText || '').trim());
  });
  const hasComposer = Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"][role="textbox"], form div.ProseMirror[contenteditable="true"]'));
  const modelBtn = ${FIND_MODEL_BUTTON_EXPR};
  return {
    hasCf,
    hasProfile,
    hasSidebarSections,
    hasUserNavLinks,
    hasLoginBtn,
    hasComposer,
    domSignedIn: (hasProfile || hasSidebarSections || hasUserNavLinks) && !hasLoginBtn,
    activeModelLabel: modelBtn ? (modelBtn.innerText || '').replace(/\\s+/g, ' ').trim() : null,
  };
})()`;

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
      (TRUSTED_AUTH_HOSTS.has(parsed.hostname) ||
        parsed.hostname.endsWith(".openai.com") ||
        parsed.hostname.endsWith(".chatgpt.com"))
    );
  } catch {
    return false;
  }
}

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

class ChatGPTWorkerManager {
  constructor(partitionName = "persist:chatgpt", defaultOutDir = "", minIntervalMs = 3000, options = {}) {
    this.partitionName = partitionName;
    this.defaultOutDir = defaultOutDir;
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    const customUrl = typeof options.appUrl === "string" ? options.appUrl.trim() : "";
    this.appUrl = customUrl.startsWith("http://127.0.0.1:") ? customUrl.replace(/\/$/, "") : CHATGPT_HOME_URL;

    this.maxTrackedJobs = Math.max(10, Number(options.maxTrackedJobs ?? 100));
    this.jobTtlMs = Math.max(60_000, Number(options.jobTtlMs ?? 24 * 60 * 60 * 1000));
    this.maxTurnsBeforeRecycle = Math.max(0, Number(options.maxTurnsBeforeRecycle ?? 20));
    this.maxRendererMb = Math.max(0, Number(options.maxRendererMb ?? 650));
    this.idlePurgeMs = Math.max(0, Number(options.idlePurgeMs ?? 3 * 60 * 1000));
    this.idleEvictMs = Math.max(0, Number(options.idleEvictMs ?? 15 * 60 * 1000));
    this.maintenanceIntervalMs = Math.max(5_000, Number(options.maintenanceIntervalMs ?? 60 * 1000));

    this.mainWindow = null;
    this.jobs = new Map();
    this.projectUrlCache = new Map(); // normalized project name -> project URL
    this._accessTokenCache = { token: "", expiresAt: 0 };
    this.quitting = false;
    this.startedAt = Date.now();
    this.lastTaskFinishedAt = 0;
    this.lastActivityAt = Date.now();
    this.lastIdlePurgeAt = 0;
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;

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
    await this.flushSession();
    if (this._activeTasks > 0 || this._queuedCount > 0) return;

    this._pruneJobs();
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return;

    const now = Date.now();
    const idleMs = now - this.lastActivityAt;
    const isHidden = !win.isVisible();

    if (this.isUnresponsive && this.unresponsiveSince > 0 && now - this.unresponsiveSince > 30_000) {
      await this.recycleRenderer({ recreate: false, reason: "unresponsive_timeout" });
      return;
    }

    if (isHidden && this.idleEvictMs > 0 && idleMs >= this.idleEvictMs) {
      await this.recycleRenderer({ recreate: false, reason: "idle_evict" });
      this.idleEvictions++;
      return;
    }

    if (isHidden && this.idlePurgeMs > 0 && idleMs >= this.idlePurgeMs && now - this.lastIdlePurgeAt >= this.idlePurgeMs) {
      this.lastIdlePurgeAt = now;
      await this.purgeMemory({ clearHttpCache: true, evict: false });
    }
  }

  _pruneJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (now - job.createdAt > this.jobTtlMs) this.jobs.delete(id);
    }
    while (this.jobs.size > this.maxTrackedJobs) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey === undefined) break;
      this.jobs.delete(oldestKey);
    }
  }

  recordChildProcessGone(details) {
    if (details && details.reason !== "clean-exit") this.childProcessRestarts++;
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
      if (rendererPid && m.pid === rendererPid) mainRendererKb = wsKb;
      processes.push({ pid: m.pid, type, name: m.name || m.serviceName || undefined, working_set_mb: round1(wsKb / 1024) });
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
      width: 1240,
      height: 860,
      show,
      title: this.windowTitle || "ChatGPT Clean Shell",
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
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;
    this.turnsSinceRecycle = 0;

    try {
      const ses = wc.session;
      ses.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(permission === "clipboard-read" || permission === "clipboard-sanitized-write");
      });
      ses.setPermissionCheckHandler((_wc, permission) => {
        if (permission === "media" || permission === "geolocation" || permission === "notifications") return false;
        return true;
      });
    } catch {}

    wc.setWindowOpenHandler(({ url }) => {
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

    wc.on("render-process-gone", (_event, details) => {
      if (details?.reason !== "clean-exit") this.crashRecoveries++;
      this.isUnresponsive = false;
      this.unresponsiveSince = 0;
      if (this.mainWindow === win) this.mainWindow = null;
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

    win.on("close", (e) => {
      if (!this.quitting) {
        e.preventDefault();
        win.hide();
        if (!win.webContents.isLoadingMainFrame()) {
          this.purgeMemory({ clearHttpCache: false, evict: false }).catch(() => {});
        }
      }
    });

    win.on("closed", () => {
      if (this.mainWindow === win) this.mainWindow = null;
      this.isUnresponsive = false;
      this.unresponsiveSince = 0;
    });

    this.mainWindow = win;
    if (loadUrl) win.loadURL(loadUrl).catch(() => {});
    return win;
  }

  hideMainWindow() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isVisible()) this.mainWindow.hide();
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
      this.mainWindow = null;
      try {
        oldWin.destroy();
      } catch {}
    }
    try {
      await this.getSession().clearCache();
    } catch {}
    this.turnsSinceRecycle = 0;
    this.isUnresponsive = false;
    this.unresponsiveSince = 0;
    this.rendererRecycles++;
    this.lastRecycleReason = reason;
    if (recreate && !this.quitting) this.ensureMainWindow({ show: wasVisible });
    await delay(250);
    return { ok: true, recycled: hadWindow, recreated: Boolean(recreate && !this.quitting), reason, memory: this.getMemoryMetrics() };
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
      const isVisible = Boolean(this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible());
      await this.recycleRenderer({ recreate: isVisible, reason });
    }
  }

  async assertNotBlocked(webContents) {
    if (webContents.isDestroyed()) throw new Error("Main window was destroyed");
    const currentUrl = webContents.getURL() || "";
    if (currentUrl.includes("auth.openai.com") || currentUrl.includes("auth0.openai.com") || currentUrl.includes("login.openai.com")) {
      throw new Error("AUTH_REQUIRED: ChatGPT requires sign-in. Run 'ai-cli chatgpt show' to sign in directly or 'ai-cli chatgpt import-cookies <file>'.");
    }
    const blockCheck = await webContents
      .executeJavaScript(
        `(() => {
          const title = (document.title || '').toLowerCase();
          const hasCf = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-stage, .cf-turnstile'));
          if (hasCf || title.includes('just a moment') || title.includes('attention required')) {
            return 'CLOUDFLARE_REQUIRED';
          }
          return null;
        })()`,
        true
      )
      .catch(() => null);
    if (blockCheck === "CLOUDFLARE_REQUIRED") {
      throw new Error("CLOUDFLARE_REQUIRED: Cloudflare verification gate detected. Run 'ai-cli chatgpt show' and complete verification manually in the visible window.");
    }
  }

  async waitForCondition(webContents, jsExpr, timeoutMs = 20000, intervalMs = 200, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.assertNotBlocked(webContents);
      const val = await webContents.executeJavaScript(jsExpr, true);
      if (val) return val;
      await delay(intervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for [${label}]`);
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
        if (!c || typeof c.name !== "string" || typeof c.value !== "string" || typeof c.domain !== "string") continue;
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
          httpOnly: Boolean(c.httpOnly) || c.name.includes("session-token"),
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

      if (reloadMain) {
        const win = this.ensureMainWindow({ show: false });
        await win.loadURL(this.appUrl);
        await this.waitForCondition(
          win.webContents,
          `Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"], button[aria-label="Open profile menu"]'))`,
          20000,
          250,
          "importCookies:reload"
        ).catch(() => {});
      }

      const status = await this.getStatus();
      return {
        ok: true,
        imported,
        failed,
        signed_in: status.signed_in,
        has_session_token: status.has_session_token,
        blocked_reason: status.blocked_reason,
        active_model_label: status.active_model_label,
      };
    });
  }

  async getStatus() {
    const win = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
    let signedIn = false;
    let hasComposer = false;
    let activeModelLabel = null;
    let url = null;
    let blockedReason = null;

    const ses = this.getSession();
    const chatgptCookies = await ses.cookies.get({ domain: "chatgpt.com" }).catch(() => []);
    const hasSessionToken = chatgptCookies.some(
      (c) => c.name.includes("next-auth.session-token") || c.name.includes("authjs.session-token")
    );

    if (win) {
      url = win.webContents.getURL();
      if (url.includes("auth.openai.com") || url.includes("auth0.openai.com") || url.includes("login.openai.com")) {
        blockedReason = "AUTH_REQUIRED";
      }

      if (!win.webContents.isLoadingMainFrame() && !this.isUnresponsive) {
        const probe = await Promise.race([
          win.webContents.executeJavaScript(CHECK_AUTH_DOM_EXPR, true).catch(() => null),
          delay(1200).then(() => null),
        ]);
        if (probe) {
          if (probe.hasCf) blockedReason = "CLOUDFLARE_REQUIRED";
          hasComposer = probe.hasComposer;
          activeModelLabel = probe.activeModelLabel;
          if (probe.domSignedIn) {
            signedIn = true;
          } else if (probe.hasComposer && !probe.hasLoginBtn && hasSessionToken) {
            // Locale- and collapsed-sidebar-independent ground-truth check via /api/auth/session
            const tok = await Promise.race([
              this._getAccessToken(win.webContents).catch(() => ""),
              delay(1500).then(() => ""),
            ]);
            signedIn = Boolean(tok);
          }
        }
      }
    }

    const memory = this.getMemoryMetrics();

    // Without a live window nothing was probed, so the login state is unknown rather than false.
    // The cookie only proves a session was stored, not that the server still accepts it.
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
      session_cookies_present: hasSessionToken,
      has_composer: hasComposer,
      blocked_reason: blockedReason,
      active_model_label: activeModelLabel,
      chatgpt_cookie_count: chatgptCookies.length,
      has_session_token: hasSessionToken,
      cached_projects: this.projectUrlCache.size,
      tracked_jobs: this.jobs.size,
      queued_tasks: this._queuedCount,
      active_tasks: this._activeTasks,
      total_jobs_completed: this.totalJobsCompleted,
      turns_since_recycle: this.turnsSinceRecycle,
      renderer_recycles: this.rendererRecycles,
      idle_evictions: this.idleEvictions,
      crash_recoveries: this.crashRecoveries,
      child_process_restarts: this.childProcessRestarts,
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

  async warmUp() {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      let resetPath = "already_ready";
      if (!wc.getURL().startsWith("https://chatgpt.com/")) {
        await win.loadURL(this.appUrl);
        resetPath = "full_load";
      }
      await this._ensureSignedIn(win);
      await this.waitForCondition(wc, `Boolean(${FIND_MODEL_BUTTON_EXPR})`, 5000, 150, "warmUp:model_btn").catch(() => false);
      const after = await this.getStatus();
      return {
        ok: true,
        provider: "chatgpt",
        reset_path: resetPath,
        signed_in: after.signed_in,
        active_model_label: after.active_model_label,
        url: after.url,
        warm_elapsed_ms: Date.now() - t0,
        renderer_mb: after.renderer_mb,
      };
    });
  }

  async _ensureSignedIn(win) {
    const wc = win.webContents;
    await this.assertNotBlocked(wc);
    const state = await this.waitForCondition(
      wc,
      `(() => {
        const p = ${CHECK_AUTH_DOM_EXPR};
        if (p.hasLoginBtn) return 'AUTH_REQUIRED';
        if (p.domSignedIn && p.hasComposer) return 'SIGNED_IN';
        if (p.hasComposer) return 'CHECK_SESSION';
        return false;
      })()`,
      25000,
      250,
      "ensureSignedIn"
    ).catch(() => "TIMEOUT");

    if (state === "SIGNED_IN") return;

    if (state === "CHECK_SESSION") {
      // Ground-truth session verification (100% locale- and collapsed-sidebar-independent)
      const tok = await this._getAccessToken(wc).catch(() => "");
      if (tok) return;
      await delay(1200);
      const tok2 = await this._getAccessToken(wc, true).catch(() => "");
      if (tok2) return;
    }

    throw new Error("AUTH_REQUIRED: Not signed in to ChatGPT. Run 'ai-cli chatgpt show' to sign in directly or 'ai-cli chatgpt import-cookies <file>'.");
  }

  // ==================== HYBRID IN-BROWSER READ API (FAST, ZERO PAGE RELOAD) ====================

  async _ensureChatGPTOrigin(win) {
    const wc = win.webContents;
    if (!wc.getURL().startsWith("https://chatgpt.com/")) {
      await win.loadURL(this.appUrl);
      await this._ensureSignedIn(win);
    }
    return wc;
  }

  async _getAccessToken(wc, forceRefresh = false) {
    if (!forceRefresh && this._accessTokenCache.token && Date.now() < this._accessTokenCache.expiresAt) {
      return this._accessTokenCache.token;
    }
    const token = await wc
      .executeJavaScript(
        `(async () => {
          try {
            const r = await fetch('/api/auth/session', { credentials: 'include' });
            if (!r.ok) return '';
            const d = await r.json();
            return (d && d.accessToken) || '';
          } catch { return ''; }
        })()`,
        true
      )
      .catch(() => "");
    if (token) {
      this._accessTokenCache = { token, expiresAt: Date.now() + 10 * 60 * 1000 };
    }
    return token;
  }

  async _fetchApiJson(wc, apiPath) {
    const t0 = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this._getAccessToken(wc, attempt > 0);
      if (!token) return { ok: false, status: 401, error: "no_access_token", ms: Date.now() - t0 };
      const res = await wc
        .executeJavaScript(
          `(async () => {
            try {
              const r = await fetch(${JSON.stringify(apiPath)}, {
                headers: { Authorization: 'Bearer ' + ${JSON.stringify(token)} },
                credentials: 'include',
              });
              if (r.status === 401) return { ok: false, status: 401 };
              const text = await r.text();
              if (!r.ok) return { ok: false, status: r.status, error: text.slice(0, 300) };
              return { ok: true, status: r.status, data: JSON.parse(text) };
            } catch (e) {
              return { ok: false, status: 0, error: String(e) };
            }
          })()`,
          true
        )
        .catch((e) => ({ ok: false, status: 0, error: String(e) }));
      if (res.status === 401 && attempt === 0) continue;
      return { ...res, ms: Date.now() - t0 };
    }
    return { ok: false, status: 401, error: "auth_failed", ms: Date.now() - t0 };
  }

  async _fetchAllProjectsViaApi(wc) {
    const t0 = Date.now();
    const projects = [];
    const seen = new Set();
    let cursor = null;
    for (let page = 0; page < 12; page++) {
      const url = `/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0&owned_only=true${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
      }`;
      const res = await this._fetchApiJson(wc, url);
      if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
        if (page === 0) return null;
        break;
      }
      for (const it of res.data.items) {
        const g = (it && it.gizmo && it.gizmo.gizmo) || (it && it.gizmo) || null;
        if (!g || !g.id || seen.has(g.id)) continue;
        seen.add(g.id);
        const name = (g.display && g.display.name) || g.id;
        const projectUrl = `https://chatgpt.com/g/${g.id}/project`;
        this.projectUrlCache.set(name.toLowerCase(), projectUrl);
        projects.push({
          id: g.id,
          name,
          project_url: projectUrl,
          instructions_len: (g.instructions || "").length,
          num_interactions: g.num_interactions ?? null,
          last_interacted_at: g.last_interacted_at || null,
        });
      }
      cursor = res.data.cursor || null;
      if (!cursor) break;
    }
    return { ok: true, source: "hybrid_api", elapsed_ms: Date.now() - t0, count: projects.length, projects };
  }

  async _resolveProjectId(wc, projectRef) {
    const ref = String(projectRef || "").trim();
    if (!ref) throw new Error("Project name or URL is required");
    const direct = ref.match(/(g-p-[a-zA-Z0-9_-]+)/);
    if (direct) {
      return { id: direct[1], project_url: `https://chatgpt.com/g/${direct[1]}/project` };
    }
    const cached = this.projectUrlCache.get(ref.toLowerCase());
    if (cached) {
      const cm = cached.match(/(g-p-[a-zA-Z0-9_-]+)/);
      if (cm) return { id: cm[1], project_url: cached };
    }
    const apiList = await this._fetchAllProjectsViaApi(wc);
    if (apiList && apiList.projects.length > 0) {
      const low = ref.toLowerCase();
      let hit = apiList.projects.find((p) => p.name.toLowerCase() === low);
      if (!hit) hit = apiList.projects.find((p) => p.name.toLowerCase().includes(low));
      if (hit) return { id: hit.id, name: hit.name, project_url: hit.project_url };
    }
    return null;
  }

  _extractMarkdownFromConversationJson(data) {
    const mapping = (data && data.mapping) || {};
    const ordered = [];
    let curId = data && data.current_node;
    const guard = new Set();
    while (curId && mapping[curId] && !guard.has(curId)) {
      guard.add(curId);
      const node = mapping[curId];
      if (node.message) ordered.push(node.message);
      curId = node.parent;
    }
    ordered.reverse();

    const turns = [];
    for (const m of ordered) {
      const role = m.author && m.author.role;
      if (role !== "user" && role !== "assistant") continue;
      if (m.content && m.content.content_type !== "text" && m.content.content_type !== "multimodal_text") continue;
      const parts = Array.isArray(m.content && m.content.parts) ? m.content.parts : [];
      const text = parts
        .filter((p) => typeof p === "string")
        .join("\n")
        .trim();
      if (!text) continue;
      turns.push({
        id: m.id,
        role,
        status: m.status || null,
        end_turn: m.end_turn ?? null,
        model_slug: (m.metadata && (m.metadata.resolved_model_slug || m.metadata.model_slug)) || null,
        text,
      });
    }
    return turns;
  }

  _mergeLastTurnAssistant(turns, rawData = null) {
    if (!Array.isArray(turns) || turns.length === 0) {
      return { text: "", chunks: 0, is_complete: false };
    }
    let lastUserIdx = -1;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const asstChunks = turns.slice(lastUserIdx + 1).filter((t) => t.role === "assistant" && t.text);
    if (asstChunks.length === 0) {
      return { text: "", chunks: 0, is_complete: false };
    }
    const lastChunk = asstChunks[asstChunks.length - 1];
    let isComplete =
      (lastChunk.status === "finished_successfully" || lastChunk.status === "complete") &&
      lastChunk.end_turn !== false;

    // Guard against GPT-6.2 preamble ("Em sẽ đối chiếu...") finishing while thoughts/tool nodes are still streaming!
    if (isComplete && rawData && rawData.mapping) {
      const nodes = Object.values(rawData.mapping);
      const anyInProgress = nodes.some((n) => n && n.message && n.message.status === "in_progress");
      if (anyInProgress) isComplete = false;
      if (rawData.current_node && rawData.current_node !== lastChunk.id) {
        const curMsg = rawData.mapping[rawData.current_node]?.message;
        const curType = curMsg?.content?.content_type;
        if (curMsg && (curMsg.status === "in_progress" || curType === "thoughts" || curType === "code" || curMsg.author?.role === "tool")) {
          isComplete = false;
        }
      }
    }

    return {
      text: asstChunks.map((c) => c.text).join("\n\n"),
      chunks: asstChunks.length,
      is_complete: isComplete,
    };
  }

  // ==================== MODEL & THINKING EFFORT ====================

  _parseModelButtonLabel(label) {
    const clean = String(label || "").replace(/\s+/g, " ").trim();
    const low = clean.toLowerCase();
    let modelId = null;
    if (low.includes("6.2")) modelId = "6.2";
    else if (low.includes("5.6") || low.includes("sol")) modelId = "5.6";
    else if (/\b6\b/.test(low)) modelId = "6";
    const effortVal =
      /(?:^|[\s·•-])(instant|tức thì|nhanh)(?:$|[\s·•-])/i.test(low) ? 0
      : /(?:^|[\s·•-])(medium|trung bình)(?:$|[\s·•-])/i.test(low) ? 1
      : /(?:^|[\s·•-])(high|cao|tối đa|max)(?:$|[\s·•-])/i.test(low) ? 2
      : null;
    return { clean, modelId, effortVal };
  }

  async _readModelButtonLabel(webContents) {
    return webContents
      .executeJavaScript(`((${FIND_MODEL_BUTTON_EXPR})?.innerText || '').replace(/\\s+/g, ' ').trim()`, true)
      .catch(() => "");
  }

  async _openModelPickerPopover(webContents) {
    const rect = await webContents
      .executeJavaScript(
        `(() => {
          const btn = ${FIND_MODEL_BUTTON_EXPR};
          if (!btn) return null;
          btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
        true
      )
      .catch(() => null);
    if (!rect) return false;
    await webContents.focus();
    webContents.sendInputEvent({ type: "mouseMove", x: rect.x, y: rect.y });
    await delay(60);
    webContents.sendInputEvent({ type: "mouseDown", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    webContents.sendInputEvent({ type: "mouseUp", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    await delay(250);
    const opened = await webContents
      .executeJavaScript(`Boolean(document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"], [data-model-picker-view-toggle="true"], [role="menuitem"][aria-label="Select model"], [role="menuitem"][aria-label*="mô hình" i]'))`, true)
      .catch(() => false);
    if (!opened) {
      await webContents.executeJavaScript(`(${FIND_MODEL_BUTTON_EXPR})?.click()`, true).catch(() => {});
      await delay(250);
    }
    return true;
  }

  async selectModelAndEffort(webContents, model = "", effort = "") {
    const modelKey = String(model || "").trim().toLowerCase();
    const effortKey = String(effort || "").trim().toLowerCase();
    if (!modelKey && !effortKey) return { selected_model: null, selected_effort: null };

    const targetModelId = modelKey ? MODEL_ALIASES[modelKey] || modelKey : null;
    const wantMaxEffort = effortKey === "max" || effortKey === "highest" || effortKey === "high";
    const targetEffortVal = effortKey ? EFFORT_SLIDER_VALUES[effortKey] : undefined;
    if (effortKey && targetEffortVal === undefined) {
      throw new Error(`Unknown effort '${effort}'. Valid: instant (0), medium (1), high/max (2)`);
    }

    await this.waitForCondition(
      webContents,
      `Boolean(${FIND_MODEL_BUTTON_EXPR})`,
      15000,
      200,
      "model_switcher:button"
    );

    // Smart-Skip ONLY when BOTH model AND effort are explicitly visible & match on the button label!
    const before = this._parseModelButtonLabel(await this._readModelButtonLabel(webContents));
    const modelAlreadyMatches = !targetModelId || (before.modelId !== null && before.modelId === targetModelId);
    const effortAlreadyMatches = targetEffortVal === undefined || (before.effortVal !== null && before.effortVal === targetEffortVal);

    if (modelAlreadyMatches && effortAlreadyMatches) {
      return {
        selected_model: MODEL_DISPLAY_NAMES[targetModelId] || MODEL_DISPLAY_NAMES[before.modelId] || before.clean || null,
        selected_effort: targetEffortVal !== undefined ? EFFORT_DISPLAY_NAMES[targetEffortVal] : before.effortVal !== null ? EFFORT_DISPLAY_NAMES[before.effortVal] : null,
        verified_model_button: before.clean,
        smart_skipped: true,
      };
    }

    let selectedModel = modelAlreadyMatches ? MODEL_DISPLAY_NAMES[targetModelId] || null : null;
    let selectedEffort = null;

    // 1) ALWAYS SELECT MODEL FIRST (because switching model resets ChatGPT's Thinking Effort slider!)
    if (targetModelId && !modelAlreadyMatches) {
      await this._openModelPickerPopover(webContents);
      await this.waitForCondition(
        webContents,
        `(() => {
          const toggle = document.querySelector('[data-model-picker-view-toggle="true"], [role="menuitem"][aria-label="Select model"], [role="menuitem"][aria-label*="mô hình" i], [role="menuitem"][aria-label*="model" i]');
          if (!toggle) return false;
          toggle.click();
          return true;
        })()`,
        5000,
        100,
        "model:open_list"
      );

      selectedModel = await this.waitForCondition(
        webContents,
        `(() => {
          const target = ${JSON.stringify(targetModelId)};
          const items = Array.from(document.querySelectorAll('[role="menuitemradio"]')).filter(el => el.getBoundingClientRect().width > 0);
          if (!items.length) return null;
          const matchItem = (wanted) => items.find(el => {
            const first = ((el.innerText || '').trim().split(/\\r?\\n/)[0] || '').trim().toLowerCase();
            const full = (el.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            if (wanted === '6.2') return /^(?:gpt[-\\s]*)?6\\.2\\b/.test(first) || /\\b6\\.2\\b/.test(full);
            if (wanted === '6') return /^(?:gpt[-\\s]*)?6(?!\\.)\\b/.test(first);
            if (wanted === '5.6') return /5\\.6|sol/.test(full);
            return full.includes(wanted);
          });
          // Graceful fallback if 5.6 Sol retires after Dec 23 -> fall back to 6 -> 6.2
          const chosen = matchItem(target) || (target === '5.6' ? (matchItem('6') || matchItem('6.2')) : null);
          if (!chosen) return null;
          if (chosen.getAttribute('aria-checked') !== 'true') chosen.click();
          const first = ((chosen.innerText || '').trim().split(/\\r?\\n/)[0] || '').trim();
          return first;
        })()`,
        6000,
        100,
        `model:option:${targetModelId}`
      );
      await delay(300);
      if (selectedModel === "6.2") selectedModel = "GPT-6.2";
      else if (selectedModel === "6") selectedModel = "GPT-6";
      else if (/5\.6|sol/i.test(selectedModel || "")) selectedModel = "GPT-5.6 Sol";

      // Close model picker cleanly before setting effort (so slider re-renders for the newly selected model)
      webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      await delay(250);
    }

    // 2) SET THINKING EFFORT SLIDER SECOND (with post-close verification & 1 automatic retry!)
    if (targetEffortVal !== undefined) {
      for (let attempt = 0; attempt < 2; attempt++) {
        // Check if current button already shows desired effort after model selection
        const postModel = this._parseModelButtonLabel(await this._readModelButtonLabel(webContents));
        if (postModel.effortVal !== null && postModel.effortVal === targetEffortVal) {
          selectedEffort = EFFORT_DISPLAY_NAMES[targetEffortVal];
          break;
        }

        // Ensure popover is open with slider visible
        const sliderVisible = await webContents
          .executeJavaScript(`Boolean(document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]'))`, true)
          .catch(() => false);
        if (!sliderVisible) {
          await this._openModelPickerPopover(webContents);
          await this.waitForCondition(
            webContents,
            `Boolean(document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]'))`,
            5000,
            100,
            "effort:slider"
          );
        }

        // Read dynamic slider bounds so "high"/"max" ALWAYS hits true aria-valuemax
        const bounds = await webContents.executeJavaScript(
          `(() => {
            const s = document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]');
            if (!s) return { min: 0, max: 2, now: 1 };
            return {
              min: Number(s.getAttribute('aria-valuemin') || 0),
              max: Number(s.getAttribute('aria-valuemax') || 2),
              now: Number(s.getAttribute('aria-valuenow') || 1),
            };
          })()`,
          true
        );
        const goalVal = wantMaxEffort ? bounds.max : Math.min(bounds.max, Math.max(bounds.min, targetEffortVal));

        // Focus webContents FIRST so trusted keyboard events (Right/Left) always reach Radix slider even on cold boot!
        await webContents.focus();
        await delay(80);

        for (let step = 0; step < 8; step++) {
          const cur = await webContents.executeJavaScript(
            `(() => {
              const s = document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]');
              if (!s) return null;
              s.focus();
              return Number(s.getAttribute('aria-valuenow'));
            })()`,
            true
          );
          if (cur === null || Number.isNaN(cur) || cur === goalVal) break;
          const keyCode = cur < goalVal ? "Right" : "Left";
          webContents.sendInputEvent({ type: "keyDown", keyCode });
          webContents.sendInputEvent({ type: "keyUp", keyCode });
          await delay(180);

          // Pointer-track fallback if Radix slider ignored keyboard event
          const afterStep = await webContents.executeJavaScript(
            `(() => {
              const s = document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]');
              const track = s?.closest('[data-reasoning-slider="true"], [data-model-picker-power-slider]')?.querySelector('[data-orientation="horizontal"]') || s?.parentElement;
              const r = track ? track.getBoundingClientRect() : null;
              return { val: s ? Number(s.getAttribute('aria-valuenow')) : null, rect: r ? { left: r.left, width: r.width, cy: Math.round(r.top + r.height / 2) } : null };
            })()`,
            true
          );
          if (afterStep && afterStep.val === cur && afterStep.rect && afterStep.rect.width > 10) {
            const frac = bounds.max > bounds.min ? (goalVal - bounds.min) / (bounds.max - bounds.min) : 1;
            const clickX = Math.round(afterStep.rect.left + Math.max(4, Math.min(afterStep.rect.width - 4, afterStep.rect.width * frac)));
            webContents.sendInputEvent({ type: "mouseMove", x: clickX, y: afterStep.rect.cy });
            await delay(60);
            webContents.sendInputEvent({ type: "mouseDown", x: clickX, y: afterStep.rect.cy, button: "left", clickCount: 1 });
            webContents.sendInputEvent({ type: "mouseUp", x: clickX, y: afterStep.rect.cy, button: "left", clickCount: 1 });
            await delay(200);
          }
        }

        const sliderState = await webContents
          .executeJavaScript(
            `(() => {
              const s = document.querySelector('[data-reasoning-slider="true"] [role="slider"], [data-model-picker-power-slider] [role="slider"]');
              const v = s ? Number(s.getAttribute('aria-valuenow')) : null;
              const lbl = (document.querySelector('[data-model-picker-view-toggle="true"]')?.innerText || '').replace(/\\s+/g, ' ').trim();
              return { val: v, label: lbl };
            })()`,
            true
          )
          .catch(() => null);

        // Close popover so ChatGPT commits the slider state to the composer button
        webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
        webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
        await delay(250);

        const committed = this._parseModelButtonLabel(await this._readModelButtonLabel(webContents));
        selectedEffort =
          (committed.effortVal !== null ? EFFORT_DISPLAY_NAMES[committed.effortVal] : null) ||
          EFFORT_DISPLAY_NAMES[sliderState?.val] ||
          EFFORT_DISPLAY_NAMES[goalVal];

        if (committed.effortVal === goalVal || sliderState?.val === goalVal) break;
      }
    }

    const finalBtn = await this._readModelButtonLabel(webContents);
    const parsedFinal = this._parseModelButtonLabel(finalBtn);
    if (!selectedModel && parsedFinal.modelId) selectedModel = MODEL_DISPLAY_NAMES[parsedFinal.modelId];
    if (!selectedEffort && parsedFinal.effortVal !== null) selectedEffort = EFFORT_DISPLAY_NAMES[parsedFinal.effortVal];

    return {
      selected_model: selectedModel,
      selected_effort: selectedEffort,
      verified_model_button: finalBtn || null,
    };
  }

  // ==================== TOOLS & FILE UPLOADS ====================

  async selectTool(webContents, mode) {
    const spec = TOOL_SPECS[mode];
    if (!spec) return;

    const btnRect = await this.waitForCondition(
      webContents,
      `(() => {
        const btn = ${FIND_PLUS_BUTTON_EXPR};
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
      10000,
      200,
      "selectTool:plus_button"
    );

    // Use trusted Chromium pointer click so Radix UI Popover opens reliably
    webContents.sendInputEvent({ type: "mouseMove", x: btnRect.x, y: btnRect.y });
    await delay(80);
    webContents.sendInputEvent({ type: "mouseDown", x: btnRect.x, y: btnRect.y, button: "left", clickCount: 1 });
    webContents.sendInputEvent({ type: "mouseUp", x: btnRect.x, y: btnRect.y, button: "left", clickCount: 1 });
    await delay(300);

    const labelsJson = JSON.stringify(spec.labels);
    await this.waitForCondition(
      webContents,
      `(() => {
        const wanted = ${labelsJson};
        const candidates = Array.from(
          document.querySelectorAll('div.vertical-scroll-fade-mask button, [data-radix-popper-content-wrapper] button, [role="menu"] button, [role="menuitem"]')
        );
        for (const btn of candidates) {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const t = (btn.innerText || '').trim().toLowerCase();
          if (wanted.some(w => t.includes(w.toLowerCase()))) {
            btn.click();
            return true;
          }
        }
        return false;
      })()`,
      6000,
      150,
      `selectTool:item:${mode}`
    );
    await delay(300);
  }

  async attachFiles(webContents, files, selectorOverride = "") {
    if (!Array.isArray(files) || files.length === 0) return null;
    const resolved = files.map((f) => path.resolve(f));
    for (const fp of resolved) {
      if (!fs.existsSync(fp)) throw new Error(`Attachment not found: ${fp}`);
    }

    const selector =
      selectorOverride ||
      (await this.waitForCondition(
        webContents,
        `(() => {
          if (document.querySelector('input[type="file"][multiple]')) return 'input[type="file"][multiple]';
          if (document.querySelector('input[type="file"]')) return 'input[type="file"]';
          return null;
        })()`,
        8000,
        150,
        "attachFiles:input"
      ));

    const dbg = webContents.debugger;
    // Capture sessions may already hold the debugger: share it instead of failing / detaching it
    const dbgWasAttached = dbg.isAttached();
    if (!dbgWasAttached) dbg.attach("1.3");
    try {
      const { root } = await dbg.sendCommand("DOM.getDocument", { depth: -1 });
      const { nodeId } = await dbg.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector });
      if (!nodeId) throw new Error(`File input node not found: ${selector}`);
      await dbg.sendCommand("DOM.setFileInputFiles", { nodeId, files: resolved });
    } finally {
      try {
        if (!dbgWasAttached) dbg.detach();
      } catch {}
    }

    await delay(1200);
    // Wait until upload spinners finish (if any) and Send button is enabled or preview chips appear
    await this.waitForCondition(
      webContents,
      `(() => {
        const spinners = document.querySelectorAll('form [role="progressbar"], form svg.animate-spin').length;
        return spinners === 0;
      })()`,
      45000,
      400,
      "attachFiles:settle"
    ).catch(() => {});
    await delay(800);
    return { requested_count: resolved.length };
  }

  // ==================== PROJECTS MANAGEMENT ====================

  async _ensureSidebarProjectsExpanded(wc) {
    // Open sidebar if collapsed
    await wc
      .executeJavaScript(
        `(() => {
          const openBtn = document.querySelector('button[aria-label="Open sidebar"], button[aria-label="Mở thanh bên"]');
          if (openBtn && openBtn.getBoundingClientRect().width > 0) openBtn.click();
        })()`,
        true
      )
      .catch(() => {});
    await delay(250);

    // Ensure Projects section is expanded
    await wc
      .executeJavaScript(
        `(() => {
          const toggles = Array.from(document.querySelectorAll('button[data-app-action-sidebar-section-toggle]'));
          const projToggle = toggles.find(b => (b.innerText || '').trim().toLowerCase().includes('project') || (b.innerText || '').trim().toLowerCase().includes('dự án'));
          if (projToggle && projToggle.getAttribute('aria-expanded') === 'false') {
            projToggle.click();
            return true;
          }
          return false;
        })()`,
        true
      )
      .catch(() => {});
    await delay(300);

    // Click "Show more" under Projects if visible
    await wc
      .executeJavaScript(
        `(() => {
          const btns = Array.from(document.querySelectorAll('nav button, [aria-label="App navigation"] button'));
          for (const b of btns) {
            const t = (b.innerText || '').trim().toLowerCase();
            if (t === 'show more' || t === 'xem thêm') {
              b.click();
              return true;
            }
          }
          return false;
        })()`,
        true
      )
      .catch(() => {});
    await delay(300);
  }

  async _listProjectsInternal() {
    const win = this.ensureMainWindow({ show: false });
    const wc = await this._ensureChatGPTOrigin(win);

    // Hybrid fast path: /backend-api/gizmos/snorlax/sidebar (~400-900ms, returns ALL projects + exact URLs!)
    const apiRes = await this._fetchAllProjectsViaApi(wc).catch(() => null);
    if (apiRes && apiRes.projects.length > 0) return apiRes;

    // Fallback: DOM sidebar scraper
    await this._ensureSignedIn(win);
    await this._ensureSidebarProjectsExpanded(wc);

    const raw = await wc.executeJavaScript(
      `(() => {
        const toggles = Array.from(document.querySelectorAll('button[data-app-action-sidebar-section-toggle]'));
        const projToggle = toggles.find(b => /project|dự án/i.test((b.innerText || '').trim()));
        if (!projToggle) return [];

        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        // Find the smallest ancestor of projToggle that contains the Projects list WITHOUT encompassing another section toggle (Pinned/Recents)
        let sec = projToggle.parentElement;
        while (sec && sec.parentElement) {
          const parent = sec.parentElement;
          const otherToggles = parent.querySelectorAll('button[data-app-action-sidebar-section-toggle]').length;
          if (otherToggles > 1) break;
          sec = parent;
        }
        // If project items live in the sibling container right after the header wrapper, inspect both sec and its nextElementSibling
        const roots = [sec];
        if (sec && sec.nextElementSibling && sec.nextElementSibling.querySelectorAll('button[data-app-action-sidebar-section-toggle]').length === 0) {
          roots.push(sec.nextElementSibling);
        }

        const results = [];
        const seen = new Set();
        const ignoreRx = /^(projects|dự án|show more|show less|xem thêm|thu gọn|new project|dự án mới|organize sidebar|by project|in one list|sort chats by|last updated|manual order)$/i;

        for (const root of roots) {
          if (!root) continue;
          // 1) Extract directly from "New chat in <Project>" or "Project actions for <Project>" aria-labels if present
          for (const b of root.querySelectorAll('button[aria-label^="New chat in "], button[aria-label^="Project actions for "]')) {
            const aria = (b.getAttribute('aria-label') || '').trim();
            const name = aria.replace(/^(New chat in |Project actions for )/i, '').trim();
            if (name && !seen.has(name.toLowerCase())) {
              seen.add(name.toLowerCase());
              results.push({ name, project_url: null });
            }
          }
          // 2) Direct links to /g/g-p-<id>/...
          for (const a of root.querySelectorAll('a[href*="/g/g-p-"]')) {
            if (!isVis(a)) continue;
            const href = a.getAttribute('href') || '';
            const m = href.match(/(\\/g\\/g-p-[a-zA-Z0-9_-]+)/);
            const name = (a.innerText || '').trim();
            if (m && name && !href.includes('/c/') && !seen.has(name.toLowerCase())) {
              seen.add(name.toLowerCase());
              results.push({ name, project_url: 'https://chatgpt.com' + m[1] + '/project' });
            }
          }
          // 3) Visible project row buttons (strictly outside [role="menu"] / popovers)
          for (const btn of root.querySelectorAll('button')) {
            if (btn === projToggle || !isVis(btn)) continue;
            if (btn.closest('[role="menu"], [role="dialog"]')) continue;
            const aria = (btn.getAttribute('aria-label') || '').trim();
            if (/project sidebar options|add new project|project actions|new chat in/i.test(aria)) continue;
            const name = (btn.innerText || '').replace(/\\s+/g, ' ').trim();
            if (!name || ignoreRx.test(name)) continue;
            if (!seen.has(name.toLowerCase())) {
              seen.add(name.toLowerCase());
              results.push({ name, project_url: null });
            }
          }
        }
        return results;
      })()`,
      true
    );

    const enriched = raw.map((p) => {
      const key = p.name.toLowerCase();
      if (p.project_url) this.projectUrlCache.set(key, p.project_url);
      return {
        name: p.name,
        project_url: p.project_url || this.projectUrlCache.get(key) || null,
      };
    });
    return { ok: true, count: enriched.length, projects: enriched };
  }

  listProjects() {
    return this._enqueue(() => this._listProjectsInternal());
  }

  async _openProjectPage(win, projectRef) {
    const wc = win.webContents;
    const ref = String(projectRef || "").trim();
    if (!ref) throw new Error("Project name or URL is required");

    // 1) Direct URL (/g/g-p-<id>/project or /g/g-p-<id>/c/<chat>)
    if (ref.startsWith("https://chatgpt.com/g/g-p-")) {
      const m = ref.match(/(https:\/\/chatgpt\.com\/g\/g-p-[a-zA-Z0-9_-]+)/);
      const projUrl = m ? `${m[1]}/project` : ref;
      if (wc.getURL().replace(/\?.*$/, "").replace(/\/$/, "") !== projUrl.replace(/\/$/, "")) {
        await win.loadURL(projUrl);
      }
      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"][role="textbox"]'))`,
        20000,
        200,
        "project:composer"
      );
      return projUrl;
    }

    // 2) Cached URL by project name (or fast Hybrid API lookup — skips sidebar hover/click completely!)
    let cached = this.projectUrlCache.get(ref.toLowerCase());
    if (!cached) {
      await this._ensureChatGPTOrigin(win);
      const resolved = await this._resolveProjectId(wc, ref).catch(() => null);
      if (resolved && resolved.project_url) cached = resolved.project_url;
    }
    if (cached) {
      if (wc.getURL().replace(/\?.*$/, "").replace(/\/$/, "") !== cached.replace(/\/$/, "")) {
        await win.loadURL(cached);
      }
      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"][role="textbox"]'))`,
        20000,
        200,
        "project:cached_composer"
      );
      return cached;
    }

    // 3) Find by name in sidebar via direct "Project actions for <Name>" button (or sidebar row fallback) -> "Project home"
    if (!wc.getURL().startsWith("https://chatgpt.com/")) {
      await win.loadURL(this.appUrl);
    }
    await this._ensureSignedIn(win);
    await this._ensureSidebarProjectsExpanded(wc);

    const directActionClicked = await wc
      .executeJavaScript(
        `(() => {
          const wanted = ${JSON.stringify(ref.toLowerCase())};
          const actionBtns = Array.from(document.querySelectorAll('button[aria-label^="Project actions for "]'));
          let btn = actionBtns.find(b => (b.getAttribute('aria-label') || '').replace(/^Project actions for /i, '').trim().toLowerCase() === wanted);
          if (!btn) btn = actionBtns.find(b => (b.getAttribute('aria-label') || '').toLowerCase().includes(wanted));
          if (!btn) return null;
          const name = (btn.getAttribute('aria-label') || '').replace(/^Project actions for /i, '').trim();
          btn.scrollIntoView({ block: 'center' });
          btn.click();
          return name;
        })()`,
        true
      )
      .catch(() => null);

    let matchedName = directActionClicked;

    if (!directActionClicked) {
      const rowRect = await this.waitForCondition(
        wc,
        `(() => {
          const wanted = ${JSON.stringify(ref.toLowerCase())};
          const btns = Array.from(document.querySelectorAll('[aria-label="App navigation"] button, [role="navigation"] button, nav button, aside button'));
          let match = btns.find(b => (b.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase() === wanted);
          if (!match) match = btns.find(b => (b.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase().includes(wanted));
          if (!match) return null;
          match.scrollIntoView({ block: 'center' });
          const r = match.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), name: (match.innerText || '').replace(/\\s+/g, ' ').trim() };
        })()`,
        8000,
        200,
        `project:sidebar_row:${ref}`
      );
      matchedName = rowRect.name;
      wc.sendInputEvent({ type: "mouseMove", x: rowRect.x, y: rowRect.y });
      await delay(300);
      await this.waitForCondition(
        wc,
        `(() => {
          const wanted = ${JSON.stringify(matchedName.toLowerCase())};
          const btn = Array.from(document.querySelectorAll('button[aria-label^="Project actions for"], button[aria-label*="actions" i]'))
            .find(b => (b.getAttribute('aria-label') || '').toLowerCase().includes(wanted));
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
        5000,
        150,
        "project:actions_btn"
      );
    }

    await this.waitForCondition(
      wc,
      `(() => {
        const item = Array.from(document.querySelectorAll('[role="menuitem"]'))
          .find(el => /project home|trang chủ dự án/i.test((el.innerText || '').trim()));
        if (!item) return false;
        item.click();
        return true;
      })()`,
      5000,
      150,
      "project:home_menuitem"
    );

    await this.waitForCondition(
      wc,
      `/\\/g\\/g-p-[a-zA-Z0-9_-]+\\/project/.test(location.pathname) && Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"][role="textbox"]'))`,
      15000,
      200,
      "project:home_loaded"
    );
    const projUrl = wc.getURL().replace(/\?.*$/, "");
    this.projectUrlCache.set(ref.toLowerCase(), projUrl);
    if (matchedName) this.projectUrlCache.set(matchedName.toLowerCase(), projUrl);
    return projUrl;
  }

  createProject(name) {
    return this._enqueue(async () => {
      const projName = String(name || "").trim();
      if (!projName) throw new Error("Project name is required");
      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      if (!wc.getURL().startsWith("https://chatgpt.com/")) await win.loadURL(this.appUrl);
      await this._ensureSignedIn(win);
      await this._ensureSidebarProjectsExpanded(wc);

      // Hover over "Projects" toggle to reveal "Add new project" (+) button
      const toggleRect = await wc.executeJavaScript(
        `(() => {
          const t = Array.from(document.querySelectorAll('button[data-app-action-sidebar-section-toggle]')).find(b => /project|dự án/i.test(b.innerText || ''));
          if (!t) return null;
          const r = t.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
        true
      );
      if (toggleRect) {
        wc.sendInputEvent({ type: "mouseMove", x: toggleRect.x, y: toggleRect.y });
        await delay(250);
      }

      await this.waitForCondition(
        wc,
        `(() => {
          const btn = document.querySelector('button[aria-label="Add new project"], button[aria-label*="New project" i], button[aria-label*="Dự án mới" i]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
        6000,
        150,
        "createProject:add_btn"
      );

      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('[role="dialog"] input[type="text"], [role="dialog"] input:not([type="hidden"])'))`,
        6000,
        150,
        "createProject:input"
      );

      await wc.focus();
      await wc.executeJavaScript(
        `(() => {
          const inp = document.querySelector('[role="dialog"] input[type="text"], [role="dialog"] input:not([type="hidden"])');
          if (!inp) return false;
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(inp, ${JSON.stringify(projName)});
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
        true
      );
      await delay(250);

      await this.waitForCondition(
        wc,
        `(() => {
          const dlg = document.querySelector('[role="dialog"]');
          if (!dlg) return false;
          const btn = Array.from(dlg.querySelectorAll('button')).find(b => !b.disabled && /create|tạo/i.test((b.innerText || '').trim()));
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
        5000,
        150,
        "createProject:confirm_btn"
      );

      await this.waitForCondition(
        wc,
        `/\\/g\\/g-p-[a-zA-Z0-9_-]+\\/project/.test(location.pathname)`,
        15000,
        200,
        "createProject:navigated"
      );
      const projectUrl = wc.getURL().replace(/\?.*$/, "");
      this.projectUrlCache.set(projName.toLowerCase(), projectUrl);
      await this.flushSession();
      return { ok: true, name: projName, project_url: projectUrl };
    });
  }

  listProjectChats(project) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = await this._ensureChatGPTOrigin(win);

      // Hybrid fast path: /backend-api/gizmos/<id>/conversations (~350ms, zero page navigation!)
      const resolved = await this._resolveProjectId(wc, project).catch(() => null);
      if (resolved && resolved.id) {
        const chats = [];
        let cursor = "0";
        let apiOk = false;
        for (let page = 0; page < 5; page++) {
          const r = await this._fetchApiJson(
            wc,
            `/backend-api/gizmos/${encodeURIComponent(resolved.id)}/conversations?cursor=${encodeURIComponent(cursor)}`
          );
          if (!r.ok || !r.data || !Array.isArray(r.data.items)) break;
          apiOk = true;
          for (const it of r.data.items) {
            chats.push({
              id: it.id,
              title: it.title || "(untitled)",
              chat_url: `https://chatgpt.com/g/${resolved.id}/c/${it.id}`,
              create_time: it.create_time || null,
              update_time: it.update_time || null,
            });
          }
          if (!r.data.cursor) break;
          cursor = String(r.data.cursor);
        }
        if (apiOk) {
          return {
            ok: true,
            source: "hybrid_api",
            elapsed_ms: Date.now() - t0,
            project_id: resolved.id,
            project_url: resolved.project_url,
            count: chats.length,
            chats,
          };
        }
      }

      // Fallback: DOM navigation
      const projUrl = await this._openProjectPage(win, project);
      await delay(500);
      const projIdMatch = projUrl.match(/\/g\/(g-p-[a-zA-Z0-9_-]+)/);
      const projId = projIdMatch ? projIdMatch[1] : "";
      const chats = await wc.executeJavaScript(
        `(() => {
          const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => /chats|cuộc trò chuyện/i.test(t.innerText || ''));
          if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
          const pid = ${JSON.stringify(projId)};
          const scope = document.querySelector('main') || document;
          const links = Array.from(scope.querySelectorAll('a[href*="/c/"]'));
          const seen = new Set();
          const out = [];
          for (const a of links) {
            const href = a.getAttribute('href') || '';
            if (pid && !href.includes(pid)) continue;
            const full = href.startsWith('http') ? href : 'https://chatgpt.com' + href;
            if (seen.has(full)) continue;
            seen.add(full);
            out.push({ title: (a.innerText || '').replace(/\\s+/g, ' ').trim(), chat_url: full });
          }
          return out;
        })()`,
        true
      );
      return { ok: true, source: "dom_fallback", elapsed_ms: Date.now() - t0, project_url: projUrl, count: chats.length, chats };
    });
  }

  projectInstructions(project, { instructions = null } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = await this._ensureChatGPTOrigin(win);

      // Hybrid fast read path: /backend-api/gizmos/<id> (~350ms, zero page navigation & also lists Project Source files!)
      if (instructions === null) {
        const resolved = await this._resolveProjectId(wc, project).catch(() => null);
        if (resolved && resolved.id) {
          const r = await this._fetchApiJson(wc, `/backend-api/gizmos/${encodeURIComponent(resolved.id)}`);
          if (r.ok && r.data && r.data.gizmo) {
            const g = r.data.gizmo;
            const files = Array.isArray(r.data.files)
              ? r.data.files.map((f) => ({ id: f.id || f.file_id, name: f.name || f.filename, type: f.type || f.mime_type }))
              : [];
            return {
              ok: true,
              source: "hybrid_api",
              elapsed_ms: Date.now() - t0,
              project_id: resolved.id,
              name: (g.display && g.display.name) || resolved.name || null,
              project_url: resolved.project_url,
              updated: false,
              instructions: g.instructions || "",
              files_count: files.length,
              files,
            };
          }
        }
      }

      const projUrl = await this._openProjectPage(win, project);

      await this.waitForCondition(
        wc,
        `(() => {
          const btn = document.querySelector('button[aria-label="Project actions"], button[aria-label*="Project actions" i], button[aria-label*="Thao tác dự án" i], button[aria-label*="Tùy chọn dự án" i], button[aria-label*="Tác vụ dự án" i]')
            || Array.from(document.querySelectorAll('main header button[aria-haspopup="menu"], main button[aria-haspopup="menu"]')).find(b => b.getBoundingClientRect().width > 0 && !/mô hình|model|chatgpt/i.test(b.getAttribute('aria-label') || b.innerText || ''));
          if (!btn) return false;
          btn.click();
          return true;
        })()`,
        6000,
        150,
        "projectSettings:actions"
      );

      await this.waitForCondition(
        wc,
        `(() => {
          const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /project settings|cài đặt dự án|instructions|hướng dẫn/i.test(el.innerText || ''));
          if (!item) return false;
          item.click();
          return true;
        })()`,
        5000,
        150,
        "projectSettings:menuitem"
      );

      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('[role="dialog"] textarea'))`,
        6000,
        150,
        "projectSettings:textarea"
      );

      if (typeof instructions === "string") {
        await wc.executeJavaScript(
          `(() => {
            const ta = document.querySelector('[role="dialog"] textarea');
            if (!ta) return false;
            ta.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, ${JSON.stringify(instructions)});
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`,
          true
        );
        await delay(300);
        await wc.executeJavaScript(
          `(() => {
            const dlg = document.querySelector('[role="dialog"]');
            const save = Array.from(dlg?.querySelectorAll('button') || []).find(b => !b.disabled && /save|lưu/i.test((b.innerText || '').trim()));
            save?.click();
          })()`,
          true
        );
        await delay(600);
        await this.flushSession();
        return { ok: true, project_url: projUrl, updated: true, instructions };
      }

      const current = await wc.executeJavaScript(`(document.querySelector('[role="dialog"] textarea')?.value || '')`, true);
      wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      return { ok: true, project_url: projUrl, updated: false, instructions: current };
    });
  }

  addProjectFiles(project, files) {
    return this._enqueue(async () => {
      if (!Array.isArray(files) || files.length === 0) throw new Error("Provide at least one file");
      const win = this.ensureMainWindow({ show: false });
      const wc = win.webContents;
      const projUrl = await this._openProjectPage(win, project);
      const sourcesUrl = `${projUrl}?tab=sources`;
      await win.loadURL(sourcesUrl);
      await this.waitForCondition(
        wc,
        `Boolean(document.querySelector('input[type="file"]')) || Array.from(document.querySelectorAll('button')).some(b => /add sources|thêm nguồn/i.test(b.innerText || ''))`,
        15000,
        250,
        "projectSources:loaded"
      );

      // Upload via Sources file input (or click Add sources if needed to mount input)
      const hasInput = await wc.executeJavaScript(`Boolean(document.querySelector('input[type="file"]'))`, true);
      if (!hasInput) {
        await wc.executeJavaScript(
          `Array.from(document.querySelectorAll('button')).find(b => /add sources|thêm nguồn/i.test(b.innerText || ''))?.click()`,
          true
        );
        await delay(400);
      }

      const uploadMeta = await this.attachFiles(wc, files);
      await delay(1500);
      await this.flushSession();
      return { ok: true, project_url: projUrl, sources_url: sourcesUrl, upload_meta: uploadMeta };
    });
  }

  listChats({ limit = 20, offset = 0 } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = await this._ensureChatGPTOrigin(win);
      const lim = Math.min(100, Math.max(1, Number(limit) || 20));
      const off = Math.max(0, Number(offset) || 0);
      const r = await this._fetchApiJson(wc, `/backend-api/conversations?offset=${off}&limit=${lim}&order=updated`);
      if (!r.ok || !r.data) {
        throw new Error(`Failed to list conversations (${r.status}): ${r.error || "unknown"}`);
      }
      const items = (r.data.items || []).map((c) => ({
        id: c.id,
        title: c.title || "(untitled)",
        chat_url: c.gizmo_id ? `https://chatgpt.com/g/${c.gizmo_id}/c/${c.id}` : `https://chatgpt.com/c/${c.id}`,
        gizmo_id: c.gizmo_id || null,
        create_time: c.create_time || null,
        update_time: c.update_time || null,
      }));
      return {
        ok: true,
        source: "hybrid_api",
        elapsed_ms: Date.now() - t0,
        total: r.data.total ?? items.length,
        count: items.length,
        chats: items,
      };
    });
  }

  readConversation(chatRef) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const raw = String(chatRef || "").trim();
      const m = raw.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (!m) throw new Error("Provide a valid ChatGPT conversation URL or UUID");
      const convId = m[1];
      const win = this.ensureMainWindow({ show: false });
      const wc = await this._ensureChatGPTOrigin(win);
      const r = await this._fetchApiJson(wc, `/backend-api/conversation/${convId}`);
      if (!r.ok || !r.data) {
        throw new Error(`Failed to read conversation ${convId} (${r.status}): ${r.error || "unknown"}`);
      }
      const turns = this._extractMarkdownFromConversationJson(r.data);
      const merged = this._mergeLastTurnAssistant(turns, r.data);
      const fullUrl = r.data.gizmo_id ? `https://chatgpt.com/g/${r.data.gizmo_id}/c/${convId}` : `https://chatgpt.com/c/${convId}`;
      if (merged.is_complete && merged.text) {
        upsertSession({
          provider: "chatgpt",
          conversation_id: convId,
          chat_url: fullUrl,
          title: r.data.title || undefined,
          status: "completed",
        });
      }
      return {
        ok: true,
        source: "hybrid_api",
        elapsed_ms: Date.now() - t0,
        conversation_id: convId,
        chat_url: fullUrl,
        title: r.data.title || null,
        default_model_slug: r.data.default_model_slug || null,
        is_complete: merged.is_complete,
        last_turn_chunks: merged.chunks,
        turn_count: turns.length,
        last_assistant_text: merged.text,
        turns,
      };
    });
  }

  // ==================== CHAT / IMAGE / DEEP RESEARCH EXECUTION ====================

  async _prepareSession(win, { project = "", chat_url = "", continue_chat = false } = {}) {
    const wc = win.webContents;
    const curUrl = (wc.getURL() || "").replace(/\/$/, "");
    const targetChat = String(chat_url || "").trim().replace(/\/$/, "");

    if (targetChat && targetChat !== this.appUrl.replace(/\/$/, "")) {
      if (curUrl === targetChat) {
        const ok = await wc.executeJavaScript(`Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`, true).catch(() => false);
        if (ok) return "same_session";
      }
      await win.loadURL(targetChat);
      await this.waitForCondition(wc, `Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`, 25000, 200, "load_session");
      return "load_session";
    }

    if (project) {
      await this._openProjectPage(win, project);
      return "project_new_chat";
    }

    if (continue_chat && /\/c\/[a-zA-Z0-9_-]+/.test(curUrl)) {
      const ok = await wc.executeJavaScript(`Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`, true).catch(() => false);
      if (ok) return "same_session";
    }

    // Fast SPA reset on Home ("New chat" button)
    if (curUrl.startsWith("https://chatgpt.com")) {
      if (curUrl === "https://chatgpt.com") {
        const ok = await wc.executeJavaScript(`Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`, true).catch(() => false);
        if (ok) return "already_ready";
      }
      const clickedNew = await wc
        .executeJavaScript(
          `(() => {
            const direct = document.querySelector('a[data-testid="create-new-chat-button"], button[data-testid="create-new-chat-button"], button[aria-label="New chat"], a[aria-label="New chat"], button[aria-label="Cuộc trò chuyện mới"], a[aria-label="Cuộc trò chuyện mới"], button[aria-label="Đoạn chat mới"], a[aria-label="Đoạn chat mới"]');
            if (direct && direct.getBoundingClientRect().width > 0) {
              direct.click();
              return true;
            }
            const btn = Array.from(document.querySelectorAll('nav a, nav button, header a, header button, main button, [aria-label="App navigation"] a, [aria-label="App navigation"] button'))
              .find(el => el.getBoundingClientRect().width > 0 && /^(new chat|cuộc trò chuyện mới|đoạn chat mới)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
            if (!btn) return false;
            btn.click();
            return true;
          })()`,
          true
        )
        .catch(() => false);
      if (clickedNew) {
        const ok = await this.waitForCondition(
          wc,
          `(location.pathname === '/' || !/\\/c\\//.test(location.pathname)) && Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`,
          4000,
          100,
          "spa_new_chat"
        ).catch(() => false);
        if (ok) return "spa_reset";
      }
    }

    await win.loadURL(this.appUrl);
    await this.waitForCondition(wc, `Boolean(document.querySelector('form div.ProseMirror[contenteditable="true"]'))`, 25000, 200, "full_load");
    return "full_load";
  }

  async _enforceCooldown() {
    if (this.minIntervalMs <= 0 || this.lastTaskFinishedAt === 0) return;
    const elapsed = Date.now() - this.lastTaskFinishedAt;
    if (elapsed < this.minIntervalMs) await delay(this.minIntervalMs - elapsed);
  }

  async _submitInternal({ prompt, mode = "chat", files = [], model = "", effort = "", project = "", chat_url = "", continue_chat = false, dry_run = false, _retryAttempt = 0 }) {
    await this._enforceCooldown();
    const t0 = Date.now();
    if (this.isUnresponsive) await this.recycleRenderer({ recreate: true, reason: "pre_task_unresponsive" });

    const win = this.ensureMainWindow({ show: false });
    const wc = win.webContents;
    const resetPath = await this._prepareSession(win, { project, chat_url, continue_chat });
    await this._ensureSignedIn(win);
    const tPage = Date.now();

    const { selected_model, selected_effort, verified_model_button } = await this.selectModelAndEffort(wc, model, effort);
    const tModel = Date.now();

    await this.selectTool(wc, mode);
    const tTool = Date.now();

    let uploadMeta = null;
    if (files && files.length > 0) uploadMeta = await this.attachFiles(wc, files);
    const tAttach = Date.now();

    if (dry_run) {
      return { ok: true, dry_run: true, mode, reset_path: resetPath, selected_model, selected_effort, verified_model_button, upload_meta: uploadMeta, url: wc.getURL() };
    }

    // If continuing an existing chat, ensure any previous streaming turn has finished (Stop button gone)
    if (resetPath === "same_session" || resetPath === "load_session") {
      const stillGenerating = await this.waitForCondition(
        wc,
        `!Array.from(document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[data-testid="stop-button"]')).some(b => b.getBoundingClientRect().width > 0)`,
        8000,
        250,
        "submit:prev_turn_idle"
      ).catch(() => false);
      if (!stillGenerating) {
        throw new Error(`TURN_STILL_GENERATING: Previous response is still streaming on ${wc.getURL()}. Wait or fetch it before sending a follow-up.`);
      }
    }

    const prevAssistantCount = await wc
      .executeJavaScript(`document.querySelectorAll('[data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]').length`, true)
      .catch(() => 0);

    await wc.focus();
    await wc.executeJavaScript(
      `(() => {
        const ed = document.querySelector('form div.ProseMirror[contenteditable="true"][role="textbox"], form div.ProseMirror[contenteditable="true"]');
        if (!ed) return false;
        ed.scrollIntoView({ block: 'center' });
        ed.click();
        ed.focus();
        if ((ed.innerText || '').trim().length > 0) {
          document.execCommand('selectAll', false, null);
          document.execCommand('delete', false, null);
        }
        return true;
      })()`,
      true
    );
    await delay(120);
    await wc.insertText(String(prompt));
    await delay(250);

    await wc.executeJavaScript(
      `(() => {
        const ed = document.querySelector('form div.ProseMirror[contenteditable="true"]');
        if (!ed) return false;
        if ((ed.innerText || '').trim().length === 0) {
          ed.focus();
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, ${JSON.stringify(String(prompt))});
        }
        ed.dispatchEvent(new Event('input', { bubbles: true }));
        return (ed.innerText || '').trim().length > 0;
      })()`,
      true
    );
    await delay(200);

    const clickedSend = await this.waitForCondition(
      wc,
      `(() => {
        const candidates = [
          document.querySelector('button[data-testid="send-button"]'),
          document.querySelector('button[aria-label="Send"][type="submit"]'),
          document.querySelector('button[aria-label*="Send" i][type="submit"]'),
          document.querySelector('button[aria-label*="Gửi" i][type="submit"]'),
          ...Array.from(document.querySelectorAll('form button[type="submit"]')).filter(b => {
            const aria = (b.getAttribute('aria-label') || '').toLowerCase();
            return !/add|attach|dictat|voice|thêm|đính kèm|đọc chính tả|giọng nói|model|mô hình/.test(aria);
          }),
        ].filter(Boolean);
        for (const btn of candidates) {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
          btn.click();
          return true;
        }
        return false;
      })()`,
      12000,
      150,
      "submit:send_button"
    ).catch(() => false);

    if (!clickedSend) {
      // Fallback: if ProseMirror clearly has our prompt text and no Stop button, submit via trusted Enter key
      const editorLen = await wc
        .executeJavaScript(`(document.querySelector('form div.ProseMirror[contenteditable="true"]')?.innerText || '').trim().length`, true)
        .catch(() => 0);
      if (editorLen > 0) {
        await wc.focus();
        wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
        wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
        await delay(400);
      } else {
        throw new Error(`Timed out after 12000ms waiting for [submit:send_button] (editor_len=0, url=${wc.getURL()})`);
      }
    }

    const turnStarted = await this.waitForCondition(
      wc,
      `document.querySelectorAll('[data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]').length > ${prevAssistantCount} || /\\/c\\/[a-zA-Z0-9_-]+/.test(location.pathname) || Boolean(document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[data-testid="stop-button"]'))`,
      8000,
      150,
      "submit:turn_started"
    ).catch(() => false);

    // Wait briefly for new-chat URL to settle from / or /c/local-chatgpt%3A... to real server /c/<uuid>
    if (!/\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(wc.getURL() || "")) {
      await this.waitForCondition(
        wc,
        `!/local-chatgpt/i.test(location.pathname) && /\\/c\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(location.pathname)`,
        8000,
        200,
        "submit:chat_url"
      ).catch(() => false);
    }

    // Auto-recover if ChatGPT frontend silently hung after Send (stayed on root with no new assistant turn and no /c/<uuid>)
    const curUrlAfterSend = wc.getURL() || "";
    const hasServerConv = /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(curUrlAfterSend);
    const isSilentFrontendStall = !chat_url && !continue_chat && !project && _retryAttempt < 2 && !turnStarted && !hasServerConv;
    if (isSilentFrontendStall) {
      await win.loadURL(this.appUrl).catch(() => {});
      await delay(2000);
      return this._submitInternal({ prompt, mode, files, model, effort, project, chat_url, continue_chat, dry_run, _retryAttempt: _retryAttempt + 1 });
    }

    const tSubmit = Date.now();
    const jobId = crypto.randomUUID();
    const chatUrl = wc.getURL();
    this.jobs.set(jobId, { id: jobId, mode, chatUrl, prevAssistantCount, createdAt: tSubmit });
    this._pruneJobs();
    this.lastTaskFinishedAt = tSubmit;
    upsertSession({
      job_id: jobId,
      provider: "chatgpt",
      mode,
      model: selected_model || model || "",
      effort: selected_effort || effort || "",
      project: project || "",
      chat_url: chatUrl,
      status: "submitted",
      prompt_preview: String(prompt || "").replace(/\s+/g, " ").trim().slice(0, 140),
    });

    return {
      ok: true,
      job_id: jobId,
      mode,
      chat_url: chatUrl,
      reset_path: resetPath,
      turn_started: Boolean(turnStarted),
      prev_assistant_count: prevAssistantCount,
      selected_model,
      selected_effort,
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

  async _probeDeepResearchFrames(webContents) {
    const out = { hasIframe: false, hasExport: false, hasStop: false, textLen: 0, text: "" };
    try {
      const hasDrHost = await webContents
        .executeJavaScript(
          `Boolean(document.querySelector('iframe[title*="Deep research" i], iframe[src*="web-sandbox.oaiusercontent.com"]'))`,
          true
        )
        .catch(() => false);
      out.hasIframe = hasDrHost;

      const frames = [];
      const collect = (frame, parentUrl = "") => {
        for (const child of frame.frames || []) {
          frames.push({ frame: child, url: child.url || "", parentUrl });
          collect(child, child.url || parentUrl);
        }
      };
      collect(webContents.mainFrame, webContents.mainFrame.url || "");

      for (const item of frames) {
        const isSkybridge =
          item.url.includes("web-sandbox.oaiusercontent.com") ||
          item.parentUrl.includes("web-sandbox.oaiusercontent.com");
        if (!isSkybridge) continue;
        out.hasIframe = true;

        const res = await item.frame
          .executeJavaScript(
            `(() => {
              const raw = (document.body?.innerText || '').trim();
              if (!raw) return null;
              // Strip leading animated citation/search digit roll ("Research completed in ... 0\\n1\\n... citations · ... searches\\n")
              const cleaned = raw
                .replace(/^(?:Research completed in[^\\n]*\\n)?(?:(?:\\d\\s*\\n){5,}\\s*(?:citations?|searches?|sources?)(?:\\s*·\\s*)?\\n*)+/i, '')
                .trim();
              const btns = Array.from(document.querySelectorAll('button'));
              const hasExport = btns.some(b => /export|expand|copy table|xuất|mở rộng|sao chép/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
              const hasStop = btns.some(b => !b.disabled && /^(stop|cancel|dừng|hủy)/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
              return { hasExport, hasStop, textLen: cleaned.length, text: cleaned };
            })()`,
            true
          )
          .catch(() => null);

        if (res && res.textLen >= out.textLen) {
          out.hasExport = out.hasExport || res.hasExport;
          out.hasStop = res.hasStop;
          out.textLen = res.textLen;
          out.text = res.text;
        }
      }
    } catch {}
    return out;
  }

  async waitGenerationIdle(webContents, timeoutMs, mode = "chat", prevAssistantCount = 0) {
    const tStart = Date.now();
    const deadline = tStart + timeoutMs;
    const minCount = Math.max(0, Number(prevAssistantCount) || 0);
    let sawActive = false;
    let lastLen = 0;
    let stableCount = 0;
    let mainDoneWithoutDrSince = 0;
    await delay(1000);

    while (Date.now() < deadline) {
      await this.assertNotBlocked(webContents);
      const probe = await webContents.executeJavaScript(
        `(() => {
          const isVis = (el) => {
            if (!el) return false;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const stop = Array.from(document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[data-testid="stop-button"]')).find(isVis);
          const turns = Array.from(document.querySelectorAll('[data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]'));
          const hasNew = turns.length > ${minCount};
          const lastTurn = turns.length ? turns[turns.length - 1] : null;
          const groupComplete = Boolean(
            (lastTurn && (lastTurn.closest('[data-talvt-turn-state="complete"]') || lastTurn.querySelector('[data-talvt-turn-state="complete"]'))) ||
            document.querySelector('div[data-testid="generated-image-gallery"] img[src], button[data-testid="generated-image-preview"] img[src]')
          );
          const hasActionBtns = Boolean(
            (lastTurn && lastTurn.querySelector('div.turn-action-controls button, button[data-testid="copy-turn-action-button"], button[aria-label="Copy"], button[aria-label="Sao chép"], button[aria-label="Copy image"], button[aria-label="Sao chép hình ảnh"]')) ||
            document.querySelector('button[aria-label="Copy image"], button[aria-label="Sao chép hình ảnh"]')
          );
          const bodyEl = lastTurn ? (lastTurn.querySelector('[data-markdown-text-style="assistant-message"], [data-response-body]') || lastTurn) : null;
          const len = bodyEl ? (bodyEl.innerText || '').trim().length : 0;
          const allGenImgs = Array.from(document.querySelectorAll('div[data-testid="generated-image-gallery"] img[src], button[data-testid="generated-image-preview"] img[src]'))
            .filter(img => img.complete && img.naturalWidth > 64);
          const hasImg = allGenImgs.length > 0;

          if (stop) return { state: 'generating', len, hasImg };
          if ((hasNew || ${minCount} === 0 || hasImg) && (groupComplete || hasActionBtns || hasImg) && (len > 0 || hasImg)) {
            return { state: 'done', len, hasImg, groupComplete, hasActionBtns };
          }
          return { state: 'pending', len, hasImg };
        })()`,
        true
      );

      if (mode === "deep_research") {
        const dr = await this._probeDeepResearchFrames(webContents);
        if (dr.hasIframe) {
          mainDoneWithoutDrSince = 0;
          if (dr.hasStop || !dr.hasExport || dr.textLen < 400) {
            sawActive = true;
            stableCount = 0;
            lastLen = dr.textLen;
          } else {
            if (dr.textLen === lastLen) stableCount++;
            else {
              lastLen = dr.textLen;
              stableCount = 0;
            }
            if (stableCount >= 2) {
              await delay(400);
              return { state: "done", len: dr.textLen, hasImg: false, deepResearchIframe: true };
            }
          }
          await delay(2500);
          continue;
        }
        // If no Deep Research iframe mounted yet, wait up to 35s after stub turn completes before assuming clarifying question
        if (probe.state === "done") {
          if (!mainDoneWithoutDrSince) mainDoneWithoutDrSince = Date.now();
          if (Date.now() - mainDoneWithoutDrSince >= 35000) {
            return { ...probe, deepResearchIframe: false };
          }
          await delay(2000);
          continue;
        }
      }

      if (probe.state === "generating") {
        sawActive = true;
        stableCount = 0;
        lastLen = probe.len;
      } else if (probe.state === "done") {
        if (probe.len === lastLen) stableCount++;
        else {
          lastLen = probe.len;
          stableCount = 0;
        }
        const needed = mode === "deep_research" ? 3 : 2;
        if (stableCount >= needed && (sawActive || Date.now() - tStart > 2000 || probe.groupComplete)) {
          await delay(400);
          return probe;
        }
      }
      await delay(mode === "deep_research" ? 2000 : 1000);
    }
    throw new Error(`ChatGPT generation timed out after ${Math.round(timeoutMs / 1000)}s (saw_active=${sawActive}, last_len=${lastLen})`);
  }

  async _extractImagesFromLastTurn(wc, outDir) {
    const blobs = await wc.executeJavaScript(
      `(async () => {
        const galleries = Array.from(document.querySelectorAll('div[data-testid="generated-image-gallery"]'));
        const scope = galleries.length ? galleries[galleries.length - 1] : document;
        const imgs = Array.from(scope.querySelectorAll('button[data-testid="generated-image-preview"] img[src], img[alt^="Generated image"], img[src^="blob:"]'))
          .filter(img => img.naturalWidth > 64);
        const out = [];
        const seen = new Set();
        for (const img of imgs) {
          if (seen.has(img.src)) continue;
          seen.add(img.src);
          try {
            const resp = await fetch(img.src);
            const ct = resp.headers.get('content-type') || 'image/png';
            const buf = await resp.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
              bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            }
            out.push({ b64: btoa(bin), contentType: ct });
          } catch {}
        }
        return out;
      })()`,
      true
    );

    if (!Array.isArray(blobs) || blobs.length === 0) return null;
    fs.mkdirSync(outDir, { recursive: true });
    const saved = [];
    for (let i = 0; i < blobs.length; i++) {
      const ext = blobs[i].contentType.includes("webp") ? "webp" : blobs[i].contentType.includes("jpeg") ? "jpg" : "png";
      const dest = path.join(outDir, `chatgpt_image_${Date.now()}_${i + 1}.${ext}`);
      const buf = Buffer.from(blobs[i].b64, "base64");
      fs.writeFileSync(dest, buf);
      saved.push({ file_path: dest, size_bytes: buf.length });
    }
    return saved.length === 1 ? saved[0] : { file_path: saved[0].file_path, size_bytes: saved[0].size_bytes, files: saved };
  }

  async _collectInternal({ job_id, chat_url, mode = "chat", output_dir = "", timeout_sec = 180 }) {
    const t0 = Date.now();
    const outDir = output_dir ? path.resolve(output_dir) : this.defaultOutDir;
    const timeoutMs = Math.max(10, Number(timeout_sec) || 180) * 1000;

    const job = job_id ? this.jobs.get(job_id) : null;
    const targetUrl = chat_url || (job && job.chatUrl) || "";
    const effMode = (job && job.mode) || mode;
    const prevAssistantCount = (job && Number(job.prevAssistantCount)) || 0;

    const win = this.ensureMainWindow({ show: false });
    const wc = win.webContents;

    if (targetUrl && targetUrl.replace(/\/$/, "") !== this.appUrl.replace(/\/$/, "") && wc.getURL().replace(/\/$/, "") !== targetUrl.replace(/\/$/, "")) {
      await win.loadURL(targetUrl);
      await delay(1500);
    }
    await this._ensureSignedIn(win);

    let idleMeta;
    try {
      idleMeta = await this.waitGenerationIdle(wc, timeoutMs, effMode, prevAssistantCount);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timed out/i.test(msg)) {
        const curUrl = wc.getURL() || targetUrl;
        const convId = extractConversationId(curUrl);
        upsertSession({
          job_id: job_id || undefined,
          provider: "chatgpt",
          mode: effMode,
          chat_url: curUrl,
          status: "timed_out",
        });
        await this.flushSession();
        return {
          ok: false,
          timed_out: true,
          status: "in_progress",
          provider: "chatgpt",
          mode: effMode,
          job_id: job_id || null,
          chat_url: curUrl,
          conversation_id: convId || null,
          collect_elapsed_ms: Date.now() - t0,
          error: msg,
          resume_hint: convId
            ? `ai-cli fetch ${convId} --out-md output.md`
            : `ai-cli chatgpt collect --chat-url "${curUrl}" --mode ${effMode} --out-md output.md`,
        };
      }
      throw err;
    }

    let artifact = {};
    if (effMode === "image" || idleMeta.hasImg) {
      const imgArt = await this._extractImagesFromLastTurn(wc, outDir);
      if (imgArt) artifact = imgArt;
    }

    const mainText = await wc.executeJavaScript(
      `(() => {
        const turns = Array.from(document.querySelectorAll('[data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]'));
        if (!turns.length) return '';
        const last = turns[turns.length - 1];
        const body = last.querySelector('[data-markdown-text-style="assistant-message"], [data-response-body]') || last;
        return (body.innerText || '').trim();
      })()`,
      true
    );

    let text = mainText;
    let deepResearchIframe = false;
    let textSource = "dom";
    if (effMode === "deep_research") {
      const dr = await this._probeDeepResearchFrames(wc);
      if (dr.textLen > mainText.length) {
        text = dr.text;
        deepResearchIframe = true;
        textSource = "deep_research_iframe";
      }
    } else if (effMode === "chat" || effMode === "search") {
      // Hybrid pure-Markdown pull: preserves exact code fences, bold, tables & links from conversation JSON!
      const idMatch = (wc.getURL() || "").match(/\/c\/([0-9a-f-]{36})/i);
      if (idMatch) {
        const apiConv = await this._fetchApiJson(wc, `/backend-api/conversation/${idMatch[1]}`).catch(() => null);
        if (apiConv && apiConv.ok && apiConv.data) {
          const turns = this._extractMarkdownFromConversationJson(apiConv.data);
          const merged = this._mergeLastTurnAssistant(turns);
          if (merged.text && merged.text.length >= Math.floor(mainText.length * 0.6)) {
            text = merged.text;
            textSource = "hybrid_api_markdown";
          }
        }
      }
    }

    if (effMode === "deep_research" && text) {
      fs.mkdirSync(outDir, { recursive: true });
      const dest = path.join(outDir, `chatgpt_deep_research_${Date.now()}.md`);
      fs.writeFileSync(dest, text, "utf-8");
      artifact = {
        ...artifact,
        file_path: dest,
        size_bytes: Buffer.byteLength(text, "utf-8"),
        char_count: text.length,
        deep_research_iframe: deepResearchIframe,
        text_source: textSource,
        preview: text.slice(0, 600),
      };
    } else if (!artifact.file_path || text) {
      artifact = { ...artifact, text, text_source: textSource };
    }

    const finalUrl = wc.getURL();
    if (job) job.chatUrl = finalUrl;
    this.totalJobsCompleted++;
    this.lastTaskFinishedAt = Date.now();
    upsertSession({
      job_id: job_id || undefined,
      provider: "chatgpt",
      mode: effMode,
      chat_url: finalUrl,
      status: "completed",
      file_path: artifact.file_path || undefined,
    });

    await this.flushSession();
    await this.purgeMemory({ clearHttpCache: false, evict: false });
    await this._checkMemoryHealthAfterTask();
    const memory = this.getMemoryMetrics();

    return {
      ok: true,
      mode: effMode,
      chat_url: finalUrl,
      collect_elapsed_ms: Date.now() - t0,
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
      if (submitted.dry_run) return submitted;
      const collected = await this._collectInternal({
        job_id: submitted.job_id,
        chat_url: submitted.chat_url,
        mode: params.mode || "chat",
        output_dir: params.output_dir || "",
        timeout_sec: params.timeout_sec || 180,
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

  listVoices() {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const win = this.ensureMainWindow({ show: false });
      const wc = await this._ensureChatGPTOrigin(win);
      const r = await this._fetchApiJson(wc, "/backend-api/settings/voices");
      if (!r.ok || !r.data) throw new Error(`Failed to list ChatGPT voices (${r.status}): ${r.error || "unknown"}`);
      const voices = Array.isArray(r.data.voices)
        ? r.data.voices.map((v) => ({ voice: v.voice, name: v.name, description: v.description || "" }))
        : [];
      return { ok: true, provider: "chatgpt", elapsed_ms: Date.now() - t0, count: voices.length, voices };
    });
  }

  synthesize({ text = "", chat_url = "", message_id = "", voice = "glimmer", format = "mp3", output_path = "", timeout_sec = 90 } = {}) {
    return this._enqueue(async () => {
      const t0 = Date.now();
      const fmt = String(format || "mp3").toLowerCase() === "aac" ? "aac" : "mp3";
      const voiceId = String(voice || "glimmer").trim().toLowerCase();
      let win = this.ensureMainWindow({ show: false });
      let wc = await this._ensureChatGPTOrigin(win);

      let convId = "";
      let msgId = String(message_id || "").trim();
      let targetUrl = String(chat_url || "").trim();

      // If no existing chat_url is provided, create 1 ultra-fast verbatim turn on gpt-5.6-sol + instant
      if (!targetUrl && !msgId) {
        const rawText = String(text || "").trim();
        if (!rawText) throw new Error("Provide either 'text' or 'chat_url' for ChatGPT TTS");
        const verbatimPrompt =
          "Repeat the EXACT text below verbatim (100% identical words, punctuation, and language). Do NOT add any greeting, intro, quotes, explanation, or extra characters:\n\n" +
          rawText;
        const sub = await this._submitInternal({
          prompt: verbatimPrompt,
          mode: "chat",
          model: "gpt-5.6-sol",
          effort: "instant",
        });
        const col = await this._collectInternal({
          job_id: sub.job_id,
          chat_url: sub.chat_url,
          mode: "chat",
          timeout_sec: Math.min(90, Number(timeout_sec) || 90),
        });
        if (!col || !col.ok) throw new Error(`ChatGPT verbatim TTS turn failed: ${col?.error || "unknown"}`);
        targetUrl = col.chat_url || sub.chat_url;
        // Re-acquire live webContents in case post-task memory health recycled the renderer
        win = this.ensureMainWindow({ show: false });
        wc = await this._ensureChatGPTOrigin(win);
      }

      const idMatch = targetUrl.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (!idMatch) throw new Error("Could not resolve ChatGPT conversation UUID for TTS");
      convId = idMatch[1];

      // Resolve final eligible assistant message_id (end_turn !== false) via Hybrid API (with brief retry for fresh chats)
      if (!msgId) {
        let conv = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) {
            await delay(600 * attempt);
            win = this.ensureMainWindow({ show: false });
            wc = await this._ensureChatGPTOrigin(win);
          }
          conv = await this._fetchApiJson(wc, `/backend-api/conversation/${convId}`);
          if (conv && conv.ok && conv.data) break;
          if (conv && conv.status && conv.status !== 404 && conv.status !== 429 && conv.status !== 500 && conv.status !== 502 && conv.status !== 503) break;
        }
        if (!conv || !conv.ok || !conv.data) {
          throw new Error(`Failed to fetch conversation ${convId} (${conv?.status ?? 0}): ${conv?.error || "unknown"}`);
        }
        let cur = conv.data.current_node;
        const guard = new Set();
        while (cur && conv.data.mapping && conv.data.mapping[cur] && !guard.has(cur)) {
          guard.add(cur);
          const m = conv.data.mapping[cur].message;
          const parts = Array.isArray(m?.content?.parts) ? m.content.parts.filter((p) => typeof p === "string").join(" ").trim() : "";
          if (m?.author?.role === "assistant" && m?.end_turn !== false && parts.length > 0) {
            msgId = m.id;
            break;
          }
          cur = conv.data.mapping[cur].parent;
        }
        if (!msgId) throw new Error(`No eligible final assistant message found in conversation ${convId}`);
      }

      // Stream full audio from /backend-api/synthesize using Bearer token
      const token = await this._getAccessToken(wc);
      if (!token) throw new Error("AUTH_REQUIRED: Could not obtain ChatGPT access token");

      const synthUrl = `/backend-api/synthesize?message_id=${encodeURIComponent(msgId)}&conversation_id=${encodeURIComponent(convId)}&voice=${encodeURIComponent(voiceId)}&format=${encodeURIComponent(fmt)}`;
      const audioRes = await wc.executeJavaScript(
        `(async () => {
          const r = await fetch(${JSON.stringify(synthUrl)}, {
            headers: { Authorization: 'Bearer ' + ${JSON.stringify(token)} },
            credentials: 'include',
          });
          if (!r.ok) {
            const txt = await r.text().catch(() => '');
            return { ok: false, status: r.status, error: txt.slice(0, 300) };
          }
          const ct = r.headers.get('content-type') || '';
          const buf = await r.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          return { ok: true, status: r.status, ct, bytes: bytes.length, b64: btoa(bin) };
        })()`,
        true
      );

      if (!audioRes || !audioRes.ok || !audioRes.b64) {
        throw new Error(`ChatGPT synthesize failed (${audioRes?.status || 0}): ${audioRes?.error || "unknown"}`);
      }

      const buf = Buffer.from(audioRes.b64, "base64");
      const outDir = this.defaultOutDir || path.join(app.getPath("temp"), "ai-web-shell", "tts");
      const finalPath = output_path ? path.resolve(output_path) : path.join(outDir, `chatgpt_tts_${voiceId}_${Date.now()}.${fmt}`);
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      fs.writeFileSync(finalPath, buf);

      return {
        ok: true,
        provider: "chatgpt",
        cost_usd: 0,
        voice: voiceId,
        format: fmt,
        conversation_id: convId,
        message_id: msgId,
        chat_url: targetUrl,
        file_path: finalPath,
        bytes: buf.length,
        elapsed_ms: Date.now() - t0,
      };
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
    return { closed: this.jobs.delete(jobId), job_id: jobId };
  }

  async disposeAll() {
    this.quitting = true;
    this._stopMaintenanceLoop();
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

module.exports = { ChatGPTWorkerManager };

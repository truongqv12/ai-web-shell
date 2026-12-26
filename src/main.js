const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell, clipboard } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { WorkerManager: GeminiWorkerManager } = require("./providers/gemini_manager");
const { ChatGPTWorkerManager } = require("./providers/chatgpt_manager");
const { AIStudioTTSManager } = require("./providers/aistudio_tts_manager");
const { ColabRuntimeManager } = require("./providers/colab_manager");
const { GEMINI_APP_URL } = require("./providers/gemini_selectors");
const { CHATGPT_HOME_URL } = require("./providers/chatgpt_selectors");
const { startLoopbackServer } = require("./loopback_server");
const { AccountRegistry, DEFAULT_ACCOUNT } = require("./account_registry");
const { ProviderPool } = require("./provider_pool");
const { loginWithChrome, finishActiveChromeLogin, cancelActiveChromeLogin, findChromeExecutable } = require("./chrome_login");

function logCrash(tag, err) {
  try {
    const dir = app.getPath("userData");
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, "crash.log");
    try {
      if (fs.existsSync(fp) && fs.statSync(fp).size > 512 * 1024) fs.truncateSync(fp, 0);
    } catch {}
    const msg = err instanceof Error ? err.stack || err.message : typeof err === "object" ? JSON.stringify(err) : String(err);
    fs.appendFileSync(fp, `[${new Date().toISOString()}] [${tag}] ${msg}\n`, "utf-8");
  } catch {}
}

process.on("uncaughtException", (err) => logCrash("uncaughtException", err));
process.on("unhandledRejection", (reason) => logCrash("unhandledRejection", reason));

const LOOPBACK_PORT = Number(process.env.AI_SHELL_PORT || 19450);
const DEFAULT_OUT_DIR =
  process.env.AI_OUTPUT_DIR ||
  (app.isPackaged ? path.join(path.dirname(process.execPath), "outputs") : path.join(path.dirname(__dirname), "outputs"));
const START_HIDDEN = process.argv.includes("--hidden");

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");

if (process.env.AI_DISABLE_GPU === "1" || process.argv.includes("--disable-gpu")) {
  app.disableHardwareAcceleration();
}

const chromeVer = process.versions.chrome || "135.0.0.0";
app.userAgentFallback = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let tray = null;
  let loopback = null;
  let signInWin = null;
  let gracefulQuitInProgress = false;

  const sharedOpts = {
    maxTrackedJobs: envNum("AI_MAX_TRACKED_JOBS", 100),
    maxTurnsBeforeRecycle: envNum("AI_MAX_TURNS_RECYCLE", 20),
    maxRendererMb: envNum("AI_MAX_RENDERER_MB", 650),
    idlePurgeMs: envNum("AI_IDLE_PURGE_MS", 5 * 60 * 1000),
    idleEvictMs: envNum("AI_IDLE_EVICT_MS", 120 * 60 * 1000),
    maintenanceIntervalMs: envNum("AI_MAINTENANCE_MS", 60 * 1000),
  };

  // Output dir per account: "main" keeps the legacy folder (outputs/gemini), others get outputs/gemini@<acc>
  const outDirFor = (sub, account) => path.join(DEFAULT_OUT_DIR, account === DEFAULT_ACCOUNT ? sub : `${sub}@${account}`);
  const titleSuffix = (account) => (account === DEFAULT_ACCOUNT ? "" : ` [${account}]`);

  let registry = null;
  let pool = null;

  function createPool() {
    registry = new AccountRegistry(app.getPath("userData"));
    pool = new ProviderPool(registry, {
      gemini: ({ account, partition }) => {
        const m = new GeminiWorkerManager(partition, outDirFor("gemini", account), envNum("GEMINI_MIN_INTERVAL_MS", 4000), {
          ...sharedOpts,
          appUrl: process.env.GEMINI_APP_URL_OVERRIDE || "",
        });
        m.windowTitle = `Gemini Clean Shell${titleSuffix(account)}`;
        return m;
      },
      chatgpt: ({ account, partition }) => {
        const m = new ChatGPTWorkerManager(partition, outDirFor("chatgpt", account), envNum("CHATGPT_MIN_INTERVAL_MS", 3000), {
          ...sharedOpts,
          appUrl: process.env.CHATGPT_APP_URL_OVERRIDE || "",
        });
        m.windowTitle = `ChatGPT Clean Shell${titleSuffix(account)}`;
        return m;
      },
      aistudio: ({ account, partition }) => {
        const m = new AIStudioTTSManager(partition, outDirFor("tts", account), envNum("AISTUDIO_MIN_INTERVAL_MS", 3500), { ...sharedOpts });
        m.windowTitle = `AI Studio${titleSuffix(account)}`;
        return m;
      },
      colab: ({ account, partition }) => {
        return new ColabRuntimeManager(partition, outDirFor("colab", account), { accountName: account });
      },
    });
    // Eagerly create default-account managers (windows stay lazy) — same behaviour as before multi-account.
    for (const p of ["gemini", "chatgpt", "aistudio"]) pool.get(p);
    return pool;
  }

  function openSignInDialog() {
    if (signInWin && !signInWin.isDestroyed()) {
      signInWin.show();
      signInWin.focus();
      return;
    }
    signInWin = new BrowserWindow({
      width: 700,
      height: 580,
      title: "AI Web Shell — Đăng nhập & Nạp Cookie",
      webPreferences: {
        preload: path.join(__dirname, "sign_in_preload.js"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    signInWin.on("closed", () => {
      signInWin = null;
    });
    signInWin.loadFile(path.join(__dirname, "sign_in.html"));
  }

  async function gracefulQuit() {
    if (gracefulQuitInProgress) return;
    gracefulQuitInProgress = true;
    if (signInWin && !signInWin.isDestroyed()) {
      try {
        signInWin.destroy();
      } catch {}
      signInWin = null;
    }
    if (pool) await pool.disposeAll();
    if (loopback && loopback.server) {
      try {
        loopback.server.close();
      } catch {}
    }
    if (tray && !tray.isDestroyed()) {
      try {
        tray.destroy();
      } catch {}
      tray = null;
    }
    app.exit(0);
  }

  ipcMain.handle("shell:open-external", (_e, provider) =>
    shell.openExternal(provider === "chatgpt" ? CHATGPT_HOME_URL : GEMINI_APP_URL)
  );
  ipcMain.handle("shell:show-provider", (_e, provider, account) => {
    const mgr = pool.get(provider, account || "");
    mgr.ensureMainWindow({ show: true });
    return { ok: true, provider, account: mgr.accountName };
  });
  ipcMain.handle("shell:import-cookies", async (_e, provider, rawInput, account) => {
    const mgr = pool.get(provider, account || "");
    const res = await mgr.importCookies(rawInput, true);
    return { ...res, account: mgr.accountName };
  });
  ipcMain.handle("shell:list-accounts", () => registry.list());
  ipcMain.handle("shell:add-account", (_e, provider, name, label) => {
    const r = registry.add(provider, name, { label: label || "" });
    rebuildTrayMenu();
    return r;
  });
  ipcMain.handle("shell:remove-account", async (_e, provider, name, purgeData) => {
    const resolved = registry.resolve(provider, name);
    await cancelActiveChromeLogin(resolved.family, resolved.name).catch(() => {});
    const disposed = await pool.disposeFamilyAccount(resolved.family, resolved.name);
    const r = registry.remove(provider, name);
    let purged = false;
    if (purgeData !== false) purged = await pool.clearPartitionData(r.partition);
    if (loopback && loopback.openai) {
      loopback.openai.clearCooldowns?.();
      loopback.openai.clearPrefixCache?.();
    }
    rebuildTrayMenu();
    return { ok: true, ...r, disposed_instances: disposed, data_purged: purged };
  });
  ipcMain.handle("shell:default-account", (_e, provider, name) => {
    const r = registry.setDefault(provider, name);
    rebuildTrayMenu();
    return { ok: true, ...r };
  });
  ipcMain.handle("shell:clear-account-session", async (_e, provider, name) => {
    const resolved = registry.resolve(provider, name || "");
    const disposed = await pool.disposeFamilyAccount(resolved.family, resolved.name);
    const purged = await pool.clearPartitionData(resolved.partition);
    if (loopback && loopback.openai) {
      loopback.openai.clearCooldowns?.();
      loopback.openai.clearPrefixCache?.();
    }
    rebuildTrayMenu();
    return { ok: true, account: resolved.name, family: resolved.family, disposed_instances: disposed, data_purged: purged };
  });
  ipcMain.handle("shell:chrome-info", () => ({ chrome: findChromeExecutable() || "" }));
  ipcMain.handle("shell:chrome-login", async (_e, provider, account) => {
    const p = provider === "chatgpt" ? "chatgpt" : "gemini";
    const acc = registry.resolve(p, account || "");
    const mgr = pool.get(p, acc.name);
    const r = await loginWithChrome({
      family: acc.family,
      account: acc.name,
      importCookies: (cookies) => mgr.importCookies(cookies, true),
    });
    registry.touch(p, acc.name);
    rebuildTrayMenu();
    return r;
  });
  ipcMain.handle("shell:chrome-login-finish", (_e, provider, account) => {
    const p = provider === "chatgpt" ? "chatgpt" : "gemini";
    const acc = registry.resolve(p, account || "");
    return finishActiveChromeLogin(acc.family, acc.name);
  });
  ipcMain.handle("shell:chrome-login-cancel", (_e, provider, account) => {
    const p = provider === "chatgpt" ? "chatgpt" : "gemini";
    const acc = registry.resolve(p, account || "");
    return cancelActiveChromeLogin(acc.family, acc.name);
  });
  ipcMain.handle("shell:account-status", async (_e, provider, account) => {
    const p = provider === "chatgpt" ? "chatgpt" : "gemini";
    const mgr = pool.get(p, account || "");
    const st = await mgr.getStatus().catch((err) => ({ ok: false, error: String(err && err.message ? err.message : err) }));
    const { memory: _m, ...slim } = st || {};
    return { account: mgr.accountName, ...slim };
  });
  ipcMain.on("shell:close-sign-in", () => {
    if (signInWin && !signInWin.isDestroyed()) signInWin.close();
  });

  app.on("child-process-gone", (_event, details) => {
    if (details && details.reason !== "clean-exit") logCrash("child-process-gone", details);
    if (!pool) return;
    pool.forEach((mgr) => {
      try {
        mgr.recordChildProcessGone(details);
      } catch {}
    });
  });

  app.on("second-instance", (_event, argv) => {
    if (!argv.includes("--hidden")) openSignInDialog();
  });

  function applyAutostart(enabled) {
    try {
      if (process.platform === "win32" || process.platform === "darwin") {
        app.setLoginItemSettings({ openAtLogin: Boolean(enabled), args: ["--hidden"] });
      }
    } catch {}
  }

  function rebuildTrayMenu() {
    if (!tray || tray.isDestroyed() || !registry) return;
    const accounts = registry.list();
    const oaiCfg = loopback && loopback.openai ? loopback.openai.store.getConfig() : { enabled: true, autostart: false };
    const accountSubmenu = (provider, family) =>
      accounts[family].accounts.map((a) => ({
        label: `${a.name}${a.label ? ` (${a.label})` : ""}${a.is_default ? "  ★" : ""}`,
        submenu:
          provider === "aistudio"
            ? [
                {
                  label: "Show Chat Window",
                  click: () => {
                    const win = pool.get("aistudio", a.name).chat._window();
                    win.show();
                    win.focus();
                  },
                },
                { label: "Show TTS Window", click: () => pool.get("aistudio", a.name).ensureMainWindow({ show: true }) },
                {
                  label: "Hide to Tray",
                  click: () => {
                    const mgr = pool.peek("aistudio", a.name);
                    mgr?.hideMainWindow();
                    if (mgr?._chat?.chatWindow && !mgr._chat.chatWindow.isDestroyed()) mgr._chat.chatWindow.hide();
                  },
                },
              ]
            : [
                { label: "Show Window", click: () => pool.get(provider, a.name).ensureMainWindow({ show: true }) },
                { label: "Hide to Tray", click: () => pool.peek(provider, a.name)?.hideMainWindow() },
              ],
      }));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Sign In / Import Cookies (Gemini & ChatGPT)", click: () => openSignInDialog() },
        { type: "separator" },
        {
          label: `OpenAI API: ${oaiCfg.enabled ? "ON" : "OFF"} (127.0.0.1:${LOOPBACK_PORT}/v1)`,
          type: "checkbox",
          checked: Boolean(oaiCfg.enabled),
          click: (item) => {
            if (loopback && loopback.openai) {
              loopback.openai.store.setConfig({ enabled: Boolean(item.checked) });
              rebuildTrayMenu();
            }
          },
        },
        {
          label: "Copy OpenAI API Key",
          click: () => {
            if (loopback && loopback.openai) {
              clipboard.writeText(loopback.openai.store.ensureKey());
            }
          },
        },
        {
          label: "Start with Windows (Hidden in Tray)",
          type: "checkbox",
          checked: Boolean(oaiCfg.autostart),
          click: (item) => {
            const on = Boolean(item.checked);
            if (loopback && loopback.openai) loopback.openai.store.setConfig({ autostart: on });
            applyAutostart(on);
            rebuildTrayMenu();
          },
        },
        { type: "separator" },
        { label: "Gemini Accounts", submenu: accountSubmenu("gemini", "google") },
        { label: "AI Studio Accounts", submenu: accountSubmenu("aistudio", "google") },
        { label: "ChatGPT Accounts", submenu: accountSubmenu("chatgpt", "chatgpt") },
        { type: "separator" },
        {
          label: "Warm Up Gemini + ChatGPT (Keep Ready)",
          click: () => {
            pool.get("gemini").warmUp().catch(() => {});
            pool.get("chatgpt").warmUp().catch(() => {});
          },
        },
        {
          label: "Evict All Idle Renderers (Min RAM, Keep Login)",
          click: () => {
            pool.forEach((mgr) => mgr.purgeMemory({ clearHttpCache: true, evict: true }).catch(() => {}));
          },
        },
        { label: "Quit (Flush All Cookies & Exit)", click: () => gracefulQuit() },
      ])
    );
  }

  app.whenReady().then(async () => {
    createPool();

    const icon = nativeImage.createFromPath(path.join(path.dirname(__dirname), "assets", "icon.png"));
    tray = new Tray(icon);
    tray.setToolTip("AI Web Shell (AI Studio · OpenAI /v1 · Gemini · ChatGPT · Colab GPU · TTS)");

    loopback = await startLoopbackServer({
      port: LOOPBACK_PORT,
      userDataDir: app.getPath("userData"),
      outDir: DEFAULT_OUT_DIR,
      pool,
      registry,
      getUnifiedMemory: () => pool.get("gemini").getMemoryMetrics(),
      onQuit: () => gracefulQuit(),
      onAccountsChanged: () => rebuildTrayMenu(),
      onOpenAIConfigChanged: (cfg) => {
        applyAutostart(cfg.autostart);
        rebuildTrayMenu();
      },
    });
    rebuildTrayMenu();

    // True Lazy-Load: when started with --hidden, open ZERO renderers until a provider is actually called!
    if (!START_HIDDEN) {
      openSignInDialog();
    }
  });

  app.on("window-all-closed", (e) => {
    if (!gracefulQuitInProgress) e.preventDefault();
  });

  app.on("will-quit", (e) => {
    if (!gracefulQuitInProgress) {
      e.preventDefault();
      gracefulQuit();
    }
  });
}

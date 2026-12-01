const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } = require("electron");
const path = require("node:path");
const { WorkerManager: GeminiWorkerManager } = require("./providers/gemini_manager");
const { ChatGPTWorkerManager } = require("./providers/chatgpt_manager");
const { AIStudioTTSManager } = require("./providers/aistudio_tts_manager");
const { GEMINI_APP_URL } = require("./providers/gemini_selectors");
const { CHATGPT_HOME_URL } = require("./providers/chatgpt_selectors");
const { startLoopbackServer } = require("./loopback_server");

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

  const gemini = new GeminiWorkerManager(
    "persist:gemini",
    path.join(DEFAULT_OUT_DIR, "gemini"),
    envNum("GEMINI_MIN_INTERVAL_MS", 4000),
    { ...sharedOpts, appUrl: process.env.GEMINI_APP_URL_OVERRIDE || "" }
  );
  const chatgpt = new ChatGPTWorkerManager(
    "persist:chatgpt",
    path.join(DEFAULT_OUT_DIR, "chatgpt"),
    envNum("CHATGPT_MIN_INTERVAL_MS", 3000),
    { ...sharedOpts, appUrl: process.env.CHATGPT_APP_URL_OVERRIDE || "" }
  );
  const aistudio = new AIStudioTTSManager(
    "persist:gemini",
    path.join(DEFAULT_OUT_DIR, "tts"),
    envNum("AISTUDIO_MIN_INTERVAL_MS", 3500),
    { ...sharedOpts }
  );

  const providers = { gemini, chatgpt, aistudio };

  function openSignInDialog() {
    if (signInWin && !signInWin.isDestroyed()) {
      signInWin.show();
      signInWin.focus();
      return;
    }
    signInWin = new BrowserWindow({
      width: 660,
      height: 510,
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
    await gemini.disposeAll();
    await chatgpt.disposeAll();
    await aistudio.disposeAll();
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
  ipcMain.handle("shell:show-provider", (_e, provider) => {
    const mgr = providers[provider];
    if (!mgr) throw new Error(`Unknown provider: ${provider}`);
    mgr.ensureMainWindow({ show: true });
    return { ok: true };
  });
  ipcMain.handle("shell:import-cookies", async (_e, provider, rawInput) => {
    const mgr = providers[provider];
    if (!mgr) throw new Error(`Unknown provider: ${provider}`);
    return mgr.importCookies(rawInput, true);
  });
  ipcMain.on("shell:close-sign-in", () => {
    if (signInWin && !signInWin.isDestroyed()) signInWin.close();
  });

  app.on("child-process-gone", (_event, details) => {
    gemini.recordChildProcessGone(details);
    chatgpt.recordChildProcessGone(details);
    aistudio.recordChildProcessGone(details);
  });

  app.on("second-instance", (_event, argv) => {
    if (!argv.includes("--hidden")) openSignInDialog();
  });

  app.whenReady().then(async () => {
    const icon = nativeImage.createFromPath(path.join(path.dirname(__dirname), "assets", "icon.png"));
    tray = new Tray(icon);
    tray.setToolTip("AI Web Shell (Gemini Ultra + ChatGPT Projects)");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Sign In / Import Cookies (Gemini & ChatGPT)", click: () => openSignInDialog() },
        { type: "separator" },
        { label: "Show Gemini Window", click: () => gemini.ensureMainWindow({ show: true }) },
        { label: "Hide Gemini to Tray", click: () => gemini.hideMainWindow() },
        { label: "Show ChatGPT Window", click: () => chatgpt.ensureMainWindow({ show: true }) },
        { label: "Hide ChatGPT to Tray", click: () => chatgpt.hideMainWindow() },
        { type: "separator" },
        {
          label: "Warm Up Gemini + ChatGPT (Keep Ready)",
          click: () => {
            gemini.warmUp().catch(() => {});
            chatgpt.warmUp().catch(() => {});
          },
        },
        {
          label: "Evict All Idle Renderers (Min RAM, Keep Login)",
          click: () => {
            gemini.purgeMemory({ clearHttpCache: true, evict: true }).catch(() => {});
            chatgpt.purgeMemory({ clearHttpCache: true, evict: true }).catch(() => {});
            aistudio.purgeMemory({ clearHttpCache: true, evict: true }).catch(() => {});
          },
        },
        { label: "Quit (Flush All Cookies & Exit)", click: () => gracefulQuit() },
      ])
    );

    loopback = await startLoopbackServer({
      port: LOOPBACK_PORT,
      userDataDir: app.getPath("userData"),
      providers,
      getUnifiedMemory: () => gemini.getMemoryMetrics(),
      onQuit: () => gracefulQuit(),
    });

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

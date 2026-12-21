/**
 * Two-phase login through the user's REAL Chrome/Edge — avoids Google's "This browser or app may not
 * be secure" (answer/7675428) block WITHOUT any spoofing or anti-detection flags:
 *
 *   Phase 1 (100% Genuine, Un-Automated Chrome):
 *     - Launch Chrome with a brand-new throwaway `--user-data-dir` and ZERO `--remote-debugging-port` /
 *       ZERO automation flags while the user signs in on `accounts.google.com` or `chatgpt.com`.
 *     - Because no debugger or automation protocol is attached during credential entry, passkeys, 2FA,
 *       and standard Google/OpenAI sign-in work natively as a normal supported browser.
 *     - User finishes signing in and either clicks "Đã đăng nhập xong" in AI Web Shell (which sends a
 *       graceful window close so Chrome flushes SQLite Cookies cleanly) or closes the Chrome window (`X`).
 *
 *   Phase 2 (Post-Login Offline Cookie Snapshot & Immediate Wipe):
 *     - After Phase 1 Chrome exits, briefly open the closed throwaway `--user-data-dir` headlessly on
 *       `about:blank` (`--headless=new --remote-debugging-port=0 about:blank` — zero network requests to
 *       Google/OpenAI) to export the user's cookies via CDP `Storage.getCookies`.
 *     - Import cookies (including `accounts.google.com` `__Host-1PLSID` / `LSID` + `.google.com`
 *       `__Secure-1PSID`) into the isolated Electron partition, close headless Chrome, and delete the
 *       throwaway profile directory so the app is the sole holder of the session.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const FAMILY_CONFIG = {
  google: {
    startUrl: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp",
    isSignedIn: (cookies) =>
      cookies.some((c) => (c.name === "__Secure-1PSID" || c.name === "SID") && /(^|\.)google\.com$/.test(c.domain.replace(/^\./, ""))),
    // Long-lived rotation needs the accounts.google.com LSID family
    isDurable: (cookies) => cookies.some((c) => /^(__Host-1PLSID|__Host-3PLSID|LSID)$/.test(c.name)),
    domainFilter: (d) => /(^|\.)(google\.com|youtube\.com|googleusercontent\.com)$/.test(d.replace(/^\./, "")),
  },
  chatgpt: {
    startUrl: "https://chatgpt.com/auth/login",
    isSignedIn: (cookies) =>
      cookies.some((c) => c.name.includes("next-auth.session-token") || c.name.includes("authjs.session-token")),
    isDurable: (cookies) =>
      cookies.some((c) => c.name.includes("next-auth.session-token") || c.name.includes("authjs.session-token")),
    domainFilter: (d) => /(^|\.)(chatgpt\.com|openai\.com)$/.test(d.replace(/^\./, "")),
  },
};

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findChromeExecutable() {
  const env = process.env.AI_CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  const local = process.env.LOCALAPPDATA || "";
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const candidates =
    process.platform === "win32"
      ? [
          path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge"];
  return candidates.find((p) => p && fs.existsSync(p)) || "";
}

/** Minimal CDP client over Node's built-in WebSocket (Node >= 22). */
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  open() {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket !== "function") return reject(new Error("Global WebSocket unavailable (requires Node/Electron with Node >= 22)"));
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.onopen = () => resolve(this);
      ws.onerror = (e) => reject(new Error(`CDP websocket error: ${e?.message || "connect failed"}`));
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf-8"));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || "CDP error"));
          else res(msg.result);
        }
      };
      ws.onclose = () => {
        for (const { reject: rej } of this.pending.values()) rej(new Error("CDP connection closed"));
        this.pending.clear();
      };
    });
  }
  send(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function waitDevToolsPort(profileDir, child, timeoutMs = 20000) {
  const file = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Chrome exited early (code ${child.exitCode}).`);
    try {
      const [port, wsPath] = fs.readFileSync(file, "utf-8").trim().split(/\r?\n/);
      if (port && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
    } catch {}
    await delay(250);
  }
  throw new Error("Timed out waiting for Chrome DevTools port");
}

/** Convert CDP cookie objects -> Cookie-Editor-like objects accepted by managers' importCookies(). */
function cdpToImportable(cookies) {
  const ss = { None: "no_restriction", Lax: "lax", Strict: "strict" };
  return cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    hostOnly: !String(c.domain).startsWith("."),
    path: c.path || "/",
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    session: Boolean(c.session) || !(c.expires > 0),
    expirationDate: c.expires > 0 ? c.expires : undefined,
    sameSite: ss[c.sameSite] || "unspecified",
  }));
}

async function waitExit(child, ms) {
  const deadline = Date.now() + ms;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(100);
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Ask a normal Phase-1 Chrome process to close gracefully (so it flushes SQLite Cookies WAL cleanly).
 */
async function requestGracefulChromeClose(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform === "win32" && child.pid) {
    // taskkill WITHOUT /F sends WM_CLOSE to Chrome's top-level window (same as clicking X)
    try {
      const tk = spawn("taskkill", ["/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      await new Promise((r) => tk.once("exit", r));
    } catch {}
  } else {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  if (await waitExit(child, 5000)) return true;
  try {
    child.kill();
  } catch {}
  return waitExit(child, 3000);
}

// Active interactive login sessions keyed by `${family}:${account}` (plus `"*"` latest) so UI can finish/cancel cleanly
const activeLogins = new Map();

async function finishActiveChromeLogin(family = "", account = "") {
  const key = family && account ? `${family}:${account}` : "";
  const sess = (key && activeLogins.get(key)) || [...activeLogins.values()].pop();
  if (!sess) return { ok: false, active: false };
  sess.finishedByUser = true;
  await requestGracefulChromeClose(sess.child);
  return { ok: true, active: true, family: sess.family, account: sess.account };
}

async function cancelActiveChromeLogin(family = "", account = "") {
  const key = family && account ? `${family}:${account}` : "";
  const sess = (key && activeLogins.get(key)) || [...activeLogins.values()].pop();
  if (!sess) return { ok: false, active: false };
  sess.cancelled = true;
  await requestGracefulChromeClose(sess.child);
  return { ok: true, active: true, cancelled: true, family: sess.family, account: sess.account };
}

/**
 * Phase 2: Open an already-closed throwaway profile headlessly on `about:blank` to export its cookie jar.
 */
async function snapshotCookiesFromClosedProfile(exe, profileDir) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await delay(800);
    const portFile = path.join(profileDir, "DevToolsActivePort");
    try {
      if (fs.existsSync(portFile)) fs.unlinkSync(portFile);
    } catch {}

    const child = spawn(
      exe,
      [
        `--user-data-dir=${profileDir}`,
        "--headless=new",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "about:blank",
      ],
      { stdio: "ignore", detached: false, windowsHide: true }
    );
    let cdp = null;
    try {
      const wsUrl = await waitDevToolsPort(profileDir, child, 15000);
      cdp = await new CdpClient(wsUrl).open();
      const res = await cdp.send("Storage.getCookies", {}, 10000);
      await cdp.send("Browser.close", {}, 3000).catch(() => {});
      cdp.close();
      cdp = null;
      if (!(await waitExit(child, 4000))) {
        try {
          child.kill();
        } catch {}
        await waitExit(child, 2000);
      }
      return Array.isArray(res?.cookies) ? res.cookies : [];
    } catch (err) {
      lastErr = err;
      if (cdp) {
        await cdp.send("Browser.close", {}, 2000).catch(() => {});
        cdp.close();
      }
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {}
        await waitExit(child, 2000);
      }
    }
  }
  throw lastErr || new Error("Failed to read cookies from temporary Chrome profile");
}

/**
 * @param {object} p
 * @param {"google"|"chatgpt"} p.family
 * @param {string} p.account
 * @param {(cookies: object[]) => Promise<object>} p.importCookies  imports into the Electron partition
 * @param {number} [p.timeoutSec]
 * @param {string} [p.startUrlOverride]  optional override for local tests
 * @param {(cookies: object[]) => boolean} [p.domainFilterOverride]
 * @param {(cookies: object[]) => boolean} [p.isSignedInOverride]
 */
async function loginWithChrome({
  family,
  account,
  importCookies,
  timeoutSec = 600,
  startUrlOverride = "",
  domainFilterOverride = null,
  isSignedInOverride = null,
}) {
  const cfg = FAMILY_CONFIG[family];
  if (!cfg) throw new Error(`Unsupported login family: ${family}`);
  const exe = findChromeExecutable();
  if (!exe) throw new Error("Chrome/Edge/Brave not found. Install Chrome or set AI_CHROME_PATH to chrome.exe");

  const sessionKey = `${family}:${account}`;
  if (activeLogins.has(sessionKey)) {
    throw new Error(`Đang có cửa sổ Chrome đăng nhập mở cho tài khoản '${account}'. Hãy hoàn tất hoặc đóng cửa sổ đó trước.`);
  }

  // Phase 1: Pure, un-automated Chrome window (NO --remote-debugging-port, NO automation flags!)
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `aiws-login-${family}-`));
  const phase1Args = [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-features=ChromeWhatsNewUI,SigninInterceptBubble",
    "--window-size=560,780",
    startUrlOverride || cfg.startUrl,
  ];

  const t0 = Date.now();
  const child = spawn(exe, phase1Args, { stdio: "ignore", detached: false });
  const loginState = { family, account, child, cancelled: false, finishedByUser: false };
  activeLogins.set(sessionKey, loginState);

  try {
    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 600) * 1000;
    while (child.exitCode === null && child.signalCode === null) {
      if (Date.now() >= deadline) {
        await requestGracefulChromeClose(child);
        throw new Error(`Hết thời gian chờ đăng nhập (${Math.round(timeoutSec)}s).`);
      }
      await delay(250);
    }

    if (loginState.cancelled) {
      throw new Error("Đã hủy đăng nhập bằng Chrome.");
    }

    // Give Chrome's Network Service utility process ~650ms to finish flushing & unlocking Cookies SQLite WAL
    await delay(650);

    // Phase 2: Offline cookie snapshot on about:blank
    const allCookies = await snapshotCookiesFromClosedProfile(exe, profileDir);
    const domainFilter = domainFilterOverride || cfg.domainFilter;
    const isSignedIn = isSignedInOverride || cfg.isSignedIn;
    const finalCookies = allCookies.filter((c) => domainFilter(c.domain));

    if (!isSignedIn(finalCookies)) {
      throw new Error(
        "Chưa thấy phiên đăng nhập trong Chrome (hãy đăng nhập xong cho tới khi trang Gemini/ChatGPT hiện ra rồi mới bấm 'Đã đăng nhập xong' hoặc đóng Chrome)."
      );
    }

    const importRes = await importCookies(cdpToImportable(finalCookies));
    const durable = cfg.isDurable(finalCookies);
    return {
      ok: Boolean(importRes && (importRes.signed_in ?? importRes.ok ?? true)),
      family,
      account,
      browser: path.basename(exe),
      cookies_synced: finalCookies.length,
      durable,
      warning: durable
        ? undefined
        : "No accounts.google.com LSID cookie captured — session may be short-lived. Retry login and wait until Gemini fully loads.",
      elapsed_ms: Date.now() - t0,
      import_result: importRes,
    };
  } finally {
    activeLogins.delete(sessionKey);
    if (child.exitCode === null && child.signalCode === null) {
      await requestGracefulChromeClose(child).catch(() => {});
    }
    // Wipe the throwaway profile so the session lives ONLY inside AI Web Shell
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 350 });
    } catch {}
  }
}

module.exports = {
  loginWithChrome,
  finishActiveChromeLogin,
  cancelActiveChromeLogin,
  findChromeExecutable,
  cdpToImportable,
  CdpClient,
  FAMILY_CONFIG,
};

/**
 * One-click login through the user's REAL Chrome/Edge — same philosophy as the manual
 * "Incognito + accounts.google.com/robots.txt" cookie trick, just automated:
 *
 *   1. Launch Chrome with a brand-new THROWAWAY profile (equivalent to an Incognito window)
 *      and --remote-debugging-port=0 (allowed for non-default profiles on Chrome 136+).
 *   2. User signs in normally (passkeys, 2FA, password manager all work; no "insecure browser" block).
 *   3. As soon as the auth cookies exist we:
 *        - open https://accounts.google.com/robots.txt (static page: no JS, no cookie rotation) and
 *          close every other tab, so nothing keeps rotating __Secure-1PSIDTS in Chrome,
 *        - snapshot ALL cookies via CDP (incl. host-only __Host-1PLSID / LSID of accounts.google.com
 *          that give the long-lived, self-rotating session),
 *        - close Chrome WITHOUT signing out and DELETE the throwaway profile.
 *   4. The cookies are imported into the account's Electron partition. From then on the session lives
 *      ONLY inside the app (one holder => no rotation conflict) and the app keeps it alive itself via
 *      the LSID passive refresh, exactly like the manual robots.txt import.
 *
 * Never reuse a persistent Chrome profile for this: two live holders of the same Google session
 * rotate it independently and one of them gets signed out.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const FAMILY_CONFIG = {
  google: {
    startUrl: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp",
    // Static page on accounts.google.com: freezes the session in a quiet state before snapshot
    quietUrl: "https://accounts.google.com/robots.txt",
    isSignedIn: (cookies) => cookies.some((c) => c.name === "__Secure-1PSID" && /(^|\.)google\.com$/.test(c.domain.replace(/^\./, ""))),
    // Long-lived rotation needs the accounts.google.com LSID family
    isDurable: (cookies) => cookies.some((c) => /^(__Host-1PLSID|__Host-3PLSID|LSID)$/.test(c.name)),
    domainFilter: (d) => /(^|\.)(google\.com|youtube\.com|googleusercontent\.com)$/.test(d.replace(/^\./, "")),
  },
  chatgpt: {
    startUrl: "https://chatgpt.com/auth/login",
    quietUrl: "about:blank",
    isSignedIn: (cookies) => cookies.some((c) => c.name.startsWith("__Secure-next-auth.session-token")),
    isDurable: (cookies) => cookies.some((c) => c.name.startsWith("__Secure-next-auth.session-token")),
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

/** Freeze the session: open a static page, close all other tabs so no script keeps rotating cookies. */
async function quietBrowser(cdp, quietUrl) {
  const { targetId: quietId } = await cdp.send("Target.createTarget", { url: quietUrl }).catch(() => ({}));
  const { targetInfos = [] } = await cdp.send("Target.getTargets").catch(() => ({}));
  for (const t of targetInfos) {
    if (t.type === "page" && t.targetId !== quietId) await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
  }
  await delay(2000); // let robots.txt finish loading (pure static response)
}

/**
 * @param {object} p
 * @param {"google"|"chatgpt"} p.family
 * @param {string} p.account
 * @param {(cookies: object[]) => Promise<object>} p.importCookies  imports into the Electron partition
 * @param {number} [p.timeoutSec]
 */
async function loginWithChrome({ family, account, importCookies, timeoutSec = 300 }) {
  const cfg = FAMILY_CONFIG[family];
  if (!cfg) throw new Error(`Unsupported login family: ${family}`);
  const exe = findChromeExecutable();
  if (!exe) throw new Error("Chrome/Edge/Brave not found. Install Chrome or set AI_CHROME_PATH to chrome.exe");

  // Throwaway profile (Incognito equivalent) — deleted right after the snapshot
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `aiws-login-${family}-`));
  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-features=ChromeWhatsNewUI,SigninInterceptBubble",
    "--window-size=520,760",
    cfg.startUrl,
  ];

  const t0 = Date.now();
  const child = spawn(exe, args, { stdio: "ignore", detached: false });
  let cdp = null;
  try {
    const wsUrl = await waitDevToolsPort(profileDir, child);
    cdp = await new CdpClient(wsUrl).open();

    const deadline = Date.now() + timeoutSec * 1000;
    let cookies = [];
    let signedAt = 0;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Chrome window was closed before sign-in completed");
      const res = await cdp.send("Storage.getCookies", {}).catch(() => ({ cookies: [] }));
      cookies = (res.cookies || []).filter((c) => cfg.domainFilter(c.domain));
      if (cfg.isSignedIn(cookies)) {
        if (!signedAt) signedAt = Date.now();
        // Wait for the post-login redirect chain to finish setting LSID / rotation cookies
        if (cfg.isDurable(cookies) || Date.now() - signedAt > 10000) break;
      }
      await delay(1500);
    }
    if (!cfg.isSignedIn(cookies)) throw new Error("Timed out waiting for sign-in");

    await quietBrowser(cdp, cfg.quietUrl);
    const snap = await cdp.send("Storage.getCookies", {}).catch(() => ({ cookies }));
    const finalCookies = (snap.cookies || cookies).filter((c) => cfg.domainFilter(c.domain));

    // Close Chrome (NO sign-out) BEFORE importing, so the app becomes the only holder of the session
    await cdp.send("Browser.close", {}, 3000).catch(() => {});
    cdp.close();
    cdp = null;
    if (!(await waitExit(child, 5000))) {
      try {
        child.kill();
      } catch {}
      await waitExit(child, 3000);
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
      warning: durable ? undefined : "No accounts.google.com LSID cookie captured — session may be short-lived. Retry login and wait until Gemini fully loads.",
      elapsed_ms: Date.now() - t0,
      import_result: importRes,
    };
  } finally {
    if (cdp) {
      await cdp.send("Browser.close", {}, 3000).catch(() => {});
      cdp.close();
    }
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch {}
      await waitExit(child, 3000);
    }
    // Wipe the throwaway profile (Chrome may hold file locks briefly on Windows)
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {}
  }
}

module.exports = { loginWithChrome, findChromeExecutable, cdpToImportable, CdpClient, FAMILY_CONFIG };

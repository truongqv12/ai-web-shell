/**
 * One-click login through the user's REAL Chrome/Edge (no cookie export, no extension).
 *
 * Why: Google blocks sign-in inside embedded Electron windows ("This browser or app may not be secure")
 * and ChatGPT's Cloudflare challenge is flaky there. A real Chrome window passes both.
 *
 * Flow:
 *   1. Launch Chrome with a DEDICATED profile per account (<userData>/chrome-login/<family>-<account>)
 *      and --remote-debugging-port=0 (allowed for non-default profiles on Chrome 136+).
 *   2. User signs in normally (passkeys, 2FA, password manager all work).
 *   3. We poll cookies through CDP (Storage.getCookies) until the auth cookies appear,
 *      import them into the account's Electron partition, then close Chrome.
 *   4. The Chrome profile stays signed in, so later `ai-cli login ... --refresh` re-syncs
 *      fresh cookies in ~3s (optionally headless) whenever the shell session expires.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const FAMILY_CONFIG = {
  google: {
    startUrl: "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp",
    refreshUrl: "https://gemini.google.com/app",
    // Signed-in once __Secure-1PSID exists on .google.com
    isSignedIn: (cookies) => cookies.some((c) => c.name === "__Secure-1PSID" && /(^|\.)google\.com$/.test(c.domain.replace(/^\./, ""))),
    // Long-lived rotation needs the accounts.google.com LSID family too
    isDurable: (cookies) => cookies.some((c) => /^(__Host-1PLSID|__Host-3PLSID|LSID)$/.test(c.name)),
    domainFilter: (d) => /(^|\.)(google\.com|youtube\.com|gstatic\.com|googleusercontent\.com)$/.test(d.replace(/^\./, "")),
  },
  chatgpt: {
    startUrl: "https://chatgpt.com/auth/login",
    refreshUrl: "https://chatgpt.com/",
    isSignedIn: (cookies) => cookies.some((c) => c.name.startsWith("__Secure-next-auth.session-token")),
    isDurable: (cookies) => cookies.some((c) => c.name.startsWith("__Secure-next-auth.session-token")),
    domainFilter: (d) => /(^|\.)(chatgpt\.com|openai\.com|auth\.openai\.com)$/.test(d.replace(/^\./, "")),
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
    if (child.exitCode !== null) throw new Error(`Chrome exited early (code ${child.exitCode}). Close other Chrome windows using this profile and retry.`);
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

/**
 * @param {object} p
 * @param {"google"|"chatgpt"} p.family
 * @param {string} p.account
 * @param {string} p.userDataDir  Electron userData dir (profiles are stored under it)
 * @param {(cookies: object[]) => Promise<object>} p.importCookies  imports into the Electron partition
 * @param {boolean} [p.headless]  refresh-only mode (profile must already be signed in)
 * @param {number} [p.timeoutSec]
 */
async function loginWithChrome({ family, account, userDataDir, importCookies, headless = false, timeoutSec = 300 }) {
  const cfg = FAMILY_CONFIG[family];
  if (!cfg) throw new Error(`Unsupported login family: ${family}`);
  const exe = findChromeExecutable();
  if (!exe) throw new Error("Chrome/Edge/Brave not found. Install Chrome or set AI_CHROME_PATH to chrome.exe");

  const profileDir = path.join(userDataDir, "chrome-login", `${family}-${account}`);
  fs.mkdirSync(profileDir, { recursive: true });
  try {
    fs.unlinkSync(path.join(profileDir, "DevToolsActivePort"));
  } catch {}

  const args = [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--remote-allow-origins=http://127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=ChromeWhatsNewUI",
    `--window-size=520,760`,
  ];
  if (headless) args.push("--headless=new");
  args.push(headless ? cfg.refreshUrl : cfg.startUrl);

  const t0 = Date.now();
  const child = spawn(exe, args, { stdio: "ignore", detached: false, windowsHide: headless });
  let cdp = null;
  try {
    const wsUrl = await waitDevToolsPort(profileDir, child);
    cdp = await new CdpClient(wsUrl).open();

    const deadline = Date.now() + (headless ? Math.min(timeoutSec, 45) : timeoutSec) * 1000;
    let cookies = [];
    let signedAt = 0;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Chrome window was closed before sign-in completed");
      const res = await cdp.send("Storage.getCookies", {}).catch(() => ({ cookies: [] }));
      cookies = (res.cookies || []).filter((c) => cfg.domainFilter(c.domain));
      if (cfg.isSignedIn(cookies)) {
        if (!signedAt) signedAt = Date.now();
        // Give the site a few seconds to finish setting rotation/LSID cookies after redirect
        if (cfg.isDurable(cookies) || Date.now() - signedAt > 8000) break;
      }
      await delay(1500);
    }
    if (!cfg.isSignedIn(cookies)) {
      throw new Error(headless ? "Chrome profile is not signed in (run login without --refresh first)" : "Timed out waiting for sign-in");
    }
    // One last read after redirects settle
    await delay(1500);
    const final = await cdp.send("Storage.getCookies", {}).catch(() => ({ cookies }));
    const finalCookies = (final.cookies || cookies).filter((c) => cfg.domainFilter(c.domain));
    const importRes = await importCookies(cdpToImportable(finalCookies));
    return {
      ok: Boolean(importRes && (importRes.signed_in ?? importRes.ok ?? true)),
      family,
      account,
      browser: path.basename(exe),
      mode: headless ? "headless_refresh" : "interactive",
      cookies_synced: finalCookies.length,
      durable: cfg.isDurable(finalCookies),
      elapsed_ms: Date.now() - t0,
      chrome_profile: profileDir,
      import_result: importRes,
    };
  } finally {
    if (cdp) {
      await cdp.send("Browser.close", {}, 3000).catch(() => {});
      cdp.close();
    }
    setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {}
      }
    }, 2500).unref?.();
  }
}

module.exports = { loginWithChrome, findChromeExecutable, cdpToImportable, CdpClient, FAMILY_CONFIG };

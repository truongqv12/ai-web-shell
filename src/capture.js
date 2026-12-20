/**
 * RPC + bundle capture for reverse-engineering web apps (AI Studio, Gemini, ChatGPT).
 *
 * Attaches the Chrome DevTools Protocol to a provider window and records:
 *   - every API call (batchexecute, $rpc gRPC-web, /backend-api, generateContent, ...) with
 *     request body + (truncated) response body + timing
 *   - every JS bundle loaded by the page (to read RPC ids, proto field orders, headers)
 *
 * Secrets are REDACTED before anything touches disk: Cookie / Authorization / SAPISIDHASH /
 * x-goog-api-key headers, JWTs, accessToken / session tokens in bodies, and the `at=` XSRF token.
 * The output folder is safe to zip and share for analysis.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const API_URL_RE =
  /(batchexecute|\/\$rpc\/|\/_\/[A-Za-z]+Ui\/data|generateContent|streamGenerate|StreamGenerate|\/backend-api\/|\/backend-anon\/|\/api\/auth\/session|\/v1beta\/|\/v1alpha\/|clients6\.google\.com|alkali|makersuite|\/upload\/)/i;
const SCRIPT_HOST_RE = /(gstatic\.com|google\.com|googleusercontent\.com|chatgpt\.com|oaistatic\.com|openai\.com)/i;
const SENSITIVE_HEADER_RE = /^(cookie|set-cookie|authorization|x-goog-api-key|x-goog-authuser|x-client-data|x-openai-.*token|oai-device-id|x-csrf-token|x-xsrf-token|x-same-domain-token)$/i;

const MAX_BODY_CHARS = Number(process.env.AI_CAPTURE_MAX_BODY || 300_000);

function redactText(s) {
  if (typeof s !== "string" || !s) return s;
  return s
    .replace(/SAPISID(1P|3P)?HASH\s+[0-9]+_[0-9a-f]+(_u)?/g, "SAPISIDHASH <redacted>")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<jwt-redacted>")
    .replace(/("(?:accessToken|access_token|refresh_token|id_token|sessionToken|session_token|token|secret|password|api_key|apiKey)"\s*:\s*")[^"]*(")/gi, "$1<redacted>$2")
    .replace(/([?&]at=)[^&\s"]+/g, "$1<redacted>")
    .replace(/(\bat=)[A-Za-z0-9_-]{10,}:[0-9]+/g, "$1<redacted>")
    .replace(/(AIza)[0-9A-Za-z_-]{35}/g, "$1<redacted-browser-key>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}

function redactHeaders(h = {}) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? "<redacted>" : redactText(String(v));
  }
  return out;
}

function safeName(url) {
  try {
    const u = new URL(url);
    const base = path.basename(u.pathname) || "index.js";
    const hash = crypto.createHash("sha1").update(url).digest("hex").slice(0, 8);
    const name = `${u.hostname}_${hash}_${base}`.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 150);
    return name.endsWith(".js") ? name : `${name}.js`;
  } catch {
    return `script_${Date.now()}.js`;
  }
}

class CaptureSession {
  constructor({ webContents, outDir, provider, account, saveBundles = true }) {
    this.wc = webContents;
    this.outDir = outDir;
    this.provider = provider;
    this.account = account;
    this.saveBundles = saveBundles;
    this.requests = new Map(); // requestId -> record
    this.records = [];
    this.bundles = [];
    this.startedAt = Date.now();
    this._onMessage = (_e, method, params) => this._handle(method, params).catch(() => {});
  }

  async start() {
    fs.mkdirSync(path.join(this.outDir, "bundles"), { recursive: true });
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) dbg.attach("1.3");
    dbg.on("message", this._onMessage);
    await dbg.sendCommand("Network.enable", { maxPostDataSize: 2_000_000 });
    // Bypass cache so all bundles are re-fetched (and thus captured) on next navigation
    await dbg.sendCommand("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => {});
    return this;
  }

  async _handle(method, p) {
    if (method === "Network.requestWillBeSent") {
      const { requestId, request, type, timestamp } = p;
      const isApi = API_URL_RE.test(request.url) && type !== "Script" && type !== "Stylesheet" && type !== "Image" && type !== "Font";
      const isScript = type === "Script" && SCRIPT_HOST_RE.test(request.url);
      if (!isApi && !isScript) return;
      let postData = request.postData;
      if (isApi && request.hasPostData && !postData) {
        const r = await this.wc.debugger.sendCommand("Network.getRequestPostData", { requestId }).catch(() => null);
        postData = r && r.postData;
      }
      this.requests.set(requestId, {
        kind: isApi ? "api" : "script",
        url: request.url,
        method: request.method,
        type,
        t_start: timestamp,
        request_headers: redactHeaders(request.headers),
        request_body: isApi ? redactText(postData || "") : undefined,
      });
    } else if (method === "Network.responseReceived") {
      const rec = this.requests.get(p.requestId);
      if (!rec) return;
      rec.status = p.response.status;
      rec.mime = p.response.mimeType;
      rec.response_headers = redactHeaders(p.response.headers);
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      const rec = this.requests.get(p.requestId);
      if (!rec) return;
      this.requests.delete(p.requestId);
      rec.elapsed_ms = Math.round(((p.timestamp || rec.t_start) - rec.t_start) * 1000);
      if (method === "Network.loadingFailed") rec.error = p.errorText;
      let body = "";
      if (method === "Network.loadingFinished") {
        const r = await this.wc.debugger.sendCommand("Network.getResponseBody", { requestId: p.requestId }).catch(() => null);
        if (r) body = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf-8") : r.body;
      }
      if (rec.kind === "script") {
        if (this.saveBundles && body) {
          const name = safeName(rec.url);
          fs.writeFileSync(path.join(this.outDir, "bundles", name), body, "utf-8");
          this.bundles.push({ url: redactText(rec.url), file: `bundles/${name}`, bytes: Buffer.byteLength(body) });
        }
        return;
      }
      rec.url = redactText(rec.url);
      rec.response_chars = body.length;
      rec.response_body = redactText(body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) + "\n...<truncated>" : body);
      delete rec.kind;
      this.records.push(rec);
    }
  }

  async stop() {
    const dbg = this.wc.debugger;
    try {
      dbg.removeListener("message", this._onMessage);
      await dbg.sendCommand("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      await dbg.sendCommand("Network.disable").catch(() => {});
      dbg.detach();
    } catch {}

    // Summarise RPC ids so analysis is fast
    const rpcIds = {};
    for (const r of this.records) {
      let key = "";
      const m1 = r.url.match(/[?&]rpcids=([^&]+)/);
      const m2 = r.url.match(/\/\$rpc\/([^?]+)/);
      if (m1) key = `batchexecute:${decodeURIComponent(m1[1])}`;
      else if (m2) key = `grpc-web:${m2[1]}`;
      else {
        try {
          const u = new URL(r.url);
          key = `${r.method} ${u.hostname}${u.pathname}`;
        } catch {
          key = r.url;
        }
      }
      const s = (rpcIds[key] = rpcIds[key] || { count: 0, avg_ms: 0, statuses: [] });
      s.avg_ms = Math.round((s.avg_ms * s.count + (r.elapsed_ms || 0)) / (s.count + 1));
      s.count++;
      if (!s.statuses.includes(r.status)) s.statuses.push(r.status);
    }

    const summary = {
      provider: this.provider,
      account: this.account,
      started_at: new Date(this.startedAt).toISOString(),
      duration_sec: Math.round((Date.now() - this.startedAt) / 1000),
      api_calls: this.records.length,
      bundles_saved: this.bundles.length,
      rpc_summary: rpcIds,
      bundles: this.bundles,
      note: "Secrets (cookies, auth headers, SAPISIDHASH, JWT, at= token, API keys, emails) are redacted.",
    };
    fs.writeFileSync(path.join(this.outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf-8");
    fs.writeFileSync(path.join(this.outDir, "requests.json"), JSON.stringify(this.records, null, 2), "utf-8");
    return { ok: true, out_dir: this.outDir, ...summary, bundles: undefined };
  }
}

module.exports = { CaptureSession, redactText, redactHeaders };

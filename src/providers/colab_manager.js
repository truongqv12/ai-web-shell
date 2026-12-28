/**
 * Google Colab GPU/CPU/TPU Runtime Manager for AI Web Shell.
 *
 * Uses the EXISTING saved Google cookie partition (`persist:gemini` / `persist:google-*`)
 * via Electron's `session.fromPartition(partition).fetch(...)` (0 MB BrowserWindow RAM!)
 * and standard Jupyter REST + WebSocket APIs on the assigned Colab runtime proxy:
 *   - GET  /tun/m/ccu-info?authuser=0                 -> Compute Units balance & burn rate
 *   - GET  /tun/m/assignments?authuser=0              -> Active VMs & proxy tokens
 *   - GET+POST /tun/m/assign?...                      -> Allocate CPU / T4 / L4 / A100 / H100 / TPU
 *   - GET+POST /tun/m/unassign/<endpoint>             -> Delete VM immediately (0 CU leak)
 *   - GET/PUT/DELETE <proxy>/api/contents/<path>      -> Recursive & chunked upload/download
 *   - POST <proxy>/api/kernels + WS /channels         -> Streaming Python / bash execution
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const COLAB_ORIGIN = "https://colab.research.google.com";
const TUN_BASE = `${COLAB_ORIGIN}/tun/m`;
const XSSI_PREFIX = ")]}'\n";

const VALID_GPUS = new Set(["T4", "L4", "A100", "H100", "G4"]);
const VALID_TPUS = new Set(["V5E1", "V6E1"]);
const HIGH_MEM_SUPPORTED = new Set(["NONE", "T4", "A100"]);
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB raw per Jupyter Contents chunk
const MAX_INLINE_OUTPUT_CHARS = 8000;

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stripXssi(text) {
  const s = String(text || "");
  return s.startsWith(XSSI_PREFIX) ? s.slice(XSSI_PREFIX.length) : s;
}

function uuidToWebSafeNbh(uuidStr = crypto.randomUUID()) {
  const transformed = String(uuidStr).replace(/-/g, "_");
  return transformed + ".".repeat(Math.max(0, 44 - transformed.length));
}

/**
 * Normalize a remote path for Jupyter Contents API (root is VM `/` so Colab `/content/...` is `content/...`).
 * Relative paths (without leading `/` or `content/`) default inside `content/` so agents stay in `/content`.
 */
function normalizeRemotePath(rawPath, defaultDir = "content") {
  let p = String(rawPath || "").replace(/\\/g, "/").trim();
  if (!p || p === "." || p === "./") return defaultDir;
  if (p.startsWith("/")) p = p.slice(1);
  p = p.replace(/\/+/g, "/").replace(/\/$/, "");
  if (!p) return defaultDir;
  if (defaultDir && !p.startsWith(`${defaultDir}/`) && p !== defaultDir && !/^(tmp|root|var|etc|usr|opt)\b/.test(p)) {
    return `${defaultDir}/${p}`;
  }
  return p;
}

function encodeContentsPath(relPath) {
  return String(relPath || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function resolveHardwareSpec({ gpu = "", tpu = "", high_mem = false } = {}) {
  const g = String(gpu || "").trim().toUpperCase();
  const t = String(tpu || "").trim().toUpperCase();
  let variant = null;
  let accelerator = null;

  if (t && t !== "NONE") {
    const normT = t.replace(/[^A-Z0-9]/g, "");
    if (!VALID_TPUS.has(normT)) {
      throw new Error(`Unsupported TPU '${tpu}'. Valid: ${[...VALID_TPUS].join(", ")}`);
    }
    variant = "TPU";
    accelerator = normT;
  } else if (g && g !== "CPU" && g !== "NONE") {
    if (!VALID_GPUS.has(g)) {
      throw new Error(`Unsupported GPU '${gpu}'. Valid: cpu, ${[...VALID_GPUS].join(", ")}`);
    }
    variant = "GPU";
    accelerator = g;
  }

  const accKey = accelerator || "NONE";
  const shape = high_mem && HIGH_MEM_SUPPORTED.has(accKey) ? "hm" : null;
  return { variant, accelerator, shape, label: accelerator || "CPU", high_mem: Boolean(shape) };
}

function buildPythonWrapper({ code = "", scriptPath = "", scriptContent = "", scriptArgs = [], bash = "" }) {
  if (bash) {
    return [
      "import subprocess, sys",
      `_p = subprocess.run(${JSON.stringify(String(bash))}, shell=True, executable="/bin/bash")`,
      "if _p.returncode != 0:",
      "    sys.exit(_p.returncode)",
    ].join("\n");
  }
  let body = String(code || "");
  if (!body && scriptContent) body = String(scriptContent);
  if (!body && scriptPath) body = fs.readFileSync(path.resolve(scriptPath), "utf-8");
  if (!body.trim()) throw new Error("No code, script, or bash command provided");

  const hasArgs = Array.isArray(scriptArgs) && scriptArgs.length > 0;
  const scriptName = scriptPath ? path.basename(scriptPath) : "script.py";
  const prefix = [
    "import os, sys",
    'os.chdir("/content") if os.path.isdir("/content") else None',
    hasArgs ? `sys.argv = ${JSON.stringify([scriptName, ...scriptArgs.map(String)])}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return `${prefix}\n${body}`;
}

function truncateTail(text, maxChars = MAX_INLINE_OUTPUT_CHARS) {
  const s = String(text || "");
  if (s.length <= maxChars) return { text: s, truncated: false, total_chars: s.length };
  return {
    text: `... [truncated ${s.length - maxChars} earlier chars; see log_file for full output] ...\n${s.slice(-maxChars)}`,
    truncated: true,
    total_chars: s.length,
  };
}

class ColabRuntimeManager {
  constructor(partitionName = "persist:gemini", defaultOutDir = "", options = {}) {
    this.partitionName = partitionName;
    this.defaultOutDir = defaultOutDir;
    this.accountName = options.accountName || "main";
    this.providerName = "colab";

    // Optional test injection hooks
    this._fetchFn = options.fetchFn || null;
    this._wsFactory = options.wsFactory || null;

    this.mainWindow = null; // Compatibility with ProviderPool (always null = 0 MB RAM)
    this.jobs = new Map();
    this.startedAt = Date.now();
    this.totalJobsCompleted = 0;
    this.rendererRecycles = 0;
    this.idleEvictions = 0;
    this.crashRecoveries = 0;

    // Active runtime cache per account: { endpoint, accelerator, variant, shape, proxy_url, proxy_token, expires_at, kernel_id, session_id }
    this.activeRuntime = null;
  }

  _getFetch() {
    if (this._fetchFn) return this._fetchFn;
    const { session } = require("electron");
    const ses = session.fromPartition(this.partitionName);
    return (url, init) => ses.fetch(url, init);
  }

  _createWebSocket(url, headers = {}) {
    if (this._wsFactory) return this._wsFactory(url, headers);
    const WS = globalThis.WebSocket;
    if (!WS) throw new Error("Native WebSocket is not available in this Electron/Node runtime");
    // Undici / Electron 45 WebSocket supports optional headers in options object or query token
    try {
      return new WS(url);
    } catch (err) {
      throw new Error(`Failed to open Jupyter WebSocket: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async _tunRequest(relUrl, { method = "GET", headers = {}, body = undefined, expectJson = true } = {}) {
    const fetchFn = this._getFetch();
    const u = new URL(relUrl.startsWith("http") ? relUrl : `${TUN_BASE}${relUrl}`);
    if (!u.searchParams.has("authuser")) u.searchParams.set("authuser", "0");

    const reqHeaders = {
      Accept: "application/json",
      "X-Colab-Client-Agent": "colab-cli",
      ...headers,
    };
    const init = { method, headers: reqHeaders };
    if (method.toUpperCase() === "POST") {
      init.body = body !== undefined ? body : "{}";
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
    }

    const res = await fetchFn(u.toString(), init);
    const raw = await res.text();
    if (!res.ok) {
      const snippet = stripXssi(raw).slice(0, 400);
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `AUTH_REQUIRED: Colab returned HTTP ${res.status} on ${method} ${u.pathname}. Sign in via 'ai-cli login gemini ${this.accountName}'. Detail: ${snippet}`
        );
      }
      if (res.status === 412) {
        throw new Error(`COLAB_TOO_MANY_RUNTIMES (HTTP 412): Max concurrent runtimes reached on '${this.accountName}'. Run 'ai-cli colab stop' first. Detail: ${snippet}`);
      }
      if (res.status === 429 || /quota|limit|unavailable|capacity|cannot connect|usage limit/i.test(snippet)) {
        throw new Error(`COLAB_QUOTA_OR_UNAVAILABLE (HTTP ${res.status}): ${snippet}`);
      }
      throw new Error(`Colab HTTP ${res.status} on ${method} ${u.pathname}: ${snippet || res.statusText}`);
    }
    const clean = stripXssi(raw).trim();
    if (!expectJson || !clean) return clean || null;
    try {
      return JSON.parse(clean);
    } catch {
      return { raw: clean };
    }
  }

  async _proxyFetch(runtime, apiPath, { method = "GET", params = {}, jsonBody = undefined, headers = {} } = {}) {
    if (!runtime || !runtime.proxy_url || !runtime.proxy_token) {
      throw new Error("No active Colab runtime. Allocate one first with 'ai-cli colab new' or 'ai-cli colab run'.");
    }
    const base = runtime.proxy_url.replace(/\/$/, "");
    const u = new URL(`${base}${apiPath}`);
    u.searchParams.set("authuser", "0");
    u.searchParams.set("colab-runtime-proxy-token", runtime.proxy_token);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    const reqHeaders = {
      Accept: "application/json",
      "X-Colab-Runtime-Proxy-Token": runtime.proxy_token,
      ...headers,
    };
    const init = { method, headers: reqHeaders };
    if (jsonBody !== undefined) {
      reqHeaders["Content-Type"] = "application/json";
      init.body = JSON.stringify(jsonBody);
    }
    const fetchFn = this._getFetch();
    const res = await fetchFn(u.toString(), init);
    const raw = await res.text();
    if (!res.ok) {
      if (res.status === 404) {
        const err = new Error(`COLAB_NOT_FOUND (404): ${apiPath}`);
        err.status = 404;
        throw err;
      }
      throw new Error(`Colab Proxy HTTP ${res.status} on ${method} ${apiPath}: ${raw.slice(0, 300)}`);
    }
    if (method.toUpperCase() === "DELETE" || !raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  // ==================== STATUS, USAGE & RUNTIME LIFECYCLE ====================

  async getStatus() {
    return {
      ok: true,
      provider: "colab",
      architecture: "headless-tunnel-jupyter-0mb",
      partition: this.partitionName,
      main_window_open: false,
      active_runtime: this.activeRuntime
        ? {
            endpoint: this.activeRuntime.endpoint,
            accelerator: this.activeRuntime.accelerator,
            variant: this.activeRuntime.variant,
            high_mem: Boolean(this.activeRuntime.high_mem),
            kernel_id: this.activeRuntime.kernel_id || null,
            expires_at: this.activeRuntime.expires_at || null,
          }
        : null,
      total_jobs_completed: this.totalJobsCompleted,
    };
  }

  async getUsage() {
    const [ccu, listed] = await Promise.all([
      this._tunRequest("/ccu-info"),
      this._tunRequest("/assignments").catch(() => ({ assignments: [] })),
    ]);
    const assignments = Array.isArray(listed?.assignments) ? listed.assignments : [];
    const balance = Number(ccu?.currentBalance ?? 0);
    const rate = Number(ccu?.consumptionRateHourly ?? 0);
    const liveCount = assignments.length;
    const cachedCount = ccu?.assignmentsCount != null ? Number(ccu.assignmentsCount) : liveCount;
    return {
      ok: true,
      provider: "colab",
      balance_cu: Math.round(balance * 100) / 100,
      burn_rate_cu_per_hour: liveCount > 0 ? Math.round(rate * 100) / 100 : 0,
      active_assignments: liveCount,
      ...(cachedCount !== liveCount ? { cached_assignments_count: cachedCount } : {}),
      assignments: assignments.map((a) => ({
        endpoint: a.endpoint,
        accelerator: a.accelerator || "NONE",
        variant: a.variant,
        machine_shape: a.machineShape === 1 ? "High-RAM" : "Standard",
        proxy_url: a.runtimeProxyInfo?.url || null,
      })),
    };
  }

  async listAssignments() {
    const listed = await this._tunRequest("/assignments");
    const assignments = Array.isArray(listed?.assignments) ? listed.assignments : [];
    return {
      ok: true,
      provider: "colab",
      count: assignments.length,
      assignments: assignments.map((a) => ({
        endpoint: a.endpoint,
        accelerator: a.accelerator || "NONE",
        variant: a.variant,
        machine_shape: a.machineShape === 1 ? "High-RAM" : "Standard",
        proxy_url: a.runtimeProxyInfo?.url || null,
        proxy_token: a.runtimeProxyInfo?.token || null,
        expires_in_sec: a.runtimeProxyInfo?.tokenExpiresInSeconds || 3600,
      })),
    };
  }

  async _syncActiveFromServer(desiredSpec = null) {
    if (this.activeRuntime && this.activeRuntime.proxy_url && this.activeRuntime.proxy_token) {
      const exp = this.activeRuntime.expires_at ? Date.parse(this.activeRuntime.expires_at) : 0;
      const matchesSpec =
        !desiredSpec ||
        ((this.activeRuntime.accelerator || "NONE") === (desiredSpec.accelerator || "NONE") &&
          Boolean(this.activeRuntime.high_mem) === Boolean(desiredSpec.high_mem));
      if (matchesSpec && (!exp || exp - Date.now() > 120_000)) {
        return this.activeRuntime;
      }
    }
    const { assignments } = await this.listAssignments();
    if (!assignments.length) return null;
    const match = desiredSpec
      ? assignments.find(
          (a) =>
            (a.accelerator || "NONE").toUpperCase() === (desiredSpec.accelerator || "NONE").toUpperCase() &&
            (a.machine_shape === "High-RAM") === Boolean(desiredSpec.high_mem)
        )
      : assignments[0];
    if (!match || !match.proxy_url || !match.proxy_token) return null;
    this.activeRuntime = {
      endpoint: match.endpoint,
      accelerator: match.accelerator || "NONE",
      variant: match.variant,
      high_mem: match.machine_shape === "High-RAM",
      proxy_url: match.proxy_url,
      proxy_token: match.proxy_token,
      expires_at: new Date(Date.now() + Number(match.expires_in_sec || 3600) * 1000).toISOString(),
      kernel_id: this.activeRuntime?.endpoint === match.endpoint ? this.activeRuntime.kernel_id : null,
      session_id: this.activeRuntime?.endpoint === match.endpoint ? this.activeRuntime.session_id : crypto.randomUUID(),
    };
    return this.activeRuntime;
  }

  async assignRuntime({ gpu = "", tpu = "", high_mem = false, reuse = true } = {}) {
    const spec = resolveHardwareSpec({ gpu, tpu, high_mem });
    if (reuse) {
      const existing = await this._syncActiveFromServer(spec).catch(() => null);
      if (existing) {
        return {
          ok: true,
          reused: true,
          endpoint: existing.endpoint,
          accelerator: existing.accelerator,
          high_mem: existing.high_mem,
          proxy_url: existing.proxy_url,
          expires_at: existing.expires_at,
        };
      }
    }

    const nbh = uuidToWebSafeNbh();
    const qs = new URLSearchParams({ nbh, authuser: "0" });
    if (spec.variant) qs.set("variant", spec.variant);
    if (spec.accelerator) qs.set("accelerator", spec.accelerator);
    if (spec.shape) qs.set("shape", spec.shape);

    const assignPath = `/assign?${qs.toString()}`;
    const pre = await this._tunRequest(assignPath, { method: "GET" });

    let assigned = pre;
    if (!pre || !pre.runtimeProxyInfo) {
      const xsrf = pre && pre.token;
      if (!xsrf) {
        throw new Error(`Colab assign preflight did not return XSRF token: ${JSON.stringify(pre).slice(0, 300)}`);
      }
      assigned = await this._tunRequest(assignPath, {
        method: "POST",
        headers: { "X-Goog-Colab-Token": xsrf },
      });
    }

    const proxy = assigned && assigned.runtimeProxyInfo;
    if (!assigned?.endpoint || !proxy?.url || !proxy?.token) {
      throw new Error(`Colab assign response missing runtime proxy info: ${JSON.stringify(assigned).slice(0, 300)}`);
    }

    this.activeRuntime = {
      endpoint: assigned.endpoint,
      accelerator: assigned.accelerator || spec.accelerator || "NONE",
      variant: assigned.variant ?? spec.variant ?? 0,
      high_mem: Boolean(spec.high_mem),
      proxy_url: proxy.url,
      proxy_token: proxy.token,
      expires_at: new Date(Date.now() + Number(proxy.tokenExpiresInSeconds || 3600) * 1000).toISOString(),
      kernel_id: null,
      session_id: crypto.randomUUID(),
    };

    return {
      ok: true,
      reused: false,
      endpoint: this.activeRuntime.endpoint,
      accelerator: this.activeRuntime.accelerator,
      high_mem: this.activeRuntime.high_mem,
      proxy_url: this.activeRuntime.proxy_url,
      expires_at: this.activeRuntime.expires_at,
    };
  }

  async unassignRuntime(endpoint = "") {
    const targets = [];
    if (endpoint) {
      targets.push(endpoint);
    } else {
      const { assignments } = await this.listAssignments().catch(() => ({ assignments: [] }));
      for (const a of assignments) if (a.endpoint && !targets.includes(a.endpoint)) targets.push(a.endpoint);
      if (this.activeRuntime?.endpoint && !targets.includes(this.activeRuntime.endpoint)) {
        targets.push(this.activeRuntime.endpoint);
      }
    }

    const stopped = [];
    const errors = [];
    for (const ep of targets) {
      try {
        const pre = await this._tunRequest(`/unassign/${encodeURIComponent(ep)}`, { method: "GET" });
        const token = pre && pre.token;
        if (!token) throw new Error(`Missing unassign token for ${ep}`);
        await this._tunRequest(`/unassign/${encodeURIComponent(ep)}`, {
          method: "POST",
          headers: { "X-Goog-Colab-Token": token },
          expectJson: false,
        });
        stopped.push(ep);
        if (this.activeRuntime?.endpoint === ep) this.activeRuntime = null;
      } catch (err) {
        errors.push({ endpoint: ep, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: errors.length === 0, stopped, errors };
  }

  // ==================== JUPYTER FILE OPERATIONS (UPLOAD / DOWNLOAD / LS / RM) ====================

  async _requireRuntime() {
    const rt = await this._syncActiveFromServer(null);
    if (!rt) throw new Error("No active Colab runtime on this account. Run 'ai-cli colab new' or 'ai-cli colab run' first.");
    return rt;
  }

  async listFiles(remotePath = "content") {
    const rt = await this._requireRuntime();
    const rel = normalizeRemotePath(remotePath, "content");
    const data = await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(rel)}`, { method: "GET" });
    if (data && data.type === "directory" && Array.isArray(data.content)) {
      return {
        ok: true,
        path: `/${rel}`,
        type: "directory",
        entries: data.content.map((e) => ({
          name: e.name,
          path: `/${e.path}`,
          type: e.type,
          size: e.size ?? null,
          last_modified: e.last_modified || null,
        })),
      };
    }
    return {
      ok: true,
      path: `/${rel}`,
      type: data?.type || "file",
      size: data?.size ?? null,
      last_modified: data?.last_modified || null,
    };
  }

  async _ensureRemoteDir(rt, remoteDirRel) {
    const parts = String(remoteDirRel || "").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      try {
        await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(cur)}`, {
          method: "PUT",
          jsonBody: { name: part, path: cur, type: "directory" },
        });
      } catch {
        // Directory may already exist
      }
    }
  }

  async _uploadSingleFile(rt, localFile, remoteRel) {
    const absLocal = path.resolve(localFile);
    if (!fs.existsSync(absLocal)) throw new Error(`Local file not found: ${absLocal}`);
    const stat = fs.statSync(absLocal);
    const parentDir = remoteRel.includes("/") ? remoteRel.slice(0, remoteRel.lastIndexOf("/")) : "";
    if (parentDir && parentDir !== "content") {
      await this._ensureRemoteDir(rt, parentDir);
    }

    const name = remoteRel.split("/").pop();
    const totalBytes = stat.size;

    if (totalBytes <= UPLOAD_CHUNK_BYTES) {
      const buf = fs.readFileSync(absLocal);
      await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(remoteRel)}`, {
        method: "PUT",
        jsonBody: {
          name,
          path: remoteRel,
          type: "file",
          format: "base64",
          content: buf.toString("base64"),
          chunk: 1,
        },
      });
      return { local_path: absLocal, remote_path: `/${remoteRel}`, bytes: totalBytes, chunks: 1 };
    }

    // Multi-chunk streaming upload for large assets (.glb, .mp4, .pt, .zip, datasets)
    const fd = fs.openSync(absLocal, "r");
    let chunks = 0;
    try {
      let offset = 0;
      while (offset < totalBytes) {
        const len = Math.min(UPLOAD_CHUNK_BYTES, totalBytes - offset);
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, offset);
        offset += len;
        chunks++;
        const isLast = offset >= totalBytes;
        await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(remoteRel)}`, {
          method: "PUT",
          jsonBody: {
            name,
            path: remoteRel,
            type: "file",
            format: "base64",
            content: buf.toString("base64"),
            chunk: isLast ? -1 : chunks,
          },
        });
      }
    } finally {
      fs.closeSync(fd);
    }
    return { local_path: absLocal, remote_path: `/${remoteRel}`, bytes: totalBytes, chunks };
  }

  async uploadPath(localPath, remotePath = "") {
    const rt = await this._requireRuntime();
    const absLocal = path.resolve(localPath);
    if (!fs.existsSync(absLocal)) throw new Error(`Local path not found: ${absLocal}`);
    const stat = fs.statSync(absLocal);

    if (stat.isFile()) {
      const baseName = path.basename(absLocal);
      const targetRel = remotePath
        ? normalizeRemotePath(remotePath.endsWith("/") ? `${remotePath}${baseName}` : remotePath, "content")
        : normalizeRemotePath(baseName, "content");
      const one = await this._uploadSingleFile(rt, absLocal, targetRel);
      return { ok: true, count: 1, files: [one] };
    }

    // Recursive directory upload
    const rootName = path.basename(absLocal);
    const baseRemote = remotePath ? normalizeRemotePath(remotePath, "content") : normalizeRemotePath(rootName, "content");
    const uploaded = [];
    const walk = async (dirLocal, dirRemote) => {
      await this._ensureRemoteDir(rt, dirRemote);
      for (const entry of fs.readdirSync(dirLocal, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "__pycache__") continue;
        const lp = path.join(dirLocal, entry.name);
        const rp = `${dirRemote}/${entry.name}`;
        if (entry.isDirectory()) await walk(lp, rp);
        else if (entry.isFile()) uploaded.push(await this._uploadSingleFile(rt, lp, rp));
      }
    };
    await walk(absLocal, baseRemote);
    return { ok: true, count: uploaded.length, files: uploaded };
  }

  async _downloadSingleOrDir(rt, remoteRel, localTarget, isTargetDirHint = false) {
    const data = await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(remoteRel)}`, {
      method: "GET",
      params: { content: "1" },
    });

    if (data && data.type === "directory" && Array.isArray(data.content)) {
      const baseDir = path.resolve(localTarget);
      fs.mkdirSync(baseDir, { recursive: true });
      const downloaded = [];
      for (const entry of data.content) {
        const childRemote = entry.path || `${remoteRel}/${entry.name}`;
        const childLocal = path.join(baseDir, entry.name);
        const sub = await this._downloadSingleOrDir(rt, childRemote, childLocal, entry.type === "directory");
        downloaded.push(...sub);
      }
      return downloaded;
    }

    let bytesBuf;
    const fmt = data?.format;
    const content = data?.content ?? "";
    if (fmt === "base64") {
      bytesBuf = Buffer.from(String(content), "base64");
    } else if (fmt === "json") {
      bytesBuf = Buffer.from(JSON.stringify(content, null, 2), "utf-8");
    } else {
      bytesBuf = Buffer.from(String(content), "utf-8");
    }

    const remoteBase = remoteRel.split("/").pop() || "output.bin";
    let finalLocal = path.resolve(localTarget);
    if (isTargetDirHint || (fs.existsSync(finalLocal) && fs.statSync(finalLocal).isDirectory())) {
      fs.mkdirSync(finalLocal, { recursive: true });
      finalLocal = path.join(finalLocal, remoteBase);
    } else {
      fs.mkdirSync(path.dirname(finalLocal), { recursive: true });
    }
    fs.writeFileSync(finalLocal, bytesBuf);
    return [{ remote_path: `/${remoteRel}`, local_path: finalLocal, bytes: bytesBuf.length }];
  }

  async downloadPath(remotePath, localTarget = "") {
    const rt = await this._requireRuntime();
    const rel = normalizeRemotePath(remotePath, "content");
    const defaultDir = this.defaultOutDir || path.join(process.cwd(), "colab_outputs");
    const target = localTarget ? path.resolve(localTarget) : defaultDir;
    const isDirHint = !localTarget || (!path.extname(target) && !fs.existsSync(target));
    const files = await this._downloadSingleOrDir(rt, rel, target, isDirHint);
    return { ok: true, count: files.length, files };
  }

  async deleteRemotePath(remotePath) {
    const rt = await this._requireRuntime();
    const rel = normalizeRemotePath(remotePath, "content");
    await this._proxyFetch(rt, `/api/contents/${encodeContentsPath(rel)}`, { method: "DELETE" });
    return { ok: true, deleted: `/${rel}` };
  }

  // ==================== JUPYTER KERNEL EXECUTION (STREAMING WEBSOCKET) ====================

  async _ensureKernel(rt) {
    if (rt.kernel_id) {
      try {
        const k = await this._proxyFetch(rt, `/api/kernels/${encodeURIComponent(rt.kernel_id)}`, { method: "GET" });
        if (k && k.id) return k.id;
      } catch {
        rt.kernel_id = null;
      }
    }
    const existing = await this._proxyFetch(rt, "/api/kernels", { method: "GET" }).catch(() => []);
    if (Array.isArray(existing) && existing.length > 0 && existing[0].id) {
      rt.kernel_id = existing[0].id;
      return rt.kernel_id;
    }
    const created = await this._proxyFetch(rt, "/api/kernels", {
      method: "POST",
      jsonBody: { name: "python3" },
    });
    if (!created || !created.id) throw new Error(`Failed to start Jupyter kernel: ${JSON.stringify(created)}`);
    rt.kernel_id = created.id;
    return rt.kernel_id;
  }

  async execCode({ code = "", script_path = "", script_content = "", script_args = [], bash = "", timeout_sec = 300, out_dir = "", log_file = "" } = {}) {
    const t0 = Date.now();
    const rt = await this._requireRuntime();
    const kernelId = await this._ensureKernel(rt);
    const fullCode = buildPythonWrapper({
      code,
      scriptPath: script_path,
      scriptContent: script_content,
      scriptArgs: script_args,
      bash,
    });

    const sessionId = rt.session_id || (rt.session_id = crypto.randomUUID());
    const msgId = crypto.randomUUID();
    const wsBase = rt.proxy_url.replace(/^http/i, "ws").replace(/\/$/, "");
    const wsUrl = `${wsBase}/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${encodeURIComponent(sessionId)}&authuser=0&colab-runtime-proxy-token=${encodeURIComponent(rt.proxy_token)}`;

    const idleTimeoutMs = Math.max(15, Number(timeout_sec || 300)) * 1000;
    const stdoutChunks = [];
    const stderrChunks = [];
    const displayResults = [];
    const savedImages = [];
    let execError = null;
    let replyStatus = "ok";

    await new Promise((resolve, reject) => {
      const ws = this._createWebSocket(wsUrl);
      let settled = false;
      let sawIdle = false;
      let sawReply = false;
      let idleTimer = null;

      const finish = (err = null) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        try {
          ws.close();
        } catch {}
        if (err) reject(err);
        else resolve();
      };

      const bumpIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          finish(new Error(`Colab execution idle timeout after ${Math.round(idleTimeoutMs / 1000)}s (no output from kernel)`));
        }, idleTimeoutMs);
      };

      bumpIdle();

      ws.addEventListener("open", () => {
        bumpIdle();
        const req = {
          header: {
            msg_id: msgId,
            username: "aiws",
            session: sessionId,
            msg_type: "execute_request",
            version: "5.3",
          },
          parent_header: {},
          metadata: {},
          content: {
            code: fullCode,
            silent: false,
            store_history: true,
            user_expressions: {},
            allow_stdin: false,
            stop_on_error: true,
          },
          channel: "shell",
          buffers: [],
        };
        ws.send(JSON.stringify(req));
      });

      ws.addEventListener("message", (ev) => {
        bumpIdle();
        let msg;
        try {
          const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf-8");
          msg = JSON.parse(text);
        } catch {
          return;
        }
        const mtype = msg?.header?.msg_type || msg?.msg_type;
        const content = msg?.content || {};

        if (mtype === "status" && (content.execution_state === "dead" || content.execution_state === "restarting")) {
          return finish(new Error(`Colab kernel ${content.execution_state} during execution`));
        }
        if (msg?.parent_header?.msg_id !== msgId) return;

        if (mtype === "stream") {
          if (content.name === "stderr") stderrChunks.push(String(content.text || ""));
          else stdoutChunks.push(String(content.text || ""));
        } else if (mtype === "execute_result" || mtype === "display_data") {
          const data = content.data || {};
          if (data["text/plain"]) displayResults.push(String(data["text/plain"]));
          // Auto-save matplotlib / PIL inline images if an output directory was provided
          if (out_dir) {
            for (const [mime, ext] of [
              ["image/png", ".png"],
              ["image/jpeg", ".jpg"],
            ]) {
              if (data[mime]) {
                try {
                  fs.mkdirSync(path.resolve(out_dir), { recursive: true });
                  const imgPath = path.join(path.resolve(out_dir), `colab_figure_${savedImages.length + 1}${ext}`);
                  fs.writeFileSync(imgPath, Buffer.from(String(data[mime]), "base64"));
                  savedImages.push(imgPath);
                } catch {}
              }
            }
          }
        } else if (mtype === "error") {
          replyStatus = "error";
          execError = {
            ename: content.ename || "Error",
            evalue: content.evalue || "",
            traceback: Array.isArray(content.traceback) ? content.traceback : [],
          };
        } else if (mtype === "status" && content.execution_state === "idle") {
          sawIdle = true;
          if (sawReply) finish();
        } else if (mtype === "execute_reply") {
          sawReply = true;
          if (content.status && content.status !== "ok") {
            replyStatus = content.status;
            if (!execError && content.ename) {
              execError = {
                ename: content.ename,
                evalue: content.evalue || "",
                traceback: Array.isArray(content.traceback) ? content.traceback : [],
              };
            }
          }
          if (sawIdle) finish();
        }
      });

      ws.addEventListener("error", (err) => {
        finish(new Error(`Jupyter WebSocket error: ${err?.message || "connection error"}`));
      });

      ws.addEventListener("close", () => {
        if (!settled) {
          if (sawIdle || sawReply) finish();
          else finish(new Error("Jupyter WebSocket closed before execution finished"));
        }
      });
    });

    const rawStdout = stdoutChunks.join("");
    const rawStderr = stderrChunks.join("");
    let savedLogPath = null;
    if (log_file || out_dir) {
      savedLogPath = log_file ? path.resolve(log_file) : path.join(path.resolve(out_dir), "colab_exec.log");
      fs.mkdirSync(path.dirname(savedLogPath), { recursive: true });
      const combined = [
        rawStdout ? `=== STDOUT ===\n${rawStdout}` : "",
        rawStderr ? `=== STDERR ===\n${rawStderr}` : "",
        execError ? `=== ERROR ===\n${execError.ename}: ${execError.evalue}\n${execError.traceback.join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      fs.writeFileSync(savedLogPath, combined, "utf-8");
    }

    const outTrim = truncateTail(rawStdout);
    const errTrim = truncateTail(rawStderr, 4000);
    this.totalJobsCompleted++;

    return {
      ok: replyStatus === "ok" && !execError,
      status: replyStatus,
      endpoint: rt.endpoint,
      accelerator: rt.accelerator,
      kernel_id: kernelId,
      stdout: outTrim.text,
      stdout_truncated: outTrim.truncated,
      stdout_chars: outTrim.total_chars,
      stderr: errTrim.text,
      stderr_truncated: errTrim.truncated,
      result: displayResults.length ? displayResults.join("\n") : null,
      error: execError,
      saved_images: savedImages,
      log_file: savedLogPath,
      elapsed_ms: Date.now() - t0,
    };
  }

  // ==================== ONE-SHOT EPHEMERAL JOB RUNNER (AUTO-CLEANUP CU SAFETY) ====================

  async runJob({
    gpu = "",
    tpu = "",
    high_mem = false,
    keep = false,
    code = "",
    script_path = "",
    script_content = "",
    script_args = [],
    bash = "",
    install = [],
    uploads = [], // Array of { local, remote? } or string "local" / "local:remote"
    downloads = [], // Array of remote paths (files or directories)
    out_dir = "",
    timeout_sec = 300,
  } = {}) {
    const t0 = Date.now();
    const resolvedOutDir = out_dir ? path.resolve(out_dir) : this.defaultOutDir ? path.join(this.defaultOutDir, `run_${Date.now()}`) : "";
    if (resolvedOutDir) fs.mkdirSync(resolvedOutDir, { recursive: true });

    const assigned = await this.assignRuntime({ gpu, tpu, high_mem, reuse: Boolean(keep) });
    const endpoint = assigned.endpoint;
    const uploadedFiles = [];
    const downloadedFiles = [];
    const downloadErrors = [];
    let installRes = null;
    let execRes = null;
    let stopRes = null;

    try {
      // 1. Upload inputs (files or directories)
      for (const item of Array.isArray(uploads) ? uploads : []) {
        let localSrc = "";
        let remoteDst = "";
        if (typeof item === "string") {
          // Support "C:\path\file.png:/content/in.png" without breaking Windows drive letter "C:\"
          const colonIdx = item.indexOf(":", 2);
          if (colonIdx > 2 && !item.slice(colonIdx + 1).startsWith("\\")) {
            localSrc = item.slice(0, colonIdx);
            remoteDst = item.slice(colonIdx + 1);
          } else {
            localSrc = item;
          }
        } else if (item && typeof item === "object") {
          localSrc = item.local || item.local_path || "";
          remoteDst = item.remote || item.remote_path || "";
        }
        if (localSrc) {
          const u = await this.uploadPath(localSrc, remoteDst);
          uploadedFiles.push(...u.files);
        }
      }

      // 2. Optional package installation via uv (fallback pip)
      const pkgs = Array.isArray(install)
        ? install.flatMap((x) => String(x).split(/[,\s]+/)).filter(Boolean)
        : String(install || "")
            .split(/[,\s]+/)
            .filter(Boolean);
      if (pkgs.length > 0) {
        const quoted = pkgs.map((p) => JSON.stringify(p)).join(" ");
        installRes = await this.execCode({
          bash: `(command -v uv >/dev/null 2>&1 && uv pip install --system -q ${quoted}) || pip install -q ${quoted}`,
          timeout_sec: Math.max(180, Number(timeout_sec || 300)),
        });
        if (!installRes.ok) {
          throw new Error(`Package install failed: ${installRes.stderr || installRes.error?.evalue || "unknown error"}`);
        }
      }

      // 3. Execute script / code / bash
      execRes = await this.execCode({
        code,
        script_path,
        script_content,
        script_args,
        bash,
        timeout_sec,
        out_dir: resolvedOutDir,
      });

      // 4. Download requested output artifacts (files or entire directories)
      for (const remoteTarget of Array.isArray(downloads) ? downloads : []) {
        if (!remoteTarget) continue;
        try {
          const d = await this.downloadPath(remoteTarget, resolvedOutDir || path.join(process.cwd(), "colab_outputs"));
          downloadedFiles.push(...d.files);
        } catch (err) {
          downloadErrors.push({ remote_path: remoteTarget, error: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      if (!keep && endpoint) {
        stopRes = await this.unassignRuntime(endpoint).catch((e) => ({ ok: false, error: e.message }));
      }
    }

    return {
      ok: Boolean(execRes && execRes.ok) && downloadErrors.length === 0,
      provider: "colab",
      endpoint,
      accelerator: assigned.accelerator,
      high_mem: assigned.high_mem,
      kept_alive: Boolean(keep),
      runtime_deleted: Boolean(stopRes && stopRes.ok),
      uploaded: uploadedFiles,
      installed: installRes ? { ok: installRes.ok, elapsed_ms: installRes.elapsed_ms } : null,
      execution: execRes,
      downloaded: downloadedFiles,
      download_errors: downloadErrors,
      out_dir: resolvedOutDir || null,
      elapsed_ms: Date.now() - t0,
    };
  }

  // Compatibility helpers for ProviderPool lifecycle
  async flushSession() {}
  async purgeMemory() {
    return { ok: true, note: "Colab manager uses 0 MB BrowserWindow RAM" };
  }
  async disposeAll() {
    this.activeRuntime = null;
  }
}

module.exports = {
  ColabRuntimeManager,
  normalizeRemotePath,
  resolveHardwareSpec,
  buildPythonWrapper,
  stripXssi,
  truncateTail,
};

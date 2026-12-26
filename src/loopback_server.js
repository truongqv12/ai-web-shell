const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { loginWithChrome } = require("./chrome_login");
const { CaptureSession } = require("./capture");

// Provider used to import cookies for each login family (AI Studio & Colab share the Google/Gemini partition)
const LOGIN_PROVIDER = { gemini: "gemini", aistudio: "gemini", colab: "gemini", google: "gemini", chatgpt: "chatgpt" };
const resolvedFamilyForAdd = (provider) => (String(provider || "").toLowerCase() === "chatgpt" ? "chatgpt" : "google");
const CAPTURE_DEFAULT_URL = {
  aistudio: "https://aistudio.google.com/prompts/new_chat",
  gemini: "https://gemini.google.com/app",
  chatgpt: "https://chatgpt.com/",
};

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) {
        return reject(Object.assign(new Error(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`), { status: 413 }));
      }
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function startLoopbackServer({ port, userDataDir, outDir = "", pool, registry, getUnifiedMemory, onQuit, onAccountsChanged = () => {}, onOpenAIConfigChanged = () => {} }) {
  const { createOpenAIRouter } = require("./openai_compat");
  const captures = new Map(); // "provider@account" -> CaptureSession
  const tokenPath = path.join(userDataDir, "loopback.token");
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(tokenPath, token, { encoding: "utf-8", mode: 0o600 });

  const openai = createOpenAIRouter({
    userDataDir,
    pool,
    registry,
    readJsonBody: (req) => readJsonBody(req, 32 * 1024 * 1024),
    port,
    onConfigChanged: onOpenAIConfigChanged,
  });

  // Account for a request: JSON body.account > ?account= > X-AI-Account header > provider default
  function requestAccount(req, body) {
    if (body && typeof body === "object" && !Array.isArray(body) && body.account) return String(body.account);
    try {
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      const q = u.searchParams.get("account");
      if (q) return q;
    } catch {}
    const h = req.headers["x-ai-account"];
    return h ? String(h) : "";
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    // OpenAI-compatible routes (/v1/* and /openai/*) handle their own CORS + persistent openai.key auth
    if (urlPath.startsWith("/v1/") || urlPath.startsWith("/openai/")) {
      try {
        const handled = await openai.handleRequest(req, res, urlPath, { loopbackToken: token });
        if (handled) return;
      } catch (err) {
        if (!res.headersSent && !res.writableEnded) {
          const body = JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err), type: "api_error", param: null, code: "internal_error" } });
          res.writeHead(err?.status || 500, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Access-Control-Allow-Origin": "*" });
          res.end(body);
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }
    }

    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${token}`) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    try {

      // ==================== GLOBAL ROUTES ====================
      if (req.method === "GET" && urlPath === "/health") {
        const providerStatuses = {};
        for (const { provider, account, mgr } of pool.list()) {
          const st = await mgr.getStatus();
          // Avoid repeating full process list inside each provider summary
          const { memory: _m, ...slim } = st;
          providerStatuses[pool.displayKey(provider, account)] = { account, ...slim };
        }
        return sendJson(res, 200, {
          ok: true,
          architecture: "unified-multi-provider-multi-account-lazy",
          port,
          providers: providerStatuses,
          accounts: registry.list(),
          memory: getUnifiedMemory(),
        });
      }

      if (req.method === "GET" && urlPath === "/metrics") {
        const perProvider = {};
        for (const { provider, account, mgr } of pool.list()) {
          perProvider[pool.displayKey(provider, account)] = {
            account,
            window_open: Boolean(mgr.mainWindow && !mgr.mainWindow.isDestroyed()),
            tracked_jobs: mgr.jobs.size,
            total_jobs_completed: mgr.totalJobsCompleted,
            renderer_recycles: mgr.rendererRecycles,
            idle_evictions: mgr.idleEvictions,
            crash_recoveries: mgr.crashRecoveries,
          };
        }
        return sendJson(res, 200, {
          ok: true,
          providers: perProvider,
          memory: getUnifiedMemory(),
        });
      }

      // ==================== ACCOUNT MANAGEMENT ====================
      if (req.method === "GET" && urlPath === "/accounts") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const provider = u.searchParams.get("provider") || "";
        const list = registry.list(provider === "all" ? "" : provider);
        const live = pool.list().map(({ provider: p, account: a, mgr }) => ({
          provider: p,
          account: a,
          window_open: Boolean(mgr.mainWindow && !mgr.mainWindow.isDestroyed()),
        }));
        return sendJson(res, 200, { ok: true, families: list, live_instances: live });
      }

      if (req.method === "POST" && urlPath.startsWith("/accounts/")) {
        const body = await readJsonBody(req);
        const action = urlPath.slice("/accounts/".length);
        const provider = String(body.provider || "").toLowerCase();
        const name = String(body.name || body.account || "");
        if (!provider || !name) return sendJson(res, 400, { ok: false, error: "provider and name are required" });

        if (action === "add") {
          const r = registry.add(provider, name, { label: body.label || "" });
          onAccountsChanged();
          let shown = false;
          // Only show raw Electron window automatically if explicitly requested AND not Google
          // (Google blocks interactive sign-in inside embedded Electron windows with answer/7675428!)
          if (body.show === true && resolvedFamilyForAdd(provider) !== "google") {
            pool.get(provider, r.name).ensureMainWindow({ show: true });
            shown = true;
          }
          return sendJson(res, 200, {
            ok: true,
            ...r,
            window_shown: shown,
            next_step: `Run: ai-cli login ${provider} ${r.name}  (opens genuine Chrome without remote-debugging, then syncs cookies when you close Chrome)`,
          });
        }
        if (action === "remove") {
          const resolved = registry.resolve(provider, name);
          const disposed = await pool.disposeFamilyAccount(resolved.family, resolved.name);
          const r = registry.remove(provider, name);
          let purged = false;
          if (body.purge_data !== false) purged = await pool.clearPartitionData(r.partition);
          openai.clearCooldowns?.();
          openai.clearPrefixCache?.();
          onAccountsChanged();
          return sendJson(res, 200, { ok: true, ...r, disposed_instances: disposed, data_purged: purged });
        }
        if (action === "default") {
          const r = registry.setDefault(provider, name);
          onAccountsChanged();
          return sendJson(res, 200, { ok: true, ...r });
        }
        return sendJson(res, 404, { ok: false, error: `Unknown accounts action: ${action}` });
      }

      // ==================== ONE-CLICK LOGIN VIA REAL CHROME ====================
      if (req.method === "POST" && urlPath === "/login") {
        const body = await readJsonBody(req);
        const reqProvider = String(body.provider || "gemini").toLowerCase();
        const provider = LOGIN_PROVIDER[reqProvider];
        if (!provider) return sendJson(res, 400, { ok: false, error: `Unsupported login provider '${reqProvider}'` });
        if (body.account && body.create) registry.add(provider, String(body.account), { label: body.label || "" });
        const acc = registry.resolve(provider, String(body.account || ""));
        const mgr = pool.get(provider, acc.name);
        const result = await loginWithChrome({
          family: acc.family,
          account: acc.name,
          timeoutSec: Number(body.timeout_sec || 300),
          importCookies: (cookies) => mgr.importCookies(cookies, true),
        });
        registry.touch(provider, acc.name);
        onAccountsChanged();
        return sendJson(res, 200, { provider: reqProvider, ...result });
      }

      if (req.method === "POST" && urlPath === "/warm") {
        const body = await readJsonBody(req);
        const target = String(body.provider || "all").toLowerCase();
        const account = requestAccount(req, body);
        // Keep 'all' lean (gemini + chatgpt); warm 'aistudio' only when explicitly requested
        const names = pool.providerNames().filter((n) => (target === "all" ? n === "gemini" || n === "chatgpt" : target === n));
        const entries = await Promise.all(
          names.map(async (name) => {
            try {
              return [name, await pool.get(name, target === "all" ? "" : account).warmUp()];
            } catch (err) {
              return [name, { ok: false, provider: name, error: err instanceof Error ? err.message : String(err) }];
            }
          })
        );
        const results = Object.fromEntries(entries);
        return sendJson(res, 200, {
          ok: Object.values(results).every((r) => r.ok),
          results,
          memory: getUnifiedMemory(),
        });
      }

      if (req.method === "POST" && urlPath === "/purge-memory") {
        const body = await readJsonBody(req);
        const target = String(body.provider || "all").toLowerCase();
        const account = body.account ? String(body.account).toLowerCase() : "";
        const results = {};
        for (const { provider, account: a, mgr } of pool.list()) {
          if ((target === "all" || target === provider) && (!account || account === a)) {
            results[pool.displayKey(provider, a)] = await mgr.purgeMemory(body || {});
          }
        }
        return sendJson(res, 200, { ok: true, results, memory: getUnifiedMemory() });
      }

      if (req.method === "POST" && urlPath === "/quit") {
        for (const { mgr } of pool.list()) {
          await mgr.flushSession();
        }
        sendJson(res, 200, { ok: true, quitting: true });
        setTimeout(() => onQuit(), 50);
        return;
      }

      // ==================== PROVIDER-SCOPED ROUTES: /api/:provider/... ====================
      const m = urlPath.match(/^\/api\/(gemini|chatgpt|aistudio|colab)(\/.*)$/);
      if (!m) {
        return sendJson(res, 404, { ok: false, error: `Unknown route: ${urlPath}` });
      }
      const providerName = m[1];
      const subPath = m[2];
      // Body is read once here (GET requests have none) so the account can be resolved before dispatch.
      const preBody = req.method === "POST" ? await readJsonBody(req) : {};
      const account = requestAccount(req, preBody);
      let mgr;
      try {
        mgr = pool.get(providerName, account);
      } catch (err) {
        return sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      registry.touch(providerName, mgr.accountName);
      // Tag every provider response with the account that served it
      const rawSend = sendJson;
      const sendJsonAcc = (r, status, payload) =>
        rawSend(r, status, payload && typeof payload === "object" && !Array.isArray(payload) ? { account: mgr.accountName, ...payload } : payload);

      if (req.method === "GET" && subPath === "/health") {
        return sendJsonAcc(res, 200, await mgr.getStatus());
      }
      if (req.method === "GET" && subPath === "/jobs") {
        return sendJsonAcc(res, 200, { ok: true, provider: providerName, jobs: mgr.listJobs() });
      }
      if (req.method === "GET" && subPath === "/has-cookie") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const present = await mgr.hasCookie(u.searchParams.get("domain") || "", u.searchParams.get("name") || "");
        return sendJsonAcc(res, 200, { ok: true, provider: providerName, present });
      }
      if (req.method === "GET" && subPath === "/models" && typeof mgr.listModels === "function") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        return sendJsonAcc(res, 200, await mgr.listModels({ refresh: u.searchParams.get("refresh") === "1", all: u.searchParams.get("all") === "1" }));
      }
      if (req.method === "POST" && subPath === "/doctor" && typeof mgr.doctor === "function") {
        return sendJsonAcc(res, 200, await mgr.doctor());
      }
      if (req.method === "GET" && subPath === "/projects" && typeof mgr.listProjects === "function") {
        return sendJsonAcc(res, 200, await mgr.listProjects());
      }
      if (req.method === "GET" && subPath === "/chats" && typeof mgr.listChats === "function") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const limit = Number(u.searchParams.get("limit") || 20);
        const offset = Number(u.searchParams.get("offset") || 0);
        return sendJsonAcc(res, 200, await mgr.listChats({ limit, offset }));
      }
      if (req.method === "GET" && subPath === "/voices" && typeof mgr.listVoices === "function") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const lang = u.searchParams.get("lang") || "";
        const query = u.searchParams.get("q") || "";
        const limit = Number(u.searchParams.get("limit") || 60);
        return sendJsonAcc(res, 200, await mgr.listVoices({ lang, query, limit }));
      }
      if (providerName === "colab" && req.method === "GET") {
        if (subPath === "/usage") return sendJsonAcc(res, 200, await mgr.getUsage());
        if (subPath === "/assignments") return sendJsonAcc(res, 200, await mgr.listAssignments());
        if (subPath === "/ls") {
          const u = new URL(req.url, `http://127.0.0.1:${port}`);
          return sendJsonAcc(res, 200, await mgr.listFiles(u.searchParams.get("path") || "content"));
        }
      }

      if (req.method !== "POST") {
        return sendJsonAcc(res, 405, { ok: false, error: "Method not allowed" });
      }

      const body = preBody;
      if (subPath === "/warm" && typeof mgr.warmUp === "function") {
        return sendJsonAcc(res, 200, await mgr.warmUp());
      }
      if (subPath === "/show") {
        mgr.ensureMainWindow({ show: true });
        return sendJsonAcc(res, 200, { ok: true, provider: providerName, visible: true });
      }
      if (subPath === "/hide") {
        mgr.hideMainWindow();
        return sendJsonAcc(res, 200, { ok: true, provider: providerName, visible: false });
      }
      if (subPath === "/purge-memory") {
        return sendJsonAcc(res, 200, { ok: true, provider: providerName, ...(await mgr.purgeMemory(body || {})) });
      }
      if (subPath === "/recycle") {
        return sendJson(
          res,
          200,
          await mgr.recycleRenderer({ recreate: Boolean(body && body.recreate), reason: (body && body.reason) || "api_recycle" })
        );
      }
      if (subPath === "/import-cookies") {
        const payload = Array.isArray(body) ? body : body.cookies ?? body.cookies_text ?? body;
        return sendJsonAcc(res, 200, await mgr.importCookies(payload, body.reload !== false));
      }
      if (subPath === "/capture/start") {
        const key = `${providerName}@${mgr.accountName}`;
        if (captures.has(key)) return sendJsonAcc(res, 409, { ok: false, error: "Capture already running for this provider/account; stop it first" });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const dir = path.join(outDir || path.join(userDataDir, "outputs"), "captures", `${providerName}@${mgr.accountName}_${stamp}`);
        const win = mgr.ensureMainWindow({ show: true });
        const cap = await new CaptureSession({
          webContents: win.webContents,
          outDir: dir,
          provider: providerName,
          account: mgr.accountName,
          saveBundles: body.save_bundles !== false,
        }).start();
        captures.set(key, cap);
        const target = body.url || CAPTURE_DEFAULT_URL[providerName];
        // Reload after attaching so every JS bundle + bootstrap RPC is recorded
        if (target) win.loadURL(target).catch(() => {});
        return sendJsonAcc(res, 200, {
          ok: true,
          capturing: true,
          out_dir: dir,
          url: target,
          next_step: `Use the opened window normally (send a chat, change model/thinking, open history...). Then run: ai-cli ${providerName} capture stop${mgr.accountName ? ` --account ${mgr.accountName}` : ""}`,
        });
      }
      if (subPath === "/capture/stop") {
        const key = `${providerName}@${mgr.accountName}`;
        const cap = captures.get(key);
        if (!cap) return sendJsonAcc(res, 404, { ok: false, error: "No capture running for this provider/account" });
        captures.delete(key);
        return sendJsonAcc(res, 200, await cap.stop());
      }

      if (subPath === "/submit") {
        return sendJsonAcc(res, 200, await mgr.submitTask(body));
      }
      if (subPath === "/collect") {
        return sendJsonAcc(res, 200, await mgr.collectJob(body));
      }
      if (subPath === "/run") {
        if (providerName === "colab") return sendJsonAcc(res, 200, await mgr.runJob(body || {}));
        return sendJsonAcc(res, 200, await mgr.runTask(body));
      }
      if (subPath === "/close-job") {
        return sendJsonAcc(res, 200, mgr.closeJob(body.job_id));
      }
      if (subPath === "/tts") {
        if (providerName === "gemini" && typeof mgr.synthesizeText === "function") {
          return sendJsonAcc(res, 200, await mgr.synthesizeText(body || {}));
        }
        if ((providerName === "chatgpt" || providerName === "aistudio") && typeof mgr.synthesize === "function") {
          return sendJsonAcc(res, 200, await mgr.synthesize(body || {}));
        }
      }

      if (subPath === "/read" && typeof mgr.readConversation === "function") {
        return sendJsonAcc(res, 200, await mgr.readConversation(body.chat_url || body.id || "", { tag: body.tag || "" }));
      }
      if (subPath === "/check" && typeof mgr.checkTask === "function") {
        return sendJson(
          res,
          200,
          await mgr.checkTask(body.chat_url || body.id || "", {
            tag: body.tag || "",
            auto_approve: body.auto_approve !== false,
          })
        );
      }
      if (subPath === "/approve" && typeof mgr.approveTask === "function") {
        return sendJson(
          res,
          200,
          await mgr.approveTask(body.chat_url || body.id || "", {
            tag: body.tag || "",
            max_clicks: Number(body.max_clicks || 3),
          })
        );
      }
      if (subPath === "/pull" && typeof mgr.pullTask === "function") {
        return sendJson(
          res,
          200,
          await mgr.pullTask(body.chat_url || body.id || "", {
            turn: body.turn || "auto",
            output_dir: body.output_dir || "",
            out_md: body.out_md || "",
            download_media: body.download_media !== false,
            tag: body.tag || "",
          })
        );
      }

      // ChatGPT Projects routes
      if (providerName === "chatgpt") {
        if (subPath === "/project/create") return sendJsonAcc(res, 200, await mgr.createProject(body.name));
        if (subPath === "/project/chats") return sendJsonAcc(res, 200, await mgr.listProjectChats(body.project));
        if (subPath === "/project/instructions") {
          return sendJson(
            res,
            200,
            await mgr.projectInstructions(body.project, {
              instructions: typeof body.instructions === "string" ? body.instructions : null,
            })
          );
        }
        if (subPath === "/project/add-files") return sendJsonAcc(res, 200, await mgr.addProjectFiles(body.project, body.files));
      }

      // Google Colab Runtime routes
      if (providerName === "colab") {
        if (subPath === "/assign") return sendJsonAcc(res, 200, await mgr.assignRuntime(body || {}));
        if (subPath === "/unassign") return sendJsonAcc(res, 200, await mgr.unassignRuntime(body.endpoint || ""));
        if (subPath === "/ls") return sendJsonAcc(res, 200, await mgr.listFiles(body.path || "content"));
        if (subPath === "/upload") return sendJsonAcc(res, 200, await mgr.uploadPath(body.local_path, body.remote_path || ""));
        if (subPath === "/download") return sendJsonAcc(res, 200, await mgr.downloadPath(body.remote_path, body.local_path || ""));
        if (subPath === "/rm") return sendJsonAcc(res, 200, await mgr.deleteRemotePath(body.remote_path));
        if (subPath === "/exec") return sendJsonAcc(res, 200, await mgr.execCode(body || {}));
        if (subPath === "/run") return sendJsonAcc(res, 200, await mgr.runJob(body || {}));
      }

      return sendJsonAcc(res, 404, { ok: false, error: `Unknown route: ${urlPath}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, port, tokenPath, openai }));
  });
}

module.exports = { startLoopbackServer };

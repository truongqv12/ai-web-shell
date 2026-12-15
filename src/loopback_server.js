const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function startLoopbackServer({ port, userDataDir, providers, getUnifiedMemory, onQuit }) {
  const tokenPath = path.join(userDataDir, "loopback.token");
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(tokenPath, token, { encoding: "utf-8", mode: 0o600 });

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${token}`) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    try {
      const urlPath = (req.url || "/").split("?")[0];

      // ==================== GLOBAL ROUTES ====================
      if (req.method === "GET" && urlPath === "/health") {
        const providerStatuses = {};
        for (const [name, mgr] of Object.entries(providers)) {
          const st = await mgr.getStatus();
          // Avoid repeating full process list inside each provider summary
          const { memory: _m, ...slim } = st;
          providerStatuses[name] = slim;
        }
        return sendJson(res, 200, {
          ok: true,
          architecture: "unified-multi-provider-lazy",
          port,
          providers: providerStatuses,
          memory: getUnifiedMemory(),
        });
      }

      if (req.method === "GET" && urlPath === "/metrics") {
        const perProvider = {};
        for (const [name, mgr] of Object.entries(providers)) {
          perProvider[name] = {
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

      if (req.method === "POST" && urlPath === "/warm") {
        const body = await readJsonBody(req);
        const target = String(body.provider || "all").toLowerCase();
        // Keep 'all' lean (gemini + chatgpt); warm 'aistudio' only when explicitly requested
        const names = Object.keys(providers).filter((n) => (target === "all" ? n === "gemini" || n === "chatgpt" : target === n));
        const entries = await Promise.all(
          names.map(async (name) => {
            try {
              return [name, await providers[name].warmUp()];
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
        const results = {};
        for (const [name, mgr] of Object.entries(providers)) {
          if (target === "all" || target === name) {
            results[name] = await mgr.purgeMemory(body || {});
          }
        }
        return sendJson(res, 200, { ok: true, results, memory: getUnifiedMemory() });
      }

      if (req.method === "POST" && urlPath === "/quit") {
        for (const mgr of Object.values(providers)) {
          await mgr.flushSession();
        }
        sendJson(res, 200, { ok: true, quitting: true });
        setTimeout(() => onQuit(), 50);
        return;
      }

      // ==================== PROVIDER-SCOPED ROUTES: /api/:provider/... ====================
      const m = urlPath.match(/^\/api\/(gemini|chatgpt|aistudio)(\/.*)$/);
      if (!m) {
        return sendJson(res, 404, { ok: false, error: `Unknown route: ${urlPath}` });
      }
      const providerName = m[1];
      const subPath = m[2];
      const mgr = providers[providerName];
      if (!mgr) {
        return sendJson(res, 404, { ok: false, error: `Unknown provider: ${providerName}` });
      }

      if (req.method === "GET" && subPath === "/health") {
        return sendJson(res, 200, await mgr.getStatus());
      }
      if (req.method === "GET" && subPath === "/jobs") {
        return sendJson(res, 200, { ok: true, provider: providerName, jobs: mgr.listJobs() });
      }
      if (req.method === "GET" && subPath === "/has-cookie") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const present = await mgr.hasCookie(u.searchParams.get("domain") || "", u.searchParams.get("name") || "");
        return sendJson(res, 200, { ok: true, provider: providerName, present });
      }
      if (req.method === "GET" && subPath === "/projects" && typeof mgr.listProjects === "function") {
        return sendJson(res, 200, await mgr.listProjects());
      }
      if (req.method === "GET" && subPath === "/chats" && typeof mgr.listChats === "function") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const limit = Number(u.searchParams.get("limit") || 20);
        const offset = Number(u.searchParams.get("offset") || 0);
        return sendJson(res, 200, await mgr.listChats({ limit, offset }));
      }
      if (req.method === "GET" && subPath === "/voices" && typeof mgr.listVoices === "function") {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        const lang = u.searchParams.get("lang") || "";
        const query = u.searchParams.get("q") || "";
        const limit = Number(u.searchParams.get("limit") || 60);
        return sendJson(res, 200, await mgr.listVoices({ lang, query, limit }));
      }

      if (req.method !== "POST") {
        return sendJson(res, 405, { ok: false, error: "Method not allowed" });
      }

      const body = await readJsonBody(req);
      if (subPath === "/warm" && typeof mgr.warmUp === "function") {
        return sendJson(res, 200, await mgr.warmUp());
      }
      if (subPath === "/show") {
        mgr.ensureMainWindow({ show: true });
        return sendJson(res, 200, { ok: true, provider: providerName, visible: true });
      }
      if (subPath === "/hide") {
        mgr.hideMainWindow();
        return sendJson(res, 200, { ok: true, provider: providerName, visible: false });
      }
      if (subPath === "/purge-memory") {
        return sendJson(res, 200, { ok: true, provider: providerName, ...(await mgr.purgeMemory(body || {})) });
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
        return sendJson(res, 200, await mgr.importCookies(payload, body.reload !== false));
      }
      if (subPath === "/submit") {
        return sendJson(res, 200, await mgr.submitTask(body));
      }
      if (subPath === "/collect") {
        return sendJson(res, 200, await mgr.collectJob(body));
      }
      if (subPath === "/run") {
        return sendJson(res, 200, await mgr.runTask(body));
      }
      if (subPath === "/close-job") {
        return sendJson(res, 200, mgr.closeJob(body.job_id));
      }
      if (subPath === "/tts") {
        if (providerName === "gemini" && typeof mgr.synthesizeText === "function") {
          return sendJson(res, 200, await mgr.synthesizeText(body || {}));
        }
        if ((providerName === "chatgpt" || providerName === "aistudio") && typeof mgr.synthesize === "function") {
          return sendJson(res, 200, await mgr.synthesize(body || {}));
        }
      }

      if (subPath === "/read" && typeof mgr.readConversation === "function") {
        return sendJson(res, 200, await mgr.readConversation(body.chat_url || body.id || "", { tag: body.tag || "" }));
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
        if (subPath === "/project/create") return sendJson(res, 200, await mgr.createProject(body.name));
        if (subPath === "/project/chats") return sendJson(res, 200, await mgr.listProjectChats(body.project));
        if (subPath === "/project/instructions") {
          return sendJson(
            res,
            200,
            await mgr.projectInstructions(body.project, {
              instructions: typeof body.instructions === "string" ? body.instructions : null,
            })
          );
        }
        if (subPath === "/project/add-files") return sendJson(res, 200, await mgr.addProjectFiles(body.project, body.files));
      }

      return sendJson(res, 404, { ok: false, error: `Unknown route: ${urlPath}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, port, tokenPath }));
  });
}

module.exports = { startLoopbackServer };

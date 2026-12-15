#!/usr/bin/env node
/**
 * Unified Zero-Dependency CLI for AI Web Shell (Gemini Ultra + ChatGPT Projects).
 * Runs directly via `ELECTRON_RUN_AS_NODE=1 AIWebShell.exe` (no Python / Node needed).
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { packCodeContext } = require("./code_packer");
const { loadSessions, findSession, upsertSession } = require("./session_store");
const { runBatchTtsScript } = require("./tts_runner");

const PORT = Number(process.env.AI_SHELL_PORT || 19450);
const APPDATA = process.env.APPDATA || path.join(process.env.USERPROFILE || process.env.HOME || ".", "AppData", "Roaming");
const USER_DATA_DIR = process.env.AI_USER_DATA_DIR || path.join(APPDATA, "ai-web-shell");
const TOKEN_FILE = path.join(USER_DATA_DIR, "loopback.token");
const DEFAULT_PACK_DIR = path.join(
  process.env.AI_OUTPUT_DIR || (process.env.AI_SHELL_EXE ? path.join(path.dirname(process.env.AI_SHELL_EXE), "outputs") : path.resolve(__dirname, "..", "outputs")),
  "packs"
);

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf-8").trim();
  } catch {
    return "";
  }
}

function httpJson(method, route, body = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const token = readToken();
    if (!token) return reject(new Error(`Loopback token missing at ${TOKEN_FILE}. AIWebShell is not running.`));
    const payload = body !== null ? Buffer.from(JSON.stringify(body), "utf-8") : null;
    const headers = { Authorization: `Bearer ${token}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ host: "127.0.0.1", port: PORT, path: route, method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        if (res.statusCode && res.statusCode >= 400) return reject(new Error(`Shell HTTP ${res.statusCode}: ${text}`));
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`Invalid JSON: ${text.slice(0, 200)}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${method} ${route}`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function isShellAlive() {
  if (!fs.existsSync(TOKEN_FILE)) return false;
  try {
    const res = await httpJson("GET", "/health", null, 1500);
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

function resolveShellLaunch(hidden = true) {
  const args = [];
  let exe = process.env.AI_SHELL_EXE || "";
  if (!exe) {
    const base = path.basename(process.execPath).toLowerCase();
    if (base !== "node.exe" && base !== "node" && base !== "electron.exe" && base !== "electron") {
      exe = process.execPath;
    } else {
      const shellDir = path.resolve(__dirname, "..");
      const fallbackElectron = path.resolve(shellDir, "..", "gemini_shell", "node_modules", "electron", "dist", "electron.exe");
      exe = fs.existsSync(fallbackElectron) ? fallbackElectron : process.execPath;
      args.push(shellDir);
    }
  }
  if (hidden) args.push("--hidden");
  return { exe, args, cwd: path.dirname(exe) };
}

async function ensureShellRunning(hidden = true) {
  if (await isShellAlive()) return;
  const { exe, args, cwd } = resolveShellLaunch(hidden);
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, args, { cwd, env: childEnv, detached: true, stdio: "ignore", windowsHide: hidden });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isShellAlive()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for AIWebShell loopback server on 127.0.0.1:${PORT}`);
}

function parseArgs(argv) {
  const positional = [];
  const opts = { files: [], packPaths: [], include: [], ignore: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--mode" || a === "-m") opts.mode = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--effort" || a === "-e") opts.effort = argv[++i];
    else if (a === "--project" || a === "-P") opts.project = argv[++i];
    else if (a === "--provider") opts.provider = argv[++i];
    else if (a === "--file" || a === "-f") opts.files.push(argv[++i]);
    else if (a === "--pack") opts.packPaths.push(argv[++i]);
    else if (a === "--compress") opts.compress = true;
    else if (a === "--outline") opts.outline = true;
    else if (a === "--style") {
      const val = argv[++i];
      opts.packStyle = val;
      opts.ttsStyle = val;
    }
    else if (a === "--pack-style") opts.packStyle = argv[++i];
    else if (a === "--voice-style") opts.ttsStyle = argv[++i];
    else if (a === "--voice" || a === "-v") opts.voice = argv[++i];
    else if (a === "--lang") opts.lang = argv[++i];
    else if (a === "--format") opts.format = argv[++i];
    else if (a === "--text") opts.text = argv[++i];
    else if (a === "--text-file") opts.textFile = argv[++i];
    else if (a === "--script") opts.script = argv[++i];
    else if (a === "--message-id") opts.messageId = argv[++i];
    else if (a === "--cooldown") opts.cooldownSec = Number(argv[++i]);
    else if (a === "--loudnorm") opts.loudnorm = true;
    else if (a === "--no-cache") opts.noCache = true;
    else if (a === "--allow-api-key") opts.allowApiKey = true;
    else if (a === "--speaker1-voice") opts.speaker1Voice = argv[++i];
    else if (a === "--speaker2-voice") opts.speaker2Voice = argv[++i];
    else if (a === "--tag") opts.tag = argv[++i];
    else if (a === "--turn") opts.turn = argv[++i];
    else if (a === "--no-media") opts.noMedia = true;
    else if (a === "--approve" || a === "--auto-approve") opts.autoApprove = true;
    else if (a === "--no-auto-approve") opts.noAutoApprove = true;
    else if (a === "--include") opts.include.push(argv[++i]);
    else if (a === "--ignore") opts.ignore.push(argv[++i]);
    else if (a === "--packer") opts.packer = argv[++i];
    else if (a === "--prompt" || a === "-p") opts.prompt = argv[++i];
    else if (a === "--prompt-file") opts.promptFile = argv[++i];
    else if (a === "--inline-prompt") opts.inlinePrompt = true;
    else if (a === "--set") opts.setText = argv[++i];
    else if (a === "--set-file") opts.setFile = argv[++i];
    else if (a === "--chat-url" || a === "-u") opts.chatUrl = argv[++i];
    else if (a === "--continue" || a === "-c") opts.continueChat = true;
    else if (a === "--job-id" || a === "-j") opts.jobId = argv[++i];
    else if (a === "--out" || a === "-o") opts.outDir = argv[++i];
    else if (a === "--out-md" || a === "--save-md") opts.outMd = argv[++i];
    else if (a === "--limit" || a === "-l") opts.limit = Number(argv[++i]);
    else if (a === "--offset") opts.offset = Number(argv[++i]);
    else if (a === "--timeout" || a === "-t") opts.timeoutSec = Number(argv[++i]);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--http-cache") opts.clearHttpCache = true;
    else if (a === "--evict") opts.evict = true;
    else if (a === "--recreate") opts.recreate = true;
    else if (a === "--start") opts.autoStart = true;
    else if (!a.startsWith("-")) positional.push(a);
    else throw new Error(`Unknown flag: ${a}`);
  }
  return { positional, opts };
}

function maybeWriteOutMd(result, outMdPath) {
  if (!outMdPath || !result) return result;
  let md = "";
  if (typeof result.full_markdown === "string" && result.full_markdown.trim()) {
    md = result.full_markdown;
  } else if (typeof result.last_assistant_text === "string" && result.last_assistant_text.trim()) {
    md = result.last_assistant_text;
  } else if (typeof result.text === "string" && result.text.trim()) {
    md = result.text;
  } else if (result.file_path && /\.(md|txt)$/i.test(result.file_path) && fs.existsSync(result.file_path)) {
    md = fs.readFileSync(result.file_path, "utf-8");
  }
  if (!md) return result;
  const abs = path.resolve(outMdPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, md, "utf-8");
  return { ...result, saved_md_path: abs, saved_md_chars: md.length };
}

function prepareFilesWithPack(opts) {
  const files = opts.files.map((f) => path.resolve(f));
  if (!opts.packPaths || opts.packPaths.length === 0) {
    return { files, packMeta: null };
  }
  const packMeta = packCodeContext(opts.packPaths, {
    outDir: DEFAULT_PACK_DIR,
    style: opts.packStyle || "md",
    compress: Boolean(opts.compress),
    outline: Boolean(opts.outline),
    include: opts.include,
    ignore: opts.ignore,
    packer: opts.packer || "builtin",
  });
  files.push(packMeta.file_path);
  return { files, packMeta };
}

function resolvePrompt(positional, opts) {
  if (opts.promptFile) return fs.readFileSync(path.resolve(opts.promptFile), "utf-8").trim();
  if (typeof opts.prompt === "string" && opts.prompt.length > 0) return opts.prompt;
  return positional.join(" ").trim();
}

function resolveChatTarget(rawTarget) {
  const q = String(rawTarget || "").trim();
  if (!q) return "";
  if (/^https?:\/\//i.test(q)) return q;
  const rec = findSession(q);
  return (rec && rec.chat_url) || q;
}

function maybeAutoAttachLongPrompt(prompt, files, { mode = "chat", inlinePrompt = false } = {}) {
  const isTextMode = mode === "chat" || mode === "search" || mode === "deep_research" || mode === "task" || mode === "computer";
  if (!prompt || !isTextMode || inlinePrompt) {
    return { prompt, files, autoAttachMeta: null };
  }
  const normalized = String(prompt).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  const lineCount = normalized ? normalized.split("\n").length : 0;
  const charThreshold = Math.max(400, Number(process.env.AI_AUTO_ATTACH_CHARS || 1500));
  const lineThreshold = Math.max(4, Number(process.env.AI_AUTO_ATTACH_LINES || 10));
  if (normalized.length <= charThreshold && lineCount < lineThreshold) {
    return { prompt: normalized, files, autoAttachMeta: null };
  }

  fs.mkdirSync(DEFAULT_PACK_DIR, { recursive: true });
  const briefName = `prompt_brief_${Date.now()}.md`;
  const briefPath = path.join(DEFAULT_PACK_DIR, briefName);
  fs.writeFileSync(briefPath, normalized + "\n", "utf-8");

  const hasExtraAttachments = Array.isArray(files) && files.length > 0;
  const triggerPrompt = hasExtraAttachments
    ? `Hãy đọc kỹ toàn bộ đề bài và yêu cầu chi tiết trong tệp đính kèm (${briefName}) cùng các tệp mã nguồn, tài liệu và ảnh chụp giao diện đính kèm, rồi trả lời đầy đủ, chuyên sâu, có cấu trúc rõ ràng.`
    : `Hãy đọc kỹ toàn bộ đề bài và yêu cầu chi tiết trong tệp đính kèm (${briefName}) và trả lời đầy đủ, chuyên sâu, có cấu trúc rõ ràng.`;

  return {
    prompt: triggerPrompt,
    files: [briefPath, ...(files || [])],
    autoAttachMeta: {
      file_path: briefPath,
      original_chars: normalized.length,
      original_lines: lineCount,
    },
  };
}

function printHelp() {
  console.log(`AI Web Shell Unified CLI (Gemini Ultra + ChatGPT Projects — 1 Binary, Lazy-Load, Zero MCP Overhead)

Usage:
  ai-cli <global-cmd> [options]
  ai-cli gemini <cmd> [options]
  ai-cli chatgpt <cmd> [options]
  ai-cli tts [subcmd|text] [options]

Global Commands:
  status [--start]                                 Unified status of Gemini + ChatGPT + AI Studio TTS & total RAM
  warm [all|gemini|chatgpt|aistudio]               Start hidden daemon & pre-warm web pages ('all' = gemini + chatgpt)
  pack <path1> [path2 ...] [pack-options]          Pack multiple files/dirs into ONE AI-ready .md/.xml file
  sessions [--provider all|gemini|chatgpt] [-l N]  List saved async sessions (job_id, chat_url, status)
  fetch <job_id|chat_url|uuid> [--out-md file.md]  Fetch result of a submitted/timed-out session (fast Hybrid API first)
  metrics                                          Full process-tree RAM breakdown
  purge [--provider all|gemini|chatgpt|aistudio] [--http-cache] [--evict]
  quit                                             Flush all cookies & exit cleanly (0 MB RAM)

TTS Commands ($0 Speech Generation — AI Studio 2,000+ voices / ChatGPT 9 voices / Gemini 0.3s direct):
  tts voices [--provider all|aistudio|chatgpt|gemini]
                                                   List available voices, styles & locales across TTS engines
  tts "<text>" [--provider aistudio|gemini|chatgpt] [--voice <name>] [--style "..."] [--lang fr-FR] [--out <file>]
                                                   Synthesize single text ($0; default provider: aistudio)
  tts --text-file <file.txt> [tts-options]         Synthesize UTF-8 text from file
  tts --chat-url <chatgpt_url> [--voice orbit]     Synthesize existing ChatGPT assistant reply (0 LLM turns)
  tts --script <voice_script.json> [--out <dir>] [--loudnorm] [--no-cache] [--cooldown 4]
                                                   Batch render multi-scene/multi-speaker script with SHA-256 resume,
                                                   timeline.json & automatic FFmpeg concat (-14 LUFS with --loudnorm)
  tts show | hide | status | warm | purge          Control lazy-load AI Studio TTS window (e.g. open Voice Design)

Provider Commands (ai-cli <gemini|chatgpt> <cmd>):
  status [--start]                                 Check provider login, durability & window state
  warm                                             Pre-warm provider page hidden in tray
  run [prompt] [options]                           Submit + wait + return text or downloaded file path
  submit [prompt] [options]                        Async submit only (returns job_id + chat_url; supports --tag)
  collect [options]                                Collect async job_id / chat_url
  read <tag|chat_url|id> [--out-md file.md]        Read full conversation as Markdown (Gemini & ChatGPT)
  check <tag|chat_url|id> [--tag n] [--no-auto-approve]
                                                   (Gemini) Fast non-blocking status check (auto-clicks [Cho phép]/[Allow] by default)
  approve <tag|chat_url|id> [--tag name]           (Gemini) Auto-click pending Skill/Tool confirmation ([Cho phép] / [Allow])
  pull <tag|chat_url|id> [--out dir] [--turn ...]  (Gemini) Pull Markdown + auto-download .mp4 videos, images & .zip files
  import-cookies <file1> [file2 ...]               Import Netscape .txt or Cookie-Editor .json cookies
  show | hide | jobs | purge [--http-cache] [--evict] | recycle [--recreate]

ChatGPT-Only Project & Hybrid Read Commands (ai-cli chatgpt ...):
  projects                                         List all Projects with URLs (<1s via Hybrid API)
  chats [--limit 20] [--offset 0]                  List recent conversations (<300ms via Hybrid API)
  read <chat_url|uuid>                             Read full conversation as pure Markdown (<400ms via Hybrid API)
  project-create "<name>"                          Create a new Project & return its URL
  project-chats --project "<name|url>"             List conversations inside a Project (<400ms via Hybrid API)
  project-instructions --project "<name|url>"      Read (<400ms + Sources list) or update (--set / --set-file) Instructions
  project-add-files --project "<name|url>" -f <f>  Upload files (or --pack <dir>) into Project Sources (?tab=sources)

Common Options for run / submit:
  --mode, -m <mode>         Gemini: chat|task|computer|image|video|music|deep_research | ChatGPT: chat|image|search|deep_research
  --tag <name>              Assign/lookup short session tag in sessions.json (e.g. --tag ep06)
  --turn <auto|last|all|N>  (Gemini pull) Which turn(s) to download media from (default: auto = latest turn with media)
  --no-media                (Gemini pull) Pull Markdown only without downloading videos/images
  --auto-approve / --approve Auto-click Skill/Tool approval ([Cho phép]/[Allow]) — default ON for check/collect/run (use --no-auto-approve to disable)
  --model <model>           Gemini: auto|hydrogen|neon|carbon            | ChatGPT: gpt-6.2|gpt-6|gpt-5.6-sol
  --effort, -e <level>      Gemini: low|medium|high|max                  | ChatGPT: instant|medium|high|max
  --project, -P <name|url>  (ChatGPT) Start chat inside a specific Project
  --file, -f <path>         Attach reference files (repeatable; Gemini supports up to 10 incl. .mp4+.jpg)
  --pack <path>             Pack file(s)/folder(s) into ONE single .md/.xml attachment (repeatable, zero-dep Repomix-style)
  --compress                Strip comments & excess blank lines when packing (--pack / pack)
  --outline                 Keep imports/signatures outline only when packing huge repos
  --pack-style <md|xml>     Packed output format (default: md — universal for ChatGPT & Gemini)
  --include <globs>         Comma-separated include globs for packing (e.g. "*.ts,*.js")
  --ignore <globs>          Comma-separated ignore globs for packing (e.g. "*.test.js")
  --packer <builtin|repomix> Built-in instant packer (default) or external repomix CLI
  --prompt-file <path>      Read UTF-8 prompt from file (long prompts >1500 chars or >=10 lines auto-attach as prompt_brief.md)
  --inline-prompt           Force long prompts inline into the chat box instead of auto-attaching as .md file
  --chat-url, -u <url>      Continue same conversation session
  --continue, -c            Continue active conversation without resetting
  --out, -o <dir>           Output directory (or output file for 'pack')
  --out-md <file.md>        Save full UTF-8 Markdown answer directly to file (no JSON parsing needed!)
  --timeout, -t <sec>       Timeout seconds (video: 360-420; deep_research: 600-900)
`);
}

function resolveDefaultModelAndEffort(provider, mode) {
  if (provider === "chatgpt") {
    if (mode === "image") {
      return {
        model: process.env.CHATGPT_IMAGE_MODEL ?? "gpt-5.6-sol",
        effort: process.env.CHATGPT_IMAGE_EFFORT ?? "instant",
      };
    }
    return {
      model: process.env.CHATGPT_DEFAULT_MODEL ?? "gpt-6.2",
      effort: process.env.CHATGPT_DEFAULT_EFFORT ?? "high",
    };
  }
  if (mode === "image") {
    return {
      model: process.env.GEMINI_IMAGE_MODEL ?? "auto",
      effort: process.env.GEMINI_IMAGE_EFFORT ?? "",
    };
  }
  if (mode === "video" || mode === "music" || mode === "task" || mode === "computer") {
    return {
      model: mode === "task" || mode === "computer" ? "" : (process.env.GEMINI_MEDIA_MODEL ?? ""),
      effort: mode === "task" || mode === "computer" ? "" : (process.env.GEMINI_MEDIA_EFFORT ?? ""),
    };
  }
  return {
    model: process.env.GEMINI_DEFAULT_MODEL ?? "carbon",
    effort: process.env.GEMINI_DEFAULT_EFFORT ?? "high",
  };
}

async function runProviderCmd(provider, cmd, positional, opts) {
  const api = `/api/${provider}`;
  switch (cmd) {
    case "status":
      if (opts.autoStart) await ensureShellRunning(true);
      if (!(await isShellAlive())) return { running: false, provider, port: PORT };
      return { running: true, provider, ...(await httpJson("GET", `${api}/health`, null, 5000)) };
    case "warm":
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/warm`, {}, 45000);
    case "show":
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/show`, {}, 10000);
    case "hide":
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/hide`, {}, 10000);
    case "jobs":
      if (!(await isShellAlive())) return { ok: true, provider, jobs: [] };
      return httpJson("GET", `${api}/jobs`, null, 5000);
    case "purge":
      if (!(await isShellAlive())) return { ok: true, provider, purged: false, reason: "Shell not running" };
      return httpJson("POST", `${api}/purge-memory`, { clear_http_cache: Boolean(opts.clearHttpCache), evict_renderer: Boolean(opts.evict) }, 15000);
    case "recycle":
      if (!(await isShellAlive())) return { ok: true, provider, recycled: false, reason: "Shell not running" };
      return httpJson("POST", `${api}/recycle`, { recreate: Boolean(opts.recreate), reason: "cli_recycle" }, 20000);
    case "import-cookies": {
      const files = [...positional, ...opts.files].filter(Boolean);
      if (files.length === 0) throw new Error(`Usage: ai-cli ${provider} import-cookies <file1.txt|json> [file2 ...]`);
      await ensureShellRunning(true);
      const results = [];
      for (let i = 0; i < files.length; i++) {
        const fp = path.resolve(files[i]);
        const raw = fs.readFileSync(fp, "utf-8");
        const r = await httpJson("POST", `${api}/import-cookies`, { cookies: raw, reload: i === files.length - 1 }, 35000);
        results.push({ file: path.basename(fp), ...r });
      }
      const last = results[results.length - 1];
      return {
        ok: results.every((r) => r.ok),
        provider,
        files_imported: results.length,
        signed_in: last.signed_in,
        session_durability: last.session_durability,
        has_accounts_lsid: last.has_accounts_lsid,
        has_session_token: last.has_session_token,
        blocked_reason: last.blocked_reason,
        details: results,
      };
    }
    case "projects":
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      await ensureShellRunning(true);
      return httpJson("GET", `${api}/projects`, null, 35000);
    case "chats": {
      await ensureShellRunning(true);
      const q = `?limit=${encodeURIComponent(opts.limit || 20)}&offset=${encodeURIComponent(opts.offset || 0)}`;
      return httpJson("GET", `${api}/chats${q}`, null, 30000);
    }
    case "read": {
      if (provider !== "chatgpt" && provider !== "gemini") throw new Error("Conversation read is supported on 'chatgpt' and 'gemini' providers");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error(`Usage: ai-cli ${provider} read <tag|chat_url|id> [--tag <name>] [--out-md file.md]`);
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      const res = await httpJson("POST", `${api}/read`, { chat_url: target, tag: opts.tag || "" }, 60000);
      return maybeWriteOutMd(res, opts.outMd);
    }
    case "check": {
      if (provider !== "gemini") throw new Error("Async task check is currently supported on 'gemini' provider");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error("Usage: ai-cli gemini check <tag|chat_url|id> [--tag <name>] [--no-auto-approve]");
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      return httpJson(
        "POST",
        `${api}/check`,
        { chat_url: target, tag: opts.tag || "", auto_approve: opts.noAutoApprove ? false : true },
        60000
      );
    }
    case "approve": {
      if (provider !== "gemini") throw new Error("Task approval is currently supported on 'gemini' provider");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error("Usage: ai-cli gemini approve <tag|chat_url|id> [--tag <name>]");
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/approve`, { chat_url: target, tag: opts.tag || "" }, 60000);
    }
    case "pull": {
      if (provider !== "gemini") throw new Error("Async task artifact pull is currently supported on 'gemini' provider");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error("Usage: ai-cli gemini pull <tag|chat_url|id> [--turn auto|last|all|<N>] [--out <dir>] [--out-md file.md] [--no-media] [--tag <name>]");
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      return httpJson(
        "POST",
        `${api}/pull`,
        {
          chat_url: target,
          turn: opts.turn || "auto",
          output_dir: opts.outDir ? path.resolve(opts.outDir) : "",
          out_md: opts.outMd ? path.resolve(opts.outMd) : "",
          download_media: !opts.noMedia,
          tag: opts.tag || "",
        },
        300000
      );
    }
    case "project-create": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const name = opts.project || positional.join(" ").trim();
      if (!name) throw new Error('Usage: ai-cli chatgpt project-create "<name>"');
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/project/create`, { name }, 35000);
    }
    case "project-chats": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional.join(" ").trim();
      if (!project) throw new Error('Usage: ai-cli chatgpt project-chats --project "<name|url>"');
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/project/chats`, { project }, 40000);
    }
    case "project-instructions": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional.join(" ").trim();
      if (!project) throw new Error('Usage: ai-cli chatgpt project-instructions --project "<name|url>" [--set "..." | --set-file <f>]');
      let instructions = null;
      if (opts.setFile) instructions = fs.readFileSync(path.resolve(opts.setFile), "utf-8");
      else if (typeof opts.setText === "string") instructions = opts.setText;
      await ensureShellRunning(true);
      return httpJson("POST", `${api}/project/instructions`, { project, instructions }, 40000);
    }
    case "project-add-files": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional[0];
      const { files: packedFiles, packMeta } = prepareFilesWithPack(opts);
      const files = [...packedFiles, ...positional.slice(opts.project ? 0 : 1).map((f) => path.resolve(f))];
      if (!project || files.length === 0) throw new Error('Usage: ai-cli chatgpt project-add-files --project "<name|url>" (--file <f> | --pack <path>)');
      await ensureShellRunning(true);
      const res = await httpJson("POST", `${api}/project/add-files`, { project, files }, 90000);
      return packMeta ? { ...res, pack_meta: packMeta } : res;
    }
    case "submit": {
      const rawPrompt = resolvePrompt(positional, opts);
      if (!rawPrompt && !opts.dryRun) throw new Error("Prompt is required");
      const mode = opts.mode || "chat";
      const defs = resolveDefaultModelAndEffort(provider, mode);
      const { files: packedFiles, packMeta } = prepareFilesWithPack(opts);
      const { prompt, files, autoAttachMeta } = maybeAutoAttachLongPrompt(rawPrompt, packedFiles, {
        mode,
        inlinePrompt: Boolean(opts.inlinePrompt),
      });
      await ensureShellRunning(true);
      const res = await httpJson(
        "POST",
        `${api}/submit`,
        {
          prompt,
          mode,
          files,
          model: opts.model !== undefined ? opts.model : defs.model,
          effort: opts.effort !== undefined ? opts.effort : defs.effort,
          project: opts.project || "",
          chat_url: resolveChatTarget(opts.chatUrl || ""),
          continue_chat: Boolean(opts.continueChat),
          dry_run: Boolean(opts.dryRun),
          tag: opts.tag || "",
        },
        120000
      );
      let enriched = packMeta ? { ...res, pack_meta: packMeta } : res;
      if (autoAttachMeta) enriched = { ...enriched, prompt_auto_attached: autoAttachMeta };
      return enriched;
    }
    case "collect": {
      const tSec = Number(opts.timeoutSec || (opts.mode === "deep_research" ? 600 : opts.mode === "video" ? 360 : 180));
      await ensureShellRunning(true);
      const res = await httpJson(
        "POST",
        `${api}/collect`,
        {
          job_id: opts.jobId || "",
          chat_url: opts.chatUrl || positional[0] || "",
          mode: opts.mode || "chat",
          output_dir: opts.outDir ? path.resolve(opts.outDir) : "",
          timeout_sec: tSec,
          auto_approve: opts.noAutoApprove ? false : true,
        },
        (tSec + 180) * 1000
      );
      return maybeWriteOutMd(res, opts.outMd);
    }
    case "run": {
      const rawPrompt = resolvePrompt(positional, opts);
      if (!rawPrompt && !opts.dryRun) throw new Error("Prompt is required");
      const mode = opts.mode || "chat";
      const defs = resolveDefaultModelAndEffort(provider, mode);
      const { files: packedFiles, packMeta } = prepareFilesWithPack(opts);
      const { prompt, files, autoAttachMeta } = maybeAutoAttachLongPrompt(rawPrompt, packedFiles, {
        mode,
        inlinePrompt: Boolean(opts.inlinePrompt),
      });
      const tSec = Number(opts.timeoutSec || (mode === "deep_research" ? 600 : mode === "video" ? 360 : 180));
      await ensureShellRunning(true);
      const res = await httpJson(
        "POST",
        opts.dryRun ? `${api}/submit` : `${api}/run`,
        {
          prompt,
          mode,
          files,
          model: opts.model !== undefined ? opts.model : defs.model,
          effort: opts.effort !== undefined ? opts.effort : defs.effort,
          project: opts.project || "",
          chat_url: resolveChatTarget(opts.chatUrl || ""),
          continue_chat: Boolean(opts.continueChat),
          output_dir: opts.outDir ? path.resolve(opts.outDir) : "",
          timeout_sec: tSec,
          dry_run: Boolean(opts.dryRun),
          tag: opts.tag || "",
          auto_approve: opts.noAutoApprove ? false : true,
        },
        (tSec + 180) * 1000
      );
      let enriched = packMeta ? { ...res, pack_meta: packMeta } : res;
      if (autoAttachMeta) enriched = { ...enriched, prompt_auto_attached: autoAttachMeta };
      return maybeWriteOutMd(enriched, opts.outMd);
    }
    default:
      throw new Error(`Unknown ${provider} command '${cmd}'. Run 'ai-cli --help'.`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    printHelp();
    process.exit(0);
  }

  const first = argv[0].toLowerCase();
  let out;

  if (first === "gemini" || first === "chatgpt" || first === "aistudio") {
    const subCmd = (argv[1] || "help").toLowerCase();
    if (subCmd === "help" || subCmd === "-h" || subCmd === "--help") {
      printHelp();
      process.exit(0);
    }
    const { positional, opts } = parseArgs(argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    out = await runProviderCmd(first, subCmd, positional, opts);
  } else {
    const { positional, opts } = parseArgs(argv.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    switch (first) {
      case "status":
        if (opts.autoStart) await ensureShellRunning(true);
        out = !(await isShellAlive()) ? { running: false, port: PORT, idle_ram_mb: 0 } : { running: true, ...(await httpJson("GET", "/health", null, 5000)) };
        break;
      case "warm": {
        const target = (opts.provider || positional[0] || "all").toLowerCase();
        await ensureShellRunning(true);
        out = await httpJson("POST", "/warm", { provider: target }, 60000);
        break;
      }
      case "pack": {
        const inputs = [...positional, ...opts.packPaths, ...opts.files].filter(Boolean);
        if (inputs.length === 0) throw new Error("Usage: ai-cli pack <file-or-dir> [...] [--compress] [--outline] [--style md|xml] [--include ...] [--ignore ...] [--out <file>]");
        out = packCodeContext(inputs, {
          outPath: opts.outDir || "",
          outDir: DEFAULT_PACK_DIR,
          style: opts.packStyle || "md",
          compress: Boolean(opts.compress),
          outline: Boolean(opts.outline),
          include: opts.include,
          ignore: opts.ignore,
          packer: opts.packer || "builtin",
        });
        break;
      }
      case "sessions": {
        const all = loadSessions();
        const provFilter = String(opts.provider || positional[0] || "all").toLowerCase();
        const filtered = provFilter === "all" ? all : all.filter((s) => s.provider === provFilter);
        const lim = Math.min(200, Math.max(1, Number(opts.limit || 20)));
        out = { ok: true, count: Math.min(filtered.length, lim), total: filtered.length, sessions: filtered.slice(0, lim) };
        break;
      }
      case "fetch": {
        const query = opts.chatUrl || opts.jobId || positional[0] || "";
        if (!query) throw new Error("Usage: ai-cli fetch <job_id|chat_url|uuid> [--provider chatgpt|gemini] [--mode ...] [--out-md file.md] [--timeout 180]");
        const rec = findSession(query);
        let provider = (opts.provider || (rec && rec.provider) || "").toLowerCase();
        const chatUrl = (rec && rec.chat_url) || (query.startsWith("http") ? query : "");
        if (!provider) {
          if (chatUrl.includes("gemini.google.com")) provider = "gemini";
          else provider = "chatgpt";
        }
        const mode = opts.mode || (rec && rec.mode) || "chat";
        await ensureShellRunning(true);

        // Fast Hybrid API path for ChatGPT non-deep_research/non-image chats
        if (provider === "chatgpt" && mode !== "deep_research" && mode !== "image") {
          const readTarget = chatUrl || query;
          const readRes = await httpJson("POST", "/api/chatgpt/read", { chat_url: readTarget }, 25000).catch(() => null);
          if (readRes && readRes.ok && readRes.is_complete && readRes.last_assistant_text) {
            out = maybeWriteOutMd({ ...readRes, fetched_via: "hybrid_read" }, opts.outMd);
            break;
          }
          // If still generating and user passed --timeout 0, return in_progress status without blocking
          if (opts.timeoutSec === 0) {
            out = {
              ok: false,
              status: "in_progress",
              provider,
              chat_url: (readRes && readRes.chat_url) || chatUrl || query,
              is_complete: false,
              partial_chars: (readRes && readRes.last_assistant_text && readRes.last_assistant_text.length) || 0,
            };
            break;
          }
        }

        const tSec = Number(opts.timeoutSec || (mode === "deep_research" ? 600 : mode === "video" ? 360 : 180));
        const colRes = await httpJson(
          "POST",
          `/api/${provider}/collect`,
          {
            job_id: (rec && rec.job_id) || opts.jobId || "",
            chat_url: chatUrl || query,
            mode,
            output_dir: opts.outDir ? path.resolve(opts.outDir) : "",
            timeout_sec: tSec,
          },
          (tSec + 180) * 1000
        );
        out = maybeWriteOutMd(colRes, opts.outMd);
        break;
      }
      case "tts": {
        const sub = (positional[0] || "").toLowerCase();

        // Utility subcommands for TTS / AI Studio window
        if (sub === "show" || sub === "hide" || sub === "status" || sub === "warm" || sub === "purge") {
          out = await runProviderCmd("aistudio", sub, positional.slice(1), opts);
          break;
        }

        if (sub === "voices") {
          const prov = String(opts.provider || positional[1] || "all").toLowerCase();
          const geminiLocales = {
            ok: true,
            provider: "gemini",
            engine: "XqA3Ic batchexecute (0.2-0.4s, 0 LLM turns, 1 voice per locale)",
            formats: ["mp3", "ogg"],
            sample_locales: ["vi-VN", "fr-FR", "fr-CA", "en-US", "en-GB", "ja-JP", "ko-KR", "de-DE", "es-ES", "zh-CN"],
          };
          if (prov === "gemini") {
            out = geminiLocales;
            break;
          }
          await ensureShellRunning(true);
          if (prov === "aistudio") {
            const qs = [];
            if (opts.lang) qs.push(`lang=${encodeURIComponent(opts.lang)}`);
            if (opts.limit) qs.push(`limit=${encodeURIComponent(opts.limit)}`);
            const suffix = qs.length ? `?${qs.join("&")}` : "";
            out = await httpJson("GET", `/api/aistudio/voices${suffix}`, null, opts.lang ? 60000 : 15000);
          } else if (prov === "chatgpt") {
            out = await httpJson("GET", "/api/chatgpt/voices", null, 25000);
          } else if (prov === "all") {
            const [aistudio, chatgpt] = await Promise.all([
              httpJson("GET", "/api/aistudio/voices", null, 15000).catch((e) => ({ ok: false, error: e.message })),
              httpJson("GET", "/api/chatgpt/voices", null, 25000).catch((e) => ({ ok: false, error: e.message })),
            ]);
            out = { ok: true, providers: { aistudio, chatgpt, gemini: geminiLocales } };
          } else {
            throw new Error(`Unsupported TTS provider '${prov}'. Valid: all, aistudio, chatgpt, gemini`);
          }
          break;
        }

        // Batch YouTube / documentary script mode
        if (opts.script) {
          await ensureShellRunning(true);
          const tSec = Number(opts.timeoutSec || 120);
          out = await runBatchTtsScript({
            scriptPath: opts.script,
            providerOverride: opts.provider || "",
            voiceOverride: opts.voice || "",
            langOverride: opts.lang || "",
            formatOverride: opts.format || "",
            outDir: opts.outDir || "",
            loudnorm: Boolean(opts.loudnorm),
            noCache: Boolean(opts.noCache),
            cooldownSec: opts.cooldownSec,
            timeoutSec: tSec,
            allowApiKey: Boolean(opts.allowApiKey),
            callProviderTts: (prov, payload) => httpJson("POST", `/api/${prov}/tts`, payload, (tSec + 120) * 1000),
          });
          break;
        }

        // Single-shot TTS mode
        let text = "";
        if (opts.textFile) text = fs.readFileSync(path.resolve(opts.textFile), "utf-8").trim();
        else if (typeof opts.text === "string" && opts.text.length > 0) text = opts.text;
        else if (positional.length > 0) text = positional.join(" ").trim();

        let provider = String(opts.provider || "").toLowerCase();
        if (!provider) {
          if (opts.chatUrl && /chatgpt\.com|chat\.openai\.com/i.test(opts.chatUrl)) provider = "chatgpt";
          else provider = "aistudio";
        }
        if (!["aistudio", "gemini", "chatgpt"].includes(provider)) {
          throw new Error(`Unsupported TTS provider '${provider}'. Valid: aistudio, gemini, chatgpt`);
        }
        if (!text && !(provider === "chatgpt" && opts.chatUrl)) {
          throw new Error('Usage: ai-cli tts "<text>" [--provider aistudio|gemini|chatgpt] [--voice <name>] [--style "..."] [--out <file>] OR ai-cli tts --script <voice_script.json>');
        }

        let outputPath = "";
        if (opts.outDir) {
          const absOut = path.resolve(opts.outDir);
          if (/\.(wav|mp3|ogg|aac)$/i.test(absOut)) {
            outputPath = absOut;
          } else {
            const defExt = provider === "aistudio" ? "wav" : opts.format === "ogg" ? "ogg" : opts.format === "aac" ? "aac" : "mp3";
            fs.mkdirSync(absOut, { recursive: true });
            outputPath = path.join(absOut, `tts_${provider}_${Date.now()}.${defExt}`);
          }
        }

        const tSec = Number(opts.timeoutSec || (provider === "gemini" ? 30 : 120));
        await ensureShellRunning(true);

        if (provider === "aistudio") {
          out = await httpJson(
            "POST",
            "/api/aistudio/tts",
            {
              text,
              voice: opts.voice || opts.speaker1Voice || "",
              lang: opts.lang || "",
              style: opts.ttsStyle || "",
              speaker1_voice: opts.speaker1Voice || "",
              speaker2_voice: opts.speaker2Voice || "",
              output_path: outputPath,
              timeout_sec: tSec,
              allow_api_key: Boolean(opts.allowApiKey),
            },
            (tSec + 120) * 1000
          );
        } else if (provider === "gemini") {
          out = await httpJson(
            "POST",
            "/api/gemini/tts",
            {
              text,
              lang: opts.lang || "vi-VN",
              format: opts.format || (outputPath.toLowerCase().endsWith(".ogg") ? "ogg" : "mp3"),
              output_path: outputPath,
            },
            60000
          );
        } else {
          out = await httpJson(
            "POST",
            "/api/chatgpt/tts",
            {
              text,
              chat_url: opts.chatUrl || "",
              message_id: opts.messageId || "",
              voice: opts.voice || "glimmer",
              format: opts.format || (outputPath.toLowerCase().endsWith(".aac") ? "aac" : "mp3"),
              output_path: outputPath,
              timeout_sec: tSec,
            },
            (tSec + 120) * 1000
          );
        }
        break;
      }
      case "metrics":
        out = !(await isShellAlive()) ? { running: false, port: PORT } : { running: true, ...(await httpJson("GET", "/metrics", null, 5000)) };
        break;
      case "purge":
        out = !(await isShellAlive())
          ? { ok: true, purged: false, reason: "Shell not running" }
          : await httpJson("POST", "/purge-memory", { provider: opts.provider || "all", clear_http_cache: Boolean(opts.clearHttpCache), evict_renderer: Boolean(opts.evict) }, 15000);
        break;
      case "quit":
      case "shutdown":
        out = !(await isShellAlive()) ? { ok: true, already_stopped: true } : await httpJson("POST", "/quit", {}, 10000);
        break;
      default:
        throw new Error(`Unknown command '${first}'. Use 'ai-cli gemini ...', 'ai-cli chatgpt ...', or 'ai-cli --help'.`);
    }
  }

  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});

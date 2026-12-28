#!/usr/bin/env node
/**
 * Unified Zero-Dependency CLI for AI Web Shell (Gemini Ultra + ChatGPT Projects).
 * Runs directly via `ELECTRON_RUN_AS_NODE=1 AIWebShell.exe` (no Python / Node needed).
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { packCodeContext } = require("./code_packer");
const { loadSessions, findSession, upsertSession } = require("./session_store");
const { runBatchTtsScript, runBatchTtsSpec, splitTextIntoTtsScenes } = require("./tts_runner");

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

function spawnDetachedBreakaway(exe, args, cwd, hidden) {
  if (process.platform === "win32") {
    try {
      // Spawn via WMI Win32_Process.Create so AIWebShell.exe breaks out of any caller Job Object
      // (e.g. Pi / OpenCode / Claude Code / Orca tool subshells with KILL_ON_JOB_CLOSE).
      const quoteCmd = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
      const cmdLine = [quoteCmd(exe), ...args.map(quoteCmd)].join(" ");
      const psEsc = (s) => String(s).replace(/'/g, "''");
      const psScript = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${psEsc(cmdLine)}'; CurrentDirectory = '${psEsc(cwd)}' }; if ($r.ReturnValue -ne 0) { exit 1 }`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript], {
        windowsHide: true,
        timeout: 8000,
        stdio: "ignore",
      });
      if (r.status === 0) return;
    } catch {}
  }
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, args, { cwd, env: childEnv, detached: true, stdio: "ignore", windowsHide: hidden });
  child.unref();
}

async function ensureShellRunning(hidden = true) {
  if (await isShellAlive()) return;
  const { exe, args, cwd } = resolveShellLaunch(hidden);
  spawnDetachedBreakaway(exe, args, cwd, hidden);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isShellAlive()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for AIWebShell loopback server on 127.0.0.1:${PORT}`);
}

function parseArgs(argv) {
  const positional = [];
  const opts = { files: [], packPaths: [], include: [], ignore: [], uploads: [], downloads: [], installs: [], scriptArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--mode" || a === "-m") opts.mode = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--effort" || a === "-e") opts.effort = argv[++i];
    else if (a === "--project" || a === "-P") opts.project = argv[++i];
    else if (a === "--provider") opts.provider = argv[++i];
    else if (a === "--account" || a === "-A") opts.account = argv[++i];
    else if (a === "--label") opts.label = argv[++i];
    else if (a === "--purge") opts.purgeData = true;
    else if (a === "--no-show") opts.noShow = true;
    else if (a === "--create") opts.create = true;
    else if (a === "--url") opts.url = argv[++i];
    else if (a === "--no-bundles") opts.noBundles = true;
    else if (a === "--live") opts.live = true;
    else if (a === "--system") opts.system = argv[++i];
    else if (a === "--system-file") opts.systemFile = argv[++i];
    else if (a === "--retries") opts.retries = Number(argv[++i]);
    else if (a === "--fallback") opts.fallback = argv[++i];
    else if (a === "--all") opts.all = true;
    else if (a === "--refresh") opts.refresh = true;
    else if (a === "--rotate") opts.rotate = true;
    else if (a === "--raw") opts.raw = true;
    else if (a === "--grounding") opts.grounding = true;
    else if (a === "--no-grounding") opts.grounding = false;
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
    else if (a === "--chunk-words") opts.chunkWords = Number(argv[++i]);
    else if (a === "--chunk-chars") opts.chunkChars = Number(argv[++i]);
    else if (a === "--pause") opts.pauseMs = Number(argv[++i]);
    else if (a === "--no-chunk") opts.noChunk = true;
    else if (a === "--no-rotate") opts.noRotate = true;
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
    else if (a === "--rpc-timeout") opts.rpcTimeoutSec = Number(argv[++i]);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--http-cache") opts.clearHttpCache = true;
    else if (a === "--evict") opts.evict = true;
    else if (a === "--recreate") opts.recreate = true;
    else if (a === "--start") opts.autoStart = true;
    else if (a === "--gpu") opts.gpu = argv[++i];
    else if (a === "--tpu") opts.tpu = argv[++i];
    else if (a === "--high-mem") opts.highMem = true;
    else if (a === "--keep") opts.keep = true;
    else if (a === "--code") opts.code = argv[++i];
    else if (a === "--bash") opts.bash = argv[++i];
    else if (a === "--upload") opts.uploads.push(argv[++i]);
    else if (a === "--download") opts.downloads.push(argv[++i]);
    else if (a === "--install") opts.installs.push(argv[++i]);
    else if (a === "--arg" || a === "--args") opts.scriptArgs.push(argv[++i]);
    else if (a === "--endpoint") opts.endpoint = argv[++i];
    else if (a === "--log-file") opts.logFile = argv[++i];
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

function resolveSystem(opts) {
  const parts = [];
  if (opts.systemFile) parts.push(fs.readFileSync(path.resolve(opts.systemFile), "utf-8").trim());
  if (typeof opts.system === "string" && opts.system.trim()) parts.push(opts.system.trim());
  return parts.filter(Boolean).join("\n\n");
}

function resolveChatTarget(rawTarget) {
  const q = String(rawTarget || "").trim();
  if (!q) return "";
  if (/^https?:\/\//i.test(q)) return q;
  const rec = findSession(q);
  return (rec && rec.chat_url) || q;
}

const ACCOUNT_ENV = { gemini: "AI_GEMINI_ACCOUNT", aistudio: "AI_GEMINI_ACCOUNT", colab: "AI_GEMINI_ACCOUNT", chatgpt: "AI_CHATGPT_ACCOUNT" };

/**
 * Account to use for a provider call:
 *   --account flag > account recorded on the target session (tag/chat_url/job) > AI_GEMINI_ACCOUNT / AI_CHATGPT_ACCOUNT env > shell default.
 * AI Studio shares Google accounts with Gemini.
 */
function resolveAccount(provider, opts, rawTarget = "") {
  if (opts.account) return String(opts.account).trim().toLowerCase();
  const q = String(rawTarget || "").trim();
  if (q) {
    const rec = findSession(q);
    if (rec && rec.account && (rec.provider === provider || (provider !== "chatgpt" && rec.provider !== "chatgpt"))) return rec.account;
  }
  const env = process.env[ACCOUNT_ENV[provider] || ""];
  return env ? String(env).trim().toLowerCase() : "";
}

function withAccountQuery(route, account) {
  if (!account) return route;
  return `${route}${route.includes("?") ? "&" : "?"}account=${encodeURIComponent(account)}`;
}

function rememberSessionAccount(provider, res, tag = "") {
  if (!res || !res.account) return;
  if (!res.job_id && !res.chat_url) return;
  try {
    upsertSession({ provider, job_id: res.job_id || undefined, chat_url: res.chat_url || undefined, account: res.account, tag: tag || undefined });
  } catch {}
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
  ai-cli aistudio <cmd> [options]
  ai-cli colab <cmd> [options]
  ai-cli chatgpt <cmd> [options]
  ai-cli openai <status|start|stop|key|autostart|fallback>
  ai-cli tts [subcmd|text] [options]

Multi-Account (each account = isolated cookie profile; AI Studio shares the Google/Gemini account):
  accounts [list] [--provider gemini|chatgpt]      List accounts, default (★) and live instances
  accounts add <gemini|chatgpt> <name> [--label x] Create account profile + open its window to sign in
  accounts default <gemini|chatgpt> <name>         Set default account for the provider
  accounts remove <gemini|chatgpt> <name> [--purge] Remove account ('--purge' wipes its cookies/storage)
  accounts login <gemini|aistudio|chatgpt> <name>  Re-open the account window to (re)sign in
  --account, -A <name>                             Use a specific account for ANY provider/tts command
                                                   (default: account saved on the session > AI_GEMINI_ACCOUNT /
                                                    AI_CHATGPT_ACCOUNT env > provider default)

Setup, Reverse-Engineering & Real Tests:
  login <gemini|chatgpt> [name] [--create]       1-click login via your REAL Chrome in a throwaway (Incognito-like) profile:
                                                   sign in -> robots.txt snapshot incl. LSID -> Chrome closed WITHOUT logout
                                                   -> profile wiped -> session lives only in the app (--create = add account)
  aistudio run "<prompt>" [--model neon|helium|carbon|gemini-4-neon] [--effort minimal|low|medium|high|xhigh]
               [--system "..." | --system-file <file.md>] [--grounding|--no-grounding] [--chat-url u | -c] [-f file ...] [--retries 2]
                                                   AI Studio Playground chat, no API key (Pro/Ultra subscription tier)
  aistudio submit ... | collect --job-id <id> [--timeout s] | read <chat_url>
                                                   Async job: a timed-out collect keeps the job running (resume later)
  aistudio models [--all] [--refresh]              Live model list (ListModels RPC) — use any id with --model
  aistudio doctor                                  Check every UI selector on the live page (after a UI change)
  <provider> run ... --fallback aistudio,gemini,chatgpt
                                                   On a hard error (quota/auth/UI), re-run the prompt on the next provider
  <gemini|chatgpt|aistudio> capture start [--url u] [--no-bundles]
  <gemini|chatgpt|aistudio> capture stop           Record API/RPC calls + JS bundles (secrets redacted) for analysis
  selftest [--provider p] [--account a] [--live] [--out-md report.md]
                                                   Real end-to-end check of every account (--live sends tiny prompts/TTS)

Global Commands:
  status [--start]                                 Unified status of Gemini + ChatGPT + AI Studio TTS & total RAM
  warm [all|gemini|chatgpt|aistudio]               Start hidden daemon & pre-warm web pages ('all' = gemini + chatgpt)
  pack <path1> [path2 ...] [pack-options]          Pack multiple files/dirs into ONE AI-ready .md/.xml file
  sessions [--provider all|gemini|chatgpt] [-l N]  List saved async sessions (job_id, chat_url, status)
  fetch <job_id|chat_url|uuid> [--out-md file.md]  Fetch result of a submitted/timed-out session (fast Hybrid API first)
  metrics                                          Full process-tree RAM breakdown
  purge [--provider all|gemini|chatgpt|aistudio] [--http-cache] [--evict]
  quit                                             Flush all cookies & exit cleanly (0 MB RAM)

OpenAI-Compatible API (http://127.0.0.1:19450/v1 — for Cline, Roo Code, OpenCode, Continue, Cursor, SDKs):
  openai status                                    Show base_url, persistent API key, enabled state & quota cooldowns
  openai start | stop                              Enable or disable /v1/* endpoints (without quitting shell)
  openai key [--rotate] [--raw]                    Print persistent API key (--raw prints bare key & auto-starts shell)
  openai concurrency <1..8>                        Set max parallel AI Studio chat slots per Google account (default: 4)
  openai reuse <on|off|2..40>                      Toggle bounded chat reuse or set max turns per AI Studio chat tab (default: 8)
  openai reset-cooldown                            Clear soft 429 cooldowns & reset cached chat prefix tabs
  openai autostart <on|off>                        Toggle Start with Windows (hidden in Tray)
  openai autofallback <on|off>                     Auto-failover to sibling AI Studio models on daily per-model quota cap (default: on)
  openai fallback <aistudio/carbon,gemini|none>    Set default model/provider fallback on 429

TTS Commands ($0 Speech Generation — AI Studio 2,000+ voices / ChatGPT 9 voices / Gemini 0.3s direct):
  tts voices [--provider all|aistudio|chatgpt|gemini]
                                                   List available voices, styles & locales across TTS engines
  tts "<text>" [--provider aistudio|gemini|chatgpt] [--voice <name>] [--style "..."] [--lang fr-FR] [--out <file>]
                                                   Synthesize single text ($0; default provider: aistudio)
  tts --text-file <file.txt> [--chunk-words 180] [--out <dir|file.wav>] [--loudnorm] [--cooldown 4] [--no-rotate]
                                                   Synthesize UTF-8 text from file (auto-chunks long files into ~180w scenes
                                                   with SHA-256 resume, multi-account quota failover & FFmpeg concat)
  tts --chat-url <chatgpt_url> [--voice orbit]     Synthesize existing ChatGPT assistant reply (0 LLM turns)
  tts --script <voice_script.json> [--out <dir>] [--loudnorm] [--no-cache] [--cooldown 4] [--timeout 180] [--no-rotate]
                                                   Batch render multi-scene/multi-speaker script with SHA-256 resume,
                                                   auto retry/multi-account quota rotation, timeline.json & FFmpeg concat
  tts show | hide | status | warm | purge          Control lazy-load AI Studio TTS window (e.g. open Voice Design)

Google Colab GPU/CPU Commands (uses saved Google accounts — 0 re-login, 0 MB idle RAM):
  colab usage [--all] [--account x]                Show Compute Units balance, burn rate & active VMs (--all = every Google account)
  colab status | sessions [--account x]            List active Colab runtimes on the account
  colab new [--gpu t4|l4|a100|h100|cpu] [--tpu v5e1|v6e1] [--high-mem] [--no-rotate]
                                                   Allocate (or reuse) a Colab runtime (auto-rotates Google accounts on quota error)
  colab run [--gpu t4] [--high-mem] [--keep] (--script job.py | --code "..." | --bash "...")
            [--upload local[:remote] ...] [--download remote ...] [--install "pkg1 pkg2"] [--out <dir>] [--timeout 300]
                                                   One-shot GPU job: allocate VM -> upload files/dirs -> install -> run -> download
                                                   outputs -> AUTO-DELETE VM on exit (0 CU leak unless --keep)
  colab exec (--script job.py | --code "..." | --bash "...") [--out <dir>] [--log-file <file>] [--timeout 300]
                                                   Execute code on an existing kept runtime (kernel state persists across calls)
  colab ls [remote_path]                           List files on the active Colab VM (defaults to /content)
  colab upload <local_file_or_dir> [remote_path]   Upload file (auto-chunked >4MB) or recursive folder to Colab VM
  colab download <remote_file_or_dir> [local_path] Download file or recursive folder from Colab VM
  colab rm <remote_path>                           Delete file on the Colab VM
  colab stop [--endpoint <id>]                     Disconnect & delete runtime(s) immediately (0 CU burn)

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
  if (provider === "aistudio") {
    return { model: process.env.AISTUDIO_DEFAULT_MODEL ?? "", effort: process.env.AISTUDIO_DEFAULT_EFFORT ?? "" };
  }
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
  // For submit/run positional args are the prompt, so only an explicit --chat-url may pin the account.
  const isPromptCmd = cmd === "run" || cmd === "submit";
  const account = resolveAccount(
    provider,
    opts,
    isPromptCmd ? opts.chatUrl || "" : opts.chatUrl || opts.jobId || positional[0] || opts.tag || ""
  );
  // Every provider call carries the selected account (JSON body for POST, ?account= for GET)
  const call = (method, route, body = null, timeoutMs = 30000) =>
    httpJson(
      method,
      method === "GET" ? withAccountQuery(route, account) : route,
      body !== null && typeof body === "object" && !Array.isArray(body) && account ? { ...body, account } : body,
      timeoutMs
    );
  switch (cmd) {
    case "status":
      if (opts.autoStart) await ensureShellRunning(true);
      if (!(await isShellAlive())) return { running: false, provider, port: PORT };
      return { running: true, provider, ...(await call("GET", `${api}/health`, null, 5000)) };
    case "warm":
      await ensureShellRunning(true);
      return call("POST", `${api}/warm`, {}, 45000);
    case "show":
      await ensureShellRunning(true);
      return call("POST", `${api}/show`, {}, 10000);
    case "hide":
      await ensureShellRunning(true);
      return call("POST", `${api}/hide`, {}, 10000);
    case "jobs":
      if (!(await isShellAlive())) return { ok: true, provider, jobs: [] };
      return call("GET", `${api}/jobs`, null, 5000);
    case "purge":
      if (!(await isShellAlive())) return { ok: true, provider, purged: false, reason: "Shell not running" };
      return call("POST", `${api}/purge-memory`, { clear_http_cache: Boolean(opts.clearHttpCache), evict_renderer: Boolean(opts.evict) }, 15000);
    case "recycle":
      if (!(await isShellAlive())) return { ok: true, provider, recycled: false, reason: "Shell not running" };
      return call("POST", `${api}/recycle`, { recreate: Boolean(opts.recreate), reason: "cli_recycle" }, 20000);
    case "capture": {
      const sub = String(positional[0] || "start").toLowerCase();
      await ensureShellRunning(true);
      if (sub === "start") return call("POST", `${api}/capture/start`, { url: opts.url || "", save_bundles: !opts.noBundles }, 30000);
      if (sub === "stop") return call("POST", `${api}/capture/stop`, {}, 60000);
      throw new Error(`Usage: ai-cli ${provider} capture start [--url <url>] [--no-bundles] [--account x] | capture stop`);
    }
    case "login": {
      await ensureShellRunning(true);
      const targetAcc = opts.account || positional[0] || account || "main";
      const tSec = Number(opts.timeoutSec || 600);
      process.stderr.write(
        `[ai-cli] Opening Chrome for ${provider} (${targetAcc}) without remote-debugging.\n` +
          `[ai-cli] Sign in normally until Gemini/ChatGPT loads, then CLOSE that Chrome window (X) without signing out to sync cookies...\n`
      );
      return httpJson(
        "POST",
        "/login",
        { provider, account: targetAcc, create: Boolean(opts.create), label: opts.label || "", timeout_sec: tSec },
        (tSec + 60) * 1000
      );
    }
    case "import-cookies": {
      const files = [...positional, ...opts.files].filter(Boolean);
      if (files.length === 0) throw new Error(`Usage: ai-cli ${provider} import-cookies <file1.txt|json> [file2 ...]`);
      await ensureShellRunning(true);
      const results = [];
      for (let i = 0; i < files.length; i++) {
        const fp = path.resolve(files[i]);
        const raw = fs.readFileSync(fp, "utf-8");
        const r = await call("POST", `${api}/import-cookies`, { cookies: raw, reload: i === files.length - 1 }, 35000);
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
      return call("GET", `${api}/projects`, null, 35000);
    case "chats": {
      await ensureShellRunning(true);
      const q = `?limit=${encodeURIComponent(opts.limit || 20)}&offset=${encodeURIComponent(opts.offset || 0)}`;
      return call("GET", `${api}/chats${q}`, null, 30000);
    }
    case "models": {
      if (provider !== "aistudio") throw new Error("Model listing is supported on 'aistudio' (Gemini/ChatGPT: see --help model aliases)");
      await ensureShellRunning(true);
      const q = `${api}/models?${opts.all ? "all=1&" : ""}${opts.refresh ? "refresh=1" : ""}`;
      const res = await call("GET", q, null, 90000);
      if (res && Array.isArray(res.models) && !opts.json) {
        res.models = res.models.map((m) => ({ id: m.id, name: m.name, input_tokens: m.input_tokens, output_tokens: m.output_tokens }));
      }
      return res;
    }
    case "doctor": {
      if (provider !== "aistudio") throw new Error("doctor is currently implemented for 'aistudio'");
      await ensureShellRunning(true);
      return call("POST", `${api}/doctor`, {}, 90000);
    }
    case "read": {
      if (!["chatgpt", "gemini", "aistudio"].includes(provider)) throw new Error("Conversation read is supported on 'chatgpt', 'gemini' and 'aistudio' providers");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error(`Usage: ai-cli ${provider} read <tag|chat_url|id> [--tag <name>] [--out-md file.md]`);
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      const res = await call("POST", `${api}/read`, { chat_url: target, tag: opts.tag || "" }, 60000);
      return maybeWriteOutMd(res, opts.outMd);
    }
    case "check": {
      if (provider !== "gemini") throw new Error("Async task check is currently supported on 'gemini' provider");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error("Usage: ai-cli gemini check <tag|chat_url|id> [--tag <name>] [--no-auto-approve]");
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      return call(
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
      return call("POST", `${api}/approve`, { chat_url: target, tag: opts.tag || "" }, 60000);
    }
    case "pull": {
      if (provider !== "gemini") throw new Error("Async task artifact pull is currently supported on 'gemini' provider");
      const rawTarget = opts.chatUrl || positional[0] || "";
      if (!rawTarget) throw new Error("Usage: ai-cli gemini pull <tag|chat_url|id> [--turn auto|last|all|<N>] [--out <dir>] [--out-md file.md] [--no-media] [--tag <name>]");
      const target = resolveChatTarget(rawTarget);
      await ensureShellRunning(true);
      return call(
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
      return call("POST", `${api}/project/create`, { name }, 35000);
    }
    case "project-chats": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional.join(" ").trim();
      if (!project) throw new Error('Usage: ai-cli chatgpt project-chats --project "<name|url>"');
      await ensureShellRunning(true);
      return call("POST", `${api}/project/chats`, { project }, 40000);
    }
    case "project-instructions": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional.join(" ").trim();
      if (!project) throw new Error('Usage: ai-cli chatgpt project-instructions --project "<name|url>" [--set "..." | --set-file <f>]');
      let instructions = null;
      if (opts.setFile) instructions = fs.readFileSync(path.resolve(opts.setFile), "utf-8");
      else if (typeof opts.setText === "string") instructions = opts.setText;
      await ensureShellRunning(true);
      return call("POST", `${api}/project/instructions`, { project, instructions }, 40000);
    }
    case "project-add-files": {
      if (provider !== "chatgpt") throw new Error("Projects are supported on 'chatgpt' provider");
      const project = opts.project || positional[0];
      const { files: packedFiles, packMeta } = prepareFilesWithPack(opts);
      const files = [...packedFiles, ...positional.slice(opts.project ? 0 : 1).map((f) => path.resolve(f))];
      if (!project || files.length === 0) throw new Error('Usage: ai-cli chatgpt project-add-files --project "<name|url>" (--file <f> | --pack <path>)');
      await ensureShellRunning(true);
      const res = await call("POST", `${api}/project/add-files`, { project, files }, 90000);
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
        inlinePrompt: Boolean(opts.inlinePrompt) || provider === "aistudio",
      });
      await ensureShellRunning(true);
      const res = await call(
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
          system: resolveSystem(opts),
          grounding: opts.grounding === undefined ? null : opts.grounding,
          retries: opts.retries,
          ...(opts.rpcTimeoutSec ? { rpc_timeout_sec: opts.rpcTimeoutSec } : {}),
        },
        120000
      );
      rememberSessionAccount(provider, res, opts.tag || "");
      let enriched = packMeta ? { ...res, pack_meta: packMeta } : res;
      if (autoAttachMeta) enriched = { ...enriched, prompt_auto_attached: autoAttachMeta };
      return enriched;
    }
    case "collect": {
      const tSec = Number(opts.timeoutSec || (opts.mode === "deep_research" ? 600 : opts.mode === "video" ? 360 : 180));
      await ensureShellRunning(true);
      const res = await call(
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
        inlinePrompt: Boolean(opts.inlinePrompt) || provider === "aistudio",
      });
      const resolvedModel = opts.model !== undefined ? opts.model : defs.model;
      const isCarbonModel = provider === "aistudio" && /\bcarbon\b/i.test(String(resolvedModel || ""));
      const tSec = Number(opts.timeoutSec || (mode === "deep_research" ? 600 : mode === "video" ? 360 : isCarbonModel ? 360 : 180));
      await ensureShellRunning(true);
      const runPayload = {
        prompt,
        mode,
        files,
        model: resolvedModel,
        effort: opts.effort !== undefined ? opts.effort : defs.effort,
        project: opts.project || "",
        chat_url: resolveChatTarget(opts.chatUrl || ""),
        continue_chat: Boolean(opts.continueChat),
        output_dir: opts.outDir ? path.resolve(opts.outDir) : "",
        timeout_sec: tSec,
        ...(opts.rpcTimeoutSec ? { rpc_timeout_sec: opts.rpcTimeoutSec } : {}),
        dry_run: Boolean(opts.dryRun),
        tag: opts.tag || "",
        auto_approve: opts.noAutoApprove ? false : true,
        system: resolveSystem(opts),
        grounding: opts.grounding === undefined ? null : opts.grounding,
        retries: opts.retries,
      };
      let res = await call(
        "POST",
        opts.dryRun ? `${api}/submit` : `${api}/run`,
        runPayload,
        (tSec + 180) * 1000
      ).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));

      // Auto-rotate registered Google accounts on aistudio Drive upload quota / 429 / GRPC_14 / AUTH_REQUIRED
      // (unless --account was explicitly pinned, --no-rotate was set, or continuing an existing chat).
      const canRotateAiStudio =
        provider === "aistudio" &&
        !opts.dryRun &&
        !opts.noRotate &&
        !opts.account &&
        !runPayload.chat_url &&
        !runPayload.continue_chat &&
        res &&
        res.ok === false &&
        !res.timed_out &&
        /AISTUDIO_UPLOAD_FAILED|exceeded quota|QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|AISTUDIO_GRPC_14|AUTH_REQUIRED|\b429\b/i.test(String(res.error || res.error_code || ""));
      if (canRotateAiStudio) {
        try {
          const accRes = await httpJson("GET", "/accounts?provider=gemini", null, 8000);
          const famObj = accRes?.families?.google || (accRes?.accounts ? accRes : null);
          const list = Array.isArray(famObj?.accounts) ? famObj.accounts : [];
          const tried = new Set([String(res.account || resolveAccount("aistudio", opts) || famObj?.default || "").toLowerCase()].filter(Boolean));
          const rotatedFrom = [{ account: [...tried][0] || "default", error: res.error || res.error_code }];
          for (const a of list) {
            const nextAcct = String(a?.name || "").trim().toLowerCase();
            if (!nextAcct || tried.has(nextAcct)) continue;
            tried.add(nextAcct);
            const r2 = await httpJson("POST", `${api}/run`, { account: nextAcct, ...runPayload }, (tSec + 180) * 1000)
              .catch((err) => ({ ok: false, account: nextAcct, error: err instanceof Error ? err.message : String(err) }));
            if (r2 && r2.ok !== false) {
              res = { ...r2, rotated_from: rotatedFrom };
              break;
            }
            rotatedFrom.push({ account: nextAcct, error: r2?.error || r2?.error_code || "unknown error" });
            res = r2;
            if (r2?.timed_out) break;
          }
        } catch {}
      }
      // Cross-provider failover (--fallback aistudio,gemini,chatgpt): on a hard error (not a timeout —
      // timed-out jobs keep running and are resumable), retry the same prompt on the next provider.
      const chain = String(opts.fallback || "").split(",").map((x) => x.trim().toLowerCase()).filter((x) => x && x !== provider);
      if (!opts.dryRun && res && res.ok === false && !res.timed_out && chain.length) {
        const [next, ...rest] = chain;
        if (!["gemini", "chatgpt", "aistudio"].includes(next)) throw new Error(`Unknown --fallback provider '${next}'`);
        const fb = await runProviderCmd(next, "run", positional, { ...opts, model: undefined, effort: undefined, account: undefined, chatUrl: "", continueChat: false, fallback: rest.join(",") });
        return { ...fb, failover: [{ provider, error: res.error || res.error_code }, ...(fb.failover || [])] };
      }
      if (res && res.ok === false && !opts.dryRun && !res.timed_out && !chain.length && /Shell HTTP|ERROR|EXHAUSTED|REQUIRED/.test(res.error || "")) {
        throw new Error(res.error);
      }
      if (!opts.dryRun) rememberSessionAccount(provider, res, opts.tag || "");
      let enriched = packMeta ? { ...res, pack_meta: packMeta } : res;
      if (autoAttachMeta) enriched = { ...enriched, prompt_auto_attached: autoAttachMeta };
      return maybeWriteOutMd(enriched, opts.outMd);
    }
    default:
      throw new Error(`Unknown ${provider} command '${cmd}'. Run 'ai-cli --help'.`);
  }
}

/**
 * Real end-to-end self test against the live sites (run on the machine where accounts are signed in).
 * Default = cheap checks (login state per account). --live = also send tiny real prompts / TTS and time them.
 */
async function runSelfTest(opts) {
  const t0 = Date.now();
  const want = String(opts.provider || "all").toLowerCase();
  const steps = [];
  const step = async (name, fn, check = () => true) => {
    const s = Date.now();
    try {
      const r = await fn();
      const pass = Boolean(check(r));
      steps.push({ name, ok: pass, ms: Date.now() - s, detail: pass ? undefined : summarize(r) });
      return r;
    } catch (err) {
      steps.push({ name, ok: false, ms: Date.now() - s, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  };
  const summarize = (r) => {
    if (!r || typeof r !== "object") return r;
    const { ok, error, signed_in, blocked_reason, has_gemini_sid, has_session_token, session_durability, text, timed_out } = r;
    return { ok, error, signed_in, blocked_reason, has_gemini_sid, has_session_token, session_durability, timed_out, text: typeof text === "string" ? text.slice(0, 200) : undefined };
  };

  await step("shell:start", () => ensureShellRunning(true).then(() => ({ ok: true })));
  const acc = await step("accounts:list", () => httpJson("GET", "/accounts", null, 10000), (r) => r && r.ok);
  const families = (acc && acc.families) || {};
  const pick = (family) => {
    const list = ((families[family] && families[family].accounts) || []).map((a) => a.name);
    return opts.account ? list.filter((n) => n === String(opts.account).toLowerCase()) : list;
  };

  const tmpDir = path.join(DEFAULT_PACK_DIR, "..", "selftest");
  fs.mkdirSync(tmpDir, { recursive: true });

  for (const name of want === "all" || want === "gemini" || want === "aistudio" ? pick("google") : []) {
    const q = `?account=${encodeURIComponent(name)}`;
    if (want !== "aistudio") {
      await step(`gemini@${name}:warm+login`, () => httpJson("POST", "/api/gemini/warm", { account: name }, 60000), (r) => r && r.ok !== false);
      await step(`gemini@${name}:status`, () => httpJson("GET", `/api/gemini/health${q}`, null, 15000), (r) => r && r.signed_in && !r.blocked_reason);
    }
    if (want === "all" || want === "aistudio") {
      await step(`aistudio@${name}:doctor`, () => httpJson("POST", "/api/aistudio/doctor", { account: name }, 60000), (r) => r && r.ok !== false && (!r.broken || r.broken.length === 0));
    }
    if (opts.live) {
      if (want !== "aistudio") {
        await step(
          `gemini@${name}:chat(PONG)`,
          () => httpJson("POST", "/api/gemini/run", { account: name, prompt: "Reply with exactly one word: PONG", mode: "chat", model: "auto", effort: "", files: [], timeout_sec: 120 }, 300000),
          (r) => r && /PONG/i.test(String(r.text || r.last_assistant_text || ""))
        );
        await step(
          `gemini@${name}:tts-rpc`,
          () => httpJson("POST", "/api/gemini/tts", { account: name, text: "Xin chào", lang: "vi-VN", format: "mp3", output_path: path.join(tmpDir, `gemini_${name}.mp3`) }, 60000),
          (r) => r && r.ok !== false
        );
      }
      if (want === "all" || want === "aistudio") {
        await step(
          `aistudio@${name}:chat(PONG)`,
          () => httpJson("POST", "/api/aistudio/run", { account: name, prompt: "Reply with exactly one word: PONG", model: "helium", effort: "low", timeout_sec: 120 }, 240000),
          (r) => r && /PONG/i.test(String(r.text || ""))
        );
        await step(
          `aistudio@${name}:tts`,
          () => httpJson("POST", "/api/aistudio/tts", { account: name, text: "Xin chào", output_path: path.join(tmpDir, `aistudio_${name}.wav`), timeout_sec: 120 }, 240000),
          (r) => r && r.ok !== false
        );
      }
    }
  }

  for (const name of want === "all" || want === "chatgpt" ? pick("chatgpt") : []) {
    const q = `?account=${encodeURIComponent(name)}`;
    await step(`chatgpt@${name}:warm+login`, () => httpJson("POST", "/api/chatgpt/warm", { account: name }, 60000), (r) => r && r.ok !== false);
    await step(`chatgpt@${name}:status`, () => httpJson("GET", `/api/chatgpt/health${q}`, null, 15000), (r) => r && r.signed_in && !r.blocked_reason);
    await step(`chatgpt@${name}:hybrid-api(chats)`, () => httpJson("GET", `/api/chatgpt/chats${q}&limit=3`, null, 30000), (r) => r && r.ok !== false);
    if (opts.live) {
      await step(
        `chatgpt@${name}:chat(PONG)`,
        () => httpJson("POST", "/api/chatgpt/run", { account: name, prompt: "Reply with exactly one word: PONG", mode: "chat", model: "gpt-5.6-sol", effort: "instant", files: [], timeout_sec: 120 }, 300000),
        (r) => r && /PONG/i.test(String(r.text || r.last_assistant_text || ""))
      );
    }
  }

  const passed = steps.filter((s) => s.ok).length;
  const report = {
    ok: passed === steps.length,
    passed,
    failed: steps.length - passed,
    live: Boolean(opts.live),
    total_ms: Date.now() - t0,
    steps,
  };
  if (opts.outMd) {
    const md = [
      `# AI Web Shell selftest — ${new Date().toISOString()}`,
      ``,
      `**${passed}/${steps.length} passed** · live=${Boolean(opts.live)} · ${(report.total_ms / 1000).toFixed(1)}s`,
      ``,
      `| Step | Result | ms | Detail |`,
      `| --- | --- | ---: | --- |`,
      ...steps.map((s) => `| ${s.name} | ${s.ok ? "✅" : "❌"} | ${s.ms} | ${(s.error || (s.detail ? JSON.stringify(s.detail) : "")).replace(/\|/g, "/").slice(0, 300)} |`),
    ].join("\n");
    const abs = path.resolve(opts.outMd);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, md + "\n", "utf-8");
    report.saved_md_path = abs;
  }
  return report;
}

async function runAccountsCmd(positional, opts) {
  const sub = String(positional[0] || "list").toLowerCase();
  const usage =
    "Usage: ai-cli accounts [list] [--provider gemini|aistudio|chatgpt]\n" +
    "       ai-cli accounts add <gemini|chatgpt> <name> [--label \"me@x.com\"] [--no-show]\n" +
    "       ai-cli accounts default <gemini|chatgpt> <name>\n" +
    "       ai-cli accounts remove <gemini|chatgpt> <name> [--purge]\n" +
    "       ai-cli accounts login <gemini|aistudio|chatgpt> <name>";
  await ensureShellRunning(true);
  if (sub === "list" || sub === "ls") {
    const prov = String(opts.provider || positional[1] || "all").toLowerCase();
    return httpJson("GET", `/accounts?provider=${encodeURIComponent(prov)}`, null, 10000);
  }
  const provider = String(positional[1] || opts.provider || "").toLowerCase();
  const name = String(positional[2] || opts.account || "");
  if (!provider || !name) throw new Error(usage);
  if (sub === "add") {
    return httpJson("POST", "/accounts/add", { provider, name, label: opts.label || "", show: !opts.noShow }, 20000);
  }
  if (sub === "default" || sub === "use") {
    return httpJson("POST", "/accounts/default", { provider, name }, 10000);
  }
  if (sub === "remove" || sub === "rm" || sub === "delete") {
    return httpJson("POST", "/accounts/remove", { provider, name, purge_data: opts.purgeData !== false }, 30000);
  }
  if (sub === "login") {
    const tSec = Number(opts.timeoutSec || 600);
    process.stderr.write(
      `[ai-cli] Opening Chrome for ${provider} (${name}) without remote-debugging.\n` +
        `[ai-cli] Sign in normally until Gemini/ChatGPT loads, then CLOSE that Chrome window (X) without signing out to sync cookies...\n`
    );
    return httpJson("POST", "/login", { provider, account: name, create: Boolean(opts.create), label: opts.label || "", timeout_sec: tSec }, (tSec + 60) * 1000);
  }
  if (sub === "show") {
    return httpJson("POST", `/api/${provider}/show`, { account: name }, 10000);
  }
  throw new Error(usage);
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
      case "colab": {
        const sub = String(positional[0] || "usage").toLowerCase();
        await ensureShellRunning(true);

        const resolveGoogleAccounts = async () => {
          const primary = resolveAccount("colab", opts);
          if (opts.noRotate) return primary ? [primary] : [];
          try {
            const accRes = await httpJson("GET", "/accounts?provider=gemini", null, 8000);
            const famObj = accRes?.families?.google || (accRes?.accounts ? accRes : null);
            const list = Array.isArray(famObj?.accounts) ? famObj.accounts : [];
            const defName = String(famObj?.default || "").trim().toLowerCase();
            const ordered = [];
            if (primary) ordered.push(primary);
            else if (defName) ordered.push(defName);
            for (const a of list) {
              const n = String(a?.name || "").trim().toLowerCase();
              if (n && !ordered.includes(n)) ordered.push(n);
            }
            return ordered;
          } catch {
            return primary ? [primary] : [];
          }
        };

        const callColabWithRotate = async (route, body, timeoutMs) => {
          const candidates = await resolveGoogleAccounts();
          const list = candidates.length > 0 ? candidates : [resolveAccount("colab", opts)];
          let lastErr = null;
          for (let ci = 0; ci < list.length; ci++) {
            try {
              return await httpJson("POST", route, { account: list[ci], ...body }, timeoutMs);
            } catch (err) {
              lastErr = err;
              const msg = err instanceof Error ? err.message : String(err);
              const isRotatable = /COLAB_QUOTA_OR_UNAVAILABLE|COLAB_TOO_MANY_RUNTIMES|\b429\b|quota|AUTH_REQUIRED/i.test(msg);
              if (!isRotatable || ci >= list.length - 1) throw err;
            }
          }
          throw lastErr;
        };

        if (sub === "usage") {
          if (opts.all) {
            const accs = await resolveGoogleAccounts();
            const results = {};
            for (const a of accs) {
              results[a] = await httpJson("GET", withAccountQuery("/api/colab/usage", a), null, 20000).catch((e) => ({
                ok: false,
                account: a,
                error: e.message,
              }));
            }
            out = { ok: true, provider: "colab", accounts: results };
          } else {
            out = await httpJson("GET", withAccountQuery("/api/colab/usage", resolveAccount("colab", opts)), null, 20000);
          }
          break;
        }
        if (sub === "status" || sub === "sessions" || sub === "list") {
          const acc = resolveAccount("colab", opts);
          const [health, assignments] = await Promise.all([
            httpJson("GET", withAccountQuery("/api/colab/health", acc), null, 10000),
            httpJson("GET", withAccountQuery("/api/colab/assignments", acc), null, 15000).catch((e) => ({ ok: false, error: e.message })),
          ]);
          out = { ...health, server_assignments: assignments };
          break;
        }
        if (sub === "new" || sub === "assign") {
          out = await callColabWithRotate(
            "/api/colab/assign",
            { gpu: opts.gpu || "", tpu: opts.tpu || "", high_mem: Boolean(opts.highMem), reuse: !opts.recreate },
            120000
          );
          break;
        }
        if (sub === "stop" || sub === "unassign") {
          out = await httpJson(
            "POST",
            "/api/colab/unassign",
            { account: resolveAccount("colab", opts), endpoint: opts.endpoint || positional[1] || "" },
            30000
          );
          break;
        }
        if (sub === "ls") {
          out = await httpJson(
            "POST",
            "/api/colab/ls",
            { account: resolveAccount("colab", opts), path: positional[1] || "content" },
            30000
          );
          break;
        }
        if (sub === "upload") {
          const localPath = positional[1] || opts.uploads[0];
          const remotePath = positional[2] || "";
          if (!localPath) throw new Error("Usage: ai-cli colab upload <local_file_or_dir> [remote_path]");
          out = await httpJson(
            "POST",
            "/api/colab/upload",
            { account: resolveAccount("colab", opts), local_path: path.resolve(localPath), remote_path: remotePath },
            600000
          );
          break;
        }
        if (sub === "download") {
          const remotePath = positional[1] || opts.downloads[0];
          const localPath = positional[2] || opts.outDir || "";
          if (!remotePath) throw new Error("Usage: ai-cli colab download <remote_file_or_dir> [local_path]");
          out = await httpJson(
            "POST",
            "/api/colab/download",
            { account: resolveAccount("colab", opts), remote_path: remotePath, local_path: localPath ? path.resolve(localPath) : "" },
            600000
          );
          break;
        }
        if (sub === "rm") {
          const remotePath = positional[1];
          if (!remotePath) throw new Error("Usage: ai-cli colab rm <remote_path>");
          out = await httpJson(
            "POST",
            "/api/colab/rm",
            { account: resolveAccount("colab", opts), remote_path: remotePath },
            30000
          );
          break;
        }
        if (sub === "exec") {
          const scriptPath = opts.script || (positional[1] && fs.existsSync(path.resolve(positional[1])) ? positional[1] : "");
          const code = opts.code || (!scriptPath && !opts.bash ? positional.slice(1).join(" ").trim() : "");
          const tSec = Number(opts.timeoutSec || 300);
          out = await httpJson(
            "POST",
            "/api/colab/exec",
            {
              account: resolveAccount("colab", opts),
              code,
              script_path: scriptPath ? path.resolve(scriptPath) : "",
              script_args: opts.scriptArgs,
              bash: opts.bash || "",
              out_dir: opts.outDir ? path.resolve(opts.outDir) : "",
              log_file: opts.logFile ? path.resolve(opts.logFile) : "",
              timeout_sec: tSec,
            },
            (tSec + 180) * 1000
          );
          break;
        }
        if (sub === "run") {
          const scriptPath = opts.script || (positional[1] && fs.existsSync(path.resolve(positional[1])) ? positional[1] : "");
          const code = opts.code || (!scriptPath && !opts.bash ? positional.slice(1).join(" ").trim() : "");
          const tSec = Number(opts.timeoutSec || 300);
          out = await callColabWithRotate(
            "/api/colab/run",
            {
              gpu: opts.gpu || "",
              tpu: opts.tpu || "",
              high_mem: Boolean(opts.highMem),
              keep: Boolean(opts.keep),
              code,
              script_path: scriptPath ? path.resolve(scriptPath) : "",
              script_args: opts.scriptArgs,
              bash: opts.bash || "",
              install: opts.installs,
              uploads: opts.uploads.map((u) => {
                const colonIdx = u.indexOf(":", 2);
                if (colonIdx > 2 && !u.slice(colonIdx + 1).startsWith("\\")) {
                  return { local: path.resolve(u.slice(0, colonIdx)), remote: u.slice(colonIdx + 1) };
                }
                return { local: path.resolve(u), remote: "" };
              }),
              downloads: opts.downloads,
              out_dir: opts.outDir ? path.resolve(opts.outDir) : "",
              timeout_sec: tSec,
            },
            (tSec + 300) * 1000
          );
          break;
        }
        throw new Error(`Unknown colab subcommand '${sub}'. Use: usage, status, new, run, exec, ls, upload, download, rm, stop`);
      }
      case "openai": {
        const sub = String(positional[0] || "status").toLowerCase();
        if (sub === "start" || sub === "on" || sub === "enable") {
          await ensureShellRunning(true);
          await httpJson("POST", "/openai/config", { enabled: true }, 10000);
          out = await httpJson("GET", "/openai/status", null, 10000);
        } else if (sub === "stop" || sub === "off" || sub === "disable") {
          if (!(await isShellAlive())) {
            out = { ok: true, running: false, enabled: false };
          } else {
            await httpJson("POST", "/openai/config", { enabled: false }, 10000);
            out = await httpJson("GET", "/openai/status", null, 10000);
          }
        } else if (sub === "status") {
          if (opts.autoStart) await ensureShellRunning(true);
          if (!(await isShellAlive())) {
            out = { ok: true, running: false, base_url: `http://127.0.0.1:${PORT}/v1`, hint: "Run: ai-cli openai start" };
          } else {
            out = { running: true, ...(await httpJson("GET", "/openai/status", null, 10000)) };
          }
        } else if (sub === "key") {
          await ensureShellRunning(true);
          if (opts.rotate) {
            out = await httpJson("POST", "/openai/rotate-key", {}, 10000);
          } else {
            let st = await httpJson("GET", "/openai/status", null, 10000);
            if (opts.raw && !st.enabled) {
              await httpJson("POST", "/openai/config", { enabled: true }, 10000);
              st = await httpJson("GET", "/openai/status", null, 10000);
            }
            if (opts.raw) {
              process.stdout.write(String(st.api_key || "").trim());
              return;
            }
            out = { ok: true, base_url: st.base_url, api_key: st.api_key, key_path: st.key_path };
          }
        } else if (sub === "concurrency" || sub === "slots") {
          const n = Number(positional[1]);
          if (!Number.isFinite(n) || n < 1 || n > 8) {
            throw new Error("Usage: ai-cli openai concurrency <1..8>");
          }
          await ensureShellRunning(true);
          out = await httpJson("POST", "/openai/config", { max_concurrency_per_account: Math.floor(n) }, 10000);
        } else if (sub === "reuse") {
          const val = String(positional[1] || "").trim().toLowerCase();
          await ensureShellRunning(true);
          if (["off", "false", "0"].includes(val)) {
            await httpJson("POST", "/openai/clear-cooldowns", {}, 10000).catch(() => {});
            out = await httpJson("POST", "/openai/config", { reuse_chat: false }, 10000);
          } else if (["on", "true"].includes(val)) {
            out = await httpJson("POST", "/openai/config", { reuse_chat: true }, 10000);
          } else {
            const n = Number(val);
            if (!Number.isFinite(n) || n < 2 || n > 40) {
              throw new Error("Usage: ai-cli openai reuse <on|off|2..40>");
            }
            out = await httpJson("POST", "/openai/config", { reuse_chat: true, max_reuse_turns: Math.floor(n) }, 10000);
          }
        } else if (sub === "reset-cooldown" || sub === "clear-cooldowns" || sub === "reset") {
          await ensureShellRunning(true);
          out = await httpJson("POST", "/openai/clear-cooldowns", {}, 10000);
        } else if (sub === "autostart") {
          const val = String(positional[1] || "").toLowerCase();
          if (!["on", "off", "true", "false", "1", "0"].includes(val)) {
            throw new Error("Usage: ai-cli openai autostart <on|off>");
          }
          await ensureShellRunning(true);
          out = await httpJson("POST", "/openai/config", { autostart: val === "on" || val === "true" || val === "1" }, 10000);
        } else if (sub === "autofallback" || sub === "auto-fallback") {
          const val = String(positional[1] || "").toLowerCase();
          if (!["on", "off", "true", "false", "1", "0"].includes(val)) {
            throw new Error("Usage: ai-cli openai autofallback <on|off>");
          }
          await ensureShellRunning(true);
          out = await httpJson("POST", "/openai/config", { auto_model_fallback: val === "on" || val === "true" || val === "1" }, 10000);
        } else if (sub === "fallback") {
          const val = String(positional[1] || "").trim();
          await ensureShellRunning(true);
          out = await httpJson("POST", "/openai/config", { fallback: val.toLowerCase() === "none" ? "" : val }, 10000);
        } else {
          throw new Error(
            "Usage: ai-cli openai <status|start|stop|key [--rotate] [--raw]|concurrency 1..8|reuse on|off|2..40|reset-cooldown|autostart on|off|fallback aistudio/carbon,gemini|none>"
          );
        }
        break;
      }
      case "warm": {
        const target = (opts.provider || positional[0] || "all").toLowerCase();
        await ensureShellRunning(true);
        out = await httpJson("POST", "/warm", { provider: target, account: opts.account || "" }, 60000);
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
        if (!query) throw new Error("Usage: ai-cli fetch <job_id|chat_url|uuid> [--provider chatgpt|gemini|aistudio] [--mode ...] [--out-md file.md] [--timeout 180]");
        const rec = findSession(query);
        let provider = (opts.provider || (rec && rec.provider) || "").toLowerCase();
        const chatUrl = (rec && rec.chat_url) || (query.startsWith("http") ? query : "");
        if (!provider) {
          if (chatUrl.includes("aistudio.google.com")) provider = "aistudio";
          else if (chatUrl.includes("gemini.google.com")) provider = "gemini";
          else provider = "chatgpt";
        }
        const mode = opts.mode || (rec && rec.mode) || "chat";
        const fetchAccount = opts.account || (rec && rec.account) || "";
        await ensureShellRunning(true);

        // AI Studio: if given a /prompts/<id> URL with no active job_id, read directly; otherwise collect and fall back to read
        if (provider === "aistudio") {
          const jid = (rec && rec.job_id) || opts.jobId || (!query.startsWith("http") ? query : "");
          const tSec = Number(opts.timeoutSec || 180);
          if (jid) {
            const colRes = await httpJson("POST", "/api/aistudio/collect", { job_id: jid, timeout_sec: tSec, account: fetchAccount }, (tSec + 180) * 1000).catch((e) => ({ ok: false, error: e.message }));
            if (colRes && (colRes.ok || colRes.timed_out || !chatUrl)) {
              out = maybeWriteOutMd(colRes, opts.outMd);
              break;
            }
          }
          if (chatUrl) {
            const readRes = await httpJson("POST", "/api/aistudio/read", { chat_url: chatUrl, account: fetchAccount }, 60000);
            out = maybeWriteOutMd({ ...readRes, fetched_via: "aistudio_read" }, opts.outMd);
            break;
          }
          throw new Error(`Could not resolve AI Studio job or chat_url for '${query}'`);
        }

        // Fast Hybrid API path for ChatGPT non-deep_research/non-image chats
        if (provider === "chatgpt" && mode !== "deep_research" && mode !== "image") {
          const readTarget = chatUrl || query;
          const readRes = await httpJson("POST", "/api/chatgpt/read", { chat_url: readTarget, account: fetchAccount }, 25000).catch(() => null);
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
            account: fetchAccount,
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
            out = await httpJson("GET", withAccountQuery(`/api/aistudio/voices${suffix}`, resolveAccount("aistudio", opts)), null, opts.lang ? 60000 : 15000);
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

        const resolveTtsAccounts = async (prov) => {
          const primary = resolveAccount(prov, opts);
          if (opts.noRotate) return primary ? [primary] : [];
          try {
            const family = prov === "chatgpt" ? "chatgpt" : "google";
            const accRes = await httpJson("GET", `/accounts?provider=${prov === "chatgpt" ? "chatgpt" : "gemini"}`, null, 8000);
            const famObj = accRes?.families?.[family] || (accRes?.accounts ? accRes : null);
            const list = Array.isArray(famObj?.accounts) ? famObj.accounts : [];
            const defName = String(famObj?.default || "").trim().toLowerCase();
            const ordered = [];
            if (primary) ordered.push(primary);
            else if (defName) ordered.push(defName);
            for (const a of list) {
              const n = String(a?.name || "").trim().toLowerCase();
              if (n && !ordered.includes(n)) ordered.push(n);
            }
            return ordered;
          } catch {
            return primary ? [primary] : [];
          }
        };

        // Batch YouTube / documentary script mode
        if (opts.script) {
          await ensureShellRunning(true);
          const scriptProv = String(opts.provider || "aistudio").toLowerCase();
          const tSec = Number(opts.timeoutSec || (scriptProv === "aistudio" ? 180 : 120));
          const ttsAccounts = await resolveTtsAccounts(scriptProv);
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
            accounts: ttsAccounts,
            maxRetries: Number.isFinite(opts.retries) ? opts.retries : 2,
            callProviderTts: (prov, payload, acc) =>
              httpJson("POST", `/api/${prov}/tts`, { account: acc || resolveAccount(prov, opts), ...payload }, (tSec + 120) * 1000),
          });
          break;
        }

        // Single-shot or auto-chunked long-form TTS mode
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

        // Auto-chunk long text for AI Studio (e.g. 3,000-word .txt files) into ~180-word scenes with resume + multi-account rotation
        const chunkWords = Number(opts.chunkWords || 180);
        const chunkChars = Number(opts.chunkChars || 950);
        const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;
        const shouldAutoChunk =
          provider === "aistudio" &&
          !opts.noChunk &&
          Boolean(text) &&
          (Boolean(opts.chunkWords) ||
            Boolean(opts.chunkChars) ||
            Boolean(opts.loudnorm) ||
            wordCount > chunkWords ||
            text.length > chunkChars);

        if (shouldAutoChunk) {
          const autoScenes = splitTextIntoTtsScenes(text, {
            maxWords: chunkWords,
            maxChars: chunkChars,
            pauseAfterMs: Number(opts.pauseMs ?? 450),
          });
          if (autoScenes.length > 1 || opts.loudnorm) {
            await ensureShellRunning(true);
            const tSec = Number(opts.timeoutSec || 180);
            const ttsAccounts = await resolveTtsAccounts("aistudio");
            const explicitWavOut = opts.outDir && /\.wav$/i.test(opts.outDir) ? path.resolve(opts.outDir) : "";
            const baseName = opts.textFile
              ? path.basename(opts.textFile, path.extname(opts.textFile))
              : explicitWavOut
                ? path.basename(explicitWavOut, ".wav")
                : `tts_aistudio_${Date.now()}`;
            const batchOutDir = explicitWavOut
              ? path.join(path.dirname(explicitWavOut), `${baseName}_chunks`)
              : opts.outDir
                ? path.resolve(opts.outDir)
                : opts.textFile
                  ? path.join(path.dirname(path.resolve(opts.textFile)), `${baseName}_tts`)
                  : path.join(path.dirname(DEFAULT_PACK_DIR), "tts", baseName);
            const batchRes = await runBatchTtsSpec({
              spec: {
                episode_id: baseName,
                provider: "aistudio",
                lang: opts.lang || "vi-VN",
                default_pause_ms: Number(opts.pauseMs ?? 450),
                speakers: {
                  narrator: {
                    voice: opts.voice || opts.speaker1Voice || "",
                    default_style: opts.ttsStyle || "",
                  },
                },
                scenes: autoScenes.map((sc) => ({
                  id: sc.id,
                  speaker: "narrator",
                  text: sc.text,
                  pause_after_ms: sc.pause_after_ms,
                })),
              },
              baseOutDir: batchOutDir,
              providerOverride: "aistudio",
              voiceOverride: opts.voice || opts.speaker1Voice || "",
              langOverride: opts.lang || "",
              loudnorm: Boolean(opts.loudnorm),
              noCache: Boolean(opts.noCache),
              cooldownSec: opts.cooldownSec,
              timeoutSec: tSec,
              allowApiKey: Boolean(opts.allowApiKey),
              accounts: ttsAccounts,
              maxRetries: Number.isFinite(opts.retries) ? opts.retries : 2,
              callProviderTts: (prov, payload, acc) =>
                httpJson("POST", `/api/${prov}/tts`, { account: acc || resolveAccount(prov, opts), ...payload }, (tSec + 120) * 1000),
            });
            if (explicitWavOut && batchRes.master && batchRes.master.ok && batchRes.master.file_path && fs.existsSync(batchRes.master.file_path)) {
              fs.mkdirSync(path.dirname(explicitWavOut), { recursive: true });
              fs.copyFileSync(batchRes.master.file_path, explicitWavOut);
              batchRes.file_path = explicitWavOut;
            } else if (batchRes.master && batchRes.master.ok && batchRes.master.file_path) {
              batchRes.file_path = batchRes.master.file_path;
            }
            out = { auto_chunked: true, chunk_words: chunkWords, chunk_chars: chunkChars, ...batchRes };
            break;
          }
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

        const tSec = Number(opts.timeoutSec || (provider === "gemini" ? 30 : provider === "aistudio" ? 180 : 120));
        await ensureShellRunning(true);

        if (provider === "aistudio") {
          const ttsAccounts = await resolveTtsAccounts("aistudio");
          const candidates = ttsAccounts.length > 0 ? ttsAccounts : [resolveAccount("aistudio", opts)];
          let lastErr = null;
          for (let ai = 0; ai < candidates.length; ai++) {
            try {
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
                  account: candidates[ai],
                },
                (tSec + 120) * 1000
              );
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              const msg = err instanceof Error ? err.message : String(err);
              const isRotatable = /\b429\b|quota|rate\s*limit|resource_exhausted|limit exceeded|AUTH_REQUIRED/i.test(msg);
              if (!isRotatable || ai >= candidates.length - 1) throw err;
            }
          }
          if (lastErr) throw lastErr;
        } else if (provider === "gemini") {
          out = await httpJson(
            "POST",
            "/api/gemini/tts",
            {
              text,
              lang: opts.lang || "vi-VN",
              format: opts.format || (outputPath.toLowerCase().endsWith(".ogg") ? "ogg" : "mp3"),
              output_path: outputPath,
              account: resolveAccount("gemini", opts),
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
              account: resolveAccount("chatgpt", opts, opts.chatUrl || ""),
            },
            (tSec + 120) * 1000
          );
        }
        break;
      }
      case "login": {
        const prov = String(positional[0] || opts.provider || "gemini").toLowerCase();
        out = await runProviderCmd(prov, "login", positional.slice(1), { ...opts, account: opts.account || positional[1] || "" });
        break;
      }
      case "selftest":
      case "doctor": {
        out = await runSelfTest(opts);
        break;
      }
      case "accounts":
      case "account": {
        out = await runAccountsCmd(positional, opts);
        break;
      }
      case "metrics":
        out = !(await isShellAlive()) ? { running: false, port: PORT } : { running: true, ...(await httpJson("GET", "/metrics", null, 5000)) };
        break;
      case "purge":
        out = !(await isShellAlive())
          ? { ok: true, purged: false, reason: "Shell not running" }
          : await httpJson("POST", "/purge-memory", { provider: opts.provider || "all", account: opts.account || "", clear_http_cache: Boolean(opts.clearHttpCache), evict_renderer: Boolean(opts.evict) }, 15000);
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

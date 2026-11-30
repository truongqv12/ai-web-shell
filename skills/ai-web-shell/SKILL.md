---
name: ai-web-shell
description: >-
  Unified zero-dependency Portable CLI (`ai-cli.cmd`) backed by ONE lazy-load `AIWebShell.exe` for BOTH Gemini Web Ultra/Pro (chat, coding, multi-ref image up to 10 files, Veo video including .mp4+image motion transfer, Lyria music, Deep Research, model/effort, multi-turn same-session) AND ChatGPT Web (Projects management: list/create projects, read/update project instructions, upload files to project sources, run chats inside a specific project; GPT-6 / GPT-5.6 Sol, Thinking Effort slider instant/medium/high, Create image, Web search, Deep research). Zero MCP startup overhead. Use whenever the user asks to call Gemini Web or ChatGPT, manage ChatGPT Projects, generate images/Veo videos/motion transfer/Deep Research via their web accounts, import cookies, or manage the local AI Web Shell daemon.
---

# AI Web Shell — Unified Portable CLI (`ai-cli`)

Single-binary (~357 MB), lazy-load Electron shell (`AIWebShell.exe`, port `19450`) unifying **Gemini Ultra** (`persist:gemini`) and **ChatGPT + Projects** (`persist:chatgpt`) with **zero MCP startup overhead**, 0 MB RAM for whichever provider is not in use, 3-tier RAM hygiene, and auto-healing crash watchdogs.

## CLI Binary Path

```powershell
$AI = @(
  $env:AI_CLI,
  [Environment]::GetEnvironmentVariable("AI_CLI", "User"),
  (Get-Command ai-cli.cmd -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source),
  "$env:LOCALAPPDATA\AIWebShell\ai-cli.cmd",
  "C:\tools\AIWebShell-Portable\ai-cli.cmd",
  "D:\tools\AIWebShell-Portable\ai-cli.cmd",
  "d:\tools\ai_rev\ai_web_shell\dist\AIWebShell-Portable\ai-cli.cmd"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
```

All commands output structured JSON to `stdout` and require **zero Python / zero external Node.js**.

## Global Commands

```powershell
& $AI status --start                                    # Unified status of Gemini + ChatGPT & RAM
& $AI warm [all|gemini|chatgpt]                         # Pre-warm hidden tabs in tray (instant ~1-3s warm runs; 2h idle keep-warm)
& $AI pack .\src --compress --out context.md            # Pack 1 or many files/dirs into ONE AI-ready .md/.xml (Repomix-style, zero-dep)
& $AI sessions [--provider all|gemini|chatgpt] [-l 20]  # List saved async sessions (job_id, chat_url, conversation_id, status)
& $AI fetch <job_id|chat_url|uuid> --out-md result.md   # Fetch result of a submitted/timed-out session (fast Hybrid API first)
& $AI metrics                                           # Process-tree RAM breakdown
& $AI purge --provider all --http-cache --evict         # Evict idle renderers (keep both logins!)
& $AI quit                                              # Flush all cookies to disk -> 0 MB RAM
```

## Auto Model & Effort Selection Policy (No Need for User to Name a Model)

Whenever the user asks to use **"model xịn" / "model cao nhất" / "tư duy cao nhất" / "hỏi ý kiến model cấp cao" / research / code review / architecture**, or does NOT specify a model for chat/research:
- **ChatGPT**: Automatically use **`gpt-6.2` + `high`** (highest model + max thinking effort — already the CLI default when `--model`/`--effort` are omitted).
- **Gemini**: Automatically use **`carbon` (`4 Carbon`) + `high` (`Cao`)** (highest model + max thinking effort — already the CLI default for `chat`/`deep_research` when `--model`/`--effort` are omitted).
- **Image generation (`--mode image`)**: Unless the user explicitly requests a higher model, automatically use the **lowest & fastest** combo (`gpt-5.6-sol` + `instant` on ChatGPT, `auto` on Gemini — already auto-defaulted by CLI).
- **Quick/trivial lookup** (only when the user explicitly asks for fast/quick/nhanh): override with `--effort instant` (ChatGPT) or `--model auto` / `--effort low` (Gemini).

## Mandatory Long-Task Policy: Subagent + Save Session + Fetch Later

**DO NOT block the main conversation waiting 3–30 minutes on a single synchronous `run` call!**

- **Quick tasks (`< 60s`)** — run directly: `image` (fast default), `chats`, `projects`, `read`, `chat` with `instant`/`medium` effort.
- **Long / Heavy tasks (`2–35 min`)** — specifically:
  - ChatGPT `GPT-6` + `high` + `--mode search` or deep architecture/code-review synthesis
  - Any `--mode deep_research` (ChatGPT `3–10m`, Gemini `10–35m`)
  - Gemini `--mode video` (Veo `2–5m`) or heavy `4 Carbon` + `high` analysis
- **Required Pattern for Long Tasks**:
  1. **Delegate to a background subagent** (`invoke_subagent`, `TypeName="self"`, Role e.g. `"AI Web Shell Researcher"`) whenever the main agent has other work or the user shouldn't be blocked.
  2. **Inside the subagent (or async main flow), prefer `submit` → persist session → `fetch` later**:
     ```powershell
     # Step 1: Async submit (~3-9s) — auto-saves {job_id, chat_url, conversation_id} to %APPDATA%\ai-web-shell\sessions.json
     & $AI chatgpt submit --model gpt-6 --effort high --mode search --prompt-file brief.txt
     # Record the returned chat_url / conversation_id / job_id in scratch notes or pass it back to parent!

     # Step 2: Check or fetch later (fast Hybrid API read; pass --timeout 0 for instant non-blocking status check)
     & $AI fetch "<chat_url|conversation_id|job_id>" --out-md ".\scratch\result.md" --timeout 300
     ```
  3. **If `run` or `collect` returns `"timed_out": true`**: **NEVER re-submit the same prompt!** The JSON already includes `chat_url`, `conversation_id`, `job_id`, and `resume_hint`, and is saved in `ai-cli sessions`. Simply wait and call `ai-cli fetch <conversation_id|chat_url> --out-md <file.md>`.
  4. **ALWAYS pass `--out-md <file.md>`** on `run`, `collect`, `read`, or `fetch` so `ai-cli` writes the complete UTF-8 Markdown directly to disk (automatically merging all consecutive multi-chunk GPT-6 assistant replies). **NEVER write ad-hoc PowerShell/Python JSON-parsing one-liners** to extract text from `ai-cli` output.
  5. **Avoid concurrent `ai-cli` tool calls against an agent-spawned daemon**: When an agent spawns `AIWebShell.exe` inside a `run_command` call, Windows Job Object kills child processes when THAT `run_command` exits — which can drop a parallel `run_command` with `ECONNRESET`. Run `submit`/`fetch` sequentially (or inside a single shell script) unless `ai-cli warm all` is already running in an external terminal!

## Code Review / Multi-File Single-Bundle Packing (`--pack`)

When asking Gemini (`carbon`) or ChatGPT (`gpt-6.2` + `high`) to review code across multiple files or folders, **always prefer `--pack` (or `--file <repomix.md|xml>`) over uploading raw `.zip` or many separate files**:
- **HARD RULE — NEVER INLINE CODE INTO `--prompt-file`**: **NEVER** paste or append `# Codebase Context Pack`, Repomix `.md`/`.xml`, or multi-file source code into the prompt text (`--prompt-file`). Keep `--prompt-file` short and clean (questions/context only), and ALWAYS send the packed codebase strictly as an attached file via `--pack <path>` or `--file <bundle.md>`. If an attachment call fails, fix/retry `--file` — do NOT silently dump 50 KB of source code into the chat prompt!
- Packs 1 or many files/folders into **ONE single `.md` (or `--pack-style xml`) Repomix-style bundle** with directory tree, language fences, `.gitignore` + `node_modules`/lockfile/binary filtering, and automatic secret redaction (`.env`, keys, cookies blocked; API tokens redacted).
- Use `--compress` (strips comments + extra blank lines, ~20–40% smaller, 100% logic preserved) or `--outline` (imports/signatures only for huge repos), plus `--include "*.ts,*.js"` / `--ignore "*.test.js"`. Set `--packer repomix` only if external `repomix` CLI is specifically needed.

```powershell
# Ask ChatGPT GPT-6 High to review a folder packed into 1 compressed .md file
& $AI chatgpt run --pack .\src --compress --prompt-file review.txt

# Ask Gemini 4 Carbon High to review 2 specific files packed into 1 file
& $AI gemini run --model carbon --effort high --pack .\src\a.js --pack .\src\b.js --compress --prompt-file review.txt

# Pack a whole module and upload as 1 source file into a ChatGPT Project
& $AI chatgpt project-add-files --project "ai_work" --pack .\src --compress
```

## Gemini Ultra (`ai-cli gemini ...`)

| Goal | Command |
| --- | --- |
| Status | `& $AI gemini status --start` |
| **List recent chats** | `& $AI gemini chats --limit 15` |
| Chat / coding / advisory | `& $AI gemini run --model carbon --effort medium --prompt-file prompt.txt` |
| Same-session follow-up | `& $AI gemini run --chat-url "<url>" --effort low "Follow-up"` |
| Image (0–10 ref files) | `& $AI gemini run --mode image --file ref1.jpg --file ref2.png --out .\out "Prompt"` |
| Veo Video / motion transfer (`1 .mp4 + 1 .jpg`, max 10 files) | `& $AI gemini run --mode video --file motion.mp4 --file person.jpg --timeout 420 "Prompt"` |
| Music (Lyria) | `& $AI gemini run --mode music --timeout 240 "Prompt"` |
| Deep Research (async — recommended) | `& $AI gemini submit --mode deep_research --prompt-file topic.txt`<br>`& $AI gemini collect --mode deep_research --chat-url "<url>" --timeout 600` |
| Import cookies (`.txt` or `.json`) | `& $AI gemini import-cookies "accounts_cookies.txt" "gemini_cookies.txt"` |

- **Models**: `carbon` (*4 Carbon*, **default highest for chat/deep_research**) | `neon` | `hydrogen` | `auto` (*3.5 Flash Lite*, **default for `--mode image`**)
- **Effort**: `high` / `max` (*Cao*, **default max for chat/deep_research**) | `medium` (*Trung bình*) | `low` (*Thấp*)
- **Timing**: Video ~2–5 min (`--timeout 420`, auto-accepts *"Lời nhắc về việc tạo video"*); Deep Research ~10–35 min on `4 Carbon` (use `submit` → `collect`).

## ChatGPT + Projects (`ai-cli chatgpt ...`)

| Goal | Command |
| --- | --- |
| Status | `& $AI chatgpt status --start` |
| **List all Projects** *(Hybrid API, <1s)* | `& $AI chatgpt projects` |
| **List recent chats** *(Hybrid API, <300ms)* | `& $AI chatgpt chats --limit 20` |
| **Read chat as pure Markdown** *(Hybrid API, <400ms)* | `& $AI chatgpt read "<chat_url|uuid>"` |
| **Create Project** | `& $AI chatgpt project-create "Tên Project"` |
| **List chats in Project** *(Hybrid API, <400ms)* | `& $AI chatgpt project-chats --project "SKill Cinematic"` |
| **Read / Set Project Instructions** *(Read <400ms + Sources)* | `& $AI chatgpt project-instructions --project "SKill Cinematic" [--set-file ins.txt]` |
| **Upload files to Project Sources** | `& $AI chatgpt project-add-files --project "SKill Cinematic" (--file spec.md | --pack .\src --compress)` |
| **Run chat INSIDE a Project** | `& $AI chatgpt run --project "SKill Cinematic" --model gpt-6 --effort medium --prompt-file prompt.txt` |
| Same-session follow-up (normal or Project) | `& $AI chatgpt run --chat-url "<url>" --effort instant "Follow-up"` |
| Create image / Web search / Deep research | `--mode image` (downloads `blob:` image) · `--mode search` · `submit --mode deep_research` → `collect` |
| Direct sign-in / Cloudflare check | `& $AI chatgpt show` |
| Import cookies (`.txt` or `.json`) | `& $AI chatgpt import-cookies "chatgpt.com_cookies.txt"` |

- **Models (UI picker)**: `gpt-6.2` (`GPT-6.2`, **default highest for chat/search/deep_research**) | `gpt-6` (`GPT-6`) | `gpt-5.6-sol` (`GPT-5.6 Sol`, **default for `--mode image`**, leaving Dec 23 — auto-falls back to `gpt-6`). *(Note: backend slugs like Luna/Terra are not exposed in the web UI picker and map back to `5.6 Instant`.)*
- **Effort slider**: `instant` (`0`, **default for `--mode image`**) | `medium` (`1`) | `high` / `max` (`2`, **default max for chat/search/deep_research** — model is always selected BEFORE setting the effort slider, with post-close verification!)
- **`--project`**: accepts Project name (auto-resolved from sidebar) or direct URL `https://chatgpt.com/g/g-p-<id>/project`.

## Rules, Session Durability & Safety

1. **Image Generation Default (Fastest Model)**: Unless the user explicitly requests a higher model/effort, **always generate images with the lowest & fastest model** (`--mode image` auto-defaults to `gpt-5.6-sol` + `instant` on ChatGPT and `auto` on Gemini when `--model`/`--effort` are omitted — ~40% faster with the same underlying image engine). For ChatGPT chat/code/research, defaults remain `gpt-6` + `high` (max).
2. **Multiline / Vietnamese prompts**: Always use `--prompt-file <utf8.txt>` (or `--set-file` for Project Instructions) to avoid PowerShell quoting issues.
3. **Never bypass anti-bot gates**:
   - If `CAPTCHA_REQUIRED` (Gemini) or `CLOUDFLARE_REQUIRED` (ChatGPT) occurs → **STOP immediately** and ask the user to complete verification manually via `ai-cli <provider> show`.
4. **Long-lived sessions (no frequent logout)**:
   - **Gemini**: Export from a dedicated **Incognito** window: `https://accounts.google.com/robots.txt` + `https://gemini.google.com/app`, close Incognito without signing out, then run `ai-cli gemini import-cookies <accounts> <gemini>` (verify `has_accounts_lsid: true`, `session_durability: "long_lived_rotatable"`).
   - **ChatGPT**: Sign in directly via `ai-cli chatgpt show` OR import Incognito cookies of `https://chatgpt.com` via `ai-cli chatgpt import-cookies <file>`.
   - Never print or log raw cookie values.
5. **RAM hygiene**: After finishing a batch, run `& $AI purge --http-cache --evict` or `& $AI quit` (0 MB RAM).

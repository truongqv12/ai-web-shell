---
name: ai-web-shell
description: >-
  Unified zero-dependency Portable CLI (`ai-cli.cmd`) backed by ONE lazy-load `AIWebShell.exe` (multi-account, 1-click Chrome login) for: (1) AI Studio Chat without API key using Google AI Pro/Ultra quota (`helium` fast / `neon` coding / `carbon` flagship, `--system-file`, file upload via Drive, live `models`, `doctor`, async `submit`/`collect`/`read`, `--fallback`), (2) OpenAI-Compatible `/v1` API (`http://127.0.0.1:19450/v1`, persistent `openai.key`, Tray toggle, real-time JSPB RPC token SSE streaming, 4 parallel slots/account & LRU Prefix Reuse, Tool-Call Shim, multi-account 429 rotation for Pi/OpenCode/Hermes/Cline/Roo/Continue/Cursor & parallel batch translation), (3) Gemini Web Ultra/Pro (chat, coding, multi-ref image up to 10 files, Veo video + motion transfer, Lyria music, Deep Research, async Computer/VM Tasks), (4) ChatGPT Web + Projects (GPT-6.2 / GPT-6 / GPT-5.6 Sol, Hybrid API, Create image, Web search, Deep research), AND (5) $0 Multi-Engine TTS (`ai-cli tts` via AI Studio 70 voices with auto-chunking & multi-account 429 failover, ChatGPT 9 Neural voices, Gemini 0.3s direct). Zero MCP startup overhead. Use whenever the user asks to call Gemini, AI Studio, or ChatGPT, review UI/UX or architecture with highest/flagship models, run deep research, translate long SRT/scripts, connect an OpenAI-compatible coding agent, manage accounts/login/cookies, synthesize $0 TTS, or generate images/Veo videos/VM tasks.
---

# AI Web Shell — Unified Portable CLI (`ai-cli`)

Single-binary, lazy-load Electron shell (`AIWebShell.exe`, port `19450`) unifying **AI Studio Chat + OpenAI `/v1` API**, **Gemini Ultra**, **ChatGPT + Projects**, and **$0 Multi-Engine TTS** across **multiple isolated accounts** — with **zero MCP startup overhead**, 0 MB RAM for idle providers, 3-tier RAM hygiene, and auto-healing watchdogs.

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
& $AI status --start                                             # Unified status of Gemini + AI Studio + ChatGPT & RAM
& $AI warm [all|gemini|chatgpt|aistudio]                         # Pre-warm hidden tabs in tray (2h idle keep-warm)
& $AI openai status|start|stop|key|concurrency|reuse|reset-cooldown|autostart|fallback # Manage OpenAI-compatible /v1 API (real-time SSE + parallel slots + bounded chat rotation)
& $AI pack .\src --compress --out context.md                     # Pack files/dirs into ONE AI-ready .md/.xml (zero-dep)
& $AI sessions [--provider all|aistudio|gemini|chatgpt] [-l 20]  # List saved async sessions (job_id, chat_url, status)
& $AI fetch <job_id|chat_url|uuid> --out-md result.md            # Fetch result of any submitted/timed-out session (3 providers)
& $AI metrics                                                    # Process-tree RAM breakdown
& $AI purge --provider all --http-cache --evict                  # Evict idle renderers (keep all logins!)
& $AI quit                                                       # Flush all cookies to disk -> 0 MB RAM
```

## Auto Model & Effort Selection Policy (No Need for User to Name a Model)

Whenever the user asks to use **"model xịn" / "model cao nhất" / "tư duy cao nhất" / "hỏi ý kiến model cấp cao" / research / code review / architecture**, or does NOT specify a model for chat/research:
- **AI Studio** (fast & clean RPC, Ultra quota):
  - **Fast / general**: `helium` (`gemini-helium`) + `low`
  - **Coding / agent**: `neon` (`gemini-4-neon`) + `medium` or `high`
  - **Highest / flagship reasoning**: `carbon` (`gemini-4-carbon`) + `high`
  - *(Note: `hydrogen` is being deprecated — prefer `neon` for coding and `carbon` for flagship tasks.)*
- **ChatGPT**: Automatically use **`gpt-6.2` + `high`** (highest model + max thinking effort — already the CLI default when `--model`/`--effort` are omitted).
- **Gemini Web**: Automatically use **`carbon` (`4 Carbon`) + `high` (`Cao`)** (highest model + max thinking effort — already the CLI default for `chat`/`deep_research`).
- **Image generation (`--mode image`)**: Unless the user explicitly requests a higher model, automatically use the **lowest & fastest** combo (`gpt-5.6-sol` + `instant` on ChatGPT, `auto` on Gemini — already auto-defaulted by CLI).
- **Quick/trivial lookup** (only when the user explicitly asks for fast/quick/nhanh): override with `aistudio --model helium --effort low`, `--effort instant` (ChatGPT), or `--model auto` / `--effort low` (Gemini).

## Mandatory Long-Task Policy: Subagent + Save Session + Fetch Later

**DO NOT block the main conversation waiting 3–30 minutes on a single synchronous `run` call!**

- **Quick tasks (`< 60s`)** — run directly: AI Studio `helium`/`neon`, `image` (fast default), `chats`, `projects`, `read`, `chat` with `instant`/`medium` effort.
- **Long / Heavy tasks (`2–35 min`)** — specifically:
  - ChatGPT `GPT-6.2` + `high` + `--mode search` or deep architecture/code-review synthesis
  - Any `--mode deep_research` (ChatGPT `3–10m`, Gemini `10–35m`)
  - Gemini `--mode video` (Veo `2–5m`) or heavy `4 Carbon` + `high` analysis
- **Required Pattern for Long Tasks**:
  1. **Delegate to a background subagent** (`invoke_subagent`, `TypeName="self"`, Role e.g. `"AI Web Shell Researcher"`) whenever the main agent has other work or the user shouldn't be blocked.
  2. **Inside the subagent (or async main flow), prefer `submit` → persist session → `fetch` later**:
     ```powershell
     # Step 1: Async submit (~3-9s) — auto-saves {job_id, chat_url, conversation_id} to %APPDATA%\ai-web-shell\sessions.json
     & $AI chatgpt submit --model gpt-6.2 --effort high --mode search --prompt-file brief.txt
     # Record the returned chat_url / conversation_id / job_id in scratch notes or pass it back to parent!

     # Step 2: Check or fetch later (fast Hybrid API read; pass --timeout 0 for instant non-blocking status check)
     & $AI fetch "<chat_url|conversation_id|job_id>" --out-md ".\scratch\result.md" --timeout 300
     ```
  3. **If `run` or `collect` returns `"timed_out": true`**: **NEVER re-submit the same prompt!** The JSON already includes `chat_url`, `conversation_id`, `job_id`, and `resume_hint`, and is saved in `ai-cli sessions`. Simply wait and call `ai-cli fetch <conversation_id|chat_url> --out-md <file.md>`.
  4. **ALWAYS pass `--out-md <file.md>`** on `run`, `collect`, `read`, or `fetch` so `ai-cli` writes the complete UTF-8 Markdown directly to disk (automatically merging all consecutive multi-chunk GPT-6.2 assistant replies). **NEVER write ad-hoc PowerShell/Python JSON-parsing one-liners** to extract text from `ai-cli` output.
  5. **Avoid concurrent `ai-cli` tool calls against an agent-spawned daemon**: When an agent spawns `AIWebShell.exe` inside a `run_command` call, Windows Job Object kills child processes when THAT `run_command` exits — which can drop a parallel `run_command` with `ECONNRESET`. Run `submit`/`fetch` sequentially (or inside a single shell script) unless `ai-cli warm all` is already running in an external terminal!

## Provider Selection & Direct CLI Playbook (Chuyển ngữ cảnh đa nguồn)

| Khi cần... | Đường chạy tối ưu (4 trụ cột Google + ChatGPT) |
| --- | --- |
| **Review UI/UX, kiến trúc, code review ("model cao nhất")** | `ai-cli aistudio run --model carbon --effort high --pack <ui-dir> --compress -f screen.png --prompt-file brief.txt --out-md out.md` *(hoặc `gemini` `carbon`/`high`, `chatgpt` `gpt-6.2`/`high` để đối chiếu chéo)* |
| **Nghiên cứu sâu ("deep research / model cao nhất")** | Delegate subagent + async `submit` → `fetch`: `gemini submit --mode deep_research --model carbon --effort high` (10–35m) hoặc `chatgpt submit --mode deep_research --model gpt-6.2 --effort high` (3–10m); tra cứu nhanh có web dùng `aistudio run --model carbon --effort high --grounding` |
| **Chat nhanh, lập plan gọn, dịch lẻ (1–60 dòng SRT + glossary `<50 KB`)** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` *(~10.7s/60 dòng, 100% timecode; `-c` nối phiên overhead chỉ 0.13s, giữ chuỗi `<= 6–8` lượt để tránh phình `prompt_tokens`)* |
| **Dịch hàng loạt cả tập (300–1.000+ dòng SRT / kịch bản)** | Gọi **OpenAI `/v1` API** (`http://127.0.0.1:19450/v1`, model `aistudio/helium:minimal`): cắt lô độc lập **60 dòng/lô**, mỗi lô kèm `system = glossary.md` + 3–5 dòng ngữ cảnh cuối lô trước → chạy **4 slot song song/tài khoản** + tự xoay tài khoản khi 429 (~30–40s cho 600 dòng) |
| **Tác vụ nặng cần VM riêng, Veo video, tạo ảnh, đọc chat Gemini cũ** | `ai-cli gemini submit --mode task --tag <id>` → `check` (auto-approve) → `pull`; hoặc `gemini read\|run --mode image\|video\|music` |
| **Xuất voiceover YouTube `$0` (bài dài 3.000+ từ)** | `ai-cli tts --text-file episode.txt --loudnorm` hoặc `ai-cli tts --script voice_script.json --loudnorm` *(tự cắt ~180 từ/đoạn, SHA-256 resume, tự xoay multi-account 429)* |
| **Quản lý ChatGPT Projects dài hạn** | `ai-cli chatgpt project-create\|project-add-files\|run --project` |

> **Quy tắc đẩy file tối ưu cho AI Agent (đã kiểm chứng thực tế):**
> - **File chữ `< 50 KB`** (`.srt`, `.txt`, `.md`, `.json`, `glossary.md`): **KHÔNG dùng `-f` upload Drive** (mất oan `+5s` upload + xả file rác trong Google Drive). Nạp luật/glossary bằng `--system-file` và nội dung bằng `--prompt-file` → nhanh hơn ~30%, độ chính xác 100%.
> - **Ảnh (`.png/.jpg`), Video (`.mp4`), Audio (`.wav/.mp3`), PDF:** dùng `-f <file>` (bắt buộc cho UI/UX review kèm screenshot).
> - **Nhiều file source code:** dùng `--pack <dir> --compress` (tạo 1 file bundle duy nhất, không dán code vào prompt).
> - **Không điều hướng Agent qua AI Studio `BUILD` (`/apps`):** `BUILD` không có thanh chỉnh `Thinking level` và chậm hơn `aistudio` CLI / `/v1` từ 4x–12x; giữ `BUILD` cho người dùng thao tác tay trên web.

### Ví dụ luồng CLI chuẩn: Chuyển 1 chat ý tưởng trên Gemini sang dự án/app chuyên nghiệp trên AI Studio

```powershell
# Bước 1: Đọc toàn bộ lịch sử chat Gemini hiện có ra file Markdown sạch
& $AI gemini read "https://gemini.google.com/app/<chat_id>" --out-md .\project\gemini_context.md

# Bước 2: Nạp ngữ cảnh vào AI Studio (neon cho coding/app, carbon cho kiến trúc cao cấp) để thiết kế spec/app
& $AI aistudio run --model neon --effort medium `
  --system "You are a principal product & software architect. Output structured, production-ready specs." `
  -f .\project\gemini_context.md `
  --prompt-file .\project\brief.txt `
  --fallback gemini,chatgpt `
  --out-md .\project\app_spec.md

# Bước 3: Tinh chỉnh tiếp trong CÙNG phiên AI Studio (~2-4s, không reload trang)
& $AI aistudio run -c "Bổ sung luồng quản lý cảnh và xuất voice_script.json cho TTS" --out-md .\project\app_spec_v2.md

# Bước 4 (tùy chọn): Đồng bộ sang ChatGPT Project để lưu knowledge base, hoặc sinh voiceover/media
& $AI chatgpt project-create "YouTube Studio"
& $AI chatgpt project-add-files --project "YouTube Studio" --file .\project\app_spec_v2.md
& $AI tts --script .\project\voice_script.json --out .\project\audio --loudnorm
```

> **Nguyên tắc vàng khi dùng CLI:** luôn lưu kết quả bằng `--out-md`, truyền ngữ cảnh bằng `-f` / `--pack` (không dán tay đoạn dài vào prompt), dùng `-c` hoặc `--chat-url` để giữ phiên, và nếu gặp `timed_out: true` thì gọi `ai-cli fetch <job_id|chat_url>` (tuyệt đối không gửi lại prompt).

## Mandatory Rich Context & Auto-Attach Policy (Code + UI Screenshots + Long Briefs)

**HARD RULE — NEVER SEND PROSE-ONLY PROMPTS WHEN REAL ARTIFACTS EXIST!**
Whenever consulting Gemini (`carbon` + `high`) or ChatGPT (`gpt-6.2` + `high`) for code review, architecture, debugging, or UI/UX redesign:
1. **ALWAYS attach relevant source code via `--pack <path> --compress`**:
   - Never summarize code/routes/schemas only in prose when the real files exist in the workspace! Pass `--pack .\src\relevant-dir --compress` (repeatable) so the external AI sees the exact code, types, and structure in **ONE single Repomix-style `.md` bundle** (with `.gitignore`, binary/lockfile filtering, and automatic secret redaction).
   - **NEVER paste or inline `# Codebase Context Pack`, Repomix `.md`/`.xml`, or multi-file source code into `--prompt-file`!** Always attach via `--pack` or `--file`.
2. **ALWAYS attach UI screenshots (`--file screen1.png --file screen2.png`) for UI/UX, layout, or visual tasks**:
   - Whenever the user asks for UX/UI critique, redesign, layout comparison, or visual debugging, **do NOT just describe the UI in words!**
   - Attach existing screenshots or capture real screenshots of the running app first (e.g., via built-in browser subagent / Playwright / app screenshots), and pass them with `--file` **alongside** `--pack` of the relevant UI/routing code! Both Gemini (up to 10 files) and ChatGPT natively inspect images + code together.
3. **Long Prompts Auto-Attach as `prompt_brief.md` (Zero Editor Glitches)**:
   - In `chat`, `search`, and `deep_research` modes, **`ai-cli` automatically saves any long prompt (`> 1,500 chars` or `>= 10 lines`) to `prompt_brief_<ts>.md` and attaches it as a file**, sending a crisp 1-line trigger prompt in the chat box. This eliminates multiline Quill/ProseMirror stalls on Gemini/ChatGPT and keeps conversations clean. (Pass `--inline-prompt` only if inline text is explicitly required.)
- Use `--compress` (strips comments + extra blank lines, ~20–40% smaller, 100% logic preserved) or `--outline` (imports/signatures only for huge repos), plus `--include "*.ts,*.js"` / `--ignore "*.test.js"`. Set `--packer repomix` only if external `repomix` CLI is specifically needed.

```powershell
# UX/UI Review or Redesign: ALWAYS attach UI screenshots + packed UI/route code + brief!
& $AI chatgpt run --pack .\src\pages --pack .\src\navigation.ts --compress --file .\screens\dashboard.png --file .\screens\studio.png --prompt-file ux_brief.txt --out-md chatgpt_ux.md

# Code Review on Gemini 4 Carbon High (long ux_brief.txt auto-attaches as prompt_brief.md!)
& $AI gemini run --model carbon --effort high --pack .\src\a.js --pack .\src\b.js --compress --prompt-file review.txt --out-md gemini_review.md

# Pack a whole module and upload as 1 source file into a ChatGPT Project
& $AI chatgpt project-add-files --project "ai_work" --pack .\src --compress
```

## Login, Session Refresh, Capture & Real Self-Test
```powershell
& $AI login gemini                      # 2-phase genuine Chrome login (zero debugger during sign-in -> never blocked by Google answer/7675428): sign in -> close Chrome (or click Finish in UI) -> offline cookie snapshot -> profile wiped
& $AI login gemini work --create        # create account 'work' + log it in
& $AI login chatgpt alt --create
& $AI selftest                          # login state of every account (cheap, no prompts)
& $AI selftest --live --out-md .\selftest.md   # + tiny real prompts (PONG) & TTS with latency per account
& $AI aistudio capture start            # record RPC + JS bundles (secrets redacted) while you use the window
& $AI aistudio capture stop             # → outputs\captures\aistudio@main_<ts>\{summary.json,requests.json,bundles\}
```
- The app is the ONLY holder of each session (no Chrome profile is kept), and keeps it alive itself via the accounts.google.com LSID passive refresh. If a provider still reports `AUTH_REQUIRED`, ask the user to run `login <provider> <account>` again — never sign out in the browser.
- Chrome/Edge/Brave is auto-detected (override with `AI_CHROME_PATH`).

## Multi-Account (`ai-cli accounts ...` + `--account`)
Each account is an isolated cookie profile (Electron partition). Google accounts are shared by `gemini` **and** `aistudio` (same login → same Ultra entitlement); ChatGPT accounts are separate. Account `main` = legacy profile (`persist:gemini` / `persist:chatgpt`), so existing logins keep working. Extra accounts use 0 MB RAM until first called.
```powershell
& $AI accounts                                      # list accounts (★ = default) + live instances
& $AI accounts add gemini work --label "me@work.com" # create profile + open its window to sign in
& $AI gemini import-cookies .\work_cookies.txt --account work   # or import cookies instead of signing in
& $AI accounts add chatgpt alt                       # second ChatGPT account
& $AI accounts default gemini work                   # change default Google account
& $AI accounts remove gemini work --purge            # delete profile + wipe its cookies

# Use a specific account on ANY command (run/submit/read/check/pull/tts/warm/purge...)
& $AI gemini run "..." --account work
& $AI tts "Xin chào" --provider aistudio -A work
```
- Account resolution: `--account` > account recorded on the session (tag / chat_url / job_id in `sessions.json`) > `AI_GEMINI_ACCOUNT` / `AI_CHATGPT_ACCOUNT` env > provider default. So `check ep07` / `pull ep07` / `fetch` automatically reuse the account the job was submitted on.
- Every provider JSON response includes `"account": "<name>"`.

## Gemini Ultra (`ai-cli gemini ...`)

| Goal | Command |
| --- | --- |
| Status | `& $AI gemini status --start` |
| **List recent chats** | `& $AI gemini chats --limit 15` |
| **Read full conversation as Markdown** | `& $AI gemini read "<tag\|url>" --out-md thread.md` |
| **Async Task / Computer Chat (`Nhiệm vụ` / `Máy tính`)** | `& $AI gemini submit --mode task --tag ep07 --prompt-file task.txt` *(or follow up: `--chat-url ep07 "Duyệt, chạy Giai đoạn 2"`)* |
| **Check Task status (non-blocking, auto-approves by default)** | `& $AI gemini check ep07` *(returns `status: running\|waiting_approval\|completed`, `plan_pill`, `pending_approval`, `turns_with_media`; **auto-clicks `[Cho phép]` / `[Allow]` by default** — pass `--no-auto-approve` to inspect read-only)* |
| **Approve paused Skill/Tool prompt** | `& $AI gemini approve ep07` *(explicitly clicks pending `[Cho phép]` / `[Allow]` confirmation card so Gemini resumes; `check`/`run`/`collect` ALL auto-approve by default)* |
| **Pull Task outputs (Markdown + `.mp4` + images + `.zip`/files)** | `& $AI gemini pull ep07 --out .\ep07` *(auto-saves `last_response.md`, `full_thread.md`, `pull_manifest.json` + downloads `.mp4` videos, images & `.zip`/file attachment cards; `--turn auto\|last\|all\|<N>`)* |
| Chat / coding / advisory | `& $AI gemini run --model carbon --effort medium --prompt-file prompt.txt` |
| Same-session follow-up | `& $AI gemini run --chat-url "<url>" --effort low "Follow-up"` |
| Image (0–10 ref files) | `& $AI gemini run --mode image --file ref1.jpg --file ref2.png --out .\out "Prompt"` |
| Veo Video / motion transfer (`1 .mp4 + 1 .jpg`, max 10 files) | `& $AI gemini run --mode video --file motion.mp4 --file person.jpg --timeout 420 "Prompt"` |
| Music (Lyria) | `& $AI gemini run --mode music --timeout 240 "Prompt"` |
| Deep Research (async — recommended) | `& $AI gemini submit --mode deep_research --prompt-file topic.txt`<br>`& $AI gemini collect --mode deep_research --chat-url "<url>" --timeout 600` |
| Import cookies (`.txt` or `.json`) | `& $AI gemini import-cookies "accounts_cookies.txt" "gemini_cookies.txt"` |

- **Models**: `carbon` (*4 Carbon*, **default highest for chat/deep_research**) | `neon` | `hydrogen` | `helium` | `auto` (*3.5 Flash Lite*, **default for `--mode image`**; if the Gemini UI no longer lists it, the shell keeps the current model instead of failing) *(auto-skipped on `--mode task` / `--mode computer` and existing Computer Task threads)*
- **Async Task Workflow ("Chat Nhiệm Vụ" — Fire & Forget → Check Later → Pull)**:
  1. Submit without blocking: `& $AI gemini submit --mode task --tag ep07 --prompt-file brief.txt` (or continue an existing task thread by tag: `& $AI gemini submit --chat-url ep07 "Đã duyệt, chạy Giai đoạn 2"`).
  2. Check later anytime (non-blocking): `& $AI gemini check ep07` → inspects `status` (`running` / `waiting_approval` / `completed`), `plan_pill` (`Hoàn tất`), `last_turn.preview`, `turns_with_media`, and **automatically clicks `[Cho phép]` / `[Allow]`** on any pending Skill/Tool confirmation prompt by default.
  3. Pull all outputs when ready: `& $AI gemini pull ep07 --out .\ep07` → downloads Markdown + every generated `.mp4` video (preserving original filename), image, and attached `.zip`/file pack into `.\ep07`.
- **Mandatory Auto-Accept Policy (Default ON)**: `check`, `collect`, and `run` **ALL auto-accept** Gemini Skill/Tool confirmation prompts (`[Cho phép]` / `[Allow]`) by default (pass `--no-auto-approve` ONLY when the user explicitly asks to inspect before approving). **NEVER** stop and ask the user to manually open Gemini Web to click `[Cho phép]` — if `status === "waiting_approval"` ever appears, immediately run `& $AI gemini approve <tag|url>`.
- **Effort**: `high` / `max` (*Cao*, **default max for chat/deep_research**) | `medium` (*Trung bình*) | `low` (*Thấp*)
- **Timing**: Video ~2–5 min (`--timeout 420`, auto-accepts *"Lời nhắc về việc tạo video"*); Deep Research ~10–35 min on `4 Carbon` (use `submit` → `collect`).

## AI Studio Chat — no API key, uses Google AI Pro/Ultra quota (`ai-cli aistudio run ...`)

| Goal | Command |
| --- | --- |
| Quick chat (fast model) | `& $AI aistudio run --model helium --effort low "Prompt"` |
| Coding / agent tasks | `& $AI aistudio run --model neon --effort medium --prompt-file brief.txt` |
| Flagship / highest reasoning | `& $AI aistudio run --model carbon --effort high --prompt-file brief.txt` |
| Attach files (text, code, images, PDF, audio, video) | `& $AI aistudio run -f spec.md -f mockup.png --model helium "Review"` |
| System instructions / grounding | `& $AI aistudio run --system-file glossary.md --no-grounding --prompt-file batch.txt --out-md out.md` *(or `--system "..."` / `--grounding`)* |
| Follow-up in the same chat | `& $AI aistudio run -c "Follow-up"` or `--chat-url "<chat_url from previous result>"` |
| Async submit → collect / read | `& $AI aistudio submit "..."` → `& $AI aistudio collect --job-id <id> [-t 600]` · `& $AI aistudio read "<chat_url>"` |
| List live models / check UI selectors | `& $AI aistudio models [--all] [--refresh]` · `& $AI aistudio doctor` |
| Retry & cross-provider failover | `& $AI aistudio run "..." --retries 2 --fallback gemini,chatgpt` |
| Another Google account | `& $AI aistudio run --account work "Prompt"` |

- **Models**: `helium` (`gemini-helium`, fast) | `neon` (`gemini-4-neon`, coding) | `carbon` (`gemini-4-carbon`, flagship) | any full id from `ai-cli aistudio models`. Empty = AI Studio default.
- **Effort** (Thinking level): `low` | `medium` | `high` *(plus `minimal` on Helium / `xhigh` where supported)* — falls back to the nearest level a model supports.
- **Files (`-f` / `--file`)**: attached via `DOM.setFileInputFiles`; AI Studio uploads them to the account's **Google Drive** (`Google AI Studio` folder), auto-acknowledges the one-time media terms dialog, and waits until token chips finish loading.
- **Result JSON**: `text`, `usage` (prompt/output/thought tokens), `subscription_tier` (`TIER2` = request billed to the Google AI subscription, `billing: "google-ai-subscription"`), `chat_url` (`/prompts/<id>`), `rpc_ms`, `attempts`.
- **Timeout & Recovery**: `collect` on timeout returns `{ ok: false, timed_out: true, status: "in_progress", resume_hint }` while the job keeps running; `ai-cli fetch <job_id|chat_url>` works uniformly across `aistudio`, `gemini`, and `chatgpt`.
- **UI-change resilience**: selectors live in `src/providers/aistudio_selectors.js` with ordered fallbacks; hot-fix without rebuilding via `%APPDATA%\ai-web-shell\selectors.override.json` (`{ "aistudio": { "<key>": ["..."] } }`), and diagnose with `ai-cli aistudio doctor`. Answers are read from the `GenerateContent` RPC (not the DOM).

## OpenAI-Compatible API (`http://127.0.0.1:19450/v1`)

[Pi on Windows setup](https://github.com/truongqv12/ai-web-shell/blob/main/docs/pi.md) covers model registration, local key lookup and API startup.

Runs inside the System Tray shell with a **persistent API key** (`%APPDATA%\ai-web-shell\openai.key`) for **Cline, Roo Code, OpenCode, Continue, Cursor, Aider**, or any OpenAI SDK:

| Goal | Command |
| --- | --- |
| Status, Base URL & API key | `& $AI openai status` · `& $AI openai key [--rotate] [--raw]` |
| Enable / Disable `/v1/*` live | `& $AI openai start` · `& $AI openai stop` *(or System Tray checkbox)* |
| Parallel slots per Google account (`1..8`, default `4`) | `& $AI openai concurrency 4` |
| Bounded chat reuse (`on` / `off` / max turns `2..40`, default `8`) | `& $AI openai reuse 8` *(or `off` for 1-call-1-new-chat)* |
| Auto-failover on daily per-model quota cap (`100 RPD`, default `on`) | `& $AI openai autofallback on` *(or `off`)* |
| Clear soft 429 cooldowns & cached chat tabs | `& $AI openai reset-cooldown` |
| Start with Windows (hidden in Tray) | `& $AI openai autostart on` *(or `off`)* |
| Default failover on 429 (same-account model or cross-provider) | `& $AI openai fallback aistudio/carbon,gemini` *(or `none`)* |

- **Endpoints**: `GET /v1/models`, `GET /v1/models/:id`, `POST /v1/chat/completions` (CORS enabled, 32 MB body limit).
- **Model syntax**: `[<account>@][<provider>/]<model>[:<effort>]` — e.g. `aistudio/helium`, `aistudio/neon:medium`, `aistudio/carbon:high`, `work@aistudio/neon`, `gemini/carbon`, `chatgpt/gpt-6.2`.
- **Optional headers**: `X-AI-Account`, `X-AI-Fallback` (e.g. `gemini,chatgpt`), `X-AI-Timeout` (seconds). Response headers report `x-aiws-provider`, `x-aiws-account`, `x-aiws-reused`, `x-aiws-slot`.
- **Coding Agent features**: **Real-time token-by-token SSE streaming** directly from AI Studio's progressive JSPB RPC (`reasoning_content` + `content` deltas live as generated, `include_usage`, deferred pre-RPC SSE header commit so cold-load `429` returns real HTTP `429`, instant `AbortSignal` propagation), **Parallel Multi-Slot Pool on 1 Account** (`max_concurrency_per_account: 4` default, periodic 12-turn renderer recycle + immediate slot disposal & automatic backoff retry on `429` / `403` / `GRPC_3`) + **Bounded 20-conversation LRU Prefix Reuse** (`max_reuse_turns: 8`, `10m` TTL, `prompt_cache_key`/`X-Session-Id` scope isolation, and automatic context compaction on rotation), **Hardened Tool-Call Shim** (lenient multiline/backslash JSON repair so raw `<tool_call>` never leaks as prose, plus live XHR early-abort & truncation on hallucinated `<tool_result>` roleplay or duplicate tool loops), `response_format` (`json_object` / `json_schema`), multimodal base64 `image_url`, and automatic Pro-first failover (`gemini-3.1-pro-preview` -> `carbon` -> `helium` -> `gemini-3.8-flash`) when a model hits Google's 100 RPD daily cap.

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

## $0 Multi-Engine TTS (`ai-cli tts ...`)

All 3 engines run at **`$0` cost** using your existing web logins (lazy-load: AI Studio opens strictly on demand = 0 MB RAM when unused):

| Engine (`--provider`) | Cost & Guard | Voices & Strengths | Output |
| --- | --- | --- | --- |
| **`aistudio`** *(default — best for YouTube / storytelling)* | `$0` (strict `No API key selected` guard) | **Gemini 3.8 Flash TTS**: **70 free multilingual voices** (`Arlo..Zuri` + `Achernar..Zubenelgenubi` — all speak French, Japanese, Vietnamese, English natively!), per-line `--style` emotion/pacing prompts, `<sigh>`/`<chuckle>`/`<gasp>`/`<laugh>`, 2-speaker dialog *(extended 2,000+ language-filtered catalog & Voice Design require Paid Key via `--allow-api-key`)* | Lossless `.wav` |
| **`chatgpt`** *(read existing chat / English)* | `$0` (Plus/Pro web) | **9 Neural voices**: `maple`, `glimmer` (Sol), `juniper`, `cove`, `ember`, `orbit` (Spruce), `breeze`, `fathom` (Arbor), `vale` (0 LLM turns if `--chat-url` passed; note: slight non-native accent on French — prefer `aistudio` for native French) | `.mp3` / `.aac` |
| **`gemini`** *(instant draft / verbatim)* | `$0` (`XqA3Ic` direct RPC) | **0.2–1.6s** (`~11x` realtime), 0 LLM turns, 100% verbatim, 1 voice per `--lang` (`vi-VN`, `fr-FR`, `fr-CA`, `ja-JP`, `en-US`...) — ideal for ultra-fast video timing drafts | `.mp3` / `.ogg` |

- **Auditioned Top `$0` Voices (`aistudio`)**:
  - **Male Documentary / Narrator**: `Riko` (*#1 verified Metropolitan French Arte/France 5 baritone*), `Brio` (*intimate podcast*), `Cruz` (*deep poised*), `Charon` / `Enceladus` (*lower-pitch informative/breathy*).
  - **Female Documentary / Narrator**: `Tova` (*#1 verified warm France Inter/Arte female*), `Gacrux` (*mature*).
  - **Elderly / Witness / Character**: `Neno` (*deep velvety*), `Algenib` (*gravelly lower pitch*).
- **Native Slow-Pacing Rule (No FFmpeg `atempo` distortion needed)**: Do NOT write numeric speeds like `"135 WPM"` in `--style` (TTS ignores numbers). Describe acoustic feel (`"Speak very slowly, softly, deliberately, long thoughtful silent pauses, never rush"`) + add `...` and paragraph breaks in text + set `pause_after_ms: 800-1200` between scenes in `voice_script.json`.
- **Long-Form TTS Guardrails (3,000+ words / 15–30 min episodes at `$0`)**:
  - **Optimal chunk size**: **150–200 words (~700–950 chars ≈ 45–55s WAV)** per scene. Never slice scripts into tiny `<80`-word fragments or pass `--cooldown 0` — tiny fragments waste RPM/RPD quota and risk hitting 429 limits.
  - **Auto-chunking `.txt` files**: Passing a long `--text-file script.txt` to `aistudio` automatically splits it into balanced ~180-word scenes (`--chunk-words 180 --chunk-chars 950`, `--no-chunk` to disable), renders with `--cooldown 4` and `--timeout 180`, caches every scene by SHA-256 for zero-loss resume, and concatenates via FFmpeg (`--loudnorm` for `-14 LUFS`).
  - **Auto-retry & Multi-Account 429 Rotation**: Both `--script` and auto-chunked `--text-file` automatically retry transient timeouts/errors (backoff) and **rotate across all registered Google accounts** on `quota`/`429`/`AUTH_REQUIRED` errors without losing cached scenes (pass `--no-rotate` to pin strictly to one account).
  - **Zero-cost safety**: Always keep `No API key selected` on `/generate-speech` (never pass `--allow-api-key` for `$0` batch runs). Avoid routing long-form batch TTS through AI Studio Build App free API keys (strict daily RPD cap); use `/generate-speech` via `ai-cli tts`.

```powershell
# List voices, styles & locales (pass --lang "English (US)" --limit 70 to fetch all 70 free AI Studio voices live)
& $AI tts voices --provider all
& $AI tts voices --provider aistudio --lang "English (US)" --limit 70

# Expressive single-line TTS via AI Studio Gemini 3.8 Flash TTS ($0)
& $AI tts "Dans un petit atelier de province... un ancien moulin..." --provider aistudio --voice Riko --style "Speak very slowly, softly, and deliberately in pure Metropolitan French. Contemplative Arte documentary narrator, long thoughtful pauses." --out .\out\intro.wav

# Long-form .txt directly -> auto-chunk (~180 words/scene) + SHA-256 resume + multi-account 429 failover + FFmpeg -14 LUFS WAV
& $AI tts --text-file .\episode_3000w.txt --voice Riko --style "Warm natural storyteller" --loudnorm --out .\ep01_audio

# Instant 0.3-1.6s verbatim draft via Gemini direct RPC
& $AI tts "Bonjour, test rapide." --provider gemini --lang fr-FR --out .\out\draft.mp3

# Synthesize existing ChatGPT reply (0 LLM turns) or raw text with ChatGPT voice
& $AI tts --provider chatgpt --voice orbit --chat-url "https://chatgpt.com/c/<uuid>" --out .\out\reply.mp3

# Batch YouTube / Documentary episode (SHA-256 cache/resume + auto retry/account rotation + timeline.json + FFmpeg -14 LUFS)
& $AI tts --script .\voice_script.json --out .\ep01_audio --loudnorm --cooldown 4 --timeout 180

# Open AI Studio window manually (e.g., to preview voices or check settings)
& $AI tts show
```

**Batch `voice_script.json` Schema** (supports single-speaker scenes AND 2-speaker `blocks` scenes in the same episode):
```json
{
  "episode_id": "ep01_moulinex",
  "provider": "aistudio",
  "default_pause_ms": 550,
  "speakers": {
    "narrator": { "voice": "Riko", "default_style": "Speak very slowly, softly, deliberately in pure Metropolitan French. Contemplative Arte documentary narrator, long thoughtful pauses" },
    "artisan":  { "voice": "Neno", "default_style": "Elderly 75yo French craftsman, gravelly warm voice, unhurried nostalgic rhythm" }
  },
  "scenes": [
    { "id": "s01_hook", "speaker": "narrator", "style": "Hushed, reflective", "pause_after_ms": 800, "text": "..." },
    { "id": "s02_dialog", "pause_after_ms": 700, "blocks": [
      { "speaker": "narrator", "style": "Gentle question", "text": "..." },
      { "speaker": "artisan",  "style": "Warm chuckle, nostalgic", "text": "<chuckle> ..." }
    ]}
  ]
}
```
Outputs: `scenes/<id>.wav`, `manifest.json` (SHA-256 cache — re-running only re-renders edited scenes!), `timeline.json` (start/end timestamps for Remotion/HyperFrames/FFmpeg), and `master_lufs14.wav` (with `--loudnorm`) or `master.wav`.

## Rules, Session Durability & Safety

1. **Image Generation Default (Fastest Model)**: Unless the user explicitly requests a higher model/effort, **always generate images with the lowest & fastest model** (`--mode image` auto-defaults to `gpt-5.6-sol` + `instant` on ChatGPT and `auto` on Gemini when `--model`/`--effort` are omitted — ~40% faster with the same underlying image engine). For ChatGPT chat/code/research, defaults remain `gpt-6.2` + `high` (max).
2. **Multiline / Vietnamese prompts**: Always use `--prompt-file <utf8.txt>` (or `--set-file` for Project Instructions) to avoid PowerShell quoting issues.
3. **Never bypass anti-bot gates**:
   - If `CAPTCHA_REQUIRED` (Gemini) or `CLOUDFLARE_REQUIRED` (ChatGPT) occurs → **STOP immediately** and ask the user to complete verification manually via `ai-cli <provider> show`.
4. **Long-lived sessions (no frequent logout)**:
   - **Recommended (1-click Chrome login)**: Run `ai-cli login gemini [account]` or `ai-cli login chatgpt [account]` (uses a throwaway Chrome profile + `accounts.google.com/robots.txt` CDP snapshot incl. LSID, closes Chrome without logout, wipes profile so the app is the sole session holder).
   - **Manual fallback**: Export from a dedicated **Incognito** window (`accounts.google.com/robots.txt` + `gemini.google.com/app` or `chatgpt.com`), close Incognito without signing out, then `ai-cli <provider> import-cookies <file>`.
   - Never print or log raw cookie values.
5. **RAM hygiene**: After finishing a batch, run `& $AI purge --http-cache --evict` or `& $AI quit` (0 MB RAM).

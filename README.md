# AI Web Shell (`ai-cli`)

Unified, zero-dependency, lazy-load Windows Portable CLI & Electron shell for **AI Studio (Playground Chat + OpenAI `/v1` API)**, **Gemini Web (Ultra/Pro)**, **ChatGPT Web (GPT-6.2 + Projects)**, and **$0 Multi-Engine TTS** — designed for AI coding agents (**Antigravity, Cline, Roo Code, OpenCode, Continue, Cursor, Aider**) with **0 ms MCP startup overhead**.

## Key Features
- **1-Click Login via Real Chrome (`ai-cli login gemini|chatgpt [account]`)**: Automates the Incognito + `accounts.google.com/robots.txt` trick — opens your installed Chrome/Edge with a throwaway profile, you sign in normally (passkey/2FA OK), all cookies incl. LSID are snapshotted via CDP, Chrome is closed without signing out and the profile is wiped, so the long-lived session lives only in the app (no Cookie-Editor export). Plus `capture start|stop` (redacted RPC + JS bundle recorder) and `selftest [--live]` (real end-to-end check per account).
- **Multi-Account (`ai-cli accounts add|list|default|remove` + `--account <name>`)**: Run N Google (Gemini + AI Studio share the same Google profile) and N ChatGPT accounts side by side, each in its own isolated cookie partition, lazy-loaded (0 MB until used). Sessions remember which account they ran on, so `check` / `pull` / `fetch` auto-route back to it.
- **AI Studio Chat without API key (`ai-cli aistudio run --model helium|neon|carbon --effort low|medium|high [-f file] [--system] [-c]`)**: Playground chat on your signed-in Google account — Google AI Pro/Ultra accounts are billed to the subscription tier (`subscription_tier: TIER2`). Supports file attachments (uploaded to Google Drive), live `aistudio models`, async `submit` / `collect` / `read` / `fetch`, auto-retry + `--fallback aistudio,gemini,chatgpt`, and `aistudio doctor` + `selectors.override.json` for zero-rebuild UI fixes. Answer read straight from the `GenerateContent` RPC response (exact text + token usage).
- **OpenAI-Compatible API (`http://127.0.0.1:19450/v1`, `ai-cli openai start|stop|status|key|autostart|fallback`)**: Drop-in `/v1/models` + `/v1/chat/completions` inside the System Tray shell with a persistent API key (`openai.key`), Tray toggle & Windows autostart. Built for Coding Agents (Cline, Roo Code, OpenCode, Continue, Cursor, Aider): SSE streaming + 10s keep-alive + `include_usage`, Prompt-based Tool-Call Shim (`tools` → `tool_calls`), `response_format` JSON mode, `reasoning_effort`, base64 `image_url`, Hybrid Smart Prefix Reuse (~2s multi-turn), and automatic multi-account Google 429 cooldown rotation.
- **1 Binary, 3 Providers, N Accounts**: Lazy-load architecture (0 MB RAM for unused provider/account), 3-tier RAM hygiene, crash watchdogs, 2-hour keep-warm (`ai-cli warm all`).
- **Auto Flagship Model + Max Thinking Effort**:
  - **AI Studio**: **`helium`** (fast) · **`neon`** (coding) · **`carbon`** (flagship), with Thinking Levels (`low` / `medium` / `high`; `minimal` on Helium).
  - **ChatGPT**: Defaults to **`GPT-6.2` + `High`** (`gpt-6.2` / `gpt-6` / `gpt-5.6-sol`, `instant` / `medium` / `high`/`max`), Model-first then Effort-slider selection with post-close verification.
  - **Gemini Web**: Defaults to **`4 Carbon` + `Cao`** (`carbon` / `neon` / `helium` / `auto`, `low` / `medium` / `high`/`max`).
  - **Fast Image Default**: `--mode image` auto-switches to lowest/fastest (`gpt-5.6-sol + instant` on ChatGPT, `auto` on Gemini).
- **Hybrid In-Browser Read API (ChatGPT)**: `<500 ms` `projects`, `project-chats`, `project-instructions`, `chats`, and Pure-Markdown `read` (auto-merges multi-chunk GPT-6.2 replies).
- **Zero-Dependency Code Packer (`--pack` / `pack`)**: Repomix-style single-file `.md`/`.xml` bundler with `.gitignore`, `--compress`, `--outline`, and automatic secret redaction.
- **Async Session Store (`sessions` & `fetch` & `--out-md`)**: Every `submit`/`run` persists `{ job_id, chat_url, conversation_id, status }` to `%APPDATA%\ai-web-shell\sessions.json` and returns structured `timed_out: true` JSON with `chat_url` instead of losing long jobs.
- **Full Media & Research**: Multi-ref images (up to 10 files on Gemini), Veo video + `.mp4+.jpg` motion transfer, Lyria music, Gemini & ChatGPT Deep Research (including nested `skybridge` iframe extraction).
- **Gemini Async Task / Computer Chat (`--mode task` / `check` / `pull` / `read` / `--tag`)**:
  - Fire-and-forget async workflow for Gemini's **`Nhiệm vụ` / `Máy tính`** cloud agent threads: submit with `--mode task --tag ep07`, check status non-blockingly anytime with `ai-cli gemini check ep07` (detects `running` / `waiting_approval` / `completed`; auto-approves Skill/Tool permission prompts by default, pass `--no-auto-approve` to require manual `ai-cli gemini approve ep07`), and pull Markdown + generated `.mp4` videos, images & `.zip`/file attachments in one command via `ai-cli gemini pull ep07 --out .\ep07`.
- **Unified $0 Multi-Engine TTS (`ai-cli tts`)**:
  - **`aistudio`** (*default*, Google AI Studio **`Gemini 3.8 Flash TTS`**): **70 free multilingual voices** (`Arlo..Zuri` + `Achernar..Zubenelgenubi` — French, Japanese, Vietnamese, English, etc.), per-line Style/Emotion prompts, `<sigh>`/`<chuckle>`/`<gasp>`/`<laugh>`, 2-speaker dialog, lossless `.wav`, strict `No API key selected` (`$0`) billing guard *(extended 2,000+ language-filtered voices & Voice Design supported when Paid API Key is opted in via `--allow-api-key`)*.
  - **`chatgpt`**: **9 Neural voices** (`maple`, `glimmer`/Sol, `juniper`, `cove`, `ember`, `orbit`/Spruce, `breeze`, `fathom`/Arbor, `vale`) via `/backend-api/synthesize` (0 LLM turns on existing `--chat-url` or raw `--text`).
  - **`gemini`**: **0.2–0.4s** direct `XqA3Ic` RPC (`0` LLM turns, 100% verbatim `.mp3`/`.ogg`, any locale `vi-VN`, `fr-FR`, `fr-CA`, `ja-JP`, etc.).
  - **Batch Production (`--script voice_script.json`)**: SHA-256 scene caching + resume (`manifest.json`), Remotion/FFmpeg `timeline.json`, and automatic FFmpeg concat with `pause_after_ms` silence + `--loudnorm` (`-14 LUFS` YouTube standard).

---

## Install on Windows (App + CLI + Skill)

### Option 1: 1-Line PowerShell Install (Recommended — installs Binary + PATH + Skill)
```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```
Automatically downloads the latest `AIWebShell-Portable-*-win-x64.zip` from GitHub Releases into `%LOCALAPPDATA%\AIWebShell`, sets `AI_CLI` & `PATH`, and installs/links the **`ai-web-shell`** skill to **Antigravity (`.gemini`), Claude Code (`.claude`), Codex (`.codex`), Cursor (`.cursor`), and `.agents`**.

For an upgrade, run `ai-cli quit` and back up any files you need from the install folder, including `outputs\`. The online installer replaces the install folder. The shared login profiles in `%APPDATA%\ai-web-shell` are kept.

### Option 2: Manual Portable ZIP Download
1. Download `AIWebShell-Portable-v1.2.3-win-x64.zip` from [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases).
2. Extract anywhere (e.g. `C:\Tools\AIWebShell`).
3. Double-click **`INSTALL.cmd`** (or run `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`).
4. Launch **`START_AI_SHELL.cmd`** once to sign in or import cookies for Gemini and/or ChatGPT.

### Option 3: Install Only the Agent Skill (`skills/ai-web-shell`)
If you already installed the portable binary (or want to update the skill independently):
```powershell
# Universal Agent Skills CLI (Antigravity, Claude Code, Codex, Cursor, etc.)
npx skills add truongqv12/ai-web-shell
```
Or from inside the extracted folder / cloned repo:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## Connect a Coding Agent

- [Configure Pi on Windows](docs/pi.md) for AI Studio Neon, Helium and Carbon.
- For other OpenAI-compatible clients, use `http://127.0.0.1:19450/v1` and the local key from `ai-cli openai key`. Discover model IDs through `/v1/models`.

## Build From Source (Windows)
```powershell
git clone https://github.com/truongqv12/ai-web-shell.git
cd ai-web-shell
npm install
npx --no install-electron
npm run build:release
```
Outputs:
- `dist\AIWebShell-Portable\`
- `dist\AIWebShell-Portable-v1.2.3-win-x64.zip`

## Security & Session Privacy
- Cookies, Chromium profiles, `loopback.token`, `openai.key`, `openai.json`, `accounts.json`, `sessions.json`, and optional `selectors.override.json` are stored exclusively in `%APPDATA%\ai-web-shell\` (cookies encrypted by Windows DPAPI per user/machine) and are never included in Git or release archives.
- When moving to a new PC, sign in or import cookies fresh on the target PC.

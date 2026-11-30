# AI Web Shell (`ai-cli`)

Unified, zero-dependency, lazy-load Windows Portable CLI & Electron shell for **Gemini Web (Ultra/Pro)** and **ChatGPT Web (GPT-6.2 + Projects)** — designed for AI coding agents (Antigravity, Claude Code, Codex) with **0 ms MCP startup overhead**.

## Key Features
- **1 Binary, 2 Providers (`persist:gemini` + `persist:chatgpt`)**: Lazy-load architecture (0 MB RAM for unused provider), 3-tier RAM hygiene, crash watchdogs, 2-hour keep-warm (`ai-cli warm all`).
- **Auto Flagship Model + Max Thinking Effort**:
  - **ChatGPT**: Defaults to **`GPT-6.2` + `High`** (`gpt-6.2` / `gpt-6` / `gpt-5.6-sol`, `instant` / `medium` / `high`/`max`), Model-first then Effort-slider selection with post-close verification.
  - **Gemini**: Defaults to **`4 Carbon` + `Cao`** (`carbon` / `neon` / `hydrogen` / `auto`, `low` / `medium` / `high`/`max`).
  - **Fast Image Default**: `--mode image` auto-switches to lowest/fastest (`gpt-5.6-sol + instant` on ChatGPT, `auto` on Gemini).
- **Hybrid In-Browser Read API (ChatGPT)**: `<500 ms` `projects`, `project-chats`, `project-instructions`, `chats`, and Pure-Markdown `read` (auto-merges multi-chunk GPT-6.2 replies).
- **Zero-Dependency Code Packer (`--pack` / `pack`)**: Repomix-style single-file `.md`/`.xml` bundler with `.gitignore`, `--compress`, `--outline`, and automatic secret redaction.
- **Async Session Store (`sessions` & `fetch` & `--out-md`)**: Every `submit`/`run` persists `{ job_id, chat_url, conversation_id, status }` to `%APPDATA%\ai-web-shell\sessions.json` and returns structured `timed_out: true` JSON with `chat_url` instead of losing long jobs.
- **Full Media & Research**: Multi-ref images (up to 10 files on Gemini), Veo video + `.mp4+.jpg` motion transfer, Lyria music, Gemini & ChatGPT Deep Research (including nested `skybridge` iframe extraction).

## Quick Install (Prebuilt Portable Release)
1. Download & extract `AIWebShell-Portable-v1.0.0-win-x64.zip` anywhere on Windows.
2. Run once:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
   ```
   This sets `AI_CLI`, adds the folder to User `PATH`, and installs/links `skill/ai-web-shell/SKILL.md` to `.gemini`, `.claude`, `.codex`, and `.agents`.
3. Launch `START_AI_SHELL.cmd` once to sign in or import cookies for Gemini and/or ChatGPT.

## Build From Source (Windows)
```powershell
git clone <your-repo-url>
cd ai_web_shell
npm install
npm run build:release
```
Outputs:
- `dist\AIWebShell-Portable\`
- `dist\AIWebShell-Portable-v1.0.0-win-x64.zip`

## Security & Session Privacy
- Cookies, Chromium profiles, `loopback.token`, and `sessions.json` are stored exclusively in `%APPDATA%\ai-web-shell\` (encrypted by Windows DPAPI per user/machine) and are never included in Git or release archives.
- When moving to a new PC, sign in or import cookies fresh on the target PC.

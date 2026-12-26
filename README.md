<p align="center">
  <strong>English</strong> ·
  <a href="README.vi.md">Tiếng Việt</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — Unified Portable CLI, OpenAI /v1 Gateway, Colab GPU & $0 TTS" width="900">
</p>

<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>One portable Windows shell for Google AI Studio, Gemini Web, ChatGPT Web, Google Colab GPU, and $0 Multi-Engine TTS — with a local OpenAI <code>/v1</code> gateway and separated Agent Skills.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20Portable-0f172a?style=flat-square&logo=windows" alt="Windows x64 Portable">
  <img src="https://img.shields.io/badge/Dependencies-Zero%20Node%20%2F%20Python-15803d?style=flat-square" alt="Zero Dependencies">
  <img src="https://img.shields.io/badge/Gateway-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 Gateway">
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU">
  <img src="https://img.shields.io/badge/TTS-%240%2070%2B%20Voices-7c3aed?style=flat-square" alt="$0 TTS">
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>Download Windows ZIP</strong></a> ·
  <a href="#what-you-can-do">What You Can Do</a> ·
  <a href="#live-demos--screenshots">Live Demos</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#connect-a-coding-client">OpenAI /v1 Clients</a> ·
  <a href="#google-colab-gpu-workflow">Colab GPU</a>
</p>

---

**AI Web Shell** turns your existing Google and ChatGPT web logins into a fast, local-only Windows CLI (`ai-cli`) and OpenAI-compatible gateway (`http://127.0.0.1:19450/v1`) backed by a single lazy-load `AIWebShell.exe` daemon (**0 MB idle RAM**, **no external Node.js or Python**, **no API billing required**).

Sign in once with genuine un-automated Chrome (never blocked by Google's *"browser may not be secure"* check), add multiple accounts for automatic `429`/quota rotation, and drive everything from coding agents (**OpenCode, Hermes, Pi, Cline, Roo Code, Continue, Cursor**) or shell scripts.

## What You Can Do

| Pillar | What It Does | Highlights |
| --- | --- | --- |
| **Google AI Studio Chat** | Direct CLI chat, coding, translation, architecture & UI/UX review using Google AI Pro/Ultra quota | `helium` (fast), `neon` (coding), `carbon` (flagship); `--system-file`; Google Drive media attach; live `models` & `doctor` |
| **OpenAI `/v1` Gateway** | Drop-in `http://127.0.0.1:19450/v1` endpoint for coding agents & SDKs | Real-time JSPB SSE streaming, **4 parallel slots/account**, bounded LRU chat reuse, hardened Tool-Call Shim, multi-account 429 failover |
| **Google Colab GPU / TPU** | Headless Python, ML training, 3D (`.glb`), Blender Cycles, VFX & Whisper on Colab VMs using your saved Google logins | **0 extra logins**, **0 MB renderer RAM**, T4/L4/A100/H100/v5e1, **>4 MiB chunked upload**, recursive download, **auto-delete VM** (`finally`) |
| **Gemini Web Ultra / Pro** | Multimodal generation, Deep Research & async Computer/VM tasks | Up to 10 reference images, **Veo** video + motion transfer, **Lyria** music, async `submit`/`check`/`pull` with auto-approve |
| **ChatGPT Web + Projects** | Fast Hybrid API access to ChatGPT models and persistent Projects | `gpt-6.2`, `gpt-6`, create Projects, manage instructions & source files, web search, image generation, Deep Research |
| **$0 Multi-Engine TTS** | Long-form YouTube / documentary narration & instant voice drafts at `$0` | AI Studio **70 multilingual voices** (auto-chunking + SHA-256 resume + 429 rotation + `-14 LUFS`), ChatGPT 9 neural voices, Gemini `0.3s` direct |

---

## Live Demos & Screenshots

### 1. Quick Start, AI Studio CLI & OpenAI `/v1` Gateway
<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="AI Web Shell Quick Start and OpenAI /v1 Gateway Demo" width="860">
</p>

### 2. Headless Google Colab GPU (Author → Upload → Run → Download → Auto-Stop)
Run GPU jobs directly from PowerShell or an AI agent with **zero re-login** and **automatic VM teardown** so Compute Units are never leaked:

<p align="center">
  <img src="assets/media/demo-colab-gpu.gif" alt="Headless Google Colab GPU Demo" width="860">
</p>

<details>
<summary><strong>View Real Verified Tesla T4 Output (9.5s end-to-end, 0 CU leak)</strong></summary>
<br>
<p align="center">
  <img src="assets/media/colab-t4-proof.png" alt="Live Verified Colab Tesla T4 Artifact Output" width="860">
</p>
</details>

### 3. $0 Multi-Engine TTS (Auto-Chunking + 429 Failover) & Multimodal Media
<p align="center">
  <img src="assets/media/demo-tts-media.gif" alt="$0 Multi-Engine TTS and Media Demo" width="860">
</p>

### 4. Multi-Account Manager UI & Unified Architecture
One Google login is shared automatically across **Gemini Web**, **Google AI Studio**, and **Google Colab**. Add backup profiles in 1 click for automatic quota rotation:

<p align="center">
  <img src="assets/media/ui-accounts.png" alt="AI Web Shell Account Manager UI" width="820">
</p>

<details>
<summary><strong>System Architecture Diagram (Shared Core · Separated Agent Skills)</strong></summary>
<br>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="AI Web Shell Unified Core Architecture" width="880">
</p>
</details>

---

## Quick Start

### Option A — 1-Line PowerShell Installer (Recommended)
Downloads the latest portable release into `%LOCALAPPDATA%\AIWebShell`, adds `ai-cli` to your User `PATH`, and installs both agent skills (`ai-web-shell` and `colab-gpu`):

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

### Option B — Portable Windows ZIP
1. Download `AIWebShell-Portable-*-win-x64.zip` from [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest).
2. Extract to any folder you want to keep and double-click **`INSTALL.cmd`**.

### Sign In Once (1-Click Genuine Chrome Login)
Open a new PowerShell terminal and sign in. A single Google account powers **AI Studio**, **Gemini Web**, **Colab GPU**, and **$0 AI Studio TTS**:

```powershell
ai-cli login gemini                     # Default Google account (main)
ai-cli login gemini work --create       # Optional 2nd Google account for 429 / GPU rotation
ai-cli login chatgpt                    # Optional ChatGPT account
```

### Run Your First Commands
```powershell
# 1. Fast AI Studio coding/review call -> saves clean UTF-8 Markdown
ai-cli aistudio run --model neon --effort medium --out-md review.md "Audit auth flow."

# 2. Check Google Colab GPU quota across all saved Google accounts (0 MB renderer RAM)
ai-cli colab usage --all

# 3. Synthesize $0 speech from a text file (auto-chunked + -14 LUFS)
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> **Upgrade note:** Before running the online installer over an existing install, run `ai-cli quit` and back up anything inside `outputs\`. Login sessions and your local API key live safely in `%APPDATA%\ai-web-shell` and survive upgrades.

---

## Connect a Coding Client

Start the local OpenAI-compatible gateway:

```powershell
ai-cli openai start
# Optional: start hidden in Windows tray on sign-in
ai-cli openai autostart on
```

| Setting | Value |
| --- | --- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | Output of `ai-cli openai key` (stored in `%APPDATA%\ai-web-shell\openai.key`) |
| **Model Routing Syntax** | `[account@]provider/model[:effort]` — e.g. `aistudio/neon:medium`, `aistudio/carbon:high`, `work@aistudio/helium:low`, `gemini/carbon`, `chatgpt/gpt-6.2` |

### Supported Clients

| Client | Guide |
| --- | --- |
| **OpenCode** | [Custom Chat Completions setup](docs/clients.md#opencode) |
| **Hermes Agent** | [Named custom endpoint config](docs/clients.md#hermes-agent) |
| **Pi** | [Model registry & local key lookup](docs/pi.md) |
| **Cline, Roo Code, Continue, Cursor, Aider & OpenAI SDKs** | Point any OpenAI Chat Completions provider to `http://127.0.0.1:19450/v1` |

**Built-in Gateway Engineering:**
- **Real-time SSE streaming** directly from AI Studio's progressive JSPB RPC (`reasoning_content` + `content` deltas, `include_usage`, instant cancel propagation).
- **Parallel Multi-Slot Pool**: up to **4 concurrent conversations per Google account** (`ai-cli openai concurrency <1..8>`), ideal for parallel agent runs or batch SRT translation.
- **Bounded Chat Rotation**: reuses warm chat tabs up to 8 turns (`ai-cli openai reuse <on|off|2..40>`) then rotates cleanly to prevent overloaded context.
- **Resilient Tool-Call Shim & Auto-Failover**: repairs multiline JSON tool calls, early-aborts hallucinated `<tool_result>` loops, rotates sibling models (`gemini-3.1-pro-preview` → `carbon` → `helium` → `gemini-3.8-flash`) on daily model caps, and rotates saved Google accounts on `429`.

---

## Google Colab GPU Workflow

Author scripts cleanly in your local IDE, push inputs, run on Colab GPU/TPU, pull artifacts, and **automatically destroy the VM** in one command:

```powershell
# One-shot ephemeral job (allocates T4 -> uploads -> runs -> downloads -> deletes VM automatically)
ai-cli colab run `
  --gpu t4 `
  --upload .\assets\hero.png:/content/hero.png `
  --install "torch,trimesh" `
  --script .\scripts\img_to_3d.py `
  --download /content/out `
  --out .\results\ep01 `
  --timeout 600
```

Need iterative research where models stay loaded in VRAM across multiple runs? Use an interactive session and stop it when finished:

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset          # Recursive & >4 MiB chunked binary upload
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main                        # Immediately deletes VM (0 CU burn)
```

- **Supported Hardware:** `--gpu cpu|t4|l4|a100|h100|g4`, `--tpu v5e1|v6e1`, `--high-mem` (honored on `cpu`, `t4`, `a100`).
- **Artifacts & Logs:** Recursive folder downloads, automatic saving of inline `matplotlib`/`PIL` figures, full raw output saved to `colab_exec.log` with an 8 KB tail cap in JSON so AI agent context never overflows.

---

## $0 Multi-Engine TTS & Multimodal Workflows

| Task | Example Command |
| --- | --- |
| **Long-form $0 voiceover (3,000+ words)** | `ai-cli tts --text-file episode.txt --voice Riko --style "Warm documentary narrator" --loudnorm --out .\audio` |
| **Multi-speaker JSON script + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **Instant 0.3s verbatim draft** | `ai-cli tts "Quick timing check." --provider gemini --lang en-US --out draft.mp3` |
| **Codebase pack + UI review** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **Glossary-locked SRT translation** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini Veo video / Imagen / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## Separated Agent Skills

The installer automatically installs and links **two focused skills** across **Antigravity** (`.gemini`), **Claude Code** (`.claude`), **Codex** (`.codex`), **Cursor** (`.cursor`), and `.agents`:

1. **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — Chat, coding, OpenAI `/v1`, translation, research, media generation, ChatGPT Projects, and `$0` TTS.
2. **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — Dedicated Google Colab GPU/TPU operator (isolated so general chat/coding agents stay lightweight and only load GPU rules when needed).

Skill-only install or refresh:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## Diagnostics, Privacy & Build from Source

```powershell
ai-cli status --start               # Unified status across providers & RAM
ai-cli selftest                     # Verify all saved accounts without spending prompts
ai-cli selftest --live              # Live PONG + TTS latency probe
ai-cli aistudio doctor              # Verify AI Studio DOM/RPC selectors
ai-cli sessions                     # Inspect async jobs & resume timed-out tasks via `ai-cli fetch <id>`
ai-cli purge --http-cache --evict   # Free renderer RAM while keeping all logins
ai-cli quit                         # Flush cookies to disk and exit (0 MB RAM)
```

- **Privacy & Security:** The HTTP server binds strictly to `127.0.0.1:19450`. Cookies, sessions, and `openai.key` stay locally inside `%APPDATA%\ai-web-shell` and are never written inside project folders.
- **Build from Source** (Windows x64, Node.js 22.12+):
  ```powershell
  npm install
  npx --no install-electron
  npm run build:release
  ```
  Produces `dist\AIWebShell-Portable\` and a versioned ZIP archive via [build_portable.ps1](build_portable.ps1).

<h1 align="center">AI Web Shell</h1>

<p align="center">
  <strong>Portable Windows CLI, Local OpenAI <code>/v1</code> Gateway, Headless Google Colab GPU Runner &amp; $0 Multi-Engine TTS</strong>
</p>

<p align="center">
  <strong>🇬🇧 English</strong> ·
  <a href="README.vi.md">🇻🇳 Tiếng Việt</a> ·
  <a href="README.zh-CN.md">🇨🇳 简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64%20Portable-0f172a?style=flat-square&logo=windows&logoColor=white" alt="Windows x64 Portable" />
  <img src="https://img.shields.io/badge/Runtime-Zero%20Node%20%2F%20Python-15803d?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Idle%20RAM-0%20MB%20Lazy--Load-0d9488?style=flat-square" alt="0 MB Idle RAM" />
  <img src="https://img.shields.io/badge/Gateway-OpenAI%20%2Fv1%20SSE-2563eb?style=flat-square" alt="OpenAI /v1 Gateway" />
  <img src="https://img.shields.io/badge/GPU-Colab%20T4%20%7C%20L4%20%7C%20A100-d97706?style=flat-square" alt="Google Colab GPU" />
  <img src="https://img.shields.io/badge/TTS-%240%2070%2B%20Voices-7c3aed?style=flat-square" alt="$0 TTS" />
</p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest"><strong>Download Latest (v1.3.0)</strong></a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#live-demos--screenshots">Live Demos</a> ·
  <a href="#connect-coding-clients-openai-v1">OpenAI /v1</a> ·
  <a href="#google-colab-gpu-workflow">Colab GPU</a> ·
  <a href="#separated-agent-skills">Agent Skills</a>
</p>

<p align="center">
  <img src="assets/readme-cover.png" alt="AI Web Shell — Unified Portable CLI, OpenAI /v1 Gateway, Colab GPU & $0 TTS" width="900" />
</p>

> [!TIP]
> **One sign-in, six engines, zero API billing.** A single `AIWebShell.exe` daemon turns your existing Google and ChatGPT web accounts into a fast CLI (`ai-cli`), a local OpenAI `/v1` server (`http://127.0.0.1:19450/v1`), a headless Google Colab GPU runner, and a `$0` multi-engine TTS studio — with **0 MB renderer RAM when idle** and **automatic multi-account 429 rotation**.

---

## Capabilities at a Glance

| Module | What You Can Do | Key Strengths |
| :--- | :--- | :--- |
| **Google AI Studio** | CLI chat, coding, translation, architecture & UI/UX review on Google AI Pro/Ultra quota | `helium` (fast), `neon` (coding), `carbon` (flagship) · `--system-file` · Drive media attach · `models` & `doctor` |
| **OpenAI `/v1` Gateway** | Drop-in local server (`127.0.0.1:19450/v1`) for OpenCode, Hermes, Pi, Cline, Roo, Cursor & SDKs | Real-time JSPB SSE streaming · **4 parallel slots/account** · bounded chat reuse · hardened Tool-Call Shim |
| **Google Colab GPU** | Headless Python, ML training, 3D (`.glb`), Blender Cycles, VFX & Whisper via saved Google logins | **0 extra logins** · **0 MB renderer RAM** · T4/L4/A100/H100/v5e1 · `>4 MiB` chunked upload · **auto-delete VM** |
| **Gemini Web Ultra** | Multimodal generation, Deep Research & async Computer/VM tasks | Up to 10 ref images · **Veo** video + motion transfer · **Lyria** music · async `submit`/`check`/`pull` (auto-approve) |
| **ChatGPT + Projects** | Fast Hybrid API access to ChatGPT models and persistent Projects | `gpt-6.2`, `gpt-6` · create Projects · manage instructions & sources · web search · image gen · Deep Research |
| **$0 Multi-Engine TTS** | Long-form YouTube / documentary narration & instant voice drafts at `$0` | AI Studio **70 multilingual voices** (auto-chunk + SHA-256 resume + 429 failover + `-14 LUFS`) · ChatGPT 9 voices · Gemini `0.3s` |

---

## Live Demos & Screenshots

<p align="center">
  <img src="assets/media/demo-quickstart.gif" alt="AI Web Shell Quick Start & OpenAI /v1 Gateway" width="880" />
</p>

| Headless Google Colab GPU (`colab-gpu` skill) | Verified Live Tesla T4 Output (`9.5s` end-to-end) |
| :---: | :---: |
| <img src="assets/media/demo-colab-gpu.gif" alt="Headless Colab GPU Demo" width="440" /> | <img src="assets/media/colab-t4-proof.png" alt="Verified Tesla T4 Output Proof" width="440" /> |
| **$0 Multi-Engine TTS & Multimodal Media** | **Multi-Account Manager UI (1-Click Chrome Login)** |
| <img src="assets/media/demo-tts-media.gif" alt="$0 TTS and Media Demo" width="440" /> | <img src="assets/media/ui-accounts.png" alt="Account Manager UI" width="440" /> |

---

## Architecture

```mermaid
flowchart LR
    subgraph Clients["Local Clients & Agents"]
        C1["Coding Agents<br/>OpenCode · Hermes · Pi · Cline · Cursor"]
        C2["Portable CLI<br/>ai-cli.cmd (JSON / --out-md / --pack)"]
        C3["Separated Agent Skills<br/>ai-web-shell & colab-gpu"]
    end

    subgraph Core["AIWebShell.exe · 127.0.0.1:19450 · 0 MB Idle RAM"]
        G["OpenAI /v1 SSE Gateway<br/>4 Slots/Acct · Bounded Reuse · Tool Shim"]
        A["Multi-Account Registry<br/>1-Click Chrome Login · Auto 429 Failover"]
        F["Headless Session Fetch<br/>Colab Tunnel + Jupyter WS · 0 Renderer"]
    end

    subgraph Engines["Upstream Engines (Shared Sessions)"]
        E1["Google AI Studio<br/>Helium · Neon · Carbon · 70 TTS Voices"]
        E2["Google Colab GPU / TPU<br/>T4 · L4 · A100 · H100 · v5e1"]
        E3["Gemini Web Ultra<br/>Imagen · Veo · Lyria · VM Tasks"]
        E4["ChatGPT Web<br/>GPT-6.2 · Projects · Search"]
    end

    C1 --> G
    C2 --> A
    C3 --> C2
    G --> A
    A --> E1 & E3 & E4
    A --> F --> E2
```

<details>
<summary>View High-Resolution Architecture Diagram (PNG)</summary>
<p align="center">
  <img src="assets/media/architecture-overview.png" alt="AI Web Shell Unified Core Architecture" width="880" />
</p>
</details>

---

## Quick Start

### 1. Install (Windows x64 — No Node.js or Python Required)

**One-line PowerShell installer** (installs into `%LOCALAPPDATA%\AIWebShell`, adds `ai-cli` to `PATH`, and links both `ai-web-shell` & `colab-gpu` skills):

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

Or download `AIWebShell-Portable-*-win-x64.zip` from [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest), extract it, and double-click **`INSTALL.cmd`**.

### 2. Sign In Once (1-Click Genuine Chrome Login)

One Google login is shared across **AI Studio**, **Gemini Web**, **Colab GPU**, and **$0 AI Studio TTS**:

```powershell
ai-cli login gemini                     # Default Google account (main)
ai-cli login gemini work --create       # Optional 2nd Google account for 429 / GPU rotation
ai-cli login chatgpt                    # Optional ChatGPT account
```

### 3. Run Your First Commands

```powershell
# Coding / architecture review -> clean UTF-8 Markdown
ai-cli aistudio run --model neon --effort medium --out-md review.md "Audit auth flow."

# Check Colab Compute Units & active VMs across all saved Google accounts
ai-cli colab usage --all

# Synthesize $0 long-form speech (auto-chunked + -14 LUFS)
ai-cli tts --text-file script.txt --voice Sulafat --loudnorm --out .\audio
```

> [!NOTE]
> Before upgrading in place, run `ai-cli quit` and back up anything in `outputs\`. Saved cookies, sessions, and `openai.key` live in `%APPDATA%\ai-web-shell` and survive upgrades.

---

## Connect Coding Clients (OpenAI `/v1`)

```powershell
ai-cli openai start
ai-cli openai autostart on   # Optional: start hidden in system tray with Windows
```

| Setting | Value |
| :--- | :--- |
| **Base URL** | `http://127.0.0.1:19450/v1` |
| **API Key** | Output of `ai-cli openai key` (`%APPDATA%\ai-web-shell\openai.key`) |
| **Model Syntax** | `[account@]provider/model[:effort]` — e.g. `aistudio/neon:medium`, `work@aistudio/carbon:high`, `gemini/carbon`, `chatgpt/gpt-6.2` |

| Client | Configuration Guide |
| :--- | :--- |
| **OpenCode** | [Custom Chat Completions provider](docs/clients.md#opencode) |
| **Hermes Agent** | [Named custom endpoint](docs/clients.md#hermes-agent) |
| **Pi** | [Model registry & local key lookup](docs/pi.md) |
| **Cline, Roo Code, Continue, Cursor, Aider & SDKs** | Point any OpenAI-compatible client to `http://127.0.0.1:19450/v1` |

- **Real-time SSE streaming** from AI Studio's JSPB RPC (`reasoning_content` + `content` deltas, `include_usage`, instant cancel).
- **4 parallel slots/account** (`ai-cli openai concurrency <1..8>`) + **bounded 8-turn chat rotation** (`ai-cli openai reuse <on|off|2..40>`).
- **Resilient Tool-Call Shim & Auto-Failover**: auto-repairs multiline JSON tool calls, aborts hallucinated `<tool_result>` loops, fails over across sibling models on daily RPD caps, and rotates saved Google accounts on `429`.

---

## Google Colab GPU Workflow

Author Python locally in your IDE, upload inputs (`>4 MiB` auto-chunked), execute over Jupyter WebSocket, pull outputs recursively, and **destroy the VM automatically in `finally`**:

```powershell
# Ephemeral one-shot run (zero Compute Unit leak)
ai-cli colab run `
  --gpu t4 `
  --upload .\assets\hero.png:/content/hero.png `
  --install "torch,trimesh" `
  --script .\scripts\img_to_3d.py `
  --download /content/out `
  --out .\results\ep01 `
  --timeout 600
```

<details>
<summary><strong>Interactive stateful GPU session (keep model in VRAM across steps)</strong></summary>

```powershell
ai-cli colab new --gpu t4 --account main
ai-cli colab upload .\dataset /content/dataset
ai-cli colab exec --script .\train_step1.py --out .\run1
ai-cli colab exec --script .\eval_step2.py  --out .\run1
ai-cli colab download /content/checkpoints .\checkpoints
ai-cli colab stop --account main    # Immediately deletes VM (0 CU burn)
```

Supported hardware: `--gpu cpu|t4|l4|a100|h100|g4`, `--tpu v5e1|v6e1`, `--high-mem` (`cpu`, `t4`, `a100`). Inline `matplotlib`/`PIL` figures auto-save into `--out`; raw logs write to `colab_exec.log` with an 8 KB JSON tail cap.

</details>

---

## $0 Multi-Engine TTS & Multimodal Recipes

| Use Case | Command |
| :--- | :--- |
| **Long-form $0 narration (3,000+ words)** | `ai-cli tts --text-file episode.txt --voice Riko --loudnorm --out .\audio` |
| **Multi-speaker JSON script + `timeline.json`** | `ai-cli tts --script voice_script.json --loudnorm --cooldown 4 --out .\ep01` |
| **Instant `0.3s` verbatim draft** | `ai-cli tts "Quick timing check." --provider gemini --lang en-US --out draft.mp3` |
| **Packed codebase + UI screenshot review** | `ai-cli aistudio run --model carbon --effort high --pack .\src --compress -f ui.png --prompt-file brief.txt --out-md review.md` |
| **Glossary-locked SRT translation** | `ai-cli aistudio run --model helium --effort minimal --no-grounding --system-file glossary.md --prompt-file batch.txt --out-md out.srt` |
| **Gemini Imagen / Veo / Deep Research** | `ai-cli gemini run --mode image -f ref.png "Studio shot" --out .\img`<br>`ai-cli gemini submit --mode deep_research --prompt-file topic.txt` |
| **ChatGPT Projects** | `ai-cli chatgpt project-create "Spec Hub"`<br>`ai-cli chatgpt project-add-files --project "Spec Hub" --pack .\src --compress` |

---

## Separated Agent Skills

The installer automatically installs and junction-links **two focused skills** to **Antigravity** (`.gemini`), **Claude Code** (`.claude`), **Codex** (`.codex`), **Cursor** (`.cursor`), and `.agents`:

- **[`skills/ai-web-shell/SKILL.md`](skills/ai-web-shell/SKILL.md)** — Chat, coding, OpenAI `/v1`, translation, research, media generation, ChatGPT Projects, and `$0` TTS.
- **[`skills/colab-gpu/SKILL.md`](skills/colab-gpu/SKILL.md)** — Dedicated Colab GPU/TPU operator (isolated so general coding agents stay lightweight).

```powershell
# Skill-only install or refresh
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -SkillOnly
```

---

## Diagnostics, Security & Build from Source

> [!IMPORTANT]
> The HTTP gateway binds strictly to `127.0.0.1:19450`. Do **not** expose it to the public internet. All cookies, session files, and `openai.key` stay locally under `%APPDATA%\ai-web-shell`.

<details>
<summary><strong>Diagnostics commands & Build from source</strong></summary>

```powershell
ai-cli status --start               # Unified provider status & process RAM
ai-cli selftest [--live]            # Verify logins (add --live for PONG + TTS probe)
ai-cli aistudio doctor              # Check AI Studio DOM/RPC selectors
ai-cli sessions                     # List async jobs & recover timeouts with `ai-cli fetch <id>`
ai-cli purge --http-cache --evict   # Free idle renderer RAM while keeping logins
ai-cli quit                         # Flush cookies to disk & exit (0 MB RAM)
```

Build from source on Windows x64 (Node.js 22.12+):

```powershell
npm install
npx --no install-electron
npm run build:release
```

Creates `dist\AIWebShell-Portable\` and a clean release ZIP via [build_portable.ps1](build_portable.ps1).

</details>

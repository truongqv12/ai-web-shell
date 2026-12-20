<p align="center">
  <img src="assets/icon.png" alt="" width="72" height="72">
</p>

<h1 align="center">AI Web Shell</h1>

<p align="center"><strong>A portable Windows CLI and local AI gateway for AI Studio, Gemini Web, and ChatGPT Web.</strong></p>

<p align="center">
  <a href="https://github.com/truongqv12/ai-web-shell/releases/latest">Download for Windows</a> ·
  <a href="#choose-a-provider-and-model">Choose a model</a> ·
  <a href="#connect-a-coding-client">Connect a client</a> ·
  <a href="docs/pi.md">Pi setup</a>
</p>

AI Web Shell gives AI coding clients and PowerShell scripts a common entry point to the web AI accounts you already use. Run a task directly with `ai-cli`, or connect an OpenAI-compatible client to the local gateway and select the provider, model, thinking level, and account per request. The portable release runs from the Windows system tray and needs no separate Node.js or Python installation.

## Quick start

1. Download the Windows x64 ZIP from [GitHub Releases](https://github.com/truongqv12/ai-web-shell/releases/latest), extract it into a folder you want to keep, and run `INSTALL.cmd`.
2. Open a new PowerShell window. Sign in to the provider you want to use. Gemini Web and AI Studio share the same Google account profile.

   ```powershell
   ai-cli login gemini
   # For ChatGPT Web, use: ai-cli login chatgpt
   ```

3. Run a short prompt and save the result to Markdown.

   ```powershell
   ai-cli aistudio run --model helium --effort low --out-md result.md "Reply with PONG."
   ```

<details>
<summary>PowerShell installer and upgrade notes</summary>

The online installer downloads the latest portable release into `%LOCALAPPDATA%\AIWebShell`, adds the CLI to the user PATH, and installs the bundled agent skill.

```powershell
irm https://raw.githubusercontent.com/truongqv12/ai-web-shell/main/install.ps1 | iex
```

Before upgrading in place, run `ai-cli quit` and back up anything you need from the install folder, including `outputs\`. The online installer replaces that folder. Sign-in profiles are stored separately under `%APPDATA%\ai-web-shell`.

</details>

## Choose a provider and model

| Provider | Gateway model examples | Direct CLI capabilities |
| --- | --- | --- |
| **Google AI Studio** | `aistudio/helium`, `aistudio/neon`, `aistudio/carbon` | Playground chat, model discovery, thinking levels, file attachments, async jobs, and speech synthesis |
| **Gemini Web** | `gemini/auto`, `gemini/neon`, `gemini/carbon` | Chat, deep research, image/video/music generation, async tasks, and speech synthesis |
| **ChatGPT Web** | `chatgpt/gpt-6.2`, `chatgpt/gpt-6` | Chat, Projects, deep research, image generation, and speech synthesis |

These are examples. The available models and modes depend on your provider, account, subscription, and the current web interface. To discover full AI Studio model IDs for the current account, run:

```powershell
ai-cli aistudio models --refresh
# Pass a model ID from the result as --model, or prefix it with aistudio/ in a gateway client.
```

For CLI commands, select the provider before the subcommand and use `--model`, `--effort`, and `--account` where supported. For the gateway, select the route using the model ID:

```text
[account@]provider/model[:effort]
```

For example, `aistudio/neon:medium` uses AI Studio's Neon alias with medium thinking, `gemini/carbon:high` routes to Gemini Web, and `work@aistudio/helium:low` selects a Google profile named `work`. Use `ai-cli accounts list` to find configured profiles. Profile names remain separate from model IDs in clients that pass the optional `X-AI-Account` header.

## Connect a coding client

```powershell
ai-cli openai start
```

In a client that supports **OpenAI Chat Completions** and a custom base URL, set:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:19450/v1` |
| API key | The local gateway key from `ai-cli openai key`. Keep it in your client's credential store. |
| Model ID | Start with `aistudio/neon`, or choose an ID from authenticated `GET /v1/models`. |

Use the [Pi setup guide](docs/pi.md) for a verified Windows configuration. The same connection settings apply to custom OpenAI-compatible providers in clients such as OpenCode, Cline, Roo Code, and Continue. Client setup screens differ. Use `ai-cli openai autostart on` if you want the gateway available at Windows sign-in.

The gateway handles chat completions, SSE streaming, usage reporting, structured output, and prompt-based tool calls. AI Studio can reuse the current conversation for follow-up turns; the gateway can rotate eligible AI Studio accounts on quota errors. Cross-provider fallback is opt-in through `X-AI-Fallback` or `ai-cli openai fallback`.

Media generation, provider-specific Projects, and TTS run through the CLI. This gateway currently implements the OpenAI-compatible **Models** and **Chat Completions** endpoints.

## CLI workflows

- **Long-running tasks:** Use `submit` to start a job, then `collect` or `fetch` to get its result. Use `sessions` to find a saved job again.
- **Coding context:** Use `pack` to gather selected files into Markdown and `--out-md` to save a provider response.
- **Speech:** Use `ai-cli tts voices --provider aistudio` to list voices. The CLI guide covers all three speech engines and batch scripts.
- **Agent skills:** The portable installer bundles the [AI Web Shell skill and CLI guide](skills/ai-web-shell/SKILL.md). For a skill-only install, run `npx skills add truongqv12/ai-web-shell` or run `install.ps1 -SkillOnly` from the release folder or repo.
- **Diagnostics:** Use `ai-cli selftest` to check setup. Add `--live` to send short prompts and exercise provider features. Use `ai-cli aistudio doctor` to check the AI Studio interface.

The gateway address is local to your machine. Provider requests still go to the selected online service and use your account's access and limits. Profile data and the local API key live under `%APPDATA%\ai-web-shell`.

## Build from source

On Windows x64 with Node.js 22.12 or later:

```powershell
npm install
npx --no install-electron
npm run build:release
```

The [portable build script](build_portable.ps1) creates `dist\AIWebShell-Portable\` and a versioned Windows ZIP. Build from a clean checkout when the target folder contains existing outputs or is in use.

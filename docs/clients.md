# Connect OpenCode and Hermes Agent

AI Web Shell exposes OpenAI Chat Completions at `http://127.0.0.1:19450/v1`. Start the gateway on Windows and sign in to the provider you want to use. AI Studio and Gemini Web share a Google sign-in. ChatGPT Web has its own.

```powershell
ai-cli openai start
```

The client needs the **AI Web Shell gateway key**. The command below makes that key available to programs started from the same PowerShell session without displaying it or saving it into the project.

```powershell
$env:AIWS_GATEWAY_KEY = (Get-Content -Raw (Join-Path $env:APPDATA 'ai-web-shell\openai.key')).Trim()
```

The examples assume the client can reach the Windows loopback listener. If it runs in WSL, a container, or on a remote machine, confirm connectivity from that environment first. Keep the listener local.

## OpenCode

Merge this into your OpenCode config. Put it in your user config for use across projects, or in the project's `opencode.json` for a project-specific provider. This example uses the current OpenCode provider format.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "ai-web-shell": {
      "name": "AI Web Shell",
      "env": ["AIWS_GATEWAY_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:19450/v1" },
      "models": {
        "aistudio/neon": { "name": "AI Studio · Neon" },
        "aistudio/helium": { "name": "AI Studio · Helium" },
        "gemini/carbon": { "name": "Gemini Web · Carbon" },
        "chatgpt/gpt-6.2": { "name": "ChatGPT Web · GPT-6.2" }
      }
    }
  }
}
```

Start OpenCode from the PowerShell session that has the key. On OpenCode 2, use `opencode --standalone` if a shared OpenCode server is already running and might have started before the key was set. In the model picker, select **AI Web Shell → AI Studio · Neon**. The full OpenCode reference is `ai-web-shell/aistudio/neon`. OpenCode sends `aistudio/neon` to the gateway. See the [OpenCode provider guide](https://opencode.ai/docs/providers) and [shared server setup](https://opencode.ai/docs/cli/#background-service).

<details>
<summary>OpenCode 1 configuration</summary>

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ai-web-shell": {
      "name": "AI Web Shell",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:19450/v1",
        "apiKey": "{env:AIWS_GATEWAY_KEY}"
      },
      "models": {
        "aistudio/neon": { "name": "AI Studio · Neon" }
      }
    }
  }
}
```

See [OpenCode's migration guide](https://opencode.ai/docs/migrate-v1/#providers) for the field differences.

</details>

## Hermes Agent

Run `hermes model`, select **Custom endpoint**, and enter the base URL above, your local gateway key, and a model ID such as `aistudio/neon`. If Hermes asks for the API protocol, select **Chat Completions**.

For a named endpoint with the key supplied by the environment, merge this into your Hermes `config.yaml`:

```yaml
providers:
  ai-web-shell:
    name: AI Web Shell
    api: http://127.0.0.1:19450/v1
    key_env: AIWS_GATEWAY_KEY
    transport: chat_completions
    default_model: aistudio/neon
```

Start Hermes from the terminal where `AIWS_GATEWAY_KEY` is set, and select **AI Web Shell** with `hermes model`. Use a model ID from the gateway, such as `aistudio/helium`, `gemini/carbon`, or `chatgpt/gpt-6.2`, to switch upstream routes. See the [Hermes Agent custom provider guide](https://hermesagent.com/docs/integrations/providers#named-custom-providers).

## Verify the connection

From the same environment as the client, list the gateway's model IDs:

```powershell
$headers = @{ Authorization = "Bearer $env:AIWS_GATEWAY_KEY" }
(Invoke-RestMethod 'http://127.0.0.1:19450/v1/models' -Headers $headers).data.id
```

Use an ID available for your account. For AI Studio, run `ai-cli aistudio models --refresh` to refresh the provider catalog. If the connection is refused, start the gateway and verify the base URL. For HTTP 401, reload the local gateway key in the client or its launch environment.

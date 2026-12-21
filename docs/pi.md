# Use Pi with AI Web Shell on Windows

Start AI Web Shell's local OpenAI-compatible API. AI Studio uses the Google account signed in to AI Web Shell. If you need to sign in, run `ai-cli login gemini` and finish the Google sign-in in Chrome.

```powershell
ai-cli openai start
```

In `~/.pi/agent/models.json`, add the provider below. If the file already exists, merge the `ai-web-shell` entry into its `providers` object. If you set `PI_CODING_AGENT_DIR`, use that directory instead.

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "ai-web-shell": {
      "name": "AI Web Shell (AI Studio)",
      "baseUrl": "http://127.0.0.1:19450/v1",
      "api": "openai-completions",
      "apiKey": "!node -e \"process.stdout.write(require('fs').readFileSync(require('path').join(process.env.APPDATA,'ai-web-shell','openai.key'),'utf8').trim())\"",
      "authHeader": true,
      "compat": {
        "supportsReasoningEffort": true,
        "thinkingFormat": "openai",
        "supportsUsageInStreaming": true,
        "supportsDeveloperRole": false,
        "supportsStore": false
      },
      "models": [
        {
          "id": "aistudio/neon", "name": "Gemini Neon", "reasoning": true,
          "input": ["text", "image"], "contextWindow": 1048576, "maxTokens": 65536,
          "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high" }
        },
        {
          "id": "aistudio/helium", "name": "Gemini Helium", "reasoning": true,
          "input": ["text", "image"], "contextWindow": 1048576, "maxTokens": 65536,
          "thinkingLevelMap": { "off": null, "minimal": "minimal", "low": "low", "medium": "medium", "high": "high" }
        },
        {
          "id": "aistudio/carbon", "name": "Gemini Carbon", "reasoning": true,
          "input": ["text", "image"], "contextWindow": 1048576, "maxTokens": 32768,
          "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high" }
        }
      ]
    }
  }
}
```

Pi looks up the key in AI Web Shell's existing file, so terminals opened before setup can also launch Pi. Keep the API bound to localhost. The file and its contents should stay on your machine. See [Pi's model configuration reference](https://docs.pi.dev/latest/models-configuration) for supported fields and credential sources.

```powershell
pi --list-models ai-web-shell
pi --provider ai-web-shell --model aistudio/neon --thinking low --no-session --no-tools -p 'Reply with exactly PONG.'
```

Use Neon for coding, Helium for quick prompts or Carbon for deeper reasoning. Multiple Pi sessions can run in parallel on a single Google account (`ai-cli openai concurrency 4` by default, up to `8`) with real-time token streaming and per-session conversation reuse. To make Neon the default, select it in Pi or set `"defaultProvider": "ai-web-shell"` and `"defaultModel": "aistudio/neon"` in Pi's `settings.json`.

- If Pi cannot find the models, restart Pi and check the location of `models.json` and the presence of `%APPDATA%\ai-web-shell\openai.key`. Avoid printing the key while troubleshooting.
- If Pi lists the models but cannot connect, run `ai-cli openai start` again. To start AI Web Shell with Windows, run `ai-cli openai autostart on`.

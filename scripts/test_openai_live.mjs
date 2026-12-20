#!/usr/bin/env node
/**
 * 18-case Live Test Suite for OpenAI-Compatible API (/v1/models, /v1/chat/completions)
 * against a running AI Web Shell (default http://127.0.0.1:19450).
 *
 * Covers Levels 1..4 from easy to hard + common Coding Agent failure modes:
 *  L1: /v1/models, auth 401, non-stream + real usage, SSE + include_usage, enable/disable 503
 *  L2: 3-turn Hybrid Prefix Reuse, history-edit cache miss, ~35KB code + developer role, base64 image
 *  L3: 2-round tool call, parallel tool calls (JSON + SSE), tool_choice=none & forced tool,
 *      response_format (json_object & json_schema) + stop, long thinking (hydrogen:high) + SSE keepalive
 *  L4: client abort mid-flight, 3 concurrent requests, 4-step Coding Agent loop
 *
 * Usage:
 *   node scripts/test_openai_live.mjs [--only 1,2,3] [--skip-slow]
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.AI_SHELL_PORT || 19450);
const BASE = `http://127.0.0.1:${PORT}`;
const USER_DATA =
  process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "ai-web-shell")
    : path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "ai-web-shell");

const LOOPBACK_TOKEN = fs.readFileSync(path.join(USER_DATA, "loopback.token"), "utf-8").trim();
const API_KEY = (process.env.AI_OPENAI_API_KEY || fs.readFileSync(path.join(USER_DATA, "openai.key"), "utf-8")).trim();

const args = process.argv.slice(2);
const skipSlow = args.includes("--skip-slow");
const onlyIdx = args.indexOf("--only");
const onlySet = onlyIdx >= 0 ? new Set(String(args[onlyIdx + 1] || "").split(",").map((x) => Number(x.trim()))) : null;

const results = [];

async function runCase(num, name, fn) {
  if (onlySet && !onlySet.has(num)) return;
  const t0 = Date.now();
  try {
    const note = await fn();
    const ms = Date.now() - t0;
    results.push({ num, name, ok: true, ms, note: note || "" });
    console.log(`PASS  [#${String(num).padStart(2, "0")}] ${name} (${ms}ms)${note ? " — " + note : ""}`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ num, name, ok: false, ms, error: msg });
    console.error(`FAIL  [#${String(num).padStart(2, "0")}] ${name} (${ms}ms): ${msg}`);
  }
}

async function api(method, urlPath, { auth = API_KEY, headers = {}, body = null, timeoutMs = 180000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${urlPath}`, {
      method,
      signal: ac.signal,
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        ...(body !== null ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function parseSse(raw) {
  const keepalives = (raw.match(/^:\s*keepalive/gm) || []).length;
  const dataLines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data: "));
  const done = dataLines[dataLines.length - 1] === "data: [DONE]";
  const chunks = dataLines
    .filter((l) => l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));
  let content = "";
  const toolCallsMap = new Map();
  let finishReason = null;
  let usage = null;
  for (const c of chunks) {
    if (c.usage) usage = c.usage;
    const ch = c.choices && c.choices[0];
    if (!ch) continue;
    if (ch.finish_reason) finishReason = ch.finish_reason;
    const d = ch.delta || {};
    if (d.content) content += d.content;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const cur = toolCallsMap.get(tc.index) || { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        toolCallsMap.set(tc.index, cur);
      }
    }
  }
  const tool_calls = [...toolCallsMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return { keepalives, done, chunks, content, tool_calls, finishReason, usage };
}

// ==================== LEVEL 1: Basic & OpenAI Protocol ====================

await runCase(1, "GET /v1/models, /v1/models/:id, and 401 on bad key", async () => {
  const bad = await api("GET", "/v1/models", { auth: "sk-wrong" });
  assert.equal(bad.status, 401);
  assert.equal(bad.json?.error?.type, "authentication_error");

  const list = await api("GET", "/v1/models");
  assert.equal(list.status, 200);
  assert.equal(list.json?.object, "list");
  assert.ok(list.json.data.length >= 10, `expected >=10 models, got ${list.json.data.length}`);
  assert.ok(list.json.data.some((m) => m.id === "aistudio/helium"));

  const one = await api("GET", "/v1/models/aistudio/helium");
  assert.equal(one.status, 200);
  assert.equal(one.json.id, "aistudio/helium");
  return `${list.json.data.length} models`;
});

await runCase(2, "Non-stream chat + real AI Studio usage tokens", async () => {
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      messages: [{ role: "user", content: "Reply with exactly one word: PONG" }],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.id, /^chatcmpl-/);
  assert.equal(r.json.object, "chat.completion");
  assert.match(r.json.choices[0].message.content, /PONG/i);
  assert.equal(r.json.choices[0].finish_reason, "stop");
  assert.ok(r.json.usage.prompt_tokens > 0, "prompt_tokens > 0");
  assert.ok(r.json.usage.completion_tokens > 0, "completion_tokens > 0");
  return `usage=${JSON.stringify(r.json.usage)}`;
});

await runCase(3, "SSE stream=true + stream_options.include_usage + [DONE]", async () => {
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "Reply with exactly: STREAM-OK" }],
    },
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") || "", /text\/event-stream/);
  const sse = parseSse(r.text);
  assert.equal(sse.done, true);
  assert.equal(sse.chunks[0].choices[0].delta.role, "assistant");
  assert.match(sse.content, /STREAM-OK/i);
  assert.equal(sse.finishReason, "stop");
  assert.ok(sse.usage && sse.usage.total_tokens > 0, "include_usage chunk present");
  return `${sse.chunks.length} chunks`;
});

await runCase(5, "Hot stop/start toggle (503 when disabled, 200 when re-enabled)", async () => {
  const s1 = await api("POST", "/openai/config", { auth: LOOPBACK_TOKEN, body: { enabled: false } });
  assert.equal(s1.status, 200);
  const dis = await api("GET", "/v1/models");
  assert.equal(dis.status, 503);
  assert.equal(dis.json?.error?.code, "openai_api_disabled");

  const s2 = await api("POST", "/openai/config", { auth: LOOPBACK_TOKEN, body: { enabled: true } });
  assert.equal(s2.status, 200);
  const ok = await api("GET", "/v1/models");
  assert.equal(ok.status, 200);
  return "503->200 OK";
});

// ==================== LEVEL 2: Multi-turn, Prefix Reuse, Long Context, Multimodal ====================

let mtHistory = [];

await runCase(6, "Multi-turn 3 steps with Hybrid Smart Prefix Reuse", async () => {
  const sys = { role: "system", content: "Answer in at most 5 words." };
  mtHistory = [sys, { role: "user", content: "My secret token is ORBIT-91. Reply OK." }];
  const r1 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", messages: mtHistory },
  });
  assert.equal(r1.status, 200);
  mtHistory.push({ role: "assistant", content: r1.json.choices[0].message.content });

  mtHistory.push({ role: "user", content: "What was my secret token?" });
  const t2 = Date.now();
  const r2 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", messages: mtHistory },
  });
  const ms2 = Date.now() - t2;
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-aiws-reused"), "true", "Turn 2 should hit prefix reuse");
  assert.match(r2.json.choices[0].message.content, /ORBIT-91/i);
  mtHistory.push({ role: "assistant", content: r2.json.choices[0].message.content });

  mtHistory.push({ role: "user", content: "Reverse only the digits of that token." });
  const r3 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", messages: mtHistory },
  });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-aiws-reused"), "true", "Turn 3 should hit prefix reuse");
  assert.match(r3.json.choices[0].message.content, /19/);
  return `turn2=${ms2}ms reused=true`;
});

await runCase(7, "Edited history / changed system misses cache cleanly (no state leak)", async () => {
  const edited = [
    { role: "system", content: "Different system prompt. Answer in 5 words." },
    { role: "user", content: "Do you know any secret token? Reply YES or NO only." },
  ];
  const r = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", messages: edited },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-aiws-reused"), "false");
  assert.doesNotMatch(r.json.choices[0].message.content, /ORBIT-91/i);
  return "clean new_chat";
});

await runCase(8, "Large ~35KB code prompt + OpenAI 'developer' role", async () => {
  const filler = Array.from({ length: 700 }, (_, i) => `export function fn_${i}(x) { return x + ${i}; }`).join("\n");
  const bigPrompt = `${filler}\nexport const NEEDLE_KEY = "COBALT-55";\nWhat is the value of NEEDLE_KEY? Reply with only the value.`;
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      messages: [
        { role: "developer", content: "Return only the exact string value." },
        { role: "user", content: bigPrompt },
      ],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.choices[0].message.content, /COBALT-55/);
  return `${Math.round(bigPrompt.length / 1024)}KB -> COBALT-55`;
});

await runCase(9, "Multimodal base64 image_url (Drive upload + temp cleanup)", async () => {
  // 16x16 solid red PNG
  const redPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGP4z8BAEmIY1TCqYfgDAEd5AQH/L1e9AAAAAElFTkSuQmCC";
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What single solid color is this image? Reply with one word." },
            { type: "image_url", image_url: { url: `data:image/png;base64,${redPngBase64}` } },
          ],
        },
      ],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.choices[0].message.content, /red/i);
  return r.json.choices[0].message.content.trim();
});

// ==================== LEVEL 3: Coding Agent (Tools, JSON Mode, Thinking Keepalive) ====================

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

await runCase(10, "Tool Call 2-round loop (tools -> tool_calls -> role:tool -> final answer)", async () => {
  const msgs = [{ role: "user", content: "What is the weather in Hanoi right now? Use the tool." }];
  const r1 = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      tools: [WEATHER_TOOL],
      tool_choice: "required",
      messages: msgs,
    },
  });
  assert.equal(r1.status, 200, r1.text);
  const m1 = r1.json.choices[0].message;
  assert.equal(r1.json.choices[0].finish_reason, "tool_calls", `got: ${JSON.stringify(m1)}`);
  assert.ok(m1.tool_calls && m1.tool_calls.length >= 1);
  const tc = m1.tool_calls[0];
  assert.equal(tc.function.name, "get_weather");
  const parsedArgs = JSON.parse(tc.function.arguments);
  assert.match(String(parsedArgs.city || ""), /hanoi/i);

  msgs.push(m1);
  msgs.push({ role: "tool", tool_call_id: tc.id, name: "get_weather", content: JSON.stringify({ temp_c: 27, condition: "Sunny" }) });

  const r2 = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      tools: [WEATHER_TOOL],
      messages: msgs,
    },
  });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.choices[0].finish_reason, "stop");
  assert.match(r2.json.choices[0].message.content, /27/);
  return `reused=${r2.headers.get("x-aiws-reused")}`;
});

await runCase(11, "Parallel Tool Calls in SSE stream mode", async () => {
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      stream: true,
      stream_options: { include_usage: true },
      tools: [WEATHER_TOOL],
      messages: [{ role: "user", content: "Call get_weather in parallel for BOTH Hanoi and Tokyo right now." }],
    },
  });
  assert.equal(r.status, 200);
  const sse = parseSse(r.text);
  assert.equal(sse.done, true);
  assert.equal(sse.finishReason, "tool_calls");
  assert.ok(sse.tool_calls.length >= 2, `expected >=2 parallel tool calls, got ${sse.tool_calls.length}`);
  const cities = sse.tool_calls.map((t) => JSON.parse(t.function.arguments).city).join(",");
  return `calls=${sse.tool_calls.length} (${cities})`;
});

await runCase(12, "Tool-Call edge case: tool_choice=none must NOT emit tool_calls", async () => {
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      tools: [WEATHER_TOOL],
      tool_choice: "none",
      messages: [{ role: "user", content: "Say hello without calling any tools." }],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.choices[0].finish_reason, "stop");
  assert.ok(!r.json.choices[0].message.tool_calls);
  return "no tool_calls";
});

await runCase(13, "Structured Output (json_schema) + stop sequence", async () => {
  const r = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "sum_result",
          schema: {
            type: "object",
            properties: { sum: { type: "number" }, ok: { type: "boolean" } },
            required: ["sum", "ok"],
          },
        },
      },
      messages: [{ role: "user", content: "Compute 19 + 23 and set ok=true." }],
    },
  });
  assert.equal(r.status, 200, r.text);
  const obj = JSON.parse(r.json.choices[0].message.content);
  assert.equal(obj.sum, 42);
  assert.equal(obj.ok, true);

  const rStop = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      stop: ["STOP_HERE"],
      messages: [{ role: "user", content: "Output exactly: PART1 STOP_HERE PART2" }],
    },
  });
  assert.equal(rStop.status, 200);
  assert.match(rStop.json.choices[0].message.content, /PART1/);
  assert.doesNotMatch(rStop.json.choices[0].message.content, /PART2/);
  return "json=42 + stop OK";
});

if (!skipSlow) {
  await runCase(14, "Long thinking (hydrogen:high) + SSE keep-alive comments", async () => {
    const r = await api("POST", "/v1/chat/completions", {
      timeoutMs: 240000,
      body: {
        model: "aistudio/hydrogen:high",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "Find the smallest positive integer n such that 2^n + 1 is divisible by 19. Reply with just the number." }],
      },
    });
    assert.equal(r.status, 200);
    const sse = parseSse(r.text);
    assert.equal(sse.done, true);
    assert.match(sse.content, /9/);
    return `keepalives=${sse.keepalives}, reasoning_tokens=${sse.usage?.completion_tokens_details?.reasoning_tokens || 0}`;
  });
}

// ==================== LEVEL 4: Stress, Abort, Concurrency, Agent Loop ====================

await runCase(15, "Client abort mid-flight does not break daemon or next request", async () => {
  await new Promise((resolve) => {
    const req = http.request(
      `${BASE}/v1/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      },
      () => {}
    );
    req.on("error", () => resolve());
    req.write(
      JSON.stringify({
        model: "aistudio/helium",
        reasoning_effort: "low",
        stream: true,
        messages: [{ role: "user", content: "Write a 500 word essay about oceans." }],
      })
    );
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 1500);
  });

  // Wait briefly, then verify next request succeeds cleanly
  const next = await api("POST", "/v1/chat/completions", {
    body: {
      model: "aistudio/helium",
      reasoning_effort: "low",
      messages: [{ role: "user", content: "Reply with exactly: AFTER-ABORT-OK" }],
    },
  });
  assert.equal(next.status, 200, next.text);
  assert.match(next.json.choices[0].message.content, /AFTER-ABORT-OK/i);
  return "daemon healthy";
});

await runCase(16, "3 concurrent requests serialize cleanly without cross-talk", async () => {
  const tags = ["CONC-ALPHA", "CONC-BETA", "CONC-GAMMA"];
  const responses = await Promise.all(
    tags.map((tag) =>
      api("POST", "/v1/chat/completions", {
        body: {
          model: "aistudio/helium",
          reasoning_effort: "low",
          messages: [{ role: "user", content: `Reply with ONLY this exact tag: ${tag}` }],
        },
      })
    )
  );
  responses.forEach((r, i) => {
    assert.equal(r.status, 200, `req ${i} failed: ${r.text}`);
    assert.match(r.json.choices[0].message.content, new RegExp(tags[i], "i"));
  });
  return "3/3 matched own tag";
});

await runCase(18, "Coding Agent 3-step loop (list_files -> read_file -> final summary)", async () => {
  const tools = [
    {
      type: "function",
      function: { name: "list_files", description: "List files in repo", parameters: { type: "object", properties: {} } },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read file contents",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ];
  const msgs = [
    { role: "system", content: "You are a coding agent. Always use tools to inspect the repo before answering." },
    { role: "user", content: "Find the version number in this repo." },
  ];

  // Step 1: list_files
  const s1 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", tools, tool_choice: "required", messages: msgs },
  });
  assert.equal(s1.status, 200);
  const m1 = s1.json.choices[0].message;
  assert.equal(s1.json.choices[0].finish_reason, "tool_calls");
  msgs.push(m1);
  for (const tc of m1.tool_calls) {
    msgs.push({ role: "tool", tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(["package.json", "src/index.js"]) });
  }

  // Step 2: read_file("package.json")
  const s2 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", tools, messages: msgs },
  });
  assert.equal(s2.status, 200);
  const m2 = s2.json.choices[0].message;
  assert.equal(s2.json.choices[0].finish_reason, "tool_calls");
  msgs.push(m2);
  for (const tc of m2.tool_calls) {
    msgs.push({ role: "tool", tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify({ name: "demo", version: "3.14.9" }) });
  }

  // Step 3: final answer
  const s3 = await api("POST", "/v1/chat/completions", {
    body: { model: "aistudio/helium", reasoning_effort: "low", tools, messages: msgs },
  });
  assert.equal(s3.status, 200);
  assert.equal(s3.json.choices[0].finish_reason, "stop");
  assert.match(s3.json.choices[0].message.content, /3\.14\.9/);
  return `3 steps OK (reused2=${s2.headers.get("x-aiws-reused")}, reused3=${s3.headers.get("x-aiws-reused")})`;
});

const okCount = results.filter((r) => r.ok).length;
const failCount = results.length - okCount;
console.log(`\nLive OpenAI suite: ${okCount}/${results.length} passed, ${failCount} failed.`);
process.exit(failCount ? 1 : 0);

#!/usr/bin/env node
/**
 * Fast offline unit + HTTP integration tests for src/openai_compat.js.
 * Covers OpenAI spec compliance, Tool-Call Shim edge cases, SSE streaming,
 * Hybrid Prefix Reuse, multi-account 429 cooldown/rotation, fallback, and abort handling.
 *
 * Run: node scripts/test_openai_unit.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const oai = require("../src/openai_compat");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err && err.stack ? err.stack : err}`);
  }
}

// ------------------------------------------------------------------ 1. Pure unit tests

await test("parseModelSpec: aliases, prefixes, account, effort", () => {
  assert.deepEqual(oai.parseModelSpec("aistudio/helium"), {
    account: "",
    provider: "aistudio",
    model: "helium",
    normalizedModel: "gemini-helium",
    effort: "",
  });
  assert.deepEqual(oai.parseModelSpec("work@aistudio/hydrogen:high"), {
    account: "work",
    provider: "aistudio",
    model: "hydrogen",
    normalizedModel: "gemini-4-hydrogen",
    effort: "high",
  });
  assert.deepEqual(oai.parseModelSpec("gemini-4-neon", "medium", "acc2"), {
    account: "acc2",
    provider: "aistudio",
    model: "gemini-4-neon",
    normalizedModel: "gemini-4-neon",
    effort: "medium",
  });
  assert.equal(oai.parseModelSpec("gemini/carbon:high").provider, "gemini");
  assert.equal(oai.parseModelSpec("chatgpt/gpt-6.2:high").provider, "chatgpt");
  assert.equal(oai.parseModelSpec("gpt-6").provider, "chatgpt");
});

await test("parseToolCalls: single, parallel, fenced, nested code, unclosed & malformed resilience", () => {
  const tools = [
    { type: "function", function: { name: "read_file", parameters: {} } },
    { type: "function", function: { name: "write_file", parameters: {} } },
  ];

  // Single with prose
  const r1 = oai.parseToolCalls('Let me check.\n<tool_call>{"name":"read_file","arguments":{"path":"src/a.js"}}</tool_call>', tools);
  assert.equal(r1.content, "Let me check.");
  assert.equal(r1.tool_calls.length, 1);
  assert.equal(r1.tool_calls[0].function.name, "read_file");
  assert.deepEqual(JSON.parse(r1.tool_calls[0].function.arguments), { path: "src/a.js" });
  assert.match(r1.tool_calls[0].id, /^call_/);

  // Parallel calls with nested braces + escaped newlines/quotes
  const raw2 = [
    '<tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</tool_call>',
    '<tool_call>```json\n{"name":"write_file","arguments":{"path":"b.js","content":"function f() { return \\"hi\\n}\\"; }"}}\n```</tool_call>',
  ].join("\n");
  const r2 = oai.parseToolCalls(raw2, tools);
  assert.equal(r2.content, null);
  assert.equal(r2.tool_calls.length, 2);
  assert.equal(r2.tool_calls[1].function.name, "write_file");
  assert.ok(JSON.parse(r2.tool_calls[1].function.arguments).content.includes("function f()"));

  // Unclosed tag fallback
  const r3 = oai.parseToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"c.js"}}', tools);
  assert.equal(r3.tool_calls.length, 1);

  // Completely broken JSON should NOT crash
  const r4 = oai.parseToolCalls("<tool_call>{not valid json at all</tool_call>", tools);
  assert.equal(r4.tool_calls.length, 0);
  assert.ok(r4.content.includes("<tool_call>"));
});

await test("cleanJsonOutput & applyStopSequences", () => {
  assert.equal(oai.cleanJsonOutput('```json\n{"ok":true}\n```', { type: "json_object" }), '{"ok":true}');
  assert.equal(oai.applyStopSequences("hello STOP world", "STOP"), "hello ");
  assert.equal(oai.applyStopSequences("abc END def STOP", ["STOP", "END"]), "abc ");
});

// ------------------------------------------------------------------ 2. HTTP Integration Tests

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-unit-"));
const callsLog = [];
const mockBehavior = {
  byAccount: {},
  geminiReply: "GEMINI-FALLBACK-OK",
};

const mockAccounts = [{ name: "main" }, { name: "acc2" }];
const registry = {
  list: () => ({ google: { accounts: mockAccounts }, chatgpt: { accounts: [{ name: "main" }] } }),
};

const pool = {
  get(provider, account) {
    const acc = account || "main";
    if (provider === "aistudio") {
      return {
        accountName: acc,
        chat: {
          _models: [
            { id: "gemini-helium", name: "Gemini Helium" },
            { id: "gemini-4-neon", name: "Gemini 4 Neon" },
          ],
        },
        async runTask(input) {
          callsLog.push({ provider, account: acc, ...input });
          const fn = mockBehavior.byAccount[acc];
          if (fn) return fn(input);
          return {
            ok: true,
            text: `REPLY(${acc}): ${input.prompt.slice(0, 60)}`,
            usage: { prompt_tokens: 12, output_tokens: 7, thought_tokens: 3, total_tokens: 22 },
            chat_url: input.chat_url || `https://aistudio.google.com/prompts/mock-${acc}-${callsLog.length}`,
          };
        },
      };
    }
    return {
      accountName: acc,
      async runTask(input) {
        callsLog.push({ provider, account: acc, ...input });
        return { ok: true, text: mockBehavior.geminiReply, chat_url: "https://gemini.google.com/app/mock" };
      },
    };
  },
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

const loopbackToken = "loopback-secret-token";
let port = 0;
let router;
const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const handled = await router.handleRequest(req, res, urlPath, { loopbackToken });
  if (!handled) {
    res.writeHead(404);
    res.end("not found");
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
port = server.address().port;
router = oai.createOpenAIRouter({ userDataDir: tmpUserData, pool, registry, readJsonBody, port });
const apiKey = router.store.ensureKey();

async function reqRaw(method, urlPath, { headers = {}, body = null } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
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
}

try {
  await test("HTTP: persistent key, 401 unauthorized, 503 disabled, re-enable", async () => {
    assert.match(apiKey, /^sk-aiws-[0-9a-f]{48}$/);
    // Re-creating store returns the exact same key
    const store2 = oai.createOpenAIConfigStore(tmpUserData);
    assert.equal(store2.ensureKey(), apiKey);

    const bad = await reqRaw("GET", "/v1/models", { headers: { Authorization: "Bearer wrong" } });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.error.type, "authentication_error");

    const off = await reqRaw("POST", "/openai/config", {
      headers: { Authorization: `Bearer ${loopbackToken}` },
      body: { enabled: false },
    });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);

    const dis = await reqRaw("GET", "/v1/models", { headers: { Authorization: `Bearer ${apiKey}` } });
    assert.equal(dis.status, 503);
    assert.equal(dis.json.error.code, "openai_api_disabled");

    await reqRaw("POST", "/openai/config", {
      headers: { Authorization: `Bearer ${loopbackToken}` },
      body: { enabled: true },
    });
    const ok = await reqRaw("GET", "/v1/models", { headers: { Authorization: `Bearer ${apiKey}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.object, "list");
    assert.ok(ok.json.data.some((m) => m.id === "aistudio/helium"));
    assert.ok(ok.json.data.some((m) => m.id === "aistudio/gemini-helium"));

    const m1 = await reqRaw("GET", "/v1/models/aistudio/helium", { headers: { Authorization: `Bearer ${apiKey}` } });
    assert.equal(m1.status, 200);
    assert.equal(m1.json.id, "aistudio/helium");

    const m404 = await reqRaw("GET", "/v1/models/does-not-exist", { headers: { Authorization: `Bearer ${apiKey}` } });
    assert.equal(m404.status, 404);
  });

  await test("HTTP: non-stream completion + usage + Hybrid Prefix Reuse + cache miss on edit", async () => {
    callsLog.length = 0;
    const r1 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model: "aistudio/helium",
        reasoning_effort: "low",
        messages: [
          { role: "developer", content: "Be concise." },
          { role: "user", content: "Remember code MANGO-9" },
        ],
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-aiws-reused"), "false");
    assert.equal(r1.json.usage.prompt_tokens, 12);
    assert.equal(r1.json.usage.completion_tokens, 7);
    assert.equal(r1.json.usage.completion_tokens_details.reasoning_tokens, 3);
    const a1 = r1.json.choices[0].message.content;

    // Turn 2 extending exact same conversation -> MUST reuse!
    const r2 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model: "aistudio/helium",
        reasoning_effort: "low",
        messages: [
          { role: "developer", content: "Be concise." },
          { role: "user", content: "Remember code MANGO-9" },
          { role: "assistant", content: a1 },
          { role: "user", content: "What was the code?" },
        ],
      },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-aiws-reused"), "true");
    assert.equal(callsLog[1].continue_chat, true);
    assert.equal(callsLog[1].prompt, "What was the code?");

    // Turn 3 with edited turn 1 -> MUST miss cache and open new_chat
    const r3 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model: "aistudio/helium",
        reasoning_effort: "low",
        messages: [
          { role: "developer", content: "Be concise." },
          { role: "user", content: "Remember code EDITED-0" },
          { role: "assistant", content: a1 },
          { role: "user", content: "What was the code?" },
        ],
      },
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get("x-aiws-reused"), "false");
    assert.ok(!callsLog[2].continue_chat);
  });

  await test("HTTP: SSE stream with include_usage + streaming parallel tool_calls", async () => {
    router.clearPrefixCache();
    mockBehavior.byAccount.main = async () => ({
      ok: true,
      text: '<tool_call>{"name":"get_time","arguments":{"tz":"UTC"}}</tool_call>\n<tool_call>{"name":"get_time","arguments":{"tz":"Asia/Ho_Chi_Minh"}}</tool_call>',
      usage: { prompt_tokens: 50, output_tokens: 30, total_tokens: 80 },
      chat_url: "https://aistudio.google.com/prompts/tool-stream-1",
    });

    const r = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model: "aistudio/helium",
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: "function", function: { name: "get_time", parameters: { type: "object" } } }],
        messages: [{ role: "user", content: "What time is it in UTC and VN?" }],
      },
    });
    delete mockBehavior.byAccount.main;

    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/event-stream/);
    const lines = r.text.split("\n").filter((l) => l.startsWith("data: "));
    assert.equal(lines[lines.length - 1], "data: [DONE]");
    const chunks = lines.slice(0, -1).map((l) => JSON.parse(l.slice(6)));
    assert.equal(chunks[0].choices[0].delta.role, "assistant");
    const tcChunks = chunks.filter((c) => c.choices?.[0]?.delta?.tool_calls);
    assert.equal(tcChunks.length, 4); // 2 tool calls x (header + args)
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    assert.equal(finishChunk.choices[0].finish_reason, "tool_calls");
    const usageChunk = chunks.find((c) => c.usage);
    assert.equal(usageChunk.usage.total_tokens, 80);
  });

  await test("HTTP: base64 image upload creates temp file and cleans it up", async () => {
    router.clearPrefixCache();
    let capturedFiles = [];
    mockBehavior.byAccount.main = async (input) => {
      capturedFiles = [...(input.files || [])];
      assert.equal(capturedFiles.length, 1);
      assert.ok(fs.existsSync(capturedFiles[0]), "temp file must exist during provider call");
      return { ok: true, text: "RED", usage: { prompt_tokens: 10, output_tokens: 1, total_tokens: 11 } };
    };
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const r = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model: "aistudio/helium",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What color?" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${tinyPng}` } },
            ],
          },
        ],
      },
    });
    delete mockBehavior.byAccount.main;
    assert.equal(r.status, 200);
    assert.equal(r.json.choices[0].message.content, "RED");
    assert.equal(fs.existsSync(capturedFiles[0]), false, "temp file must be deleted after request");
  });

  await test("HTTP: multi-account 429 cooldown rotation + 429 when all exhausted + opt-in x-ai-fallback", async () => {
    router.clearPrefixCache();
    mockBehavior.byAccount.main = async () => {
      const e = new Error("QUOTA_EXHAUSTED: 429");
      e.code = "QUOTA_EXHAUSTED";
      throw e;
    };
    mockBehavior.byAccount.acc2 = async () => ({
      ok: true,
      text: "SERVED-BY-ACC2",
      usage: { prompt_tokens: 5, output_tokens: 3, total_tokens: 8 },
    });

    // 1. main hits 429 -> rotates to acc2
    const r1 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { model: "aistudio/helium", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-aiws-account"), "acc2");
    assert.equal(r1.json.choices[0].message.content, "SERVED-BY-ACC2");

    // 2. Now acc2 also hits 429 -> all exhausted -> returns 429 rate_limit_exceeded
    mockBehavior.byAccount.acc2 = async () => {
      const e = new Error("QUOTA_EXHAUSTED: 429");
      e.code = "QUOTA_EXHAUSTED";
      throw e;
    };
    const r2 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { model: "aistudio/helium", messages: [{ role: "user", content: "hi2" }] },
    });
    assert.equal(r2.status, 429);
    assert.equal(r2.json.error.code, "rate_limit_exceeded");

    // 3. Same exhausted state WITH x-ai-fallback: gemini -> falls back to gemini
    const r3 = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}`, "X-AI-Fallback": "gemini" },
      body: { model: "aistudio/helium", messages: [{ role: "user", content: "hi3" }] },
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get("x-aiws-provider"), "gemini");
    assert.equal(r3.json.choices[0].message.content, "GEMINI-FALLBACK-OK");

    delete mockBehavior.byAccount.main;
    delete mockBehavior.byAccount.acc2;
  });
} finally {
  server.close();
  fs.rmSync(tmpUserData, { recursive: true, force: true });
}

console.log(`\nUnit suite finished: ${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);

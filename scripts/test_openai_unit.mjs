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
const aistudioChat = require("../src/providers/aistudio_chat_manager");
const { AccountRegistry } = require("../src/account_registry");
const chromeLogin = require("../src/chrome_login");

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

  // Unclosed tag fallback — must NOT swallow trailing prose!
  const r3 = oai.parseToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"c.js"}} Trailing note.', tools);
  assert.equal(r3.tool_calls.length, 1);
  assert.equal(r3.content, "Trailing note.");

  // Embedded literal </tool_call> inside a JSON string value (e.g. agent editing openai_compat.js)
  const rEmbed = oai.parseToolCalls(
    '<tool_call>{"name":"write_file","arguments":{"path":"x.js","content":"const tag = \\"</tool_call>\\";"}}</tool_call>',
    tools
  );
  assert.equal(rEmbed.tool_calls.length, 1);
  assert.equal(JSON.parse(rEmbed.tool_calls[0].function.arguments).content, 'const tag = "</tool_call>";');

  // parallelToolCalls: false enforces at most 1 call
  const rSingle = oai.parseToolCalls(raw2, tools, { parallelToolCalls: false });
  assert.equal(rSingle.tool_calls.length, 1);

  // Completely broken JSON should NOT crash
  const r4 = oai.parseToolCalls("<tool_call>{not valid json at all</tool_call>", tools);
  assert.equal(r4.tool_calls.length, 0);
  assert.ok(r4.content.includes("<tool_call>"));

  // Multiline literal newlines + unescaped bash/Windows backslashes inside <tool_call> JSON strings (exact Pi run 37 & 39 bug!)
  const toolsBash = [
    { type: "function", function: { name: "bash", parameters: {} } },
    { type: "function", function: { name: "read", parameters: {} } },
  ];
  const rawMultiline =
    '<tool_call>{"name":"bash","arguments":{"command":"LOCK=\'D:/youtube/shorts_factory/logs/runner.lock\'\nNOW=$(date +%s)\nif [ -f \\"$LOCK\\" ]; then\n  echo \'LOCKED\'\nfi"}}</tool_call>';
  const rMulti = oai.parseToolCalls(rawMultiline, toolsBash);
  assert.equal(rMulti.tool_calls.length, 1, "multiline raw newline inside <tool_call> JSON string must parse cleanly");
  assert.equal(rMulti.content, null, "must NEVER leak raw <tool_call> as prose content");
  assert.ok(JSON.parse(rMulti.tool_calls[0].function.arguments).command.includes("NOW=$(date +%s)\nif"));

  // Unescaped Windows path backslashes fallback (Pass 3)
  const rawWinPath = '<tool_call>{"name":"read","arguments":{"path":"D:\\youtube\\shorts_factory\\state.json"}}</tool_call>';
  const rWin = oai.parseToolCalls(rawWinPath, toolsBash);
  assert.equal(rWin.tool_calls.length, 1);
  assert.equal(rWin.content, null);

  // Hallucinated <tool_result> / [Tool] / mitigation:thought roleplay tail AFTER </tool_call> must be stripped & trigger early stop!
  const rawHallucinated = [
    '<tool_call>{"name":"bash","arguments":{"command":"echo 1"}}</tool_call>',
    '<tool_call>{"name":"read","arguments":{"path":"SOP.md"}}</tool_call>',
    "[Tool]",
    '<tool_result id="call_fake">LOCK_FREE</tool_result>',
    "mitigation:thought\nFake continuation",
    '<tool_call>{"name":"bash","arguments":{"command":"rm -rf fake_speculative_call"}}</tool_call>',
  ].join("\n");
  const boundCheck = oai.inspectToolCallBoundaries(rawHallucinated);
  assert.equal(boundCheck.shouldEarlyStop, true);
  assert.equal(boundCheck.reason, "hallucinated_turn_boundary");
  const rHall = oai.parseToolCalls(rawHallucinated, toolsBash);
  assert.equal(rHall.tool_calls.length, 2, "must ONLY keep pre-hallucination tool calls and discard speculative post-tool_result calls");
  assert.equal(rHall.content, null, "must strip hallucinated <tool_result> / mitigation:thought prose completely");

  // Runaway duplicate <tool_call> repetition loop (exact Pi run 36 805-call bug!) collapses duplicates & triggers early stop
  const dupBlock = '<tool_call>{"name":"bash","arguments":{"command":"Get-Item state.json"}}</tool_call>';
  const rawLoop = Array.from({ length: 25 }, () => dupBlock).join("\n");
  const loopCheck = oai.inspectToolCallBoundaries(rawLoop);
  assert.equal(loopCheck.shouldEarlyStop, true);
  assert.equal(loopCheck.reason, "duplicate_tool_loop");
  const rLoop = oai.parseToolCalls(rawLoop, toolsBash);
  assert.equal(rLoop.tool_calls.length, 1, "consecutive duplicate tool calls in a repetition loop must collapse to 1");
  assert.equal(rLoop.content, null);

  // Embedded <tool_result> INSIDE a valid write_file JSON string argument must NOT trigger false early-stop!
  const rawLegitEdit =
    '<tool_call>{"name":"write_file","arguments":{"path":"src/oai.js","content":"const s = \\"<tool_result>ok</tool_result>\\";"}}</tool_call>';
  assert.equal(oai.inspectToolCallBoundaries(rawLegitEdit).shouldEarlyStop, false);
  const rLegit = oai.parseToolCalls(rawLegitEdit, tools);
  assert.equal(rLegit.tool_calls.length, 1);

  // Outbound UTF-8 sanitizer repairs lone UTF-16 surrogates & NUL bytes (prevents AISTUDIO_GRPC_3 invalid argument)
  const dirty = "hello\x00world\uD800tail\uDC00end";
  const cleaned = oai.sanitizeOutboundUtf8(dirty);
  assert.ok(!cleaned.includes("\x00"));
  assert.equal(Buffer.from(cleaned, "utf8").toString("utf8"), cleaned);
});

await test("cleanJsonOutput & applyStopSequences", () => {
  assert.equal(oai.cleanJsonOutput('```json\n{"ok":true}\n```', { type: "json_object" }), '{"ok":true}');
  assert.equal(oai.applyStopSequences("hello STOP world", "STOP"), "hello ");
  assert.equal(oai.applyStopSequences("abc END def STOP", ["STOP", "END"]), "abc ");
});

await test("AccountRegistry: add, setDefault, remove non-main (even when default), protect main", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-acc-reg-"));
  try {
    const reg = new AccountRegistry(dir);
    const added = reg.add("gemini", "bokhominhthu1996", { label: "acc2" });
    assert.equal(added.created, true);
    assert.equal(added.partition, "persist:google-bokhominhthu1996");
    reg.setDefault("gemini", "bokhominhthu1996");
    assert.equal(reg.defaultName("aistudio"), "bokhominhthu1996");

    // Removing a non-main account MUST succeed even if it was currently set as default (auto-resets default to main)
    const removed = reg.remove("gemini", "bokhominhthu1996");
    assert.equal(removed.removed, true);
    assert.equal(reg.defaultName("gemini"), "main");
    assert.equal(reg.list("gemini").google.accounts.length, 1);

    // Built-in main cannot be deleted
    assert.throws(() => reg.remove("gemini", "main"), /built-in/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (chromeLogin.findChromeExecutable()) {
  await test("chrome_login: 2-phase un-automated Chrome login + finishActiveChromeLogin + cancelActiveChromeLogin", async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Set-Cookie": [
          "__Secure-1PSID=TEST_PSID_TOKEN; Path=/; Max-Age=86400; Secure; HttpOnly",
          "__Host-1PLSID=TEST_LSID_TOKEN; Path=/; Max-Age=86400; Secure; HttpOnly",
        ],
      });
      res.end("<h1>Local Login Simulation</h1>");
    });
    await new Promise((r) => srv.listen(0, () => r()));
    const lp = srv.address().port;
    try {
      let imported = [];
      const loginPromise = chromeLogin.loginWithChrome({
        family: "google",
        account: "testacc2",
        timeoutSec: 30,
        startUrlOverride: `http://localhost:${lp}/login`,
        domainFilterOverride: (d) => d === "localhost",
        isSignedInOverride: (cks) => cks.some((c) => c.name === "__Secure-1PSID"),
        importCookies: async (cks) => {
          imported = cks;
          return { ok: true, signed_in: true, imported: cks.length };
        },
      });
      await new Promise((r) => setTimeout(r, 2600));
      const fin = await chromeLogin.finishActiveChromeLogin("google", "testacc2");
      assert.equal(fin.ok, true);
      const res = await loginPromise;
      assert.equal(res.ok, true);
      assert.equal(res.durable, true);
      assert.equal(imported.length, 2);

      // Cancel flow must reject cleanly and wipe temp profile without hanging
      const cancelPromise = chromeLogin.loginWithChrome({
        family: "google",
        account: "testcancel",
        timeoutSec: 30,
        startUrlOverride: `http://localhost:${lp}/login`,
        importCookies: async () => ({ ok: true }),
      });
      const expectCancel = assert.rejects(cancelPromise, /hủy/);
      await new Promise((r) => setTimeout(r, 1200));
      await chromeLogin.cancelActiveChromeLogin("google", "testcancel");
      await expectCancel;
    } finally {
      srv.close();
    }
  });
}

await test("Incremental JSPB Stream Parser: live chunks, thoughts + text deltas, sparse gRPC errors, instant envelope close", () => {
  const deltas = [];
  const parser = aistudioChat.createIncrementalGenerateParser((d) => deltas.push(d));

  const partThought = '[[[[[[[[null,"**Thinking step 1**\\n",null,null,null,null,null,null,null,null,null,null,1]],"model"]]],null,[100,null,120,null,null,null,null,null,null,20]]';
  const partText1 = ',[[[[[[null,"Hello real-time "]],"model"]]],null,[100,4,124,null,null,null,null,null,null,20]]';
  const partText2 = ',[[[[[[null,"world!"]],"model"],1]],null,[100,8,128,null,null,null,null,null,null,20],null,null,null,null,"v1_resp"]]]';

  // Feed in erratic sub-token network slices to prove resilience across chunk boundaries
  const fullStream = partThought + partText1 + partText2;
  for (let i = 0; i < fullStream.length; i += 17) {
    parser.feed(fullStream.slice(i, i + 17));
  }
  assert.equal(parser.isComplete(), true, "outer envelope ]]] must close parser immediately");
  assert.equal(deltas.length, 3);
  assert.equal(deltas[0].thoughtDelta, "**Thinking step 1**\n");
  assert.equal(deltas[1].textDelta, "Hello real-time ");
  assert.equal(deltas[2].textDelta, "world!");
  const snap = parser.snapshot();
  assert.equal(snap.text, "Hello real-time world!");
  assert.equal(snap.thoughts, "**Thinking step 1**\n");
  assert.equal(snap.usage.output_tokens, 8);
  assert.equal(snap.usage.thought_tokens, 20);

  // Sparse gRPC error trailer `[,[7,"The caller does not have permission"]]`
  const errParser = aistudioChat.createIncrementalGenerateParser();
  errParser.feed('[,[7,"The caller does not have permission"]]');
  assert.equal(errParser.isComplete(), true);
  assert.deepEqual(errParser.snapshot().grpcError, { code: 7, message: "The caller does not have permission" });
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
    assert.match(r1.headers.get("x-request-id") || "", /^req_/);
    assert.equal(r1.json.system_fingerprint, "fp_aiws");
    assert.equal(r1.json.choices[0].logprobs, null);
    assert.equal(r1.json.choices[0].message.refusal, null);
    assert.equal(r1.json.usage.prompt_tokens, 12);
    assert.equal(r1.json.usage.completion_tokens, 10); // 7 output + 3 reasoning (OpenAI spec)
    assert.equal(r1.json.usage.total_tokens, 22);
    assert.equal(r1.json.usage.prompt_tokens + r1.json.usage.completion_tokens, r1.json.usage.total_tokens);
    assert.equal(r1.json.usage.completion_tokens_details.reasoning_tokens, 3);
    assert.equal(r1.json.usage.prompt_tokens_details.cached_tokens, 0);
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

  await test("HTTP: tool-loop Round 2 (tool_choice required -> auto) hits Prefix Reuse", async () => {
    // Use a fresh router so cooldowns from previous test don't interfere
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-unit2-"));
    const rtr = oai.createOpenAIRouter({ userDataDir: tmp2, pool, registry, readJsonBody, port: 0 });
    const k2 = rtr.store.ensureKey();
    const srv2 = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv2.listen(0, "127.0.0.1", res));
    const p2 = srv2.address().port;
    const post2 = async (body) => {
      const res = await fetch(`http://127.0.0.1:${p2}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${k2}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, json: await res.json() };
    };
    try {
      const tools = [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }];
      mockBehavior.byAccount.main = async () => ({
        ok: true,
        text: '<tool_call>{"name":"ping","arguments":{"x":1}}</tool_call>',
        usage: { prompt_tokens: 10, output_tokens: 5, total_tokens: 15 },
        chat_url: "https://aistudio.google.com/prompts/tool-reuse-1",
      });
      const r1 = await post2({ model: "aistudio/helium", tools, tool_choice: "required", messages: [{ role: "user", content: "ping" }] });
      assert.equal(r1.status, 200);
      const tc = r1.json.choices[0].message.tool_calls[0];

      mockBehavior.byAccount.main = async (input) => {
        assert.equal(input.continue_chat, true, "Round 2 must reuse chat");
        return { ok: true, text: "DONE", usage: { prompt_tokens: 20, output_tokens: 2, total_tokens: 22 }, chat_url: input.chat_url };
      };
      const r2 = await post2({
        model: "aistudio/helium",
        tools,
        tool_choice: "auto",
        messages: [
          { role: "user", content: "ping" },
          r1.json.choices[0].message,
          { role: "tool", tool_call_id: tc.id, name: "ping", content: "pong" },
        ],
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("x-aiws-reused"), "true");

      // Prefix-reuse returning { ok: false, error_code: "QUOTA_EXHAUSTED" } must rotate to acc2 without retrying main
      let mainCalls = 0;
      mockBehavior.byAccount.main = async () => {
        mainCalls++;
        return { ok: false, error: "429 quota", error_code: "QUOTA_EXHAUSTED" };
      };
      mockBehavior.byAccount.acc2 = async () => ({
        ok: true,
        text: "ROTATED-ON-REUSE",
        usage: { prompt_tokens: 5, output_tokens: 2, total_tokens: 7 },
      });
      const r3 = await post2({
        model: "aistudio/helium",
        tools,
        tool_choice: "auto",
        messages: [
          { role: "user", content: "ping" },
          r1.json.choices[0].message,
          { role: "tool", tool_call_id: tc.id, name: "ping", content: "pong" },
          { role: "assistant", content: "DONE" },
          { role: "user", content: "next" },
        ],
      });
      assert.equal(r3.status, 200);
      assert.equal(mainCalls, 1, "main must NOT be retried after QUOTA_EXHAUSTED on reuse");
      assert.equal(r3.headers.get("x-aiws-account"), "acc2");
    } finally {
      delete mockBehavior.byAccount.main;
      delete mockBehavior.byAccount.acc2;
      srv2.close();
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });

  await test("HTTP: CORS preflight, 400 validation, and SSE client abort via res.on(close)", async () => {
    const cors = await reqRaw("OPTIONS", "/v1/chat/completions");
    assert.equal(cors.status, 204);
    assert.equal(cors.headers.get("access-control-allow-origin"), "*");

    const bad = await reqRaw("POST", "/v1/chat/completions", {
      headers: { Authorization: `Bearer ${apiKey}` },
      body: { model: "aistudio/helium", messages: [{ role: "system", content: "only system" }] },
    });
    assert.equal(bad.status, 400);

    // Abort mid-flight SSE request and verify server stays healthy
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-unit3-"));
    const rtr = oai.createOpenAIRouter({ userDataDir: tmp3, pool, registry, readJsonBody, port: 0 });
    const k3 = rtr.store.ensureKey();
    const srv3 = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv3.listen(0, "127.0.0.1", res));
    const p3 = srv3.address().port;
    try {
      mockBehavior.byAccount.main = async () => {
        await new Promise((r) => setTimeout(r, 250));
        return { ok: true, text: "LATE" };
      };
      await new Promise((resolve) => {
        const rq = http.request(
          `http://127.0.0.1:${p3}/v1/chat/completions`,
          { method: "POST", headers: { Authorization: `Bearer ${k3}`, "Content-Type": "application/json" } },
          () => {}
        );
        rq.on("error", () => resolve());
        rq.write(JSON.stringify({ model: "aistudio/helium", stream: true, messages: [{ role: "user", content: "hi" }] }));
        rq.end();
        setTimeout(() => {
          rq.destroy();
          resolve();
        }, 60);
      });
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      delete mockBehavior.byAccount.main;
      srv3.close();
      fs.rmSync(tmp3, { recursive: true, force: true });
    }
  });

  await test("HTTP: immediate Turn 2 hits Prefix Reuse via nav_gen even when Turn 1 chat_url is null", async () => {
    const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-unit4-"));
    const rtr = oai.createOpenAIRouter({ userDataDir: tmp4, pool, registry, readJsonBody, port: 0 });
    const k4 = rtr.store.ensureKey();
    const srv4 = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv4.listen(0, "127.0.0.1", res));
    const p4 = srv4.address().port;
    const post4 = async (body) => {
      const res = await fetch(`http://127.0.0.1:${p4}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${k4}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, json: await res.json() };
    };
    try {
      mockBehavior.byAccount.main = async () => ({
        ok: true,
        text: "OK",
        usage: { prompt_tokens: 10, output_tokens: 1, total_tokens: 11 },
        chat_url: null,
        nav_gen: 7,
      });
      const r1 = await post4({
        model: "aistudio/helium",
        messages: [{ role: "user", content: "Remember ZEBRA-7" }],
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("x-aiws-reused"), "false");

      mockBehavior.byAccount.main = async (input) => {
        assert.equal(input.continue_chat, true);
        assert.equal(input.expected_nav_gen, 7);
        return {
          ok: true,
          text: "ZEBRA-7",
          usage: { prompt_tokens: 15, output_tokens: 2, total_tokens: 17 },
          chat_url: "https://aistudio.google.com/prompts/late-saved-7",
          nav_gen: 8,
        };
      };
      const r2 = await post4({
        model: "aistudio/helium",
        messages: [
          { role: "user", content: "Remember ZEBRA-7" },
          { role: "assistant", content: "OK" },
          { role: "user", content: "What was it?" },
        ],
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("x-aiws-reused"), "true");
      assert.equal(r2.json.choices[0].message.content, "ZEBRA-7");
    } finally {
      delete mockBehavior.byAccount.main;
      srv4.close();
      fs.rmSync(tmp4, { recursive: true, force: true });
    }
  });

  await test("HTTP: strict OpenCode/Hermes compliance (deferred SSE 429, Retry-After, reasoning_content, legacy functions, lowercase bearer)", async () => {
    const tmp5 = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-unit5-"));
    const rtr = oai.createOpenAIRouter({ userDataDir: tmp5, pool, registry, readJsonBody, port: 0 });
    const k5 = rtr.store.ensureKey();
    const srv5 = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv5.listen(0, "127.0.0.1", res));
    const p5 = srv5.address().port;
    try {
      // 1. Lowercase bearer + legacy functions + reasoning_content in SSE
      mockBehavior.byAccount.main = async () => ({
        ok: true,
        text: '<tool_call>{"name":"read_f","arguments":{"p":"a.ts"}}</tool_call>',
        thoughts: "Need to inspect a.ts first.",
        usage: { prompt_tokens: 20, output_tokens: 10, thought_tokens: 5, total_tokens: 35 },
      });
      const r1 = await fetch(`http://127.0.0.1:${p5}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `bearer ${k5}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "aistudio/neon",
          stream: true,
          stream_options: { include_usage: true },
          functions: [{ name: "read_f", parameters: { type: "object" } }],
          function_call: "auto",
          messages: [{ role: "user", content: "read a.ts" }],
        }),
      });
      assert.equal(r1.status, 200);
      assert.match(r1.headers.get("x-request-id") || "", /^req_/);
      const raw = await r1.text();
      const chunks = raw
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)));
      assert.equal(chunks[0].choices[0].delta.content, null); // tool-call-only opening chunk has content: null
      assert.equal(chunks[0].choices[0].logprobs, null);
      assert.equal(chunks[0].usage, null);
      assert.ok(chunks.some((c) => c.choices?.[0]?.delta?.reasoning_content?.includes("inspect a.ts")));
      const usageChunk = chunks.find((c) => c.usage);
      assert.equal(usageChunk.usage.completion_tokens, 15); // 10 + 5

      // 2. Fast 429 on stream:true MUST return real HTTP 429 + Retry-After (not HTTP 200 SSE!)
      mockBehavior.byAccount.main = async () => ({ ok: false, error: "429 quota", error_code: "QUOTA_EXHAUSTED" });
      mockBehavior.byAccount.acc2 = async () => ({ ok: false, error: "429 quota", error_code: "QUOTA_EXHAUSTED" });
      const r2 = await fetch(`http://127.0.0.1:${p5}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${k5}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "aistudio/neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(r2.status, 429);
      assert.equal(r2.headers.get("retry-after"), "60");
      const errJson = await r2.json();
      assert.equal(errJson.error.code, "rate_limit_exceeded");
    } finally {
      delete mockBehavior.byAccount.main;
      delete mockBehavior.byAccount.acc2;
      srv5.close();
      fs.rmSync(tmp5, { recursive: true, force: true });
    }
  });

  await test("HTTP: Real-Time SSE Streaming Controller streams prose live & holds back <tool_call> without XML leak", async () => {
    const tmpSse = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-live-sse-"));
    const streamArrivalTimes = [];
    const customPool = {
      get() {
        return {
          accountName: "main",
          async runTask(input) {
            input.onStream?.({ thoughtDelta: "Analyzing file..." });
            await new Promise((r) => setTimeout(r, 60));
            input.onStream?.({ textDelta: "Let me check " });
            await new Promise((r) => setTimeout(r, 60));
            input.onStream?.({ textDelta: "the config.\n<tool_" });
            await new Promise((r) => setTimeout(r, 60));
            input.onStream?.({ textDelta: 'call>{"name":"read_f","arguments":{"p":"cfg.json"}}</tool_call>' });
            return {
              ok: true,
              text: 'Let me check the config.\n<tool_call>{"name":"read_f","arguments":{"p":"cfg.json"}}</tool_call>',
              thoughts: "Analyzing file...",
              usage: { prompt_tokens: 15, output_tokens: 14, thought_tokens: 4, total_tokens: 33 },
              chat_url: "https://aistudio.google.com/prompts/live-sse-1",
              nav_gen: 1,
              slot_id: 0,
            };
          },
        };
      },
    };
    const rtr = oai.createOpenAIRouter({ userDataDir: tmpSse, pool: customPool, registry, readJsonBody, port: 0 });
    const key = rtr.store.ensureKey();
    const srv = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv.listen(0, "127.0.0.1", res));
    const p = srv.address().port;
    try {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${p}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "aistudio/neon",
          stream: true,
          stream_options: { include_usage: true },
          tools: [{ type: "function", function: { name: "read_f", parameters: { type: "object" } } }],
          messages: [{ role: "user", content: "check cfg.json" }],
        }),
      });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let raw = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunkStr = dec.decode(value, { stream: true });
        raw += chunkStr;
        streamArrivalTimes.push({ ms: Date.now() - t0, len: chunkStr.length });
      }
      assert.ok(streamArrivalTimes[0].ms < 140, `expected first live chunk <140ms, got ${streamArrivalTimes[0].ms}ms`);
      assert.ok(streamArrivalTimes.length >= 3, `expected progressive chunk arrivals, got ${streamArrivalTimes.length}`);
      const events = raw
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)));
      const fullContent = events.map((c) => c.choices?.[0]?.delta?.content || "").join("");
      assert.equal(fullContent, "Let me check the config.");
      assert.ok(!fullContent.includes("<tool_call>"), "must NEVER leak <tool_call> into delta.content");
      const tcArgs = events
        .flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])
        .map((t) => t.function?.arguments || "")
        .join("");
      assert.deepEqual(JSON.parse(tcArgs), { p: "cfg.json" });
    } finally {
      srv.close();
      fs.rmSync(tmpSse, { recursive: true, force: true });
    }
  });

  await test("HTTP: Multi-Conversation Concurrent Prefix Reuse on 1 single Google account + mid-convo system message", async () => {
    const tmpMulti = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-multiconv-"));
    const seenInputs = [];
    const multiPool = {
      get() {
        return {
          accountName: "main",
          chat: {
            hasLiveNavGen: (g) => g > 0,
          },
          async runTask(input) {
            seenInputs.push(input);
            const idx = seenInputs.length;
            await new Promise((r) => setTimeout(r, 40));
            return {
              ok: true,
              text: `ANS_${idx}`,
              usage: { prompt_tokens: 10, output_tokens: 2, total_tokens: 12 },
              chat_url: input.chat_url || `https://aistudio.google.com/prompts/conv_${idx}`,
              nav_gen: idx,
              slot_id: idx % 2,
            };
          },
        };
      },
    };
    const singleAccRegistry = {
      list: () => ({ google: { accounts: [{ name: "main" }] }, chatgpt: { accounts: [{ name: "main" }] } }),
    };
    const rtr = oai.createOpenAIRouter({ userDataDir: tmpMulti, pool: multiPool, registry: singleAccRegistry, readJsonBody, port: 0 });
    const key = rtr.store.ensureKey();
    const srv = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv.listen(0, "127.0.0.1", res));
    const p = srv.address().port;
    const post = async (messages) => {
      const res = await fetch(`http://127.0.0.1:${p}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "aistudio/neon", messages }),
      });
      return { status: res.status, reused: res.headers.get("x-aiws-reused"), json: await res.json() };
    };
    try {
      const [botA1, botB1] = await Promise.all([
        post([{ role: "system", content: "Bot A sys" }, { role: "user", content: "Bot A turn 1" }]),
        post([{ role: "system", content: "Bot B sys" }, { role: "user", content: "Bot B turn 1" }]),
      ]);
      assert.equal(botA1.status, 200);
      assert.equal(botB1.status, 200);

      const [botA2, botB2] = await Promise.all([
        post([
          { role: "system", content: "Bot A sys" },
          { role: "user", content: "Bot A turn 1" },
          { role: "assistant", content: botA1.json.choices[0].message.content },
          { role: "system", content: "Mid-conversation reminder injected by coding agent" },
          { role: "user", content: "Bot A turn 2" },
        ]),
        post([
          { role: "system", content: "Bot B sys" },
          { role: "user", content: "Bot B turn 1" },
          { role: "assistant", content: botB1.json.choices[0].message.content },
          { role: "user", content: "Bot B turn 2" },
        ]),
      ]);
      assert.equal(botA2.reused, "true", "Bot A Turn 2 must hit Prefix Reuse despite Bot B & mid-convo system message");
      assert.equal(botB2.reused, "true", "Bot B Turn 2 must hit Prefix Reuse on the same 1 account");
    } finally {
      srv.close();
      fs.rmSync(tmpMulti, { recursive: true, force: true });
    }
  });

  await test("HTTP: Bounded Context Rotation (max_reuse_turns), Session Scope Isolation, Single-Account 429 Recovery & 2.5s Deferred SSE 429", async () => {
    const tmpBound = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-oai-bounded-"));
    const runCalls = [];
    let shouldFailNextReuse = false;
    let shouldSlowFail429 = false;
    let neonOnly429 = false;
    const singleAccRegistry = {
      list: () => ({ google: { accounts: [{ name: "main" }] }, chatgpt: { accounts: [{ name: "main" }] } }),
    };
    const boundPool = {
      get(_prov, acc = "main") {
        return {
          accountName: acc || "main",
          chat: { hasLiveNavGen: (g) => g > 0 },
          async runTask(input) {
            runCalls.push(input);
            if (shouldSlowFail429) {
              // Simulate 2.4s cold new_chat load (> old 2.2s flush timer!) before returning 429
              await new Promise((r) => setTimeout(r, 2400));
              return { ok: false, error: "429 quota after cold load", error_code: "QUOTA_EXHAUSTED" };
            }
            if (neonOnly429 && /neon/i.test(String(input.model || ""))) {
              return { ok: false, error: "429 neon TPM limit", error_code: "QUOTA_EXHAUSTED" };
            }
            if (shouldFailNextReuse && input.continue_chat) {
              shouldFailNextReuse = false;
              return { ok: false, error: "429 bloated chat tab", error_code: "QUOTA_EXHAUSTED" };
            }
            const n = runCalls.length;
            return {
              ok: true,
              text: `R_${n}`,
              usage: { prompt_tokens: 10, output_tokens: 2, total_tokens: 12 },
              chat_url: input.continue_chat ? input.chat_url || `https://aistudio.google.com/prompts/tab_${n}` : `https://aistudio.google.com/prompts/tab_${n}`,
              nav_gen: n,
              slot_id: 0,
            };
          },
        };
      },
    };

    const rtr = oai.createOpenAIRouter({
      userDataDir: tmpBound,
      pool: boundPool,
      registry: singleAccRegistry,
      readJsonBody,
      port: 0,
      reuseQuotaResetDelayMs: 20,
    });
    const key = rtr.store.ensureKey();
    rtr.store.setConfig({ max_reuse_turns: 4 }); // 2 rounds per tab (u1+a1 = 2, u2+a2 = 4 -> Round 3 rotates to fresh new_chat!)
    const srv = http.createServer((req, res) => rtr.handleRequest(req, res, (req.url || "/").split("?")[0], { loopbackToken }));
    await new Promise((res) => srv.listen(0, "127.0.0.1", res));
    const p = srv.address().port;

    const callChat = async (body, extraHeaders = {}) => {
      const res = await fetch(`http://127.0.0.1:${p}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, headers: res.headers, text, json };
    };

    try {
      // 1. Bounded chat rotation at max_reuse_turns = 4, then seamlessly reuses the NEW rotated tab on Round 4!
      const msgs = [{ role: "user", content: "Turn 1" }];
      const t1 = await callChat({ model: "aistudio/neon", messages: msgs });
      assert.equal(t1.headers.get("x-aiws-reused"), "false");
      msgs.push({ role: "assistant", content: t1.json.choices[0].message.content }, { role: "user", content: "Turn 2" });

      const t2 = await callChat({ model: "aistudio/neon", messages: msgs });
      assert.equal(t2.headers.get("x-aiws-reused"), "true", "Round 2 (tabTurns 2 < 4) must reuse Tab 1");
      msgs.push({ role: "assistant", content: t2.json.choices[0].message.content }, { role: "user", content: "Turn 3" });

      const t3 = await callChat({ model: "aistudio/neon", messages: msgs });
      assert.equal(t3.headers.get("x-aiws-reused"), "false", "Round 3 (tabTurns 4 >= 4) MUST rotate to fresh new_chat Tab 2!");
      assert.equal(Boolean(runCalls[runCalls.length - 1].continue_chat), false);
      msgs.push({ role: "assistant", content: t3.json.choices[0].message.content }, { role: "user", content: "Turn 4" });

      const t4 = await callChat({ model: "aistudio/neon", messages: msgs });
      assert.equal(t4.headers.get("x-aiws-reused"), "true", "Round 4 must reuse freshly rotated Tab 2!");

      // 2. Session Scope Isolation: different prompt_cache_key / X-Session-Id must NOT merge into the same chat tab
      const sA1 = await callChat({ model: "aistudio/neon", prompt_cache_key: "sess-A", messages: [{ role: "user", content: "Same start" }] });
      const sB2 = await callChat({
        model: "aistudio/neon",
        prompt_cache_key: "sess-B",
        messages: [
          { role: "user", content: "Same start" },
          { role: "assistant", content: sA1.json.choices[0].message.content },
          { role: "user", content: "Follow up from B" },
        ],
      });
      assert.equal(sB2.headers.get("x-aiws-reused"), "false", "sess-B must never merge into sess-A's chat tab");

      // 3. Single-Account Reuse 429 Self-Healing: if continue_chat hits 429 on single account, drops bloated tab & retries fresh new_chat!
      shouldFailNextReuse = true;
      const sA2 = await callChat({
        model: "aistudio/neon",
        prompt_cache_key: "sess-A",
        messages: [
          { role: "user", content: "Same start" },
          { role: "assistant", content: sA1.json.choices[0].message.content },
          { role: "user", content: "Follow up from A after tab 429" },
        ],
      });
      assert.equal(sA2.status, 200);
      assert.equal(sA2.headers.get("x-aiws-reused"), "false", "must recover via fresh new_chat when reused tab 429s");

      // 4. Deferred SSE 429 after 2.4s cold load MUST return real HTTP 429 (not HTTP 200 mid-stream error!)
      //    AND single-account soft cooldown must NOT lock out the next request once upstream recovers!
      shouldSlowFail429 = true;
      const slow429 = await callChat({
        model: "aistudio/neon",
        stream: true,
        messages: [{ role: "user", content: "Cold load 429 test" }],
      });
      shouldSlowFail429 = false;
      assert.equal(slow429.status, 429, "2.4s cold-load 429 on stream:true must still return real HTTP 429 for Pi retry!");
      assert.equal(slow429.json.error.code, "rate_limit_exceeded");

      // Immediately after 429 (while main:gemini-4-neon is in 60s soft cooldown), next call on single account STILL tries main and succeeds!
      const recovered = await callChat({
        model: "aistudio/neon",
        stream: true,
        messages: [{ role: "user", content: "Immediate recovery on single account" }],
      });
      assert.equal(recovered.status, 200, "single-account soft cooldown must NEVER deadlock main when upstream recovers!");

      // 5. Same-account cross-model fallback (X-AI-Fallback: aistudio/carbon) when aistudio/neon hits 429
      neonOnly429 = true;
      const fbCarbon = await callChat(
        { model: "aistudio/neon", messages: [{ role: "user", content: "Fallback to carbon on same account" }] },
        { "X-AI-Fallback": "aistudio/carbon" }
      );
      neonOnly429 = false;
      assert.equal(fbCarbon.status, 200);
      assert.equal(fbCarbon.headers.get("x-aiws-provider"), "aistudio");
      assert.equal(fbCarbon.headers.get("x-aiws-model-used"), "aistudio/gemini-4-carbon");

      // 6. Automatic Daily Per-Model Quota Failover (Google 100 RPD `generate_requests_per_model_per_user`)
      //    skips dead `neon` in 0ms on subsequent turns AND keeps Prefix Reuse working on sibling `gemini-helium`!
      const callsBeforeDaily = runCalls.length;
      let neonDailyExhausted = true;
      const origGet = boundPool.get;
      boundPool.get = (_prov, acc = "main") => {
        const base = origGet(_prov, acc);
        return {
          ...base,
          async runTask(input) {
            if (neonDailyExhausted && /neon/i.test(String(input.model || ""))) {
              runCalls.push(input);
              return {
                ok: false,
                error: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_model_per_user, limit: 100, model: gemini-4-neon, description: Generate content requests per user per day limit exceeded.",
                error_code: "QUOTA_EXHAUSTED",
                daily_quota: true,
              };
            }
            return base.runTask(input);
          },
        };
      };

      const d1 = await callChat({
        model: "aistudio/neon",
        prompt_cache_key: "daily-sess",
        messages: [{ role: "user", content: "Daily failover turn 1" }],
      });
      assert.equal(d1.status, 200);
      assert.equal(d1.headers.get("x-aiws-model-used"), "aistudio/gemini-3.1-pro-preview");
      assert.equal(d1.headers.get("x-aiws-fallback-reason"), "daily_model_quota");

      const callsAfterD1 = runCalls.length;
      const d2 = await callChat({
        model: "aistudio/neon",
        prompt_cache_key: "daily-sess",
        messages: [
          { role: "user", content: "Daily failover turn 1" },
          { role: "assistant", content: d1.json.choices[0].message.content },
          { role: "user", content: "Daily failover turn 2" },
        ],
      });
      assert.equal(d2.status, 200);
      assert.equal(d2.headers.get("x-aiws-model-used"), "aistudio/gemini-3.1-pro-preview");
      assert.equal(d2.headers.get("x-aiws-fallback-reason"), "daily_model_quota_cached");
      assert.equal(d2.headers.get("x-aiws-reused"), "true", "Turn 2 during daily failover MUST hit Prefix Reuse on gemini-3.1-pro-preview!");
      assert.equal(runCalls.length - callsAfterD1, 1, "Turn 2 MUST skip dead neon completely (only 1 call directly to gemini-3.1-pro-preview)!");
      void callsBeforeDaily;
    } finally {
      srv.close();
      fs.rmSync(tmpBound, { recursive: true, force: true });
    }
  });
} finally {
  server.close();
  fs.rmSync(tmpUserData, { recursive: true, force: true });
}

console.log(`\nUnit suite finished: ${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);

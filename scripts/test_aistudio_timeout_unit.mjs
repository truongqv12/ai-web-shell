import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { AIStudioChat } = require("../src/providers/aistudio_chat_manager.js");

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

function makeFakeSlot() {
  const wc = new EventEmitter();
  wc.getURL = () => "https://aistudio.google.com/prompts/1fakeChatUrlId1234567890";
  const slot = {
    slotId: 0,
    busy: false,
    navGen: 1,
    lastChatUrl: "",
    appliedSettings: null,
    lastUsedAt: Date.now(),
    turnsCompleted: 0,
    _rpcListeners: new Set(),
    win: { webContents: wc },
    isAlive: () => true,
    currentUrl: () => wc.getURL(),
    ensureWindow: () => slot.win,
    ensureStreamHook: async () => {},
    abortActiveRpc: async () => true,
    dispose: async () => {},
    emitRpc(ev) {
      for (const fn of [...this._rpcListeners]) fn(ev);
    },
  };
  return slot;
}

await test("AIStudioChat: collect timeout keeps background RPC alive and reports live progress, then 2nd collect recovers full answer", async () => {
  const owner = { accountName: "main", partitionName: "persist:gemini", totalJobsCompleted: 0, lastActivityAt: 0 };
  const chat = new AIStudioChat(owner);
  const slot = makeFakeSlot();

  // Stub slot acquisition and _attemptOnSlot so we test real submit/collect/_captureStreamingRpc wiring
  chat._acquireSlot = async () => slot;
  chat._releaseSlot = () => {};
  chat._attemptOnSlot = async (s, opts, _attemptNo, state) => {
    assert.ok(opts.rpcTimeoutMs >= 900_000, `expected decoupled rpcTimeoutMs >= 900000, got ${opts.rpcTimeoutMs}`);
    state.phase = "generating";
    state.progress = {
      rpc_started: false,
      rpc_started_at: null,
      last_chunk_at: null,
      chunks_received: 0,
      thought_chars: 0,
      text_chars: 0,
      last_status: 0,
    };
    const cap = await chat._captureStreamingRpc(
      s,
      "generate",
      async () => {
        setTimeout(() => {
          s.emitRpc({ type: "start", kind: "generate", rpcId: "rpc_1", tier: "TIER2" });
          // First chunk: thought tokens arriving at 200ms
          s.emitRpc({
            type: "chunk",
            kind: "generate",
            rpcId: "rpc_1",
            status: 200,
            delta: '[[[[[[[[null,"Thinking deeply about image...",null,null,null,null,null,null,null,null,null,null,1]],"model"]]],null,[100,null,120,null,null,null,null,null,null,20]]',
          });
        }, 200);
        // Final chunk arriving at 1500ms (AFTER 1s collect timeout!)
        setTimeout(() => {
          s.emitRpc({
            type: "chunk",
            kind: "generate",
            rpcId: "rpc_1",
            status: 200,
            delta: ',[[[[[[null,"Final QA verdict: PASS 92/100"]],"model"],1]],null,[100,8,128,null,null,null,null,null,null,20],null,null,null,null,"v1_resp"]]]',
          });
          s.emitRpc({ type: "end", kind: "generate", rpcId: "rpc_1", status: 200 });
        }, 1500);
      },
      opts.rpcTimeoutMs,
      { progress: state.progress }
    );
    return {
      text: cap.parsed.text,
      thoughts: cap.parsed.thoughts,
      usage: cap.parsed.usage,
      finish_reason: cap.parsed.finish_reason,
      chat_url: s.currentUrl(),
      nav_gen: 1,
      slot_id: 0,
    };
  };

  // Call run() with short 1s collect timeout — should NOT kill the RPC!
  const first = await chat.run({ prompt: "Check image", model: "carbon", timeout_sec: 1 });
  assert.equal(first.ok, false);
  assert.equal(first.timed_out, true);
  assert.equal(first.status, "in_progress");
  assert.equal(first.rpc_timeout_sec, 900);
  assert.equal(first.progress.rpc_started, true);
  assert.ok(first.progress.chunks_received >= 1, `expected chunks_received >= 1, got ${first.progress.chunks_received}`);
  assert.ok(first.progress.thought_chars > 0, `expected thought_chars > 0, got ${first.progress.thought_chars}`);

  // listJobs() should also report live progress
  const jobs = chat.listJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].progress.rpc_started, true);
  assert.ok(jobs[0].progress.thought_chars > 0);

  // Resume via 2nd collect() — should get the completed answer!
  const second = await chat.collect({ job_id: first.job_id, timeout_sec: 5 });
  assert.equal(second.ok, true);
  assert.equal(second.text, "Final QA verdict: PASS 92/100");
  assert.match(second.thoughts, /Thinking deeply/);
});

await test("AIStudioChat: explicit rpc_timeout_sec is honored and AISTUDIO_RPC_TIMEOUT reports progress diagnostics", async () => {
  const owner = { accountName: "main", partitionName: "persist:gemini", totalJobsCompleted: 0, lastActivityAt: 0 };
  const chat = new AIStudioChat(owner);
  const slot = makeFakeSlot();

  // Direct _captureStreamingRpc short timeout test (250ms) with 1 thought chunk before hanging
  const progress = {
    rpc_started: false,
    rpc_started_at: null,
    last_chunk_at: null,
    chunks_received: 0,
    thought_chars: 0,
    text_chars: 0,
    last_status: 0,
  };

  let caught = null;
  try {
    await chat._captureStreamingRpc(
      slot,
      "generate",
      async () => {
        slot.emitRpc({ type: "start", kind: "generate", rpcId: "rpc_hang", tier: "TIER2" });
        slot.emitRpc({
          type: "chunk",
          kind: "generate",
          rpcId: "rpc_hang",
          status: 200,
          delta: '[[[[[[[[null,"Partial thought",null,null,null,null,null,null,null,null,null,null,1]],"model"]]],null,[100,null,120,null,null,null,null,null,null,20]]',
        });
      },
      250,
      { progress }
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "expected AISTUDIO_RPC_TIMEOUT");
  assert.equal(caught.code, "AISTUDIO_RPC_TIMEOUT");
  assert.equal(caught.retryable, false);
  assert.match(caught.message, /rpc_started=true/);
  assert.match(caught.message, /chunks=1/);
  assert.match(caught.message, /thought_chars=15/);
});

console.log(`\nAI Studio timeout unit suite finished: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

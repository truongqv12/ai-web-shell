import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  splitTextIntoTtsScenes,
  classifyTtsError,
  runBatchTtsSpec,
} = require("../src/tts_runner.js");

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

function makeSilentWav(durationSec = 0.5, sampleRate = 24000) {
  const numSamples = Math.max(100, Math.round(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

await test("splitTextIntoTtsScenes: packs ~90-word paragraphs into ~180-word scenes with zero word loss", () => {
  const para =
    "Một buổi tối thật yên, pha một tách trà ấm rồi tự hỏi lòng mình xem suốt một năm qua bao nhiêu thời gian bạn sống cho điều bạn thật sự muốn. Có những mệt mỏi không đến từ việc nặng mà đến từ việc luôn phải đóng vai mình ổn khi bên trong đã cạn sạch pin từ lâu rồi. Hãy thử dừng lại, hít một hơi thật sâu và lắng nghe nhịp thở của chính mình mỗi ngày để tìm lại sự bình yên vốn có.";
  // ~87 words, ~395 chars per paragraph -> 10 paragraphs = ~870 words -> should pack into 5 scenes (2 paras/scene)
  const full = Array.from({ length: 10 }, (_, i) => `Phần ${i + 1}. ${para}`).join("\n\n");
  const scenes = splitTextIntoTtsScenes(full, { maxWords: 185, maxChars: 950, pauseAfterMs: 400 });
  assert.equal(scenes.length, 5, `expected 5 packed scenes, got ${scenes.length}`);
  const origWords = full.trim().split(/\s+/).length;
  const chunkedWords = scenes.map((s) => s.text).join(" ").trim().split(/\s+/).length;
  assert.equal(chunkedWords, origWords, "word count must match 100%");
  for (const s of scenes) {
    assert.ok(s.word_count <= 185 && s.char_count <= 950);
    assert.equal(s.pause_after_ms, 400);
  }
});

await test("splitTextIntoTtsScenes: splits oversized run-on sentence by word boundary", () => {
  const longRunOn = Array.from({ length: 260 }, (_, i) => `tu${i}`).join(" ");
  const scenes = splitTextIntoTtsScenes(longRunOn, { maxWords: 100, maxChars: 950 });
  assert.equal(scenes.length, 3);
  assert.equal(scenes.map((s) => s.text).join(" "), longRunOn);
});

await test("classifyTtsError: distinguishes quota, auth, and transient errors", () => {
  assert.equal(classifyTtsError(new Error("AISTUDIO_TTS_ERROR: quota exceeded (429)")), "quota");
  assert.equal(classifyTtsError(new Error("RESOURCE_EXHAUSTED: daily limit reached")), "quota");
  assert.equal(classifyTtsError(new Error("AUTH_REQUIRED: Google session not signed in")), "auth");
  assert.equal(classifyTtsError(new Error("AI Studio TTS timed out after 180s")), "transient");
});

await test("runBatchTtsSpec: retries transient timeout and succeeds on same account", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-tts-retry-"));
  try {
    let calls = 0;
    const res = await runBatchTtsSpec({
      spec: {
        episode_id: "ep_retry",
        provider: "aistudio",
        scenes: [
          { id: "s01", text: "Đoạn một." },
          { id: "s02", text: "Đoạn hai." },
        ],
      },
      baseOutDir: tmpDir,
      cooldownSec: 0,
      accounts: ["main"],
      maxRetries: 2,
      retryBaseMs: 0,
      quotaBackoffMs: 0,
      callProviderTts: async (_prov, payload, acc) => {
        calls++;
        if (calls === 2) throw new Error("AI Studio TTS timed out after 180s");
        const wav = makeSilentWav(0.4);
        fs.writeFileSync(payload.output_path, wav);
        return { ok: true, account: acc, file_path: payload.output_path, bytes: wav.length, duration_sec: 0.4, elapsed_ms: 10 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.scenes_rendered, 2);
    assert.equal(res.retries_used, 1);
    assert.equal(res.rotations, 0);
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("runBatchTtsSpec: auto-rotates to 2nd Google account on 429 quota without losing cache", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-tts-rot-"));
  try {
    const trace = [];
    const res = await runBatchTtsSpec({
      spec: {
        episode_id: "ep_rotate",
        provider: "aistudio",
        scenes: [
          { id: "s01", text: "Đoạn một." },
          { id: "s02", text: "Đoạn hai." },
          { id: "s03", text: "Đoạn ba." },
        ],
      },
      baseOutDir: tmpDir,
      cooldownSec: 0,
      accounts: ["main", "alt"],
      maxRetries: 1,
      retryBaseMs: 0,
      quotaBackoffMs: 0,
      callProviderTts: async (_prov, payload, acc) => {
        trace.push(`${path.basename(payload.output_path)}@${acc}`);
        if (acc === "main" && payload.output_path.endsWith("s02.wav")) {
          throw new Error("AISTUDIO_TTS_ERROR: You exceeded your current quota (429)");
        }
        const wav = makeSilentWav(0.5);
        fs.writeFileSync(payload.output_path, wav);
        return { ok: true, account: acc, file_path: payload.output_path, bytes: wav.length, duration_sec: 0.5, elapsed_ms: 12 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.scenes_rendered, 3);
    assert.equal(res.rotations, 1);
    assert.deepEqual(res.accounts_used, ["main", "alt"]);
    assert.deepEqual(trace, ["s01.wav@main", "s02.wav@main", "s02.wav@alt", "s03.wav@alt"]);
    assert.equal(res.scenes[0].account, "main");
    assert.equal(res.scenes[1].account, "alt");
    assert.equal(res.scenes[2].account, "alt");

    // Re-run with cache -> 0 new renders (all 3 cached regardless of account rotation!)
    let secondRunCalls = 0;
    const res2 = await runBatchTtsSpec({
      spec: {
        episode_id: "ep_rotate",
        provider: "aistudio",
        scenes: [
          { id: "s01", text: "Đoạn một." },
          { id: "s02", text: "Đoạn hai." },
          { id: "s03", text: "Đoạn ba." },
        ],
      },
      baseOutDir: tmpDir,
      cooldownSec: 0,
      accounts: ["main"],
      retryBaseMs: 0,
      quotaBackoffMs: 0,
      callProviderTts: async () => {
        secondRunCalls++;
        throw new Error("should not be called on full cache hit");
      },
    });
    assert.equal(secondRunCalls, 0);
    assert.equal(res2.scenes_cached, 3);
    assert.equal(res2.scenes_rendered, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("runBatchTtsSpec: reports resumable cache hint when all accounts hit quota", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-tts-exhaust-"));
  try {
    let errMsg = "";
    try {
      await runBatchTtsSpec({
        spec: {
          episode_id: "ep_exhaust",
          provider: "aistudio",
          scenes: [
            { id: "s01", text: "Đoạn một." },
            { id: "s02", text: "Đoạn hai." },
          ],
        },
        baseOutDir: tmpDir,
        cooldownSec: 0,
        accounts: ["main"],
        retryBaseMs: 0,
        quotaBackoffMs: 0,
        callProviderTts: async (_prov, payload, acc) => {
          if (payload.output_path.endsWith("s01.wav")) {
            const wav = makeSilentWav(0.5);
            fs.writeFileSync(payload.output_path, wav);
            return { ok: true, account: acc, file_path: payload.output_path, bytes: wav.length, duration_sec: 0.5 };
          }
          throw new Error("RESOURCE_EXHAUSTED: 429 daily limit");
        },
      });
    } catch (e) {
      errMsg = e.message;
    }
    assert.match(errMsg, /TTS quota error at s02 \(2\/2\)/);
    assert.match(errMsg, /1\/2 scenes cached/);
    assert.match(errMsg, /re-run the same command to resume/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nTTS unit suite finished: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

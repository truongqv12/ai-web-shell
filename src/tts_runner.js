const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256Short(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex").slice(0, 16);
}

function readWavDurationSec(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 44) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WAVE") return null;
    let byteRate = 0;
    let dataSize = 0;
    let off = 12;
    while (off + 8 <= buf.length) {
      const id = buf.subarray(off, off + 4).toString("ascii");
      const size = buf.readUInt32LE(off + 4);
      if (id === "fmt " && off + 24 <= buf.length) {
        const audioFormat = buf.readUInt16LE(off + 8);
        const channels = buf.readUInt16LE(off + 10);
        const sampleRate = buf.readUInt32LE(off + 12);
        const hdrByteRate = buf.readUInt32LE(off + 16);
        const bitsPerSample = buf.readUInt16LE(off + 22);
        byteRate =
          audioFormat === 1 && channels > 0 && sampleRate > 0 && bitsPerSample > 0
            ? sampleRate * channels * (bitsPerSample / 8)
            : hdrByteRate;
      } else if (id === "data") dataSize = size;
      off += 8 + size + (size % 2);
    }
    if (byteRate > 0 && dataSize > 0) return Math.round((dataSize / byteRate) * 100) / 100;
  } catch {}
  return null;
}

function probeAudioDurationSec(filePath) {
  const wavDur = readWavDurationSec(filePath);
  if (wavDur !== null) return wavDur;
  try {
    const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath], {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 8000,
    });
    if (r.status === 0) {
      const n = Number(String(r.stdout || "").trim());
      if (Number.isFinite(n) && n > 0) return Math.round(n * 100) / 100;
    }
  } catch {}
  return null;
}

function hasFfmpeg() {
  try {
    const r = spawnSync("ffmpeg", ["-version"], { encoding: "utf-8", windowsHide: true, timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

function concatScenesWithFfmpeg(sceneEntries, outDir, { loudnorm = false } = {}) {
  if (!hasFfmpeg() || sceneEntries.length === 0) return null;
  const masterName = loudnorm ? "master_lufs14.wav" : "master.wav";
  const masterPath = path.join(outDir, masterName);

  // Build filter_complex: resample every scene to uniform 24kHz mono/stereo PCM + insert exact pause_after_ms silence
  const args = ["-y"];
  const filterParts = [];
  const concatInputs = [];
  let inIdx = 0;

  for (let i = 0; i < sceneEntries.length; i++) {
    const sc = sceneEntries[i];
    args.push("-i", sc.file_path);
    filterParts.push(`[${inIdx}:a]aresample=24000,aformat=sample_fmts=s16:channel_layouts=mono[a${i}]`);
    concatInputs.push(`[a${i}]`);
    inIdx++;

    const pauseMs = Math.max(0, Number(sc.pause_after_ms || 0));
    if (pauseMs > 0 && i < sceneEntries.length - 1) {
      const pauseSec = (pauseMs / 1000).toFixed(3);
      filterParts.push(`anullsrc=r=24000:cl=mono,atrim=duration=${pauseSec}[p${i}]`);
      concatInputs.push(`[p${i}]`);
    }
  }

  let graph = `${filterParts.join(";")};${concatInputs.join("")}concat=n=${concatInputs.length}:v=0:a=1[joined]`;
  let finalLabel = "[joined]";
  if (loudnorm) {
    graph += `;[joined]loudnorm=I=-14:TP=-1.5:LRA=11[norm]`;
    finalLabel = "[norm]";
  }

  args.push("-filter_complex", graph, "-map", finalLabel, "-c:a", "pcm_s16le", "-ar", "24000", masterPath);
  const res = spawnSync("ffmpeg", args, { encoding: "utf-8", windowsHide: true, timeout: 120000 });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || "ffmpeg failed").slice(-400) };
  }
  return {
    ok: true,
    file_path: masterPath,
    loudnorm: Boolean(loudnorm),
    bytes: fs.statSync(masterPath).size,
    duration_sec: probeAudioDurationSec(masterPath),
  };
}

function sanitizeId(raw, fallback) {
  const s = String(raw || fallback || "scene").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || fallback || "scene";
}

function countWords(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Split long UTF-8 text into balanced TTS scenes (default ~180 words / ~950 chars ≈ 45-55s WAV)
 * without cutting mid-sentence or dropping words. Pairs shorter paragraphs together so AI Studio
 * quota is not burned on tiny fragments.
 */
function splitTextIntoTtsScenes(rawText, { maxWords = 180, maxChars = 950, pauseAfterMs = 450 } = {}) {
  const safeMaxWords = Math.max(30, Math.floor(Number(maxWords) || 180));
  const safeMaxChars = Math.max(180, Math.floor(Number(maxChars) || 950));
  const safePause = Math.max(0, Math.floor(Number(pauseAfterMs) ?? 450));
  const cleaned = String(rawText || "").replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];

  const paragraphs = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const units = [];
  for (const para of paragraphs) {
    if (countWords(para) <= safeMaxWords && para.length <= safeMaxChars) {
      units.push(para);
      continue;
    }
    const sentences = para.match(/[^.!?…;\n]+(?:[.!?…;]+["”'»)\]]*|$)/g) || [para];
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;
      if (countWords(sentence) <= safeMaxWords && sentence.length <= safeMaxChars) {
        units.push(sentence);
        continue;
      }
      const words = sentence.split(/\s+/);
      let piece = "";
      let pieceWords = 0;
      for (const w of words) {
        if (!piece) {
          piece = w;
          pieceWords = 1;
        } else if (pieceWords + 1 <= safeMaxWords && piece.length + 1 + w.length <= safeMaxChars) {
          piece += ` ${w}`;
          pieceWords++;
        } else {
          units.push(piece);
          piece = w;
          pieceWords = 1;
        }
      }
      if (piece) units.push(piece);
    }
  }

  const packed = [];
  let current = "";
  let currentWords = 0;
  for (const unit of units) {
    const uWords = countWords(unit);
    if (!current) {
      current = unit;
      currentWords = uWords;
    } else if (currentWords + uWords <= safeMaxWords && current.length + 1 + unit.length <= safeMaxChars) {
      current += `\n${unit}`;
      currentWords += uWords;
    } else {
      packed.push(current);
      current = unit;
      currentWords = uWords;
    }
  }
  if (current) packed.push(current);

  return packed.map((text, idx) => ({
    id: `scene_${String(idx + 1).padStart(2, "0")}`,
    text,
    pause_after_ms: safePause,
    word_count: countWords(text),
    char_count: text.length,
  }));
}

function classifyTtsError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (/\b429\b|quota|rate\s*limit|too many requests|resource_exhausted|limit exceeded|daily limit|exhausted/i.test(msg)) {
    return "quota";
  }
  if (/AUTH_REQUIRED|\b401\b|\b403\b|sign\s*in|not signed in|login required/i.test(msg)) {
    return "auth";
  }
  return "transient";
}

async function runBatchTtsSpec({
  spec,
  baseOutDir,
  providerOverride,
  voiceOverride,
  langOverride,
  formatOverride,
  loudnorm,
  noCache,
  cooldownSec,
  timeoutSec,
  allowApiKey,
  accounts = [],
  maxRetries = 2,
  retryBaseMs = 5000,
  quotaBackoffMs = 20000,
  callProviderTts,
}) {
  const scenes = Array.isArray(spec?.scenes) ? spec.scenes : [];
  if (scenes.length === 0) throw new Error("TTS script must contain a non-empty 'scenes' array");

  const provider = String(providerOverride || spec.provider || "aistudio").toLowerCase();
  if (!["aistudio", "gemini", "chatgpt"].includes(provider)) {
    throw new Error(`Unsupported TTS provider '${provider}'. Valid: aistudio, gemini, chatgpt`);
  }

  const speakersMap = spec.speakers && typeof spec.speakers === "object" ? spec.speakers : {};
  const defaultLang = langOverride || spec.lang || "vi-VN";
  const defaultFmt = formatOverride || spec.format || (provider === "aistudio" ? "wav" : "mp3");
  const ext = provider === "aistudio" ? "wav" : defaultFmt === "ogg" ? "ogg" : defaultFmt === "aac" ? "aac" : "mp3";
  const cooldownMs = Math.max(0, Number(cooldownSec ?? (provider === "aistudio" ? 4 : provider === "chatgpt" ? 2 : 0.4))) * 1000;
  const resolvedTimeoutSec = Number(timeoutSec || (provider === "aistudio" ? 180 : 90));
  const safeMaxRetries = Math.max(0, Math.floor(Number(maxRetries ?? 2)));
  const safeRetryBaseMs = Math.max(0, Number(retryBaseMs ?? 5000));
  const safeQuotaBackoffMs = Math.max(0, Number(quotaBackoffMs ?? 20000));

  const accountList = [];
  for (const a of Array.isArray(accounts) ? accounts : []) {
    const clean = String(a || "").trim().toLowerCase();
    if (clean && !accountList.includes(clean)) accountList.push(clean);
  }
  if (accountList.length === 0) accountList.push("");

  const scenesDir = path.join(baseOutDir, "scenes");
  fs.mkdirSync(scenesDir, { recursive: true });

  const manifestPath = path.join(baseOutDir, "manifest.json");
  let manifest = { episode_id: spec.episode_id || "tts_output", provider, scenes: {} };
  if (!noCache && fs.existsSync(manifestPath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      if (loaded && typeof loaded.scenes === "object") manifest = { ...manifest, ...loaded };
    } catch {}
  }

  const results = [];
  let renderedCount = 0;
  let cachedCount = 0;
  let retriesUsed = 0;
  let rotations = 0;
  let activeAccountIdx = 0;
  const exhaustedAccounts = new Set();
  const accountsUsed = new Set();

  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const sceneId = sanitizeId(sc.id, `scene_${String(i + 1).padStart(2, "0")}`);
    const sceneOutPath = path.join(scenesDir, `${sceneId}.${ext}`);
    const pauseAfterMs = Number(sc.pause_after_ms ?? spec.default_pause_ms ?? 450);

    let payload;
    let hashKey;

    if (Array.isArray(sc.blocks) && sc.blocks.length > 0 && provider === "aistudio") {
      // Multi-speaker dialog scene inside AI Studio
      const speakerIds = [];
      const mappedBlocks = sc.blocks.map((b) => {
        const spKey = String(b.speaker || "1");
        let slot = speakerIds.indexOf(spKey);
        if (slot === -1) {
          speakerIds.push(spKey);
          slot = speakerIds.length - 1;
        }
        const spCfg = speakersMap[spKey] || {};
        return {
          speaker: slot === 0 ? 1 : 2,
          voice: b.voice || spCfg.voice || "",
          style: b.style || spCfg.default_style || "",
          text: String(b.text || "").trim(),
        };
      });
      const sp1Cfg = speakersMap[speakerIds[0]] || {};
      const sp2Cfg = speakerIds[1] ? speakersMap[speakerIds[1]] || {} : {};
      payload = {
        blocks: mappedBlocks,
        speaker1_voice: mappedBlocks.find((b) => b.speaker === 1 && b.voice)?.voice || sp1Cfg.voice || voiceOverride || "",
        speaker2_voice: mappedBlocks.find((b) => b.speaker === 2 && b.voice)?.voice || sp2Cfg.voice || "",
        output_path: sceneOutPath,
        timeout_sec: resolvedTimeoutSec,
        allow_api_key: Boolean(allowApiKey),
      };
      hashKey = sha256Short({ provider, blocks: mappedBlocks, sp1: payload.speaker1_voice, sp2: payload.speaker2_voice });
    } else {
      const spKey = String(sc.speaker || "");
      const spCfg = speakersMap[spKey] || {};
      const resolvedVoice = voiceOverride || sc.voice || spCfg.voice || (provider === "chatgpt" ? "glimmer" : "");
      const resolvedStyle = [spCfg.default_style, sc.style].filter(Boolean).join(". ");
      const resolvedText = Array.isArray(sc.blocks)
        ? sc.blocks.map((b) => String(b.text || "").trim()).filter(Boolean).join(" ")
        : String(sc.text || "").trim();
      const resolvedLang = sc.lang || spCfg.lang || defaultLang;

      if (!resolvedText) throw new Error(`Scene '${sceneId}' has empty text`);

      if (provider === "aistudio") {
        payload = {
          text: resolvedText,
          voice: resolvedVoice,
          style: resolvedStyle,
          output_path: sceneOutPath,
          timeout_sec: resolvedTimeoutSec,
          allow_api_key: Boolean(allowApiKey),
        };
      } else if (provider === "gemini") {
        payload = {
          text: resolvedText,
          lang: resolvedLang,
          format: ext,
          output_path: sceneOutPath,
        };
      } else {
        payload = {
          text: resolvedText,
          voice: resolvedVoice || "glimmer",
          format: ext,
          output_path: sceneOutPath,
          timeout_sec: resolvedTimeoutSec,
        };
      }
      hashKey = sha256Short({ provider, resolvedVoice, resolvedStyle, resolvedLang, ext, resolvedText });
    }

    const prev = manifest.scenes[sceneId];
    if (!noCache && prev && prev.hash === hashKey && fs.existsSync(sceneOutPath) && fs.statSync(sceneOutPath).size > 500) {
      const dur = probeAudioDurationSec(sceneOutPath) || prev.duration_sec;
      cachedCount++;
      results.push({
        id: sceneId,
        speaker: sc.speaker || null,
        cached: true,
        account: prev.account || null,
        file_path: sceneOutPath,
        bytes: fs.statSync(sceneOutPath).size,
        duration_sec: dur,
        pause_after_ms: pauseAfterMs,
      });
      continue;
    }

    if (renderedCount > 0 && cooldownMs > 0) await delay(cooldownMs);

    // Execute scene with transient retry backoff & automatic multi-account rotation on quota/auth errors
    let res = null;
    let transientAttempt = 0;
    let didQuotaCooldown = false;
    const triedAccounts = [];

    while (true) {
      const currentAccount = accountList[activeAccountIdx] || "";
      if (currentAccount && !triedAccounts.includes(currentAccount)) triedAccounts.push(currentAccount);

      try {
        res = await callProviderTts(provider, payload, currentAccount);
        break;
      } catch (err) {
        const kind = classifyTtsError(err);
        const rawMsg = err instanceof Error ? err.message : String(err || "TTS error");

        const findNextHealthyAccountIdx = () => {
          for (let offset = 1; offset < accountList.length; offset++) {
            const idx = (activeAccountIdx + offset) % accountList.length;
            if (!exhaustedAccounts.has(accountList[idx])) return idx;
          }
          return -1;
        };

        if (kind === "quota" || kind === "auth") {
          exhaustedAccounts.add(currentAccount);
          const nextIdx = findNextHealthyAccountIdx();
          if (nextIdx !== -1) {
            activeAccountIdx = nextIdx;
            rotations++;
            retriesUsed++;
            transientAttempt = 0;
            const rotDelay = Math.min(safeRetryBaseMs, 2000);
            if (rotDelay > 0) await delay(rotDelay);
            continue;
          }
          if (kind === "quota" && !didQuotaCooldown && safeQuotaBackoffMs >= 0) {
            didQuotaCooldown = true;
            retriesUsed++;
            exhaustedAccounts.clear();
            if (safeQuotaBackoffMs > 0) await delay(safeQuotaBackoffMs);
            continue;
          }
          const accLabel = triedAccounts.length > 0 ? triedAccounts.join(", ") : "default";
          throw new Error(
            `TTS ${kind} error at ${sceneId} (${i + 1}/${scenes.length}) on account(s) [${accLabel}]: ${rawMsg}. ` +
              `Progress saved (${renderedCount + cachedCount}/${scenes.length} scenes cached in ${manifestPath}) — re-run the same command to resume.`
          );
        }

        // Transient error (timeout, renderer glitch, network blip)
        if (transientAttempt < safeMaxRetries) {
          transientAttempt++;
          retriesUsed++;
          const waitMs = safeRetryBaseMs * transientAttempt;
          if (waitMs > 0) await delay(waitMs);
          continue;
        }
        const nextIdx = findNextHealthyAccountIdx();
        if (nextIdx !== -1) {
          exhaustedAccounts.add(currentAccount);
          activeAccountIdx = nextIdx;
          rotations++;
          retriesUsed++;
          transientAttempt = 0;
          const rotDelay = Math.min(safeRetryBaseMs, 2000);
          if (rotDelay > 0) await delay(rotDelay);
          continue;
        }
        const accLabel = triedAccounts.length > 0 ? triedAccounts.join(", ") : "default";
        throw new Error(
          `TTS failed at ${sceneId} (${i + 1}/${scenes.length}) after ${transientAttempt + 1} attempts on [${accLabel}]: ${rawMsg}. ` +
            `Progress saved (${renderedCount + cachedCount}/${scenes.length} scenes cached in ${manifestPath}) — re-run the same command to resume.`
        );
      }
    }

    const usedAcc = (res && res.account) || accountList[activeAccountIdx] || null;
    if (usedAcc) accountsUsed.add(usedAcc);
    const dur = res.duration_sec || probeAudioDurationSec(res.file_path || sceneOutPath);
    renderedCount++;

    manifest.scenes[sceneId] = {
      hash: hashKey,
      provider,
      account: usedAcc,
      file_path: res.file_path || sceneOutPath,
      bytes: res.bytes || fs.statSync(sceneOutPath).size,
      duration_sec: dur,
      pause_after_ms: pauseAfterMs,
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");

    results.push({
      id: sceneId,
      speaker: sc.speaker || null,
      cached: false,
      account: usedAcc,
      file_path: res.file_path || sceneOutPath,
      bytes: res.bytes,
      duration_sec: dur,
      pause_after_ms: pauseAfterMs,
      elapsed_ms: res.elapsed_ms,
    });
  }

  // Build timeline.json (ready for Remotion / HyperFrames / FFmpeg)
  let cursor = 0;
  const timeline = results.map((r, idx) => {
    const dur = Number(r.duration_sec || 0);
    const startSec = Math.round(cursor * 100) / 100;
    const endSec = Math.round((cursor + dur) * 100) / 100;
    cursor = endSec + (idx < results.length - 1 ? Number(r.pause_after_ms || 0) / 1000 : 0);
    return {
      id: r.id,
      speaker: r.speaker,
      account: r.account || null,
      file_path: r.file_path,
      start_sec: startSec,
      duration_sec: dur,
      end_sec: endSec,
      pause_after_ms: idx < results.length - 1 ? r.pause_after_ms : 0,
      cached: r.cached,
    };
  });
  const timelinePath = path.join(baseOutDir, "timeline.json");
  fs.writeFileSync(
    timelinePath,
    JSON.stringify({ episode_id: manifest.episode_id, provider, total_duration_sec: Math.round(cursor * 100) / 100, scenes: timeline }, null, 2),
    "utf-8"
  );

  // Auto-concat into master.wav (or master_lufs14.wav if --loudnorm) whenever ffmpeg is available
  const master = concatScenesWithFfmpeg(results, baseOutDir, { loudnorm: Boolean(loudnorm) });

  return {
    ok: true,
    episode_id: manifest.episode_id,
    provider,
    cost_usd: 0,
    scenes_total: results.length,
    scenes_rendered: renderedCount,
    scenes_cached: cachedCount,
    retries_used: retriesUsed,
    rotations,
    accounts_used: [...accountsUsed],
    total_duration_sec: Math.round(cursor * 100) / 100,
    out_dir: baseOutDir,
    manifest_path: manifestPath,
    timeline_path: timelinePath,
    master,
    scenes: results,
  };
}

async function runBatchTtsScript({ scriptPath, outDir, ...rest }) {
  const absScript = path.resolve(scriptPath);
  if (!fs.existsSync(absScript)) throw new Error(`TTS script not found: ${absScript}`);
  const spec = JSON.parse(fs.readFileSync(absScript, "utf-8"));
  const baseOutDir = outDir
    ? path.resolve(outDir)
    : path.join(path.dirname(absScript), sanitizeId(spec.episode_id, path.basename(absScript, path.extname(absScript)) || "tts_output"));
  return runBatchTtsSpec({
    ...rest,
    spec: { ...spec, episode_id: spec.episode_id || path.basename(absScript, path.extname(absScript)) },
    baseOutDir,
  });
}

module.exports = {
  runBatchTtsScript,
  runBatchTtsSpec,
  splitTextIntoTtsScenes,
  classifyTtsError,
  probeAudioDurationSec,
};

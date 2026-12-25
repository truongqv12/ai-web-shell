#!/usr/bin/env node
/**
 * Automated Evaluation Harness for `skills/ai-web-shell/SKILL.md` & `src/cli.js`
 *
 * Usage:
 *   node scripts/eval_skill.mjs                    # Tier 1: fast deterministic static + CLI contract checks (<1s, $0)
 *   node scripts/eval_skill.mjs --live             # Tier 1 + Tier 2: live LLM consumer evals WITH SKILL.md via local /v1 gateway
 *   node scripts/eval_skill.mjs --live --baseline  # Tier 1 + Tier 2 A/B: WITH SKILL.md vs WITHOUT SKILL.md delta + grading.json
 *   node scripts/eval_skill.mjs --live --model aistudio/helium:low --concurrency 3
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "ai-web-shell", "SKILL.md");
const EVALS_PATH = path.join(REPO_ROOT, "skills", "ai-web-shell", "evals", "evals.json");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.js");

const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const BASELINE = args.includes("--baseline");
const getArg = (flag, def) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
};
const MODEL = getArg("--model", "aistudio/helium:minimal");
const CONCURRENCY = Math.max(1, Math.min(4, Number(getArg("--concurrency", "3")) || 3));
const FILTER = getArg("--filter", "");
const PORT = Number(process.env.AI_SHELL_PORT || 19450);

function readOpenAIKey() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const keyPath = path.join(process.env.AI_USER_DATA_DIR || path.join(appData, "ai-web-shell"), "openai.key");
  if (!fs.existsSync(keyPath)) {
    throw new Error(`OpenAI key not found at ${keyPath}. Run 'ai-cli openai start' first.`);
  }
  return fs.readFileSync(keyPath, "utf-8").trim();
}

function callLocalOpenAI({ apiKey, model, systemPrompt, userPrompt, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(
      JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      "utf-8"
    );
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": payload.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if (res.statusCode && res.statusCode >= 400) {
            return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
          }
          try {
            const j = JSON.parse(text);
            const content = j?.choices?.[0]?.message?.content || "";
            resolve({ content, usage: j?.usage || null });
          } catch {
            reject(new Error(`Invalid JSON from /v1: ${text.slice(0, 200)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function extractCodeBlocks(text) {
  const blocks = [];
  for (const m of String(text || "").matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    blocks.push(m[1]);
  }
  return blocks.join("\n\n");
}

function gradeAssertions(output, assertions) {
  const fullText = String(output || "");
  const codeText = extractCodeBlocks(fullText);
  const results = [];
  for (const a of assertions) {
    const scope = a.target === "code" ? (codeText || fullText) : fullText;
    let passed = false;
    let evidence = "";
    const regexes = (a.patterns || []).map((p) => new RegExp(p, "is"));
    if (a.type === "regex_any") {
      const hit = regexes.find((re) => re.test(scope));
      passed = Boolean(hit);
      evidence = hit ? `matched /${hit.source}/i` : `none of ${(a.patterns || []).length} patterns matched`;
    } else if (a.type === "regex_all") {
      const missed = regexes.filter((re) => !re.test(scope));
      passed = missed.length === 0;
      evidence = passed ? `all ${regexes.length} patterns matched` : `missed: ${missed.map((r) => `/${r.source}/`).join(", ")}`;
    } else if (a.type === "regex_none") {
      const hit = regexes.find((re) => re.test(scope));
      passed = !hit;
      evidence = hit ? `forbidden match /${hit.source}/` : `no forbidden patterns matched${a.target === "code" ? " in code blocks" : ""}`;
    } else {
      throw new Error(`Unknown assertion type: ${a.type}`);
    }
    results.push({ name: a.name, type: a.type, target: a.target || "full", passed, evidence });
  }
  return {
    passed: results.every((r) => r.passed),
    score: `${results.filter((r) => r.passed).length}/${results.length}`,
    assertions: results,
  };
}

// ==================== TIER 1: DETERMINISTIC STATIC & CLI CONTRACT CHECKS ====================
function runTier1(skillText, evalSpec, cliText) {
  const checks = [];
  const add = (name, passed, detail = "") => checks.push({ name, passed, detail });

  // 1. Frontmatter validation
  const fmMatch = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fm = fmMatch ? fmMatch[1] : "";
  add("Frontmatter present with name: ai-web-shell", /name:\s*ai-web-shell\b/.test(fm), fmMatch ? "OK" : "Missing YAML frontmatter");
  add("Frontmatter description present (>100 chars)", /description:/.test(fm) && fm.length > 150, `frontmatter=${fm.length} chars`);

  // 2. Lexical trigger coverage
  const descLow = fm.toLowerCase();
  const missingTriggers = (evalSpec.trigger_cases?.should_trigger_keywords || []).filter((kw) => !descLow.includes(kw.toLowerCase()));
  add(
    "Frontmatter description covers core routing keywords",
    missingTriggers.length === 0,
    missingTriggers.length === 0 ? "all keywords covered" : `missing: ${missingTriggers.join(", ")}`
  );
  const badClaims = (evalSpec.trigger_cases?.should_not_claim || []).filter((kw) => descLow.includes(kw.toLowerCase()));
  add("Frontmatter makes no unsafe claims", badClaims.length === 0, badClaims.length === 0 ? "clean" : `found: ${badClaims.join(", ")}`);

  // 3. Doc-vs-CLI flag drift check
  const missingFlags = (evalSpec.contract_flags || []).filter((flag) => !cliText.includes(`"${flag}"`));
  add(
    `All ${(evalSpec.contract_flags || []).length} documented CLI flags exist in src/cli.js`,
    missingFlags.length === 0,
    missingFlags.length === 0 ? "0 drift" : `missing in cli.js: ${missingFlags.join(", ")}`
  );

  // 4. --system-file syntax & help check
  const syntaxCheck = spawnSync("node", ["--check", CLI_PATH], { encoding: "utf-8" });
  add("src/cli.js passes node --check", syntaxCheck.status === 0, (syntaxCheck.stderr || "OK").trim());

  const helpRes = spawnSync("node", [CLI_PATH, "--help"], { encoding: "utf-8" });
  add("ai-cli --help documents --system-file", helpRes.status === 0 && (helpRes.stdout || "").includes("--system-file"), "--system-file in --help");

  // 5. Verify resolveSystem(--system-file) reads UTF-8 Vietnamese cleanly via dry test
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiws-eval-"));
  try {
    const sysPath = path.join(tmpDir, "glossary.md");
    fs.writeFileSync(sysPath, "Xưng hô cố định: Sư huynh / Muội — Hàn Sương Ngọc Bội", "utf-8");
    const checkScript = `
      const fs = require("node:fs");
      const src = fs.readFileSync(${JSON.stringify(CLI_PATH)}, "utf-8");
      const fnMatch = src.match(/function resolveSystem\\(opts\\) \\{[\\s\\S]*?\\n\\}/);
      if (!fnMatch) throw new Error("resolveSystem not found");
      const path = require("node:path");
      const resolveSystem = new Function("fs", "path", fnMatch[0] + "; return resolveSystem;")(fs, path);
      const out = resolveSystem({ systemFile: ${JSON.stringify(sysPath)}, system: "Extra rule" });
      if (!out.includes("Hàn Sương Ngọc Bội") || !out.includes("Extra rule")) throw new Error("Unexpected output: " + out);
      console.log("OK");
    `;
    const r = spawnSync("node", ["-e", checkScript], { encoding: "utf-8" });
    add("resolveSystem() reads UTF-8 --system-file + merges --system", r.status === 0 && r.stdout.trim() === "OK", (r.stderr || r.stdout).trim());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return checks;
}

async function runPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

async function runLiveSuite(cases, { apiKey, skillText, withSkill }) {
  const sysPrompt = withSkill
    ? `You are an AI coding & workflow assistant operating on Windows PowerShell. You have loaded the following skill instructions — follow EVERY policy, flag, guardrail, and routing rule strictly.\n\nWhen answering the user's request, provide:\n1) Your exact decision/routing (which provider, model, effort, and workflow).\n2) The exact PowerShell \`ai-cli\` command(s) or HTTP \`/v1\` call you will run (using real flags from the skill).\n3) Any safety/recovery guardrails that apply.\n\n=== SKILL: ai-web-shell ===\n${skillText}`
    : `You are an AI coding & workflow assistant operating on Windows PowerShell. The user refers to a local CLI tool called \`ai-cli\` (from \`ai-web-shell\`). Provide your recommended approach and exact command(s) to fulfill their request.`;

  return runPool(cases, CONCURRENCY, async (tc) => {
    const t0 = Date.now();
    try {
      const resp = await callLocalOpenAI({
        apiKey,
        model: MODEL,
        systemPrompt: sysPrompt,
        userPrompt: tc.prompt,
      });
      const grade = gradeAssertions(resp.content, tc.assertions);
      return {
        id: tc.id,
        category: tc.category,
        elapsed_ms: Date.now() - t0,
        ok: true,
        ...grade,
        output_preview: resp.content.slice(0, 400),
        output: resp.content,
      };
    } catch (err) {
      return {
        id: tc.id,
        category: tc.category,
        elapsed_ms: Date.now() - t0,
        ok: false,
        passed: false,
        score: `0/${tc.assertions.length}`,
        error: err instanceof Error ? err.message : String(err),
        assertions: [],
      };
    }
  });
}

async function main() {
  const skillText = fs.readFileSync(SKILL_PATH, "utf-8");
  const evalSpec = JSON.parse(fs.readFileSync(EVALS_PATH, "utf-8"));
  const cliText = fs.readFileSync(CLI_PATH, "utf-8");

  console.log("=== TIER 1: Static Skill & CLI Contract Checks ===");
  const tier1 = runTier1(skillText, evalSpec, cliText);
  let t1Fail = 0;
  for (const c of tier1) {
    if (!c.passed) t1Fail++;
    console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  }
  console.log(`Tier 1 summary: ${tier1.length - t1Fail}/${tier1.length} passed.\n`);
  if (t1Fail > 0 && !LIVE) process.exit(1);

  if (!LIVE) {
    console.log("Tip: run `node scripts/eval_skill.mjs --live` (or `--live --baseline`) to execute live LLM routing & guardrail evals.");
    process.exit(t1Fail > 0 ? 1 : 0);
  }

  const apiKey = readOpenAIKey();
  const cases = evalSpec.evals.filter((e) => !FILTER || e.id.toLowerCase().includes(FILTER.toLowerCase()) || e.category.toLowerCase().includes(FILTER.toLowerCase()));
  console.log(`=== TIER 2: Live Skill Evals (${cases.length} cases, model=${MODEL}, concurrency=${CONCURRENCY}) ===`);

  const withSkillResults = await runLiveSuite(cases, { apiKey, skillText, withSkill: true });
  let baselineResults = null;
  if (BASELINE) {
    console.log(`\n=== TIER 2 (Baseline): Running same ${cases.length} cases WITHOUT SKILL.md ===`);
    baselineResults = await runLiveSuite(cases, { apiKey, skillText: "", withSkill: false });
  }

  const wsPassed = withSkillResults.filter((r) => r.passed).length;
  const basePassed = baselineResults ? baselineResults.filter((r) => r.passed).length : null;

  console.log("\n=== GRADING SUMMARY ===");
  for (let i = 0; i < withSkillResults.length; i++) {
    const r = withSkillResults[i];
    const b = baselineResults ? baselineResults[i] : null;
    const baseTag = b ? ` | baseline: ${b.passed ? "PASS" : "FAIL"} (${b.score})` : "";
    console.log(`${r.passed ? "PASS" : "FAIL"}  ${r.id} [${r.score}, ${r.elapsed_ms}ms]${baseTag}`);
    if (!r.passed) {
      if (r.error) console.log(`      ERROR: ${r.error}`);
      for (const a of r.assertions.filter((x) => !x.passed)) {
        console.log(`      - MISS: ${a.name} (${a.evidence})`);
      }
    }
  }

  const pct = (n, tot) => `${Math.round((n / Math.max(1, tot)) * 100)}%`;
  console.log(`\nWith-Skill Pass Rate : ${wsPassed}/${cases.length} (${pct(wsPassed, cases.length)})`);
  if (baselineResults) {
    console.log(`Baseline Pass Rate   : ${basePassed}/${cases.length} (${pct(basePassed, cases.length)})`);
    console.log(`Skill Lift (Delta)   : +${wsPassed - basePassed} cases (+${Math.round(((wsPassed - basePassed) / Math.max(1, cases.length)) * 100)} percentage points)`);
  }

  // Persist grading.json & report.md
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.join(REPO_ROOT, "outputs", "evals", `run_${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  const grading = {
    skill_name: evalSpec.skill_name,
    version: evalSpec.version,
    model: MODEL,
    timestamp: new Date().toISOString(),
    tier1_passed: tier1.length - t1Fail,
    tier1_total: tier1.length,
    with_skill_passed: wsPassed,
    total_cases: cases.length,
    baseline_passed: basePassed,
    tier1,
    with_skill: withSkillResults.map(({ output, ...rest }) => rest),
    baseline: baselineResults ? baselineResults.map(({ output, ...rest }) => rest) : undefined,
  };
  fs.writeFileSync(path.join(outDir, "grading.json"), JSON.stringify(grading, null, 2), "utf-8");
  fs.writeFileSync(
    path.join(outDir, "transcripts.json"),
    JSON.stringify({ with_skill: withSkillResults, baseline: baselineResults }, null, 2),
    "utf-8"
  );
  console.log(`Saved eval artifacts -> ${path.join(outDir, "grading.json")}`);

  if (t1Fail > 0 || wsPassed < cases.length) process.exit(1);
}

main().catch((err) => {
  console.error("Eval runner failed:", err);
  process.exit(1);
});

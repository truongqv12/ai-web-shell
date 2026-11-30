const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  "target",
  "bin",
  "obj",
  "coverage",
  ".idea",
  ".vscode",
  "vendor",
  "Pods",
]);

const DEFAULT_IGNORED_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "loopback.token",
  ".DS_Store",
  "Thumbs.db",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".psd", ".svgz",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".ogg", ".flac", ".m4a",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz", ".jar", ".war", ".apk", ".ipa", ".asar",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".o", ".a", ".lib", ".pdb", ".wasm", ".pyc", ".class",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".sqlite", ".sqlite3", ".db", ".ldb",
]);

const SENSITIVE_NAME_RX = /(^\.env(\..+)?$|\.(pem|key|p12|pfx|jks|keystore)$|cookies.*\.(json|txt)$|^id_(rsa|ed25519|ecdsa)$|credentials.*\.json$)/i;

const EXT_TO_LANG = Object.freeze({
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".c": "c",
  ".h": "c",
  ".hpp": "cpp",
  ".rb": "ruby",
  ".php": "php",
  ".swift": "swift",
  ".sh": "bash",
  ".bash": "bash",
  ".ps1": "powershell",
  ".cmd": "batch",
  ".bat": "batch",
  ".sql": "sql",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".md": "markdown",
  ".dockerfile": "dockerfile",
});

function globToRegex(glob) {
  const clean = String(glob || "").trim().replace(/\\/g, "/");
  if (!clean) return null;
  let re = "^";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("+.^$|()[]{}".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function parseGlobList(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(",");
  return items
    .map((s) => String(s).trim())
    .filter(Boolean)
    .map((pattern) => {
      const normalized = pattern.includes("/") ? pattern : `**/${pattern}`;
      return globToRegex(normalized);
    })
    .filter(Boolean);
}

function loadGitignoreMatchers(dir) {
  const giPath = path.join(dir, ".gitignore");
  if (!fs.existsSync(giPath)) return [];
  const lines = fs.readFileSync(giPath, "utf-8").split(/\r?\n/);
  const matchers = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const trimmed = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!trimmed) continue;
    const pat = trimmed.includes("/") ? trimmed : `**/${trimmed}`;
    const rx = globToRegex(pat);
    const rxSub = globToRegex(`${pat}/**`);
    if (rx) matchers.push(rx);
    if (rxSub) matchers.push(rxSub);
  }
  return matchers;
}

function isProbablyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  return len > 0 && suspicious / len > 0.15;
}

function redactSecrets(text) {
  let count = 0;
  const patterns = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,})\b/g,
    /\b(AIza[0-9A-Za-z_-]{35})\b/g,
    /\b(gh[pousr]_[A-Za-z0-9]{30,})\b/g,
    /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    /\b(AKIA[0-9A-Z]{16})\b/g,
  ];
  let out = text;
  for (const rx of patterns) {
    out = out.replace(rx, () => {
      count++;
      return "[REDACTED_SECRET]";
    });
  }
  return { text: out, count };
}

function stripCommentsAndBlankLines(content, ext) {
  const cLike = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".java", ".kt", ".cs", ".c", ".h", ".cpp", ".hpp", ".go", ".rs", ".swift", ".php", ".css", ".scss"]);
  const hashLike = new Set([".py", ".sh", ".bash", ".ps1", ".rb", ".yaml", ".yml", ".toml"]);

  let out = content;
  if (cLike.has(ext)) {
    // Preserve strings & template literals while stripping // and /* */ comments
    let res = "";
    let i = 0;
    const n = out.length;
    while (i < n) {
      const ch = out[i];
      const next = out[i + 1];
      if (ch === "'" || ch === '"' || ch === "`") {
        const quote = ch;
        res += ch;
        i++;
        while (i < n) {
          res += out[i];
          if (out[i] === "\\" && i + 1 < n) {
            res += out[i + 1];
            i += 2;
            continue;
          }
          if (out[i] === quote) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        i += 2;
        while (i < n && out[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < n && !(out[i] === "*" && out[i + 1] === "/")) {
          if (out[i] === "\n") res += "\n";
          i++;
        }
        i += 2;
        continue;
      }
      res += ch;
      i++;
    }
    out = res;
  } else if (hashLike.has(ext)) {
    out = out
      .split(/\r?\n/)
      .map((line, idx) => {
        if (idx === 0 && line.startsWith("#!")) return line;
        if (/^\s*#/.test(line)) return "";
        return line;
      })
      .join("\n");
  }

  return out
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildOutline(content, ext) {
  const lines = content.split(/\r?\n/);
  if (lines.length <= 60) return stripCommentsAndBlankLines(content, ext);

  const keepRx =
    /^\s*(import |export |from |require\(|module\.exports|class |interface |type |enum |struct |trait |impl |def |async def |func |function |async function |const [A-Za-z0-9_$]+\s*=\s*(?:async\s*)?\(|public |private |protected |static |router\.|app\.(get|post|put|delete|use)\(|@[A-Za-z0-9_]+)/;

  const kept = [];
  let omittedRun = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (keepRx.test(l) || (i < 15 && l.trim().length > 0)) {
      if (omittedRun > 0) {
        kept.push(`  // ... (${omittedRun} lines omitted in outline mode)`);
        omittedRun = 0;
      }
      kept.push(l);
    } else if (l.trim().length > 0) {
      omittedRun++;
    }
  }
  if (omittedRun > 0) {
    kept.push(`  // ... (${omittedRun} lines omitted in outline mode)`);
  }
  return kept.join("\n").trim();
}

function collectFiles(inputs, { include = [], ignore = [], maxFileBytes = 512 * 1024, maxTotalBytes = 4 * 1024 * 1024 } = {}) {
  const includeRxs = parseGlobList(include);
  const ignoreRxs = parseGlobList(ignore);
  const files = [];
  const skipped = [];
  const seenAbs = new Set();
  let totalRawBytes = 0;

  const resolvedInputs = inputs.map((p) => path.resolve(p));
  for (const p of resolvedInputs) {
    if (!fs.existsSync(p)) throw new Error(`Pack input not found: ${p}`);
  }

  // Compute common base directory for clean relative paths
  let commonRoot = resolvedInputs.length === 1 && fs.statSync(resolvedInputs[0]).isDirectory()
    ? resolvedInputs[0]
    : path.dirname(resolvedInputs[0]);

  if (resolvedInputs.length > 1) {
    const splitParts = resolvedInputs.map((p) => (fs.statSync(p).isDirectory() ? p : path.dirname(p)).split(path.sep));
    const common = [];
    for (let i = 0; i < splitParts[0].length; i++) {
      const seg = splitParts[0][i];
      if (splitParts.every((arr) => arr[i] && arr[i].toLowerCase() === seg.toLowerCase())) {
        common.push(seg);
      } else {
        break;
      }
    }
    if (common.length > 0) commonRoot = common.join(path.sep) || path.parse(resolvedInputs[0]).root;
  }

  const walk = (absPath, giMatchers, isExplicitFile) => {
    if (seenAbs.has(absPath.toLowerCase())) return;
    const st = fs.statSync(absPath);

    if (st.isDirectory()) {
      const base = path.basename(absPath);
      if (!isExplicitFile && DEFAULT_IGNORED_DIRS.has(base)) {
        skipped.push({ path: path.relative(commonRoot, absPath), reason: "ignored_dir" });
        return;
      }
      const nextGi = [...giMatchers, ...loadGitignoreMatchers(absPath)];
      const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        walk(path.join(absPath, ent.name), nextGi, false);
      }
      return;
    }

    if (!st.isFile()) return;
    seenAbs.add(absPath.toLowerCase());

    const base = path.basename(absPath);
    const ext = path.extname(base).toLowerCase();
    const rel = path.relative(commonRoot, absPath).replace(/\\/g, "/") || base;

    if (!isExplicitFile) {
      if (DEFAULT_IGNORED_FILES.has(base)) {
        skipped.push({ path: rel, reason: "lock_or_system_file" });
        return;
      }
      if (SENSITIVE_NAME_RX.test(base)) {
        skipped.push({ path: rel, reason: "sensitive_file_blocked" });
        return;
      }
      if (giMatchers.some((rx) => rx.test(rel) || rx.test(base))) {
        skipped.push({ path: rel, reason: "gitignore" });
        return;
      }
      if (ignoreRxs.some((rx) => rx.test(rel) || rx.test(base))) {
        skipped.push({ path: rel, reason: "ignore_pattern" });
        return;
      }
      if (includeRxs.length > 0 && !includeRxs.some((rx) => rx.test(rel) || rx.test(base))) {
        skipped.push({ path: rel, reason: "include_mismatch" });
        return;
      }
    } else if (SENSITIVE_NAME_RX.test(base)) {
      skipped.push({ path: rel, reason: "sensitive_file_blocked" });
      return;
    }

    if (BINARY_EXTS.has(ext)) {
      skipped.push({ path: rel, reason: "binary_ext" });
      return;
    }
    if (st.size > maxFileBytes) {
      skipped.push({ path: rel, reason: `too_large_${st.size}b` });
      return;
    }
    if (totalRawBytes + st.size > maxTotalBytes) {
      skipped.push({ path: rel, reason: "max_total_bytes_exceeded" });
      return;
    }

    const buf = fs.readFileSync(absPath);
    if (isProbablyBinary(buf)) {
      skipped.push({ path: rel, reason: "binary_content" });
      return;
    }

    totalRawBytes += buf.length;
    files.push({
      absPath,
      relPath: rel,
      ext,
      rawBytes: buf.length,
      rawText: buf.toString("utf-8"),
    });
  };

  for (const inp of resolvedInputs) {
    const st = fs.statSync(inp);
    walk(inp, loadGitignoreMatchers(st.isDirectory() ? inp : path.dirname(inp)), st.isFile());
  }

  return { commonRoot, files, skipped, totalRawBytes };
}

function buildDirectoryTree(relPaths) {
  const root = {};
  for (const rel of relPaths) {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!cur[p]) cur[p] = i === parts.length - 1 ? null : {};
      if (cur[p]) cur = cur[p];
    }
  }
  const lines = [];
  const render = (node, prefix) => {
    const keys = Object.keys(node).sort((a, b) => {
      const aDir = node[a] !== null;
      const bDir = node[b] !== null;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.localeCompare(b);
    });
    keys.forEach((k, idx) => {
      const isLast = idx === keys.length - 1;
      const branch = isLast ? "└── " : "├── ";
      const isDir = node[k] !== null;
      lines.push(`${prefix}${branch}${k}${isDir ? "/" : ""}`);
      if (isDir) render(node[k], prefix + (isLast ? "    " : "│   "));
    });
  };
  render(root, "");
  return lines.join("\n");
}

function packWithRepomixCli(inputs, { outPath, style = "markdown", compress = false, include = [], ignore = [] }) {
  if (inputs.length !== 1 || !fs.statSync(path.resolve(inputs[0])).isDirectory()) {
    throw new Error("--packer repomix requires a single directory input (use default --packer builtin for multiple files/dirs)");
  }
  const dir = path.resolve(inputs[0]);
  const args = ["--style", style === "md" ? "markdown" : style, "-o", outPath];
  if (compress) args.push("--remove-comments", "--remove-empty-lines");
  if (include.length > 0) args.push("--include", include.join(","));
  if (ignore.length > 0) args.push("--ignore", ignore.join(","));

  let res = spawnSync("repomix", args, { cwd: dir, shell: true, encoding: "utf-8", timeout: 120000 });
  if (res.error || res.status !== 0) {
    res = spawnSync("npx", ["-y", "repomix", ...args], { cwd: dir, shell: true, encoding: "utf-8", timeout: 180000 });
  }
  if (res.status !== 0 || !fs.existsSync(outPath)) {
    throw new Error(`Repomix failed: ${(res.stderr || res.stdout || "").slice(0, 400)}`);
  }
  const stat = fs.statSync(outPath);
  const content = fs.readFileSync(outPath, "utf-8");
  return {
    ok: true,
    packer: "repomix",
    file_path: outPath,
    style: style === "md" ? "markdown" : style,
    packed_bytes: stat.size,
    est_tokens: Math.ceil(content.length / 4),
  };
}

function packCodeContext(inputs, options = {}) {
  const {
    outPath = "",
    outDir = "",
    style = "md", // "md" (best universal upload for ChatGPT & Gemini) | "xml"
    compress = false, // strip comments + excess blank lines
    outline = false, // signatures/imports outline for huge repos
    include = [],
    ignore = [],
    packer = "builtin", // "builtin" | "repomix"
    maxFileBytes = 512 * 1024,
    maxTotalBytes = 4 * 1024 * 1024,
  } = options;

  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("At least one file or directory is required for packing");
  }

  const normalizedStyle = String(style || "md").toLowerCase() === "xml" ? "xml" : "md";
  const ext = normalizedStyle === "xml" ? ".xml" : ".md";
  const targetDir = outPath ? path.dirname(path.resolve(outPath)) : path.resolve(outDir || path.join(process.cwd(), "outputs", "packs"));
  fs.mkdirSync(targetDir, { recursive: true });
  const finalOutPath = outPath
    ? path.resolve(outPath)
    : path.join(targetDir, `code_pack_${Date.now()}${ext}`);

  if (String(packer).toLowerCase() === "repomix") {
    return packWithRepomixCli(inputs, { outPath: finalOutPath, style: normalizedStyle, compress, include, ignore });
  }

  const { commonRoot, files, skipped, totalRawBytes } = collectFiles(inputs, {
    include,
    ignore,
    maxFileBytes,
    maxTotalBytes,
  });

  if (files.length === 0) {
    throw new Error(`No packable text/code files found (skipped: ${skipped.length})`);
  }

  let redactedSecrets = 0;
  const processed = files.map((f) => {
    let text = f.rawText.replace(/\r\n/g, "\n");
    if (outline) text = buildOutline(text, f.ext);
    else if (compress) text = stripCommentsAndBlankLines(text, f.ext);
    const red = redactSecrets(text);
    redactedSecrets += red.count;
    return { ...f, packedText: red.text, packedBytes: Buffer.byteLength(red.text, "utf-8") };
  });

  const tree = buildDirectoryTree(processed.map((f) => f.relPath));
  const modeLabel = outline ? "outline" : compress ? "compressed" : "full";
  let output = "";

  if (normalizedStyle === "xml") {
    const parts = [
      `<codebase_context root="${commonRoot.replace(/"/g, "&quot;")}" files="${processed.length}" mode="${modeLabel}">`,
      `<directory_structure>\n${tree}\n</directory_structure>`,
      `<files>`,
    ];
    for (const f of processed) {
      parts.push(`<file path="${f.relPath.replace(/"/g, "&quot;")}">\n${f.packedText}\n</file>`);
    }
    parts.push(`</files>`, `</codebase_context>\n`);
    output = parts.join("\n");
  } else {
    const parts = [
      `# Codebase Context Pack`,
      ``,
      `- **Root**: \`${commonRoot}\``,
      `- **Files**: ${processed.length} (skipped: ${skipped.length})`,
      `- **Mode**: \`${modeLabel}\``,
      ``,
      `## Directory Structure`,
      "```text",
      tree,
      "```",
      ``,
      `## Files`,
      ``,
    ];
    for (const f of processed) {
      const lang = EXT_TO_LANG[f.ext] || "";
      const fence = f.packedText.includes("```") ? "````" : "```";
      parts.push(`### File: \`${f.relPath}\``, `${fence}${lang}`, f.packedText, fence, ``);
    }
    output = parts.join("\n");
  }

  fs.writeFileSync(finalOutPath, output, "utf-8");
  const packedBytes = Buffer.byteLength(output, "utf-8");
  const savedPct = totalRawBytes > 0 ? Math.round(((totalRawBytes - packedBytes) / totalRawBytes) * 1000) / 10 : 0;

  return {
    ok: true,
    packer: "builtin",
    style: normalizedStyle,
    mode: modeLabel,
    file_path: finalOutPath,
    files_packed: processed.length,
    files_skipped: skipped.length,
    raw_bytes: totalRawBytes,
    packed_bytes: packedBytes,
    saved_pct: savedPct,
    est_tokens: Math.ceil(output.length / 4),
    redacted_secrets: redactedSecrets,
    packed_list: processed.map((f) => f.relPath),
  };
}

module.exports = { packCodeContext };

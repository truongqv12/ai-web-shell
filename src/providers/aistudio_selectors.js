/**
 * AI Studio DOM selectors — ordered fallback lists (first match wins).
 *
 * UI-change strategy:
 *  1. Each control has several candidates: stable attributes first (formcontrolname, aria-label,
 *     data-* / component tags), text/regex fallbacks last.
 *  2. Hot-fix without rebuilding: put overrides in `<userData>/selectors.override.json`, e.g.
 *       { "aistudio": { "promptBox": ["textarea.my-new-class"] } }
 *     Overrides are PREPENDED to the built-in list, so old selectors keep working as fallbacks.
 *  3. `ai-cli selftest --provider aistudio --live` / `ai-cli aistudio doctor` reports which keys no
 *     longer match on the live page, so a broken selector is found in seconds.
 *  4. Answers are read from the GenerateContent RPC (not the DOM), so only *submit* depends on the UI.
 */

const fs = require("node:fs");
const path = require("node:path");

const BUILTIN = Object.freeze({
  // Composer
  promptBox: ["textarea[formcontrolname=promptText]", "ms-prompt-box textarea", "textarea[aria-label='Enter a prompt']", "footer textarea"],
  runButtonText: ["^Run\\b", "^Chạy\\b"], // regex over button innerText (aria-label is not 'Run')
  runButtonScope: ["ms-prompt-box button", "button.ms-button-primary", "button[type=submit]"],
  fileInput: ["ms-prompt-box input[type=file]", "input.file-input[type=file]", "input[type=file][multiple]", "input[type=file]"],
  attachmentChip: ["ms-prompt-media", "ms-prompt-box [class*=media-chip]", "ms-prompt-box [class*=attachment]"],
  // Run settings
  thinkingSelect: ["mat-select[aria-label='Thinking Level']", "mat-select[aria-label*='Thinking' i]", "ms-run-settings mat-select"],
  selectOption: ["mat-option", "[role=option]"],
  overlayBackdrop: [".cdk-overlay-backdrop"],
  systemCard: ["button.system-instructions-card", "ms-system-instructions-panel button", "ms-run-settings button[aria-label*='System' i]"],
  systemTextarea: ["textarea[aria-label='System instructions']", "textarea[aria-label*='System' i]", "mat-dialog-container textarea"],
  groundingSwitch: ["button[role=switch][aria-label='Grounding with Google Search']", "button[role=switch][aria-label*='Grounding' i]"],
  // Conversation
  turn: ["ms-chat-turn", "[id^=turn-]"],
  turnRole: ["[data-turn-role]"],
  turnText: ["ms-cmark-node", ".turn-content", ".chat-turn-container"],
  // Dialogs
  dialog: ["mat-dialog-container", "[role=dialog]"],
  ackButtonText: ["^Acknowledge$", "^I agree$", "^Đồng ý$", "^Xác nhận$"],
  errorText: [".mat-mdc-snack-bar-container", "[role=alert]", "ms-callout", ".error-message"],
});

const cache = new Map();

function overridePath() {
  try {
    const { app } = require("electron");
    return path.join(app.getPath("userData"), "selectors.override.json");
  } catch {
    return "";
  }
}

/** Selector table with user overrides prepended (re-read at most every 10 s). */
function getSelectors(provider = "aistudio") {
  const hit = cache.get(provider);
  if (hit && Date.now() - hit.at < 10_000) return hit.data;
  const merged = {};
  let overrides = {};
  const p = overridePath();
  if (p && fs.existsSync(p)) {
    try {
      overrides = JSON.parse(fs.readFileSync(p, "utf-8"))[provider] || {};
    } catch {}
  }
  for (const [k, v] of Object.entries(BUILTIN)) {
    const extra = Array.isArray(overrides[k]) ? overrides[k] : typeof overrides[k] === "string" ? [overrides[k]] : [];
    merged[k] = [...extra, ...v];
  }
  cache.set(provider, { data: merged, at: Date.now() });
  return merged;
}

/**
 * JS snippet (string) defining helpers inside the page:
 *   $q(key)       -> first element matching any candidate of key
 *   $qa(key)      -> all elements of the first candidate that matches anything
 *   $btnText(scopeKey, textKey) -> visible enabled button whose innerText matches a regex candidate
 */
function pageHelpers(provider = "aistudio") {
  const S = JSON.stringify(getSelectors(provider));
  return `
    const __S = ${S};
    const $q = (k, root = document) => { for (const s of __S[k] || []) { try { const e = root.querySelector(s); if (e) return e; } catch {} } return null; };
    const $qa = (k, root = document) => { for (const s of __S[k] || []) { try { const l = root.querySelectorAll(s); if (l.length) return [...l]; } catch {} } return []; };
    const $btnText = (scopeKey, textKey, opts = {}) => {
      const res = (__S[textKey] || []).map(r => new RegExp(r, 'i'));
      for (const s of __S[scopeKey] || ['button']) {
        let list = [];
        try { list = [...document.querySelectorAll(s)]; } catch {}
        const b = list.find(b => res.some(r => r.test((b.innerText || '').trim())) && (opts.any || (!b.disabled && b.getAttribute('aria-disabled') !== 'true')));
        if (b) return b;
      }
      return null;
    };
  `;
}

module.exports = { getSelectors, pageHelpers, BUILTIN };

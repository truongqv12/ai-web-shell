/**
 * Multi-account registry for AI Web Shell.
 *
 * Every account is an isolated Electron partition (own cookies / localStorage),
 * so N Google (Gemini + AI Studio) accounts and N ChatGPT accounts can be signed in
 * at the same time. AI Studio shares the Google account partition of the matching
 * Gemini account (same Google login -> same Ultra entitlement).
 *
 * File: <userData>/accounts.json
 * {
 *   "version": 1,
 *   "families": {
 *     "google":  { "default": "main", "accounts": { "main": { "partition": "persist:gemini", ... } } },
 *     "chatgpt": { "default": "main", "accounts": { "main": { "partition": "persist:chatgpt", ... } } }
 *   }
 * }
 */

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_ACCOUNT = "main";
const ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Provider -> account family (which login/partition it uses)
const PROVIDER_FAMILY = {
  gemini: "google",
  aistudio: "google",
  colab: "google",
  chatgpt: "chatgpt",
};

// Legacy partitions (pre multi-account) — kept for the "main" account so no re-login is needed.
const LEGACY_PARTITION = {
  google: "persist:gemini",
  chatgpt: "persist:chatgpt",
};

function familyOf(provider) {
  const fam = PROVIDER_FAMILY[String(provider || "").toLowerCase()];
  if (!fam) throw new Error(`Unknown provider '${provider}'. Valid: ${Object.keys(PROVIDER_FAMILY).join(", ")}`);
  return fam;
}

function normalizeAccountName(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!ACCOUNT_NAME_RE.test(n)) {
    throw new Error(`Invalid account name '${name}'. Use 1-32 chars: a-z, 0-9, '_' or '-' (must start with a letter/digit).`);
  }
  return n;
}

function partitionFor(family, name) {
  if (name === DEFAULT_ACCOUNT) return LEGACY_PARTITION[family];
  return `persist:${family}-${name}`;
}

class AccountRegistry {
  constructor(userDataDir) {
    this.filePath = path.join(userDataDir, "accounts.json");
    this.data = this._load();
  }

  _emptyFamily(family) {
    return {
      default: DEFAULT_ACCOUNT,
      accounts: {
        [DEFAULT_ACCOUNT]: { partition: LEGACY_PARTITION[family], label: "", created_at: new Date().toISOString() },
      },
    };
  }

  _load() {
    let parsed = null;
    try {
      if (fs.existsSync(this.filePath)) parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
    } catch {
      parsed = null;
    }
    const data = parsed && typeof parsed === "object" ? parsed : {};
    data.version = 1;
    data.families = data.families && typeof data.families === "object" ? data.families : {};
    for (const family of Object.keys(LEGACY_PARTITION)) {
      const fam = data.families[family];
      if (!fam || typeof fam !== "object" || !fam.accounts || typeof fam.accounts !== "object") {
        data.families[family] = this._emptyFamily(family);
        continue;
      }
      // "main" always exists and always points to the legacy partition
      if (!fam.accounts[DEFAULT_ACCOUNT]) {
        fam.accounts[DEFAULT_ACCOUNT] = { partition: LEGACY_PARTITION[family], label: "", created_at: new Date().toISOString() };
      }
      fam.accounts[DEFAULT_ACCOUNT].partition = LEGACY_PARTITION[family];
      if (!fam.default || !fam.accounts[fam.default]) fam.default = DEFAULT_ACCOUNT;
    }
    return data;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf-8");
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  /** Resolve (provider, accountName?) -> { family, name, partition } (throws if unknown). */
  resolve(provider, accountName = "") {
    const family = familyOf(provider);
    const fam = this.data.families[family];
    const name = accountName ? normalizeAccountName(accountName) : fam.default;
    const acc = fam.accounts[name];
    if (!acc) {
      const known = Object.keys(fam.accounts).join(", ");
      throw new Error(`Unknown ${family} account '${name}'. Known: ${known}. Add it with: ai-cli accounts add ${provider} ${name}`);
    }
    return { family, name, partition: acc.partition, label: acc.label || "", isDefault: name === fam.default };
  }

  defaultName(provider) {
    return this.data.families[familyOf(provider)].default;
  }

  list(provider = "") {
    const families = provider ? [familyOf(provider)] : Object.keys(this.data.families);
    const out = {};
    for (const family of families) {
      const fam = this.data.families[family];
      out[family] = {
        default: fam.default,
        providers: Object.entries(PROVIDER_FAMILY)
          .filter(([, f]) => f === family)
          .map(([p]) => p),
        accounts: Object.entries(fam.accounts).map(([name, acc]) => ({
          name,
          label: acc.label || "",
          email: acc.email || "",
          partition: acc.partition,
          is_default: name === fam.default,
          created_at: acc.created_at || null,
          last_used_at: acc.last_used_at || null,
        })),
      };
    }
    return out;
  }

  add(provider, name, { label = "" } = {}) {
    const family = familyOf(provider);
    const n = normalizeAccountName(name);
    const fam = this.data.families[family];
    if (fam.accounts[n]) {
      if (label) {
        fam.accounts[n].label = label;
        this.save();
      }
      return { created: false, family, name: n, partition: fam.accounts[n].partition };
    }
    fam.accounts[n] = { partition: partitionFor(family, n), label: String(label || ""), created_at: new Date().toISOString() };
    this.save();
    return { created: true, family, name: n, partition: fam.accounts[n].partition };
  }

  remove(provider, name) {
    const family = familyOf(provider);
    const n = normalizeAccountName(name);
    if (n === DEFAULT_ACCOUNT) throw new Error(`Account '${DEFAULT_ACCOUNT}' is built-in and cannot be removed (sign out or re-import cookies instead).`);
    const fam = this.data.families[family];
    const acc = fam.accounts[n];
    if (!acc) throw new Error(`Unknown ${family} account '${n}'`);
    delete fam.accounts[n];
    if (fam.default === n) fam.default = DEFAULT_ACCOUNT;
    this.save();
    return { removed: true, family, name: n, partition: acc.partition };
  }

  setDefault(provider, name) {
    const family = familyOf(provider);
    const n = normalizeAccountName(name);
    const fam = this.data.families[family];
    if (!fam.accounts[n]) throw new Error(`Unknown ${family} account '${n}'`);
    fam.default = n;
    this.save();
    return { family, default: n };
  }

  touch(provider, name, patch = {}) {
    try {
      const family = familyOf(provider);
      const acc = this.data.families[family].accounts[name];
      if (!acc) return;
      acc.last_used_at = new Date().toISOString();
      if (patch.email) acc.email = String(patch.email);
      this.save();
    } catch {}
  }
}

module.exports = {
  AccountRegistry,
  DEFAULT_ACCOUNT,
  PROVIDER_FAMILY,
  familyOf,
  normalizeAccountName,
};

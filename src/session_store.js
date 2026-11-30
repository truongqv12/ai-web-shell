const fs = require("node:fs");
const path = require("node:path");

function getDefaultStorePath() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || process.env.HOME || ".", "AppData", "Roaming");
  const userDataDir = process.env.AI_USER_DATA_DIR || path.join(appData, "ai-web-shell");
  return path.join(userDataDir, "sessions.json");
}

function loadSessions(storePath = getDefaultStorePath()) {
  try {
    if (!fs.existsSync(storePath)) return [];
    const raw = fs.readFileSync(storePath, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveSessions(list, storePath = getDefaultStorePath()) {
  try {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const trimmed = list.slice(0, 200);
    const tmp = `${storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf-8");
    fs.renameSync(tmp, storePath);
  } catch {}
}

function extractConversationId(urlOrId) {
  const s = String(urlOrId || "");
  const m = s.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (m) return m[1];
  const gm = s.match(/\/app\/([a-zA-Z0-9_-]{8,})/);
  return gm ? gm[1] : "";
}

function upsertSession(entry, storePath = getDefaultStorePath()) {
  if (!entry) return null;
  const list = loadSessions(storePath);
  const now = new Date().toISOString();
  const convId = entry.conversation_id || extractConversationId(entry.chat_url || "");
  const idx = list.findIndex(
    (x) =>
      (entry.job_id && x.job_id === entry.job_id) ||
      (entry.chat_url && entry.chat_url.includes("/c/") && x.chat_url === entry.chat_url) ||
      (convId && x.conversation_id && x.conversation_id === convId)
  );
  const merged = {
    ...(idx >= 0 ? list[idx] : { created_at: now }),
    ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined && v !== "")),
    ...(convId ? { conversation_id: convId } : {}),
    updated_at: now,
  };
  if (idx >= 0) list.splice(idx, 1);
  list.unshift(merged);
  saveSessions(list, storePath);
  return merged;
}

function findSession(query, storePath = getDefaultStorePath()) {
  const q = String(query || "").trim();
  if (!q) return null;
  const list = loadSessions(storePath);
  const convId = extractConversationId(q);
  return (
    list.find((x) => x.job_id === q) ||
    list.find((x) => x.chat_url === q) ||
    (convId ? list.find((x) => x.conversation_id === convId) : null) ||
    list.find((x) => (x.chat_url || "").includes(q) || (x.job_id || "").startsWith(q)) ||
    null
  );
}

module.exports = {
  getDefaultStorePath,
  loadSessions,
  upsertSession,
  findSession,
  extractConversationId,
};

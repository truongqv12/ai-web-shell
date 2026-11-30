const { ipcRenderer, webFrame } = require("electron");

// Clean-room memory purge hook (mirrors Gemini.exe preload pattern; exposes nothing to window)
ipcRenderer.on("shell:purge-memory", () => {
  try {
    webFrame.clearCache();
  } catch {}
});

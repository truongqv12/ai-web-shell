const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("aiShellAuth", {
  openExternal: (provider) => ipcRenderer.invoke("shell:open-external", provider),
  showWindow: (provider, account) => ipcRenderer.invoke("shell:show-provider", provider, account || ""),
  importCookies: (provider, raw, account) => ipcRenderer.invoke("shell:import-cookies", provider, raw, account || ""),
  listAccounts: () => ipcRenderer.invoke("shell:list-accounts"),
  addAccount: (provider, name, label) => ipcRenderer.invoke("shell:add-account", provider, name, label || ""),
  removeAccount: (provider, name, purgeData) => ipcRenderer.invoke("shell:remove-account", provider, name, purgeData !== false),
  setDefaultAccount: (provider, name) => ipcRenderer.invoke("shell:default-account", provider, name),
  clearAccountSession: (provider, name) => ipcRenderer.invoke("shell:clear-account-session", provider, name || ""),
  accountStatus: (provider, account) => ipcRenderer.invoke("shell:account-status", provider, account || ""),
  chromeInfo: () => ipcRenderer.invoke("shell:chrome-info"),
  chromeLogin: (provider, account) => ipcRenderer.invoke("shell:chrome-login", provider, account || ""),
  finishChromeLogin: (provider, account) => ipcRenderer.invoke("shell:chrome-login-finish", provider, account || ""),
  cancelChromeLogin: (provider, account) => ipcRenderer.invoke("shell:chrome-login-cancel", provider, account || ""),
  closeDialog: () => ipcRenderer.send("shell:close-sign-in"),
});

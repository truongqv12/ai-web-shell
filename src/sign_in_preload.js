const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("aiShellAuth", {
  openExternal: (provider) => ipcRenderer.invoke("shell:open-external", provider),
  showWindow: (provider, account) => ipcRenderer.invoke("shell:show-provider", provider, account || ""),
  importCookies: (provider, raw, account) => ipcRenderer.invoke("shell:import-cookies", provider, raw, account || ""),
  listAccounts: () => ipcRenderer.invoke("shell:list-accounts"),
  addAccount: (provider, name, label) => ipcRenderer.invoke("shell:add-account", provider, name, label || ""),
  accountStatus: (provider, account) => ipcRenderer.invoke("shell:account-status", provider, account || ""),
  chromeInfo: () => ipcRenderer.invoke("shell:chrome-info"),
  chromeLogin: (provider, account, refresh) => ipcRenderer.invoke("shell:chrome-login", provider, account || "", Boolean(refresh)),
  closeDialog: () => ipcRenderer.send("shell:close-sign-in"),
});

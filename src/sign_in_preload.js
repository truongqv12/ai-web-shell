const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("aiShellAuth", {
  openExternal: (provider) => ipcRenderer.invoke("shell:open-external", provider),
  showWindow: (provider) => ipcRenderer.invoke("shell:show-provider", provider),
  importCookies: (provider, raw) => ipcRenderer.invoke("shell:import-cookies", provider, raw),
  closeDialog: () => ipcRenderer.send("shell:close-sign-in"),
});

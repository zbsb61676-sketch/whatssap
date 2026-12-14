const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopApi', {
  getMachineInfo: () => ipcRenderer.invoke('license:machine-info'),
  activateLicense: (licenseKey) => ipcRenderer.invoke('license:activate', licenseKey),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
});

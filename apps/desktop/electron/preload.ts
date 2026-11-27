import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("electronAPI", {
  invoke: (channel: string, args?: unknown) =>
    ipcRenderer.invoke(channel, args),
  on: (channel: string, listener: (payload: unknown) => void) => {
    const wrapped = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, wrapped as never);
    return () => {
      ipcRenderer.removeListener(channel, wrapped as never);
    };
  },
  pickPath: () => ipcRenderer.invoke("unknotcode:pick-path"),
  openExternal: (url: string) =>
    ipcRenderer.invoke("unknotcode:open-external", { url }),
  appVersion: () => ipcRenderer.invoke("unknotcode:app-version"),
});

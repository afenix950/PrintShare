'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = ['sim:update', 'printer:update'];

contextBridge.exposeInMainWorld('bridge', {
  invoke: async (channel, ...args) => {
    const r = await ipcRenderer.invoke(channel, ...args);
    if (!r || !r.ok) throw new Error((r && r.error) || 'Неизвестная ошибка');
    return r.data;
  },
  on: (event, cb) => {
    if (!EVENTS.includes(event)) return () => {};
    const h = (_e, d) => cb(d);
    ipcRenderer.on(event, h);
    return () => ipcRenderer.removeListener(event, h);
  },
});

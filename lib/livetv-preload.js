'use strict';
// JioActivity.java ke @JavascriptInterface ("Jio") ka PC version
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('Jio', {
  request: (url, headers, body) => ipcRenderer.sendSync('jio:request', url, headers, body),
  requestAsync: (id, url, headers) => ipcRenderer.send('jio:requestAsync', id, url, headers),
  setMedia: (headers, url) => { ipcRenderer.sendSync('jio:setMedia', headers, url); },
  setLandscape: (on) => ipcRenderer.send('jio:setLandscape', !!on),
  retry: () => ipcRenderer.send('jio:retry'),        // sirf download screen ka button
});

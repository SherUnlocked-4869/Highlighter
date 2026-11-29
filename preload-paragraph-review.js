'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('paragraphReview', {
  onState(callback) { ipcRenderer.on('paragraph-review:state', (_event, state) => callback(state)) },
  action: (kind, id, value) => ipcRenderer.invoke('paragraph-review:action', kind, id, value)
})

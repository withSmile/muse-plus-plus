// 预加载脚本：向渲染进程暴露受限的 API
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  on: handler => {
    const fn = (_e, data) => handler(data.channel, data.payload);
    ipcRenderer.on('event', fn);
    return () => ipcRenderer.removeListener('event', fn);
  },
  // 拖拽上传时获取本地文件路径
  pathForFile: file => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file.path)
});

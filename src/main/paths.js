// 统一路径解析：兼容开发态与 Electron 打包态（app.asar / app.asar.unpacked）
const path = require('path');

function getElectronApp() {
  if (!process.versions || !process.versions.electron) return null;
  try {
    const { app } = require('electron');
    return app || null;
  } catch {
    return null;
  }
}

function isPackaged() {
  const app = getElectronApp();
  return !!(app && app.isPackaged);
}

function unpackedPath(...segs) {
  if (isPackaged() && process.resourcesPath) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', ...segs);
  }
  return path.join(__dirname, '..', '..', ...segs);
}

function getIconPath() {
  return unpackedPath('assets', 'icon.ico');
}

function getMcpServerPath() {
  return unpackedPath('src', 'mcp', 'server.js');
}

function getBridgeDir() {
  if (process.env.MUSEPP_BRIDGE_DIR) return process.env.MUSEPP_BRIDGE_DIR;
  const app = getElectronApp();
  if (isPackaged() && app) {
    return path.join(app.getPath('userData'), 'bridge');
  }
  return path.join(__dirname, '..', '..', '.bridge');
}

module.exports = {
  isPackaged,
  unpackedPath,
  getIconPath,
  getMcpServerPath,
  getBridgeDir
};

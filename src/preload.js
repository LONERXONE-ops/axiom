'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('axiom', {
  platform: process.platform,

  // Device discovery & connection (M1)
  listDevices: () => ipcRenderer.invoke('devices:list'),
  restartAdb: () => ipcRenderer.invoke('adb:restart'),
  connect: (serial) => ipcRenderer.invoke('session:connect', serial),
  disconnect: () => ipcRenderer.invoke('session:disconnect'),
  getSessionState: () => ipcRenderer.invoke('session:state'),

  // Window controls (M2)
  setAlwaysOnTop: (flag) => ipcRenderer.invoke('window:always-on-top', flag),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
  applyLayout: (patch) => ipcRenderer.invoke('window:apply-layout', patch),
  getWindowBounds: () => ipcRenderer.invoke('window:get-bounds'),
  setIgnoreMouseEvents: (ignore) => ipcRenderer.send('window:set-ignore-mouse', Boolean(ignore)),
  startWindowDrag: () => ipcRenderer.send('window:drag-start'),
  moveWindowDrag: () => ipcRenderer.send('window:drag-move'),
  endWindowDrag: () => ipcRenderer.send('window:drag-end'),
  windowMinimize: () => ipcRenderer.send('window:minimize'),
  windowMaximize: () => ipcRenderer.send('window:maximize'),
  windowClose: () => ipcRenderer.invoke('window:clean-close'),

  // Input & navigation control (M3)
  sendTouch: (payload) => ipcRenderer.send('control:touch', payload),
  sendScroll: (payload) => ipcRenderer.send('control:scroll', payload),
  sendKeycode: (payload) => ipcRenderer.send('control:keycode', payload),
  sendText: (text) => ipcRenderer.send('control:text', text),
  pressNav: (action) => ipcRenderer.send('control:nav', action),

  // Screen-off mode (M4)
  setDisplayPower: (on) => ipcRenderer.invoke('control:display-power', on),

  // Clipboard sync (M5)
  syncClipboardNow: (paste) => ipcRenderer.invoke('clipboard:sync-now', Boolean(paste)),

  // File transfer & browser (M6)
  listFiles: (remotePath) => ipcRenderer.invoke('files:list', remotePath),
  listRecentPhotos: (limit) => ipcRenderer.invoke('files:recent-photos', limit),
  getPhotoThumbnail: (remotePath) => ipcRenderer.invoke('files:photo-thumb', remotePath),
  prefetchFile: (remotePath) => ipcRenderer.invoke('files:prefetch', remotePath),
  copyPhoneImage: (remotePath) => ipcRenderer.invoke('files:copy-image', remotePath),
  pushFiles: (localPaths, targetFolder) =>
    ipcRenderer.invoke('files:push', { localPaths, targetFolder }),
  pushBuffer: (filename, data, targetFolder) =>
    ipcRenderer.invoke('files:push-buffer', { filename, data, targetFolder }),
  installApk: (localPath) => ipcRenderer.invoke('files:install-apk', localPath),
  downloadFile: (remotePath, isDir) =>
    ipcRenderer.invoke('files:download', { remotePath, isDir }),
  startDragOutNow: (remotePath) => ipcRenderer.sendSync('files:drag-out-sync', remotePath),
  startDragOut: (remotePath) => ipcRenderer.invoke('files:drag-out', remotePath),
  cancelTransfer: (transferId) => ipcRenderer.invoke('files:cancel', transferId),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (_) {
      return file && file.path ? file.path : '';
    }
  },

  // Wireless (M7)
  getWirelessState: () => ipcRenderer.invoke('wireless:state'),
  checkMdns: () => ipcRenderer.invoke('wireless:check-mdns'),
  startQrPairing: () => ipcRenderer.invoke('wireless:qr-start'),
  cancelQrPairing: () => ipcRenderer.invoke('wireless:qr-cancel'),
  goWireless: (serial) => ipcRenderer.invoke('wireless:go-wireless', serial),
  pairWireless: (params) => ipcRenderer.invoke('wireless:pair', params),
  connectWireless: (address) => ipcRenderer.invoke('wireless:connect', address),
  reconnectSavedWireless: (idOrAddr) => ipcRenderer.invoke('wireless:reconnect-saved', idOrAddr),
  disconnectWireless: (address) => ipcRenderer.invoke('wireless:disconnect', address),
  discoverMdns: () => ipcRenderer.invoke('wireless:mdns'),
  getPairedDevices: () => ipcRenderer.invoke('wireless:paired-list'),
  removePairedDevice: (address) => ipcRenderer.invoke('wireless:paired-remove', address),
  cancelAutoReconnect: () => ipcRenderer.invoke('wireless:cancel-reconnect'),
  runWirelessDiagnostics: (opts) => ipcRenderer.invoke('wireless:diagnostics', opts),
  copyTextToClipboard: (text) => ipcRenderer.invoke('wireless:copy-text', text),

  // Settings (M2-M8)
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  toggleSettingsWindow: () => ipcRenderer.invoke('settings:toggle-window'),
  openSettingsWindow: () => ipcRenderer.invoke('settings:open-window'),
  closeSettingsWindow: () => ipcRenderer.invoke('settings:close-window'),
  openOnboardingFromSettings: () => ipcRenderer.send('settings:open-onboarding'),

  // Events from main process
  onDevicesChanged: (cb) => subscribe('devices:changed', cb),
  onAdbError: (cb) => subscribe('adb:error', cb),
  onSessionState: (cb) => subscribe('session:state-changed', cb),
  onVideoCodec: (cb) => subscribe('video:codec', cb),
  onVideoSession: (cb) => subscribe('video:session', cb),
  onVideoPacket: (cb) => subscribe('video:packet', cb),
  onVideoError: (cb) => subscribe('video:error', cb),
  onDisplayPower: (cb) => subscribe('control:display-power-changed', cb),
  onClipboardSynced: (cb) => subscribe('clipboard:synced', cb),
  onTransferUpdate: (cb) => subscribe('files:transfer-update', cb),
  onWirelessReconnect: (cb) => subscribe('wireless:reconnect-status', cb),
  onWirelessState: (cb) => subscribe('wireless:state-changed', cb),
  onWindowState: (cb) => subscribe('window:state-changed', cb),
  onLayoutChanged: (cb) => subscribe('window:layout-changed', cb),
  onSettingsOpenChanged: (cb) => subscribe('settings:open-changed', cb),
  onSettingsChanged: (cb) => subscribe('settings:changed', cb),
  onSettingsSync: (cb) => subscribe('settings:sync', cb),
  onOpenOnboarding: (cb) => subscribe('app:open-onboarding', cb),
});

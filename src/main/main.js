'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, clipboard, dialog, nativeImage, screen } = require('electron');

const { SettingsStore } = require('./settings');
const { AdbManager, isWirelessSerial, getResourcesBaseDir } = require('./adb');
const { DeviceServerSession } = require('./server');
const { ControlChannel } = require('./control');
const { ClipboardSync } = require('./clipboard');
const { FileTransferManager } = require('./files');
const { WirelessManager } = require('./wireless');

let mainWindow = null;
let settingsStore = null;
let adbManager = null;
let serverSession = null;
let controlChannel = null;
let clipboardSync = null;
let fileManager = null;
let wirelessManager = null;

let activeSessionInfo = {
  connected: false,
  connecting: false,
  serial: null,
  deviceName: '',
  connectionType: 'usb',
  displayPowerOn: true,
  screenWidth: 0,
  screenHeight: 0,
};

let manualDisconnect = false;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

function broadcastSessionState() {
  sendToRenderer('session:state-changed', { ...activeSessionInfo });
}

function getAppIcon() {
  const iconsDir = path.join(getResourcesBaseDir(), 'icons');
  const preferred =
    process.platform === 'win32'
      ? path.join(iconsDir, 'icon.ico')
      : path.join(iconsDir, 'icon.png');
  if (fs.existsSync(preferred)) {
    return nativeImage.createFromPath(preferred);
  }
  const fallback = path.join(iconsDir, 'icon.png');
  if (fs.existsSync(fallback)) {
    return nativeImage.createFromPath(fallback);
  }
  return undefined;
}

function getDragIcon() {
  const dragPath = path.join(getResourcesBaseDir(), 'icons', 'drag-file.png');
  if (fs.existsSync(dragPath)) {
    return nativeImage.createFromPath(dragPath);
  }
  const appIcon = getAppIcon();
  if (appIcon && !appIcon.isEmpty()) {
    return appIcon.resize({ width: 32, height: 32 });
  }
  // Fallback 1x1 dark PNG so startDrag never fails on missing icon
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAA7EAAAOxAGVKw4bAAAAOklEQVRYhe3OMQEAAAgDINc/9K2hA+40kE6S9169AgICAgICAgICAgICAgICAgICAgICAgICAgIC3xY+4QEfN5Q5JgAAAABJRU5ErkJggg=='
  );
}

function getClampedWorkArea() {
  try {
    const disp = mainWindow
      ? screen.getDisplayMatching(mainWindow.getBounds())
      : screen.getPrimaryDisplay();
    return disp.workAreaSize;
  } catch (_) {
    return { width: 1440, height: 900 };
  }
}

function createWindow() {
  const settings = settingsStore.getAll();
  const workArea = getClampedWorkArea();
  const initHeight = Math.min(820, Math.max(600, workArea.height - 64));
  const initWidth = 448;

  mainWindow = new BrowserWindow({
    width: initWidth,
    height: initHeight,
    minWidth: 320,
    minHeight: 520,
    backgroundColor: '#000000',
    title: 'AXIOM',
    icon: getAppIcon(),
    frame: false,
    autoHideMenuBar: true,
    alwaysOnTop: Boolean(settings.alwaysOnTop),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });

  if (process.platform === 'darwin' && app.dock) {
    const dockIcon = getAppIcon();
    if (dockIcon && !dockIcon.isEmpty()) {
      app.dock.setIcon(dockIcon);
    }
  }

  mainWindow.setMenuBarVisibility(false);

  // Strict navigation lockdown: zero remote content
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
    }
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('focus', () => {
    if (clipboardSync) clipboardSync.setWindowFocused(true);
  });

  mainWindow.on('blur', () => {
    if (clipboardSync) clipboardSync.setWindowFocused(false);
  });

  mainWindow.on('enter-full-screen', () => {
    sendToRenderer('window:state-changed', {
      fullscreen: true,
      alwaysOnTop: mainWindow.isAlwaysOnTop(),
    });
  });

  mainWindow.on('leave-full-screen', () => {
    sendToRenderer('window:state-changed', {
      fullscreen: false,
      alwaysOnTop: mainWindow.isAlwaysOnTop(),
    });
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function connectToDevice(serial) {
  if (!serial) {
    throw new Error('No device selected.');
  }

  manualDisconnect = false;
  wirelessManager.stopAutoReconnect();

  if (serverSession.active) {
    await disconnectSession(true);
  }

  const settings = settingsStore.getAll();
  activeSessionInfo = {
    ...activeSessionInfo,
    connecting: true,
    connected: false,
    serial,
    connectionType: isWirelessSerial(serial) ? 'wifi' : 'usb',
    displayPowerOn: true,
  };
  broadcastSessionState();

  try {
    const started = await serverSession.start(serial, {
      maxSize: settings.maxSize,
      maxFps: settings.maxFps,
      bitrateMbps: settings.bitrateMbps,
      stayAwake: settings.stayAwake,
      clipboardSync: settings.clipboardSync,
    });

    const initialW = started.realScreenSize ? started.realScreenSize.width : 0;
    const initialH = started.realScreenSize ? started.realScreenSize.height : 0;

    controlChannel.attach(started.controlSocket, initialW, initialH);
    clipboardSync.setEnabled(settings.clipboardSync);
    clipboardSync.onSessionConnected();

    activeSessionInfo = {
      connected: true,
      connecting: false,
      serial: started.serial,
      deviceName: started.deviceName,
      connectionType: isWirelessSerial(started.serial) ? 'wifi' : 'usb',
      displayPowerOn: true,
      screenWidth: initialW,
      screenHeight: initialH,
    };
    broadcastSessionState();

    // M4: Apply "Turn phone screen off while connected" automatically if enabled
    if (settings.screenOffOnConnect) {
      setTimeout(() => {
        if (controlChannel.isConnected) {
          controlChannel.setDisplayPower(false);
        }
      }, 220);
    }

    return { ok: true, session: { ...activeSessionInfo } };
  } catch (err) {
    activeSessionInfo = {
      connected: false,
      connecting: false,
      serial: null,
      deviceName: '',
      connectionType: 'usb',
      displayPowerOn: true,
      screenWidth: 0,
      screenHeight: 0,
    };
    broadcastSessionState();
    throw err;
  }
}

async function disconnectSession(isManual = true) {
  manualDisconnect = isManual;
  if (isManual) {
    wirelessManager.stopAutoReconnect();
  }

  clipboardSync.onSessionDisconnected();

  await serverSession.stop({
    beforeClose: async () => {
      // M4: Always restore physical display power on disconnect
      if (controlChannel.isConnected && !controlChannel.displayPowerOn) {
        controlChannel.setDisplayPower(true);
        await new Promise((r) => setTimeout(r, 80));
      }
      controlChannel.detach();
    },
  });

  const previousSerial = activeSessionInfo.serial;
  const previousType = activeSessionInfo.connectionType;

  activeSessionInfo = {
    connected: false,
    connecting: false,
    serial: null,
    deviceName: '',
    connectionType: 'usb',
    displayPowerOn: true,
    screenWidth: 0,
    screenHeight: 0,
  };
  broadcastSessionState();

  // M7: Auto-reconnect when a wireless session drops unexpectedly
  if (!isManual && previousType === 'wifi' && previousSerial) {
    wirelessManager.startAutoReconnect(previousSerial, (addr) => {
      connectToDevice(addr).catch((err) => {
        sendToRenderer('video:error', { message: `Auto-reconnect failed: ${err.message}` });
      });
    });
  }
}

function registerServicesAndIpc() {
  settingsStore = new SettingsStore();
  adbManager = new AdbManager();
  serverSession = new DeviceServerSession(adbManager);
  controlChannel = new ControlChannel();
  clipboardSync = new ClipboardSync(controlChannel, clipboard);
  fileManager = new FileTransferManager(adbManager);
  wirelessManager = new WirelessManager(adbManager, settingsStore);

  // Wire device watcher
  adbManager.on('devices-changed', (devices) => {
    sendToRenderer('devices:changed', devices);
  });
  adbManager.on('adb-error', (err) => {
    sendToRenderer('adb:error', err);
  });

  // Wire video stream events
  serverSession.on('codec', (info) => {
    sendToRenderer('video:codec', info);
  });
  serverSession.on('session', (session) => {
    controlChannel.setScreenSize(session.width, session.height);
    activeSessionInfo.screenWidth = session.width;
    activeSessionInfo.screenHeight = session.height;
    sendToRenderer('video:session', session);
  });
  serverSession.on('packet', (pkt) => {
    sendToRenderer('video:packet', {
      isConfig: pkt.isConfig,
      isKeyFrame: pkt.isKeyFrame,
      pts: pkt.pts,
      width: pkt.width,
      height: pkt.height,
      receivedAt: pkt.receivedAt,
      data: pkt.data,
    });
  });
  serverSession.on('stream-error', (err) => {
    sendToRenderer('video:error', { message: err.message });
  });
  serverSession.on('disconnected', () => {
    if (!manualDisconnect) {
      disconnectSession(false).catch(() => {});
    }
  });

  // Wire control / display power / clipboard / files / wireless events
  controlChannel.on('display-power-changed', ({ on }) => {
    activeSessionInfo.displayPowerOn = on;
    sendToRenderer('control:display-power-changed', { on });
  });

  clipboardSync.on('synced', (info) => {
    sendToRenderer('clipboard:synced', info);
  });

  fileManager.on('transfer-update', (update) => {
    sendToRenderer('files:transfer-update', update);
  });

  wirelessManager.on('reconnect-status', (status) => {
    sendToRenderer('wireless:reconnect-status', status);
  });

  // === IPC Handlers ===

  ipcMain.handle('devices:list', async () => {
    try {
      const devices = await adbManager.listDevices(true);
      return { ok: true, devices };
    } catch (err) {
      return {
        ok: false,
        devices: [],
        error: err.adbError || { code: 'ADB_ERROR', message: err.message },
      };
    }
  });

  ipcMain.handle('adb:restart', async () => {
    try {
      await adbManager.restartServer();
      const devices = await adbManager.listDevices(true);
      return { ok: true, devices };
    } catch (err) {
      return {
        ok: false,
        error: err.adbError || { code: 'ADB_ERROR', message: err.message },
      };
    }
  });

  ipcMain.handle('session:connect', async (_event, serial) => {
    try {
      return await connectToDevice(serial);
    } catch (err) {
      return {
        ok: false,
        error: err.adbError || { code: 'CONNECT_FAILED', message: err.message },
      };
    }
  });

  ipcMain.handle('session:disconnect', async () => {
    await disconnectSession(true);
    return { ok: true };
  });

  ipcMain.handle('session:state', () => ({ ...activeSessionInfo }));

  // Window controls (M2)
  ipcMain.handle('window:always-on-top', (_event, flag) => {
    const next = Boolean(flag);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(next);
    }
    settingsStore.update({ alwaysOnTop: next });
    sendToRenderer('window:state-changed', {
      fullscreen: mainWindow ? mainWindow.isFullScreen() : false,
      alwaysOnTop: next,
    });
    return { ok: true, alwaysOnTop: next };
  });

  ipcMain.handle('window:toggle-fullscreen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, fullscreen: false };
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return { ok: true, fullscreen: next };
  });

  ipcMain.handle('window:set-layout-size', (_event, { width, height }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    if (mainWindow.isFullScreen() || mainWindow.isMaximized()) return { ok: false };
    const workArea = getClampedWorkArea();
    const cur = mainWindow.getBounds();
    const targetW = Math.max(
      320,
      Math.min(workArea.width - 32, Math.round(Number(width) || cur.width))
    );
    const targetH = Math.max(
      520,
      Math.min(workArea.height - 32, Math.round(Number(height) || cur.height))
    );
    // Keep top-left anchored inside screen bounds so the phone stays steady when revealing controls
    const nextX = Math.max(0, Math.min(cur.x, workArea.width - targetW));
    const nextY = Math.max(0, Math.min(cur.y, workArea.height - targetH));
    mainWindow.setBounds({ x: nextX, y: nextY, width: targetW, height: targetH }, true);
    return { ok: true, width: targetW, height: targetH };
  });

  ipcMain.handle('window:get-bounds', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { width: 448, height: 800 };
    return mainWindow.getBounds();
  });

  ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => mainWindow && mainWindow.close());

  // Input control (M3) — fire-and-forget IPC for minimum latency
  ipcMain.on('control:touch', (_event, payload) => {
    if (controlChannel.isConnected && payload) {
      controlChannel.sendTouch(payload);
    }
  });

  ipcMain.on('control:scroll', (_event, payload) => {
    if (controlChannel.isConnected && payload) {
      controlChannel.sendScroll(payload);
    }
  });

  ipcMain.on('control:keycode', (_event, payload) => {
    if (controlChannel.isConnected && payload) {
      if (payload.press) {
        controlChannel.pressKey(payload.keycode, payload.metastate || 0);
      } else {
        controlChannel.sendKeycode(
          payload.action,
          payload.keycode,
          payload.repeat || 0,
          payload.metastate || 0
        );
      }
    }
  });

  ipcMain.on('control:text', (_event, text) => {
    if (controlChannel.isConnected && typeof text === 'string' && text.length > 0) {
      controlChannel.sendText(text);
    }
  });

  ipcMain.on('control:nav', (_event, action) => {
    if (controlChannel.isConnected && typeof action === 'string') {
      controlChannel.pressNav(action);
    }
  });

  // Screen-off mode (M4)
  ipcMain.handle('control:display-power', (_event, on) => {
    if (!controlChannel.isConnected) {
      return { ok: false, error: 'Not connected to a device.' };
    }
    const ok = controlChannel.setDisplayPower(Boolean(on));
    return { ok, on: controlChannel.displayPowerOn };
  });

  // Clipboard sync (M5)
  ipcMain.handle('clipboard:sync-now', (_event, paste) => {
    const ok = clipboardSync.syncNowToPhone(Boolean(paste));
    return { ok };
  });

  // Files (M6)
  ipcMain.handle('files:list', async (_event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device to browse phone files.' };
    try {
      const listing = await fileManager.listDirectory(serial, remotePath || '/sdcard');
      return { ok: true, ...listing };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:push', async (_event, { localPaths, targetFolder }) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device before transferring files.' };
    const folder = targetFolder || settingsStore.get('pushFolder') || '/sdcard/Download';
    try {
      const results = await fileManager.pushItems(serial, localPaths || [], folder);
      return { ok: true, results };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:install-apk', async (_event, localPath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device before installing APKs.' };
    try {
      return await fileManager.installApk(serial, localPath);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:download', async (_event, { remotePath, isDir }) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device to download files.' };
    if (!mainWindow) return { ok: false, error: 'No active window.' };

    const defaultName = path.posix.basename(remotePath);
    let destPath = null;

    if (isDir) {
      const pick = await dialog.showOpenDialog(mainWindow, {
        title: `Download "${defaultName}" to folder`,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (pick.canceled || !pick.filePaths.length) return { ok: false, cancelled: true };
      destPath = path.join(pick.filePaths[0], defaultName);
    } else {
      const save = await dialog.showSaveDialog(mainWindow, {
        title: 'Download file from phone',
        defaultPath: defaultName,
      });
      if (save.canceled || !save.filePath) return { ok: false, cancelled: true };
      destPath = save.filePath;
    }

    try {
      return await fileManager.pullToLocal(serial, remotePath, destPath);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:drag-out', async (event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device first.' };
    try {
      const cachedPath = await fileManager.pullToDragCache(serial, remotePath);
      event.sender.startDrag({
        file: cachedPath,
        icon: getDragIcon(),
      });
      return { ok: true, localPath: cachedPath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:cancel', (_event, transferId) => {
    return { ok: fileManager.cancelTransfer(transferId) };
  });

  // Wireless (M7)
  ipcMain.handle('wireless:go-wireless', async (_event, serial) => {
    const targetSerial = serial || activeSessionInfo.serial;
    if (!targetSerial) return { ok: false, error: 'No USB device connected.' };
    if (isWirelessSerial(targetSerial)) {
      return { ok: false, error: 'This device is already connected over Wi-Fi.' };
    }
    try {
      const res = await wirelessManager.enableTcpipAndConnect(
        targetSerial,
        activeSessionInfo.deviceName
      );
      return res;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:pair', async (_event, params) => {
    try {
      return await wirelessManager.pairWireless(params);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:connect', async (_event, address) => {
    try {
      return await wirelessManager.connectAddress(address);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:disconnect', async (_event, address) => {
    try {
      return await wirelessManager.disconnectAddress(address);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:mdns', async () => {
    const services = await wirelessManager.discoverMdns();
    return { ok: true, services };
  });

  ipcMain.handle('wireless:paired-list', () => ({
    ok: true,
    devices: wirelessManager.getPairedDevices(),
  }));

  ipcMain.handle('wireless:paired-remove', (_event, address) => ({
    ok: true,
    devices: wirelessManager.removePairedDevice(address),
  }));

  ipcMain.handle('wireless:cancel-reconnect', () => {
    wirelessManager.stopAutoReconnect();
    return { ok: true };
  });

  // Settings
  ipcMain.handle('settings:get', () => settingsStore.getAll());

  ipcMain.handle('settings:update', (_event, patch) => {
    const updated = settingsStore.update(patch || {});
    if (mainWindow && !mainWindow.isDestroyed() && patch && 'alwaysOnTop' in patch) {
      mainWindow.setAlwaysOnTop(updated.alwaysOnTop);
    }
    if (patch && 'clipboardSync' in patch) {
      clipboardSync.setEnabled(updated.clipboardSync);
    }
    return updated;
  });

  ipcMain.handle('settings:reset', () => {
    const updated = settingsStore.reset();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(updated.alwaysOnTop);
    }
    clipboardSync.setEnabled(updated.clipboardSync);
    return updated;
  });
}

app.whenReady().then(() => {
  registerServicesAndIpc();
  createWindow();

  adbManager.ensureServer().catch(() => {});
  adbManager.startWatching(2000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();

  (async () => {
    try {
      if (adbManager) adbManager.stopWatching();
      if (wirelessManager) wirelessManager.stopAutoReconnect();
      if (serverSession && serverSession.active) {
        await disconnectSession(true);
      }
      if (clipboardSync) clipboardSync.destroy();
      if (fileManager) fileManager.cleanupDragCache();
    } finally {
      app.exit(0);
    }
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  dialog,
  nativeImage,
  screen,
  systemPreferences,
} = require('electron');

const { SettingsStore, resolveStreamOptions } = require('./settings');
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
let transparencySupported = true;
let windowDragState = null;
let lastGutterSide = 'right';
let pendingScreenOffOnFirstSession = false;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

function broadcastSessionState() {
  if (adbManager) adbManager.setActiveSerial(activeSessionInfo.serial);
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

function getCurrentDisplayWorkArea() {
  try {
    const disp = mainWindow && !mainWindow.isDestroyed()
      ? screen.getDisplayMatching(mainWindow.getBounds())
      : screen.getPrimaryDisplay();
    if (disp && disp.workArea) {
      return {
        x: disp.workArea.x,
        y: disp.workArea.y,
        width: disp.workArea.width,
        height: disp.workArea.height,
      };
    }
  } catch (_) {}
  return { x: 0, y: 0, width: 1440, height: 900 };
}

function clampBoundsToWorkArea(bounds, workArea) {
  const maxW = Math.max(260, workArea.width - 16);
  const maxH = Math.max(420, workArea.height - 16);
  const width = Math.max(260, Math.min(maxW, Math.round(bounds.width)));
  const height = Math.max(420, Math.min(maxH, Math.round(bounds.height)));
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - width;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - height;
  const x = Math.max(minX, Math.min(maxX, Math.round(bounds.x)));
  const y = Math.max(minY, Math.min(maxY, Math.round(bounds.y)));
  return { x, y, width, height };
}

function computePreferredGutterSide(bounds, workArea) {
  const spaceRight = (workArea.x + workArea.width) - (bounds.x + bounds.width);
  const spaceLeft = bounds.x - workArea.x;
  // Flip to left when right side is tight near screen edge and left has more room
  if (lastGutterSide === 'right') {
    if (spaceRight < 96 && spaceLeft > spaceRight + 40) {
      lastGutterSide = 'left';
    }
  } else if (spaceLeft < 96 && spaceRight > spaceLeft + 40) {
    lastGutterSide = 'right';
  }
  return lastGutterSide;
}

function detectTransparencySupport() {
  if (process.platform === 'win32') {
    try {
      if (systemPreferences && typeof systemPreferences.isAeroGlassEnabled === 'function') {
        return systemPreferences.isAeroGlassEnabled();
      }
    } catch (_) {}
    return true;
  }
  if (process.platform === 'linux') {
    // Allow transparent windows when running under Wayland/compositor; fallback if disabled
    if (process.env.AXIOM_NO_TRANSPARENCY === '1') return false;
    return true;
  }
  return true;
}

function createWindow() {
  const settings = settingsStore.getAll();
  const workArea = getCurrentDisplayWorkArea();
  const initHeight = Math.min(600, Math.max(480, workArea.height - 120));
  const initWidth = 342; // Compact phone cutout (~276px) + closer hovering logo gutter (~50px) + padding
  const startX = workArea.x + Math.round((workArea.width - initWidth) / 2);
  const startY = workArea.y + Math.round((workArea.height - initHeight) / 2);

  transparencySupported = detectTransparencySupport();

  const buildWindowOpts = (useTransparent) => ({
    x: startX,
    y: startY,
    width: initWidth,
    height: initHeight,
    minWidth: 260,
    minHeight: 420,
    transparent: useTransparent,
    backgroundColor: useTransparent ? '#00000000' : '#000000',
    hasShadow: false,
    title: 'AXIOM',
    icon: getAppIcon(),
    frame: false,
    resizable: true,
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

  try {
    mainWindow = new BrowserWindow(buildWindowOpts(transparencySupported));
  } catch (_) {
    transparencySupported = false;
    mainWindow = new BrowserWindow(buildWindowOpts(false));
  }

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
    const wa = getCurrentDisplayWorkArea();
    const side = computePreferredGutterSide(mainWindow.getBounds(), wa);
    sendToRenderer('window:state-changed', {
      fullscreen: mainWindow.isFullScreen(),
      alwaysOnTop: mainWindow.isAlwaysOnTop(),
      transparent: transparencySupported,
      gutterSide: side,
    });
  });

  mainWindow.on('moved', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const wa = getCurrentDisplayWorkArea();
    const side = computePreferredGutterSide(mainWindow.getBounds(), wa);
    sendToRenderer('window:gutter-side', { gutterSide: side });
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
  const connType = isWirelessSerial(serial) ? 'wifi' : 'usb';
  const streamOpts = resolveStreamOptions(settings, connType);

  activeSessionInfo = {
    ...activeSessionInfo,
    connecting: true,
    connected: false,
    serial,
    connectionType: connType,
    displayPowerOn: true,
  };
  broadcastSessionState();

  try {
    const started = await serverSession.start(serial, {
      maxSize: streamOpts.maxSize,
      maxFps: streamOpts.maxFps,
      bitrateMbps: streamOpts.bitrateMbps,
      stayAwake: settings.stayAwake,
      clipboardSync: settings.clipboardSync,
    });

    // Prefer authoritative video stream session dimensions (already parsed when
    // the session header arrives in the initial metadata TCP segment) over
    // physical `wm size` so ControlChannel never sends a mismatched screenSize.
    const initialW =
      (started.videoSize && started.videoSize.width) ||
      (started.realScreenSize && started.realScreenSize.width) ||
      0;
    const initialH =
      (started.videoSize && started.videoSize.height) ||
      (started.realScreenSize && started.realScreenSize.height) ||
      0;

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
      wifiTuned: streamOpts.wifiTuned,
    };
    broadcastSessionState();

    // M4: Apply "Turn phone screen off while connected" cleanly once first session frame is live
    pendingScreenOffOnFirstSession = Boolean(settings.screenOffOnConnect);
    if (pendingScreenOffOnFirstSession) {
      setTimeout(() => {
        if (pendingScreenOffOnFirstSession && controlChannel.isConnected) {
          pendingScreenOffOnFirstSession = false;
          controlChannel.setDisplayPower(false);
        }
      }, 750);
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

  // Security: if manual disconnect and session started via USB tcpip, optionally run `adb usb`
  if (isManual && previousType === 'wifi') {
    try {
      await wirelessManager.cleanupTcpipOnDisconnect(previousSerial);
    } catch (_) {}
  }

  activeSessionInfo = {
    connected: false,
    connecting: false,
    serial: null,
    deviceName: '',
    connectionType: 'usb',
    displayPowerOn: true,
    screenWidth: 0,
    screenHeight: 0,
    reconnecting: false,
  };
  broadcastSessionState();

  // M7: Auto-reconnect when a wireless session drops unexpectedly (backoff 1s,2s,4s,8s,15s)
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

    // Apply screen-off reliably after the display session is live (after server's 500ms power-on)
    if (pendingScreenOffOnFirstSession && controlChannel.isConnected) {
      pendingScreenOffOnFirstSession = false;
      setTimeout(() => {
        if (controlChannel.isConnected && controlChannel.displayPowerOn) {
          controlChannel.setDisplayPower(false);
        }
      }, 150);
    }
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

  wirelessManager.on('state-changed', (wsState) => {
    sendToRenderer('wireless:state-changed', wsState);
  });

  // === IPC Handlers ===

  ipcMain.handle('devices:list', async () => {
    try {
      const devices = await adbManager.listDevices(true, activeSessionInfo.serial);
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

  ipcMain.handle('window:set-layout-size', (_event, { width, height, anchorSide }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    if (mainWindow.isFullScreen() || mainWindow.isMaximized()) {
      return { ok: false, gutterSide: lastGutterSide };
    }
    const workArea = getCurrentDisplayWorkArea();
    const cur = mainWindow.getBounds();
    const nextW = Math.round(Number(width) || cur.width);
    const nextH = Math.round(Number(height) || cur.height);

    // When gutter is on the left, keep the phone (right side) visually anchored!
    const side = anchorSide || lastGutterSide;
    const rawX = side === 'left' ? cur.x + (cur.width - nextW) : cur.x;
    const clamped = clampBoundsToWorkArea(
      { x: rawX, y: cur.y, width: nextW, height: nextH },
      workArea
    );
    mainWindow.setBounds(clamped, false);
    const resolvedSide = computePreferredGutterSide(clamped, workArea);
    return {
      ok: true,
      width: clamped.width,
      height: clamped.height,
      gutterSide: resolvedSide,
      transparent: transparencySupported,
    };
  });

  ipcMain.handle('window:get-bounds', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { x: 0, y: 0, width: 446, height: 760, gutterSide: lastGutterSide, transparent: transparencySupported };
    }
    const b = mainWindow.getBounds();
    const wa = getCurrentDisplayWorkArea();
    return {
      ...b,
      gutterSide: computePreferredGutterSide(b, wa),
      transparent: transparencySupported,
    };
  });

  ipcMain.on('window:set-ignore-mouse', (_event, ignore) => {
    if (!mainWindow || mainWindow.isDestroyed() || !transparencySupported) return;
    if (ignore) {
      mainWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      mainWindow.setIgnoreMouseEvents(false);
    }
  });

  ipcMain.on('window:drag-start', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isFullScreen() || mainWindow.isMaximized()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = mainWindow.getBounds();
    windowDragState = {
      startCursorX: cursor.x,
      startCursorY: cursor.y,
      startWinX: bounds.x,
      startWinY: bounds.y,
    };
  });

  ipcMain.on('window:drag-move', () => {
    if (!windowDragState || !mainWindow || mainWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const nextX = windowDragState.startWinX + (cursor.x - windowDragState.startCursorX);
    const nextY = windowDragState.startWinY + (cursor.y - windowDragState.startCursorY);
    mainWindow.setPosition(Math.round(nextX), Math.round(nextY), false);
  });

  ipcMain.on('window:drag-end', () => {
    windowDragState = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const wa = getCurrentDisplayWorkArea();
    const side = computePreferredGutterSide(mainWindow.getBounds(), wa);
    sendToRenderer('window:gutter-side', { gutterSide: side });
  });

  ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('window:clean-close', async () => {
    try {
      if (serverSession && serverSession.active) {
        await disconnectSession(true);
      }
    } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
    return { ok: true };
  });
  ipcMain.on('window:close', async () => {
    try {
      if (serverSession && serverSession.active) {
        await disconnectSession(true);
      }
    } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });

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

  // Wireless (M7 — full 4-method flow + diagnostics + state machine)
  ipcMain.handle('wireless:state', () => wirelessManager.getState());

  ipcMain.handle('wireless:check-mdns', async () => wirelessManager.checkMdns());

  ipcMain.handle('wireless:qr-start', async () => {
    try {
      return await wirelessManager.startQrPairing({
        onConnected: (connected) => {
          if (connected && connected.address) {
            connectToDevice(connected.address).catch((err) => {
              sendToRenderer('video:error', { message: `Mirror start failed: ${err.message}` });
            });
          }
        },
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:qr-cancel', () => {
    wirelessManager.cancelQrPairing(true);
    return { ok: true };
  });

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
      if (res.ok && res.address) {
        // Automatically switch the running mirror session over to Wi-Fi
        await connectToDevice(res.address);
      }
      return res;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:pair', async (_event, params) => {
    try {
      const res = await wirelessManager.pairWithCode(params);
      if (res.ok && res.autoConnected && res.address) {
        await connectToDevice(res.address);
      }
      return res;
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

  ipcMain.handle('wireless:reconnect-saved', async (_event, deviceOrAddress) => {
    try {
      const res = await wirelessManager.reconnectSavedDevice(deviceOrAddress);
      if (res.ok && res.address) {
        await connectToDevice(res.address);
      }
      return res;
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
    wirelessManager.stopAutoReconnect(true);
    return { ok: true };
  });

  ipcMain.handle('wireless:diagnostics', async (_event, opts) => {
    try {
      return await wirelessManager.runDiagnostics(opts || {});
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('wireless:copy-text', (_event, text) => {
    try {
      clipboard.writeText(String(text || ''));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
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
    if (patch && 'screenOffOnConnect' in patch && controlChannel.isConnected) {
      controlChannel.setDisplayPower(!updated.screenOffOnConnect);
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

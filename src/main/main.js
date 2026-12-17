'use strict';

const fs = require('fs');
const path = require('path');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  clipboard,
  dialog,
  nativeImage,
  nativeTheme,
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
const {
  WINDOW_PAD,
  BASE_PHONE_W,
  BASE_PHONE_H,
  GUTTER_COLLAPSED_W,
  clampScale,
  computePhoneDimensions,
  computeSettingsWindowBounds,
  computeWindowBoundsForPhone,
  extractPhoneOriginFromWindowBounds,
  validatePhonePositionOnDisplays,
} = require('./window-layout');

let mainWindow = null;
let settingsWindow = null;
let tray = null;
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
let pendingScreenOffOnFirstSession = false;

const layoutState = {
  phoneX: 0,
  phoneY: 0,
  phoneW: BASE_PHONE_W,
  phoneH: BASE_PHONE_H,
  canvasW: 0,
  canvasH: 0,
  gutterSide: 'right',
  gutterW: GUTTER_COLLAPSED_W,
  filesW: 0,
  sideW: GUTTER_COLLAPSED_W,
  settingsSide: null,
  settingsW: 0,
  leftExtW: 0,
  rightExtW: GUTTER_COLLAPSED_W,
  bubblesOpen: false,
  filesOpen: false,
  settingsOpen: false,
  connected: false,
  streamWidth: 0,
  streamHeight: 0,
  scale: 1.0,
};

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

function getDragIconForFile(localPath) {
  if (localPath && /\.(png|jpe?g|webp|bmp|gif)$/i.test(localPath)) {
    try {
      const img = nativeImage.createFromPath(localPath);
      if (img && !img.isEmpty()) {
        const size = img.getSize();
        const scale = size.width >= size.height ? { width: 64 } : { height: 64 };
        return img.resize(scale);
      }
    } catch (_) {}
  }
  return getDragIcon();
}

function getDisplayWorkAreaForRect(rect) {
  try {
    const disp = rect
      ? screen.getDisplayMatching({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        })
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

function getCurrentDisplayWorkArea() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return getDisplayWorkAreaForRect({
      x: layoutState.phoneX,
      y: layoutState.phoneY,
      width: layoutState.phoneW,
      height: layoutState.phoneH,
    });
  }
  return getDisplayWorkAreaForRect(null);
}

function clampPhoneOriginToWorkArea(phoneX, phoneY, phoneW, phoneH, workArea) {
  const minX = workArea.x + WINDOW_PAD;
  const maxX = Math.max(minX, workArea.x + workArea.width - phoneW - WINDOW_PAD);
  const minY = workArea.y + WINDOW_PAD;
  const maxY = Math.max(minY, workArea.y + workArea.height - phoneH - WINDOW_PAD);
  return {
    phoneX: Math.round(Math.max(minX, Math.min(maxX, phoneX))),
    phoneY: Math.round(Math.max(minY, Math.min(maxY, phoneY))),
  };
}

function flushTransparentFrame(win = mainWindow) {
  if (transparencySupported && process.platform === 'win32' && win && !win.isDestroyed()) {
    // Forces Windows 11 DWM WS_EX_LAYERED redraw to clear any stale non-client paint
    // across setBounds(), focus/blur, and alwaysOnTop transitions (0 white pixels verified).
    win.setOpacity(0.999);
    win.setOpacity(1);
  }
}

function isSettingsWindowVisible() {
  return Boolean(settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible());
}

function positionSettingsWindow() {
  if (!settingsWindow || settingsWindow.isDestroyed()) return null;
  const workArea = getCurrentDisplayWorkArea();
  const bounds = computeSettingsWindowBounds({
    phoneX: layoutState.phoneX,
    phoneY: layoutState.phoneY,
    phoneW: layoutState.phoneW,
    phoneH: layoutState.phoneH,
    gutterSide: layoutState.gutterSide,
    gutterW: layoutState.gutterW,
    filesW: layoutState.filesW,
    workArea,
  });
  const cur = settingsWindow.getBounds();
  if (
    cur.x !== bounds.x ||
    cur.y !== bounds.y ||
    cur.width !== bounds.width ||
    cur.height !== bounds.height
  ) {
    settingsWindow.setBounds(
      { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      false
    );
    flushTransparentFrame(settingsWindow);
  }
  return bounds;
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) return settingsWindow;
  const settings = settingsStore ? settingsStore.getAll() : { alwaysOnTop: false };
  const workArea = getCurrentDisplayWorkArea();
  const bounds = computeSettingsWindowBounds({
    phoneX: layoutState.phoneX,
    phoneY: layoutState.phoneY,
    phoneW: layoutState.phoneW,
    phoneH: layoutState.phoneH,
    gutterSide: layoutState.gutterSide,
    gutterW: layoutState.gutterW,
    filesW: layoutState.filesW,
    workArea,
  });

  const opts = (useTransparent) => ({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 260,
    minHeight: 360,
    transparent: useTransparent,
    backgroundColor: useTransparent ? '#00000000' : '#000000',
    backgroundMaterial: 'none',
    hasShadow: false,
    roundedCorners: false,
    title: 'AXIOM Settings',
    icon: getAppIcon(),
    frame: false,
    thickFrame: false,
    resizable: true,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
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
    settingsWindow = new BrowserWindow(opts(transparencySupported));
  } catch (_) {
    settingsWindow = new BrowserWindow(opts(false));
  }

  settingsWindow.removeMenu();
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  settingsWindow.loadFile(path.join(__dirname, '../renderer/settings-window.html'));

  settingsWindow.on('show', () => flushTransparentFrame(settingsWindow));
  settingsWindow.on('focus', () => flushTransparentFrame(settingsWindow));
  settingsWindow.on('blur', () => flushTransparentFrame(settingsWindow));
  settingsWindow.on('closed', () => {
    settingsWindow = null;
    sendToRenderer('settings:open-changed', { open: false });
  });

  return settingsWindow;
}

function openSettingsWindow() {
  const win = createSettingsWindow();
  if (!win || win.isDestroyed()) return { ok: false, open: false };
  positionSettingsWindow();
  const current = settingsStore ? settingsStore.getAll() : {};
  if (win.webContents && !win.webContents.isLoading()) {
    win.webContents.send('settings:sync', current);
  } else if (win.webContents) {
    win.webContents.once('did-finish-load', () => {
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.webContents.send('settings:sync', settingsStore.getAll());
      }
    });
  }
  win.show();
  win.focus();
  flushTransparentFrame(win);
  sendToRenderer('settings:open-changed', { open: true });
  return { ok: true, open: true };
}

function closeSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) {
    settingsWindow.hide();
  }
  sendToRenderer('settings:open-changed', { open: false });
  return { ok: true, open: false };
}

function toggleSettingsWindow() {
  if (isSettingsWindowVisible()) {
    return closeSettingsWindow();
  }
  return openSettingsWindow();
}

function getLayoutSnapshot() {
  return {
    ok: true,
    phoneX: layoutState.phoneX,
    phoneY: layoutState.phoneY,
    phoneW: layoutState.phoneW,
    phoneH: layoutState.phoneH,
    canvasW: layoutState.canvasW,
    canvasH: layoutState.canvasH,
    gutterSide: layoutState.gutterSide,
    gutterW: layoutState.gutterW,
    filesW: layoutState.filesW,
    sideW: layoutState.sideW,
    settingsSide: layoutState.settingsSide,
    settingsW: layoutState.settingsW,
    leftExtW: layoutState.leftExtW,
    rightExtW: layoutState.rightExtW,
    bubblesOpen: layoutState.bubblesOpen,
    filesOpen: layoutState.filesOpen,
    settingsOpen: layoutState.settingsOpen,
    scale: layoutState.scale,
    transparent: transparencySupported,
    width: layoutState.phoneW + layoutState.leftExtW + layoutState.rightExtW + 2 * WINDOW_PAD,
    height: layoutState.phoneH + 2 * WINDOW_PAD,
  };
}

function applyWindowLayout(patch = {}) {
  const prevPhoneW = layoutState.phoneW;
  const prevPhoneH = layoutState.phoneH;

  if (patch.connected !== undefined) layoutState.connected = Boolean(patch.connected);
  if (patch.streamWidth !== undefined) layoutState.streamWidth = Number(patch.streamWidth) || 0;
  if (patch.streamHeight !== undefined) layoutState.streamHeight = Number(patch.streamHeight) || 0;
  if (patch.bubblesOpen !== undefined) layoutState.bubblesOpen = Boolean(patch.bubblesOpen);
  if (patch.filesOpen !== undefined) layoutState.filesOpen = Boolean(patch.filesOpen);
  if (patch.settingsOpen !== undefined) layoutState.settingsOpen = Boolean(patch.settingsOpen);
  if (patch.scale !== undefined) layoutState.scale = clampScale(patch.scale);

  const workArea = getCurrentDisplayWorkArea();
  const dims = computePhoneDimensions({
    connected: layoutState.connected,
    streamWidth: layoutState.streamWidth,
    streamHeight: layoutState.streamHeight,
    scale: layoutState.scale,
    workArea,
  });

  layoutState.phoneW = dims.phoneW;
  layoutState.phoneH = dims.phoneH;
  layoutState.canvasW = dims.canvasW;
  layoutState.canvasH = dims.canvasH;
  layoutState.scale = dims.scale;

  // Only re-clamp phone origin if the phone's own size changed (e.g. scaling or rotation),
  // NEVER when only toggling bubbles, files, or settings — guaranteeing zero position jump!
  const phoneSizeChanged = dims.phoneW !== prevPhoneW || dims.phoneH !== prevPhoneH;
  if (phoneSizeChanged) {
    const clampedOrigin = clampPhoneOriginToWorkArea(
      layoutState.phoneX,
      layoutState.phoneY,
      layoutState.phoneW,
      layoutState.phoneH,
      workArea
    );
    layoutState.phoneX = clampedOrigin.phoneX;
    layoutState.phoneY = clampedOrigin.phoneY;
  }

  const nextBounds = computeWindowBoundsForPhone({
    phoneX: layoutState.phoneX,
    phoneY: layoutState.phoneY,
    phoneW: layoutState.phoneW,
    phoneH: layoutState.phoneH,
    bubblesOpen: layoutState.bubblesOpen,
    filesOpen: layoutState.filesOpen,
    settingsOpen: false, // Settings runs in its own sibling BrowserWindow so mainWindow never shifts X!
    currentSide: layoutState.gutterSide,
    workArea,
  });

  layoutState.gutterSide = nextBounds.gutterSide;
  layoutState.gutterW = nextBounds.gutterW;
  layoutState.filesW = nextBounds.filesW;
  layoutState.sideW = nextBounds.sideW;
  layoutState.settingsSide = nextBounds.settingsSide;
  layoutState.settingsW = nextBounds.settingsW;
  layoutState.leftExtW = nextBounds.leftExtW;
  layoutState.rightExtW = nextBounds.rightExtW;

  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFullScreen() && !mainWindow.isMaximized()) {
    const cur = mainWindow.getBounds();
    if (
      cur.x !== nextBounds.x ||
      cur.y !== nextBounds.y ||
      cur.width !== nextBounds.width ||
      cur.height !== nextBounds.height
    ) {
      mainWindow.setBounds(
        {
          x: nextBounds.x,
          y: nextBounds.y,
          width: nextBounds.width,
          height: nextBounds.height,
        },
        false
      );
      flushTransparentFrame();
    }
  }

  // Keep dedicated floating Settings window aligned whenever phone scales/rotates/flips
  if (isSettingsWindowVisible()) {
    positionSettingsWindow();
  }

  if (patch.persistScale && settingsStore) {
    settingsStore.update({ phoneScale: layoutState.scale });
  }

  return getLayoutSnapshot();
}

function getTrayIcon() {
  const iconsDir = path.join(getResourcesBaseDir(), 'icons');
  const candidates =
    process.platform === 'win32'
      ? [path.join(iconsDir, 'logo-cutout.png'), path.join(iconsDir, 'icon.ico'), path.join(iconsDir, 'icon.png')]
      : [path.join(iconsDir, 'logo-cutout.png'), path.join(iconsDir, 'icon.png')];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        return img.resize({ width: 16, height: 16 });
      }
    }
  }
  return getDragIcon().resize({ width: 16, height: 16 });
}

function toggleWindowVisibility() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
  const menu = Menu.buildFromTemplate([
    {
      label: visible ? 'Hide AXIOM' : 'Show AXIOM',
      click: () => toggleWindowVisibility(),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => app.quit(),
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;
  try {
    tray = new Tray(getTrayIcon());
    tray.setToolTip('AXIOM');
    tray.on('click', () => toggleWindowVisibility());
    refreshTrayMenu();
  } catch (err) {
    console.warn('[Tray] Failed to create system tray:', err.message);
  }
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
  const primaryWorkArea = getDisplayWorkAreaForRect(null);
  const displays = (() => {
    try {
      return screen.getAllDisplays();
    } catch (_) {
      return [{ workArea: primaryWorkArea }];
    }
  })();

  layoutState.scale = clampScale(settings.phoneScale);
  layoutState.connected = false;
  layoutState.streamWidth = 0;
  layoutState.streamHeight = 0;
  layoutState.bubblesOpen = false;
  layoutState.filesOpen = false;
  layoutState.settingsOpen = false;

  const initDims = computePhoneDimensions({
    connected: false,
    scale: layoutState.scale,
    workArea: primaryWorkArea,
  });
  layoutState.phoneW = initDims.phoneW;
  layoutState.phoneH = initDims.phoneH;
  layoutState.canvasW = 0;
  layoutState.canvasH = 0;

  const validated = validatePhonePositionOnDisplays(
    settings.windowPosition,
    layoutState.phoneW,
    layoutState.phoneH,
    displays,
    primaryWorkArea
  );
  layoutState.phoneX = validated.phoneX;
  layoutState.phoneY = validated.phoneY;

  const initialBounds = computeWindowBoundsForPhone({
    phoneX: layoutState.phoneX,
    phoneY: layoutState.phoneY,
    phoneW: layoutState.phoneW,
    phoneH: layoutState.phoneH,
    bubblesOpen: false,
    filesOpen: false,
    currentSide: 'right',
    workArea: validated.workArea,
  });
  layoutState.gutterSide = initialBounds.gutterSide;
  layoutState.gutterW = initialBounds.gutterW;
  layoutState.filesW = initialBounds.filesW;
  layoutState.sideW = initialBounds.sideW;
  layoutState.settingsSide = initialBounds.settingsSide;
  layoutState.settingsW = initialBounds.settingsW;
  layoutState.leftExtW = initialBounds.leftExtW;
  layoutState.rightExtW = initialBounds.rightExtW;

  transparencySupported = detectTransparencySupport();

  // On Windows 11 (including 125%/150% DPI), thickFrame: false + resizable: true +
  // frame: false + transparent: true + backgroundMaterial: 'none' + Menu.setApplicationMenu(null)
  // prevents Chromium/DWM from painting a ghost white "AXIOM" caption bar on setBounds()/blur
  // (whereas resizable: false triggers a non-client WM_NCPAINT fallback on Windows 11 DPI scaling).
  const buildWindowOpts = (useTransparent) => ({
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: 200,
    minHeight: 240,
    transparent: useTransparent,
    backgroundColor: useTransparent ? '#00000000' : '#000000',
    backgroundMaterial: 'none',
    hasShadow: false,
    roundedCorners: false,
    title: 'AXIOM',
    icon: getAppIcon(),
    frame: false,
    thickFrame: false,
    resizable: true,
    maximizable: false,
    skipTaskbar: false,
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

  mainWindow.removeMenu();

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
    refreshTrayMenu();
    sendToRenderer('window:state-changed', {
      fullscreen: mainWindow.isFullScreen(),
      alwaysOnTop: mainWindow.isAlwaysOnTop(),
      transparent: transparencySupported,
      gutterSide: layoutState.gutterSide,
      layout: getLayoutSnapshot(),
    });
  });

  mainWindow.on('show', () => {
    flushTransparentFrame();
    refreshTrayMenu();
  });
  mainWindow.on('hide', () => {
    closeSettingsWindow();
    refreshTrayMenu();
  });
  mainWindow.on('minimize', () => {
    closeSettingsWindow();
    refreshTrayMenu();
  });
  mainWindow.on('restore', () => {
    flushTransparentFrame();
    refreshTrayMenu();
  });

  mainWindow.on('focus', () => {
    flushTransparentFrame();
    if (clipboardSync) clipboardSync.setWindowFocused(true);
  });

  mainWindow.on('blur', () => {
    flushTransparentFrame();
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
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.destroy();
      settingsWindow = null;
    }
    mainWindow = null;
    refreshTrayMenu();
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
      flushTransparentFrame();
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.setAlwaysOnTop(next);
      if (settingsWindow.isVisible()) flushTransparentFrame(settingsWindow);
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

  ipcMain.handle('window:apply-layout', (_event, patch) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    return applyWindowLayout(patch || {});
  });

  ipcMain.handle('window:get-bounds', () => {
    return getLayoutSnapshot();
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
    const setBounds = isSettingsWindowVisible() ? settingsWindow.getBounds() : null;
    windowDragState = {
      startCursorX: cursor.x,
      startCursorY: cursor.y,
      startWinX: bounds.x,
      startWinY: bounds.y,
      startSetX: setBounds ? setBounds.x : null,
      startSetY: setBounds ? setBounds.y : null,
    };
  });

  ipcMain.on('window:drag-move', () => {
    if (!windowDragState || !mainWindow || mainWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const dx = cursor.x - windowDragState.startCursorX;
    const dy = cursor.y - windowDragState.startCursorY;
    mainWindow.setPosition(
      Math.round(windowDragState.startWinX + dx),
      Math.round(windowDragState.startWinY + dy),
      false
    );
    if (windowDragState.startSetX !== null && isSettingsWindowVisible()) {
      settingsWindow.setPosition(
        Math.round(windowDragState.startSetX + dx),
        Math.round(windowDragState.startSetY + dy),
        false
      );
    }
  });

  ipcMain.on('window:drag-end', () => {
    const wasDragging = Boolean(windowDragState);
    windowDragState = null;
    if (!wasDragging || !mainWindow || mainWindow.isDestroyed()) return;

    const cur = mainWindow.getBounds();
    const origin = extractPhoneOriginFromWindowBounds(cur, layoutState.leftExtW);
    const wa = getDisplayWorkAreaForRect({
      x: origin.phoneX,
      y: origin.phoneY,
      width: layoutState.phoneW,
      height: layoutState.phoneH,
    });
    const clamped = clampPhoneOriginToWorkArea(
      origin.phoneX,
      origin.phoneY,
      layoutState.phoneW,
      layoutState.phoneH,
      wa
    );
    layoutState.phoneX = clamped.phoneX;
    layoutState.phoneY = clamped.phoneY;

    if (settingsStore) {
      settingsStore.update({
        windowPosition: { x: layoutState.phoneX, y: layoutState.phoneY },
      });
    }

    // Re-evaluate gutter side around the fixed phone origin (flips cleanly if parked near edge)
    const snapshot = applyWindowLayout({});
    sendToRenderer('window:layout-changed', snapshot);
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

  ipcMain.handle('files:push-buffer', async (_event, { filename, data, targetFolder }) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device before transferring files.' };
    const folder = targetFolder || settingsStore.get('pushFolder') || '/sdcard/Download';
    try {
      const results = await fileManager.pushBuffer(serial, filename, data, folder);
      return { ok: true, results };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:recent-photos', async (_event, limit) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device to view phone photos.' };
    try {
      const photos = await fileManager.listRecentPhotos(serial, Number(limit) || 30);
      return { ok: true, photos };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:photo-thumb', async (_event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Not connected.' };
    try {
      const localPath = await fileManager.ensurePhotoCached(serial, remotePath);
      const img = nativeImage.createFromPath(localPath);
      if (img && !img.isEmpty()) {
        const resized = img.resize({ width: 150 });
        return { ok: true, dataUrl: resized.toDataURL(), cached: true };
      }
      return { ok: true, dataUrl: '', cached: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:prefetch', async (_event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false };
    try {
      await fileManager.ensurePhotoCached(serial, remotePath);
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  });

  ipcMain.handle('files:copy-image', async (_event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device first.' };
    try {
      const localPath = await fileManager.ensurePhotoCached(serial, remotePath);
      const img = nativeImage.createFromPath(localPath);
      if (!img || img.isEmpty()) {
        return { ok: false, error: 'Could not decode image for clipboard.' };
      }
      clipboard.writeImage(img);
      return { ok: true };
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

  // Synchronous instant drag-out when file is already cached locally (zero delay for Windows OLE DoDragDrop!)
  ipcMain.on('files:drag-out-sync', (event, remotePath) => {
    const cachedPath = fileManager.getCachedLocalPath(remotePath);
    if (!cachedPath) {
      event.returnValue = { ok: false, needsPull: true };
      return;
    }
    try {
      event.sender.startDrag({
        file: cachedPath,
        icon: getDragIconForFile(cachedPath),
      });
      event.returnValue = { ok: true, localPath: cachedPath };
    } catch (err) {
      event.returnValue = { ok: false, error: err.message };
    }
  });

  ipcMain.handle('files:drag-out', async (event, remotePath) => {
    const serial = activeSessionInfo.serial;
    if (!serial) return { ok: false, error: 'Connect a device first.' };
    try {
      const cachedPath = await fileManager.pullToDragCache(serial, remotePath);
      event.sender.startDrag({
        file: cachedPath,
        icon: getDragIconForFile(cachedPath),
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
  ipcMain.handle('settings:toggle-window', () => toggleSettingsWindow());
  ipcMain.handle('settings:open-window', () => openSettingsWindow());
  ipcMain.handle('settings:close-window', () => closeSettingsWindow());
  ipcMain.on('settings:open-onboarding', () => {
    closeSettingsWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.focus();
    }
    sendToRenderer('app:open-onboarding', {});
  });

  ipcMain.handle('settings:update', (_event, patch) => {
    const updated = settingsStore.update(patch || {});
    if (patch && 'alwaysOnTop' in patch) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(updated.alwaysOnTop);
        flushTransparentFrame();
      }
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.setAlwaysOnTop(updated.alwaysOnTop);
      }
    }
    if (patch && 'clipboardSync' in patch) {
      clipboardSync.setEnabled(updated.clipboardSync);
    }
    if (patch && 'screenOffOnConnect' in patch && controlChannel.isConnected) {
      controlChannel.setDisplayPower(!updated.screenOffOnConnect);
    }
    sendToRenderer('settings:changed', updated);
    return updated;
  });

  ipcMain.handle('settings:reset', () => {
    const updated = settingsStore.reset();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(updated.alwaysOnTop);
      flushTransparentFrame();
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.setAlwaysOnTop(updated.alwaysOnTop);
    }
    clipboardSync.setEnabled(updated.clipboardSync);
    sendToRenderer('settings:changed', updated);
    return updated;
  });
}

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);
  registerServicesAndIpc();
  createWindow();
  createSettingsWindow(); // Pre-warm hidden floating Settings side window for instant 0ms open
  createTray();

  adbManager.ensureServer().catch(() => {});
  adbManager.startWatching(2000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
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
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.destroy();
        settingsWindow = null;
      }
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
        tray = null;
      }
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

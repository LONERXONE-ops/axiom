'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const PRESETS = {
  low: { maxSize: 720, maxFps: 30, bitrateMbps: 4 },
  balanced: { maxSize: 1280, maxFps: 60, bitrateMbps: 8 },
  high: { maxSize: 1920, maxFps: 60, bitrateMbps: 16 },
};

// Wi-Fi-tuned stream presets (lower max_size & bitrate than USB, smooth FPS).
// Applied automatically for Wi-Fi sessions unless preset === 'custom' or wifiAutoTune is false.
const WIFI_PRESETS = {
  low: { maxSize: 720, maxFps: 30, bitrateMbps: 2 },
  balanced: { maxSize: 1024, maxFps: 45, bitrateMbps: 4 },
  high: { maxSize: 1280, maxFps: 60, bitrateMbps: 6 },
};

const DEFAULT_SHORTCUTS = {
  back: 'Mod+B',
  home: 'Mod+H',
  recents: 'Mod+S',
  power: 'Mod+P',
  rotate: 'Mod+R',
  screenOff: 'Mod+O',
  volumeUp: 'Mod+ArrowUp',
  volumeDown: 'Mod+ArrowDown',
  fullscreen: 'F11',
};

const DEFAULT_SETTINGS = {
  preset: 'balanced',
  maxSize: 1280,
  maxFps: 60,
  bitrateMbps: 8,
  wifiAutoTune: true,
  disableTcpipOnDisconnect: true,
  showStats: false,
  alwaysOnTop: false,
  screenOffOnConnect: false,
  stayAwake: true,
  clipboardSync: true,
  pushFolder: '/sdcard/Download',
  onboardingCompleted: false,
  autoReconnectWireless: true,
  phoneScale: 1.0,
  windowPosition: null,
  shortcuts: { ...DEFAULT_SHORTCUTS },
  pairedDevices: [],
};

/**
 * Resolves effective stream parameters for a given transport ('usb' | 'wifi').
 * Respects Custom preset and wifiAutoTune override without adding extra server args.
 */
function resolveStreamOptions(settings, connectionType = 'usb') {
  const s = settings || DEFAULT_SETTINGS;
  const isWifi = connectionType === 'wifi';
  if (isWifi && s.wifiAutoTune !== false && s.preset !== 'custom' && WIFI_PRESETS[s.preset]) {
    const wp = WIFI_PRESETS[s.preset];
    return {
      maxSize: wp.maxSize,
      maxFps: wp.maxFps,
      bitrateMbps: wp.bitrateMbps,
      wifiTuned: true,
    };
  }
  return {
    maxSize: Number(s.maxSize) || 0,
    maxFps: Number(s.maxFps) || 60,
    bitrateMbps: Number(s.bitrateMbps) || 8,
    wifiTuned: false,
  };
}

class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath || this._resolveDefaultPath();
    this.data = this._load();
  }

  _resolveDefaultPath() {
    try {
      const { app } = require('electron');
      if (app && typeof app.getPath === 'function') {
        return path.join(app.getPath('userData'), 'axiom-settings.json');
      }
    } catch (_) {
      // Running outside Electron (e.g. unit tests)
    }
    return path.join(os.tmpdir(), 'axiom-settings.json');
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return this._mergeDefaults(parsed);
      }
    } catch (err) {
      console.warn('[Settings] Failed to read settings, using defaults:', err.message);
    }
    return this._mergeDefaults({});
  }

  _mergeDefaults(parsed) {
    const merged = {
      ...DEFAULT_SETTINGS,
      ...(parsed || {}),
      shortcuts: {
        ...DEFAULT_SHORTCUTS,
        ...((parsed && parsed.shortcuts) || {}),
      },
      pairedDevices: Array.isArray(parsed && parsed.pairedDevices)
        ? parsed.pairedDevices
        : [],
    };
    return this._sanitize(merged);
  }

  _sanitize(s) {
    const out = { ...s };
    if (!['low', 'balanced', 'high', 'custom'].includes(out.preset)) {
      out.preset = 'balanced';
    }
    if (out.preset !== 'custom' && PRESETS[out.preset]) {
      out.maxSize = PRESETS[out.preset].maxSize;
      out.maxFps = PRESETS[out.preset].maxFps;
      out.bitrateMbps = PRESETS[out.preset].bitrateMbps;
    } else {
      out.maxSize = Math.max(0, Math.min(4096, Math.round(Number(out.maxSize) || 0)));
      out.maxFps = Math.max(15, Math.min(120, Math.round(Number(out.maxFps) || 60)));
      out.bitrateMbps = Math.max(1, Math.min(50, Number(out.bitrateMbps) || 8));
    }
    out.wifiAutoTune = out.wifiAutoTune !== false;
    out.disableTcpipOnDisconnect = out.disableTcpipOnDisconnect !== false;
    out.showStats = Boolean(out.showStats);
    out.alwaysOnTop = Boolean(out.alwaysOnTop);
    out.screenOffOnConnect = Boolean(out.screenOffOnConnect);
    out.stayAwake = Boolean(out.stayAwake);
    out.clipboardSync = Boolean(out.clipboardSync);
    out.onboardingCompleted = Boolean(out.onboardingCompleted);
    out.autoReconnectWireless = Boolean(out.autoReconnectWireless);
    const scaleNum = Number(out.phoneScale);
    out.phoneScale = Number.isFinite(scaleNum)
      ? Math.round(Math.max(0.65, Math.min(1.8, scaleNum)) * 100) / 100
      : 1.0;
    if (
      out.windowPosition &&
      typeof out.windowPosition.x === 'number' &&
      typeof out.windowPosition.y === 'number' &&
      Number.isFinite(out.windowPosition.x) &&
      Number.isFinite(out.windowPosition.y)
    ) {
      out.windowPosition = {
        x: Math.round(out.windowPosition.x),
        y: Math.round(out.windowPosition.y),
      };
    } else {
      out.windowPosition = null;
    }
    if (typeof out.pushFolder !== 'string' || !out.pushFolder.trim().startsWith('/')) {
      out.pushFolder = '/sdcard/Download';
    } else {
      out.pushFolder = out.pushFolder.trim().replace(/\/+$/, '') || '/sdcard/Download';
    }
    return out;
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (err) {
      console.error('[Settings] Failed to write settings:', err.message);
    }
  }

  getAll() {
    return JSON.parse(JSON.stringify(this.data));
  }

  get(key) {
    return this.data[key];
  }

  update(patch) {
    const next = {
      ...this.data,
      ...patch,
      shortcuts: patch.shortcuts
        ? { ...this.data.shortcuts, ...patch.shortcuts }
        : this.data.shortcuts,
      pairedDevices: Array.isArray(patch.pairedDevices)
        ? patch.pairedDevices
        : this.data.pairedDevices,
    };
    this.data = this._sanitize(next);
    this._save();
    return this.getAll();
  }

  reset() {
    const preserved = {
      onboardingCompleted: this.data.onboardingCompleted,
      pairedDevices: this.data.pairedDevices,
    };
    this.data = this._mergeDefaults(preserved);
    this._save();
    return this.getAll();
  }

  upsertPairedDevice(device) {
    if (!device || (!device.address && !device.hardwareSerial)) return this.data.pairedDevices;
    const list = [...this.data.pairedDevices];
    const idx = list.findIndex(
      (d) =>
        (device.hardwareSerial && d.hardwareSerial && d.hardwareSerial === device.hardwareSerial) ||
        (device.id && d.id === device.id) ||
        (device.address && d.address === device.address) ||
        (device.host && d.host === device.host && d.port === device.port)
    );
    const entry = {
      id: device.hardwareSerial || device.id || device.address,
      hardwareSerial: device.hardwareSerial || (idx >= 0 ? list[idx].hardwareSerial : '') || '',
      name: device.name || device.model || (idx >= 0 ? list[idx].name : '') || device.address,
      host: device.host || (idx >= 0 ? list[idx].host : ''),
      port: Number(device.port) || (idx >= 0 ? list[idx].port : 5555),
      address: device.address || (idx >= 0 ? list[idx].address : ''),
      method: device.method || (idx >= 0 ? list[idx].method : 'tls'),
      androidVersion: device.androidVersion || (idx >= 0 ? list[idx].androidVersion : null),
      lastConnected: Date.now(),
      autoReconnect: device.autoReconnect !== undefined ? Boolean(device.autoReconnect) : true,
    };
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...entry };
    } else {
      list.unshift(entry);
    }
    this.data.pairedDevices = list.slice(0, 20);
    this._save();
    return [...this.data.pairedDevices];
  }

  removePairedDevice(idOrAddress) {
    this.data.pairedDevices = this.data.pairedDevices.filter(
      (d) =>
        d.id !== idOrAddress &&
        d.address !== idOrAddress &&
        d.hardwareSerial !== idOrAddress
    );
    this._save();
    return [...this.data.pairedDevices];
  }
}

module.exports = {
  SettingsStore,
  PRESETS,
  WIFI_PRESETS,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  resolveStreamOptions,
};

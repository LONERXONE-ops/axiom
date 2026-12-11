'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const PRESETS = {
  low: { maxSize: 720, maxFps: 30, bitrateMbps: 4 },
  balanced: { maxSize: 1280, maxFps: 60, bitrateMbps: 8 },
  high: { maxSize: 1920, maxFps: 60, bitrateMbps: 16 },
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
  showStats: false,
  alwaysOnTop: false,
  screenOffOnConnect: false,
  stayAwake: true,
  clipboardSync: true,
  pushFolder: '/sdcard/Download',
  onboardingCompleted: false,
  autoReconnectWireless: true,
  shortcuts: { ...DEFAULT_SHORTCUTS },
  pairedDevices: [],
};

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
    out.showStats = Boolean(out.showStats);
    out.alwaysOnTop = Boolean(out.alwaysOnTop);
    out.screenOffOnConnect = Boolean(out.screenOffOnConnect);
    out.stayAwake = Boolean(out.stayAwake);
    out.clipboardSync = Boolean(out.clipboardSync);
    out.onboardingCompleted = Boolean(out.onboardingCompleted);
    out.autoReconnectWireless = Boolean(out.autoReconnectWireless);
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
    if (!device || !device.address) return this.data.pairedDevices;
    const list = [...this.data.pairedDevices];
    const idx = list.findIndex(
      (d) =>
        (device.id && d.id === device.id) ||
        d.address === device.address ||
        (device.host && d.host === device.host && d.port === device.port)
    );
    const entry = {
      id: device.id || device.address,
      name: device.name || device.model || device.address,
      host: device.host,
      port: Number(device.port) || 5555,
      address: device.address,
      androidVersion: device.androidVersion || null,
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
      (d) => d.id !== idOrAddress && d.address !== idOrAddress
    );
    this._save();
    return [...this.data.pairedDevices];
  }
}

module.exports = {
  SettingsStore,
  PRESETS,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
};

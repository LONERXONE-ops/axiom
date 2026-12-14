'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { EventEmitter } = require('events');

function getResourcesBaseDir() {
  try {
    const { app } = require('electron');
    if (app && app.isPackaged) {
      return process.resourcesPath;
    }
  } catch (_) {
    // Non-Electron runtime
  }
  return path.resolve(__dirname, '../../resources');
}

function getAdbPath() {
  const base = getResourcesBaseDir();
  let sub;
  let bin;
  if (process.platform === 'win32') {
    sub = 'win';
    bin = 'adb.exe';
  } else if (process.platform === 'darwin') {
    sub = 'mac';
    bin = 'adb';
  } else {
    sub = 'linux';
    bin = 'adb';
  }
  const fullPath = path.join(base, 'adb', sub, bin);
  if (fs.existsSync(fullPath)) {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(fullPath, 0o755);
      } catch (_) {
        // Ignore if read-only mount (e.g. AppImage)
      }
    }
    return fullPath;
  }
  // Fallback to system PATH only if bundled binary is missing during development
  return process.platform === 'win32' ? 'adb.exe' : 'adb';
}

function escapeShellArg(str) {
  return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

function classifyAdbError(stderr = '', stdout = '', err = null) {
  const combined = `${stderr}\n${stdout}\n${err ? err.message : ''}`.toLowerCase();

  if (
    combined.includes("doesn't match this client") ||
    combined.includes('cannot bind') ||
    combined.includes('address already in use') ||
    combined.includes('could not read ok from adb server') ||
    combined.includes('failed to start daemon') ||
    combined.includes('adb server is out of date')
  ) {
    return {
      code: 'ADB_CONFLICT',
      title: 'ADB Server Conflict',
      message:
        'Another app or ADB version is conflicting with AXIOM. Click "Restart ADB" to resolve this automatically.',
      canRetryAdb: true,
      raw: stderr || (err && err.message) || '',
    };
  }

  if (combined.includes('device unauthorized') || combined.includes('unauthorized')) {
    return {
      code: 'UNAUTHORIZED',
      title: 'Allow USB Debugging',
      message:
        'Your phone is not authorized yet. Unlock your phone and tap "Allow" on the USB debugging prompt.',
      raw: stderr || '',
    };
  }

  if (combined.includes('device offline') || combined.includes('offline')) {
    return {
      code: 'OFFLINE',
      title: 'Device Offline',
      message:
        'Your device appears offline. Reconnect the USB cable, switch USB mode to File Transfer, or toggle USB debugging.',
      raw: stderr || '',
    };
  }

  if (
    combined.includes('no devices/emulators found') ||
    combined.includes('device not found') ||
    combined.includes('not found')
  ) {
    return {
      code: 'NO_DEVICE',
      title: 'No Device Found',
      message:
        'No Android device detected. Connect your phone via USB with USB debugging enabled, or pair over Wi-Fi.',
      raw: stderr || '',
    };
  }

  if (combined.includes('more than one device')) {
    return {
      code: 'MULTIPLE_DEVICES',
      title: 'Multiple Devices Connected',
      message: 'Multiple Android devices are connected. Select a device from the device picker.',
      raw: stderr || '',
    };
  }

  if (combined.includes('enoent') && combined.includes('adb')) {
    return {
      code: 'ADB_MISSING',
      title: 'ADB Binary Missing',
      message: 'The bundled ADB binary could not be found in resources/adb.',
      raw: stderr || (err && err.message) || '',
    };
  }

  return {
    code: 'ADB_ERROR',
    title: 'Connection Error',
    message: (stderr || stdout || (err && err.message) || 'Unknown ADB error').trim(),
    raw: stderr || (err && err.message) || '',
  };
}

function isWirelessSerial(serial) {
  if (!serial) return false;
  return (
    serial.includes(':') ||
    serial.includes('_adb-tls-connect') ||
    serial.includes('_adb._tcp')
  );
}

function extractHardwareSerialFromMdnsSerial(serial) {
  if (!serial) return '';
  // Format: adb-<HARDWARE_SERIAL>-<random>._adb-tls-connect._tcp
  const m = String(serial).match(/^adb-([^-.\s]+)-/);
  return m ? m[1] : '';
}

/**
 * Deduplicates adb devices that represent the SAME physical Android phone over
 * both USB and Wi-Fi (matching hardwareSerial / ro.serialno).
 * Returns one entry per physical phone with `transports` (e.g. ['usb', 'wifi']),
 * `usbSerial`, `wifiSerial`, and a combined `connectionBadge`.
 */
function dedupeDevices(devices, activeSerial = null) {
  const byKey = new Map();
  const order = [];

  for (const dev of devices || []) {
    const hw =
      dev.hardwareSerial ||
      (!isWirelessSerial(dev.serial) ? dev.serial : extractHardwareSerialFromMdnsSerial(dev.serial));
    const key = hw || dev.serial;

    if (!byKey.has(key)) {
      const entry = {
        ...dev,
        hardwareSerial: hw || dev.serial,
        usbSerial: dev.connectionType === 'usb' ? dev.serial : null,
        wifiSerial: dev.connectionType === 'wifi' ? dev.serial : null,
        transports: [dev.connectionType],
        connectionBadge: dev.connectionType === 'wifi' ? 'Wi-Fi' : 'USB',
      };
      byKey.set(key, entry);
      order.push(key);
      continue;
    }

    const existing = byKey.get(key);
    if (dev.connectionType === 'usb') existing.usbSerial = dev.serial;
    if (dev.connectionType === 'wifi') existing.wifiSerial = dev.serial;
    if (!existing.transports.includes(dev.connectionType)) {
      existing.transports.push(dev.connectionType);
    }

    // Prefer active session's transport; otherwise prefer online ('device') over offline;
    // when both are online, keep USB as primary unless activeSerial is Wi-Fi.
    const devIsActive = activeSerial && dev.serial === activeSerial;
    const existingIsActive = activeSerial && existing.serial === activeSerial;
    const shouldPromote =
      devIsActive ||
      (!existingIsActive && existing.state !== 'device' && dev.state === 'device') ||
      (!existingIsActive &&
        existing.state === 'device' &&
        dev.state === 'device' &&
        existing.connectionType === 'wifi' &&
        dev.connectionType === 'usb');

    if (shouldPromote) {
      existing.serial = dev.serial;
      existing.state = dev.state;
      existing.statusCode = dev.statusCode;
      existing.friendlyStatus = dev.friendlyStatus;
      existing.connectionType = dev.connectionType;
    }

    if (dev.model && dev.model !== dev.serial && (existing.model === existing.serial || !existing.model)) {
      existing.model = dev.model;
    }
    if (!existing.screenSize && dev.screenSize) existing.screenSize = dev.screenSize;
    if (!existing.androidVersion && dev.androidVersion) existing.androidVersion = dev.androidVersion;
    if (!existing.sdkVersion && dev.sdkVersion) existing.sdkVersion = dev.sdkVersion;

    existing.connectionBadge =
      existing.transports.includes('usb') && existing.transports.includes('wifi')
        ? 'USB / Wi-Fi'
        : existing.connectionType === 'wifi'
        ? 'Wi-Fi'
        : 'USB';
  }

  return order.map((k) => byKey.get(k));
}

function parseDevicesOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const devices = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {};
    for (let i = 2; i < parts.length; i++) {
      const colonIdx = parts[i].indexOf(':');
      if (colonIdx > 0) {
        const k = parts[i].slice(0, colonIdx);
        const v = parts[i].slice(colonIdx + 1);
        meta[k] = v;
      }
    }

    const rawModel = meta.model ? meta.model.replace(/_/g, ' ') : '';
    const transport = isWirelessSerial(serial) ? 'wifi' : 'usb';

    let friendlyStatus = 'Ready';
    let statusCode = 'READY';
    if (state === 'unauthorized') {
      friendlyStatus = 'Tap "Allow" on your phone';
      statusCode = 'UNAUTHORIZED';
    } else if (state === 'offline') {
      friendlyStatus = 'Offline — reconnect cable or Wi-Fi';
      statusCode = 'OFFLINE';
    } else if (state === 'authorizing') {
      friendlyStatus = 'Authorizing…';
      statusCode = 'AUTHORIZING';
    } else if (state !== 'device') {
      friendlyStatus = state;
      statusCode = state.toUpperCase();
    }

    devices.push({
      serial,
      state,
      statusCode,
      friendlyStatus,
      model: rawModel || serial,
      product: meta.product || '',
      deviceCode: meta.device || '',
      transportId: meta.transport_id || '',
      connectionType: transport,
    });
  }
  return devices;
}

function parseWmSize(output) {
  const text = String(output || '');
  const overrideMatch = text.match(/Override size:\s*(\d+)x(\d+)/i);
  if (overrideMatch) {
    return {
      width: parseInt(overrideMatch[1], 10),
      height: parseInt(overrideMatch[2], 10),
    };
  }
  const physicalMatch = text.match(/Physical size:\s*(\d+)x(\d+)/i);
  if (physicalMatch) {
    return {
      width: parseInt(physicalMatch[1], 10),
      height: parseInt(physicalMatch[2], 10),
    };
  }
  return null;
}

class AdbManager extends EventEmitter {
  constructor() {
    super();
    this.adbPath = getAdbPath();
    this._pollTimer = null;
    this._lastDevicesJson = '';
    this._deviceDetailsCache = new Map();
    this._activeSerial = null;
  }

  setActiveSerial(serial) {
    this._activeSerial = serial || null;
  }

  getExecutablePath() {
    this.adbPath = getAdbPath();
    return this.adbPath;
  }

  exec(args, options = {}) {
    const adb = this.getExecutablePath();
    const timeout = options.timeout !== undefined ? options.timeout : 15000;
    const maxBuffer = options.maxBuffer || 10 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      execFile(
        adb,
        args,
        {
          timeout,
          maxBuffer,
          windowsHide: true,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          if (err) {
            const classified = classifyAdbError(stderr, stdout, err);
            const wrapped = new Error(classified.message);
            wrapped.adbError = classified;
            wrapped.stdout = stdout;
            wrapped.stderr = stderr;
            wrapped.code = classified.code;
            return reject(wrapped);
          }
          resolve({ stdout: stdout || '', stderr: stderr || '' });
        }
      );
    });
  }

  spawn(args, options = {}) {
    const adb = this.getExecutablePath();
    return spawn(adb, args, {
      windowsHide: true,
      ...options,
    });
  }

  async ensureServer() {
    try {
      await this.exec(['start-server'], { timeout: 10000 });
      return { ok: true };
    } catch (err) {
      if (err.adbError && err.adbError.code === 'ADB_CONFLICT') {
        return this.restartServer();
      }
      throw err;
    }
  }

  async restartServer() {
    try {
      await this.exec(['kill-server'], { timeout: 5000 });
    } catch (_) {
      // Ignore kill errors
    }
    await new Promise((r) => setTimeout(r, 400));
    await this.exec(['start-server'], { timeout: 10000 });
    return { ok: true };
  }

  async listDevices(enrich = true, activeSerial = null) {
    let stdout;
    try {
      const res = await this.exec(['devices', '-l'], { timeout: 8000 });
      stdout = res.stdout;
    } catch (err) {
      if (err.adbError && err.adbError.code === 'ADB_CONFLICT') {
        // Attempt automatic recovery once
        await this.restartServer();
        const retry = await this.exec(['devices', '-l'], { timeout: 8000 });
        stdout = retry.stdout;
      } else {
        throw err;
      }
    }

    const devices = parseDevicesOutput(stdout);
    if (!enrich) return dedupeDevices(devices, activeSerial);

    await Promise.all(
      devices.map(async (dev) => {
        if (dev.state !== 'device') {
          this._deviceDetailsCache.delete(dev.serial);
          return;
        }
        const cached = this._deviceDetailsCache.get(dev.serial);
        if (cached) {
          Object.assign(dev, cached);
          return;
        }
        try {
          const info = await this.getDeviceInfo(dev.serial);
          this._deviceDetailsCache.set(dev.serial, info);
          Object.assign(dev, info);
        } catch (_) {
          // Keep parsed defaults if shell query fails transiently
        }
      })
    );

    return dedupeDevices(devices, activeSerial);
  }

  async getDeviceInfo(serial) {
    const [propsRes, wmRes] = await Promise.all([
      this.exec(
        [
          '-s',
          serial,
          'shell',
          'getprop ro.product.marketname; echo "---"; getprop ro.product.model; echo "---"; getprop ro.product.manufacturer; echo "---"; getprop ro.build.version.release; echo "---"; getprop ro.build.version.sdk; echo "---"; getprop ro.serialno',
        ],
        { timeout: 6000 }
      ),
      this.exec(['-s', serial, 'shell', 'wm', 'size'], { timeout: 5000 }).catch(() => ({
        stdout: '',
      })),
    ]);

    const parts = propsRes.stdout.split('---').map((s) => s.trim());
    const marketName = parts[0] || '';
    const modelProp = parts[1] || '';
    const manufacturer = parts[2] || '';
    const androidVersion = parts[3] || '';
    const sdkVersion = parseInt(parts[4], 10) || 0;
    const hardwareSerial =
      parts[5] || (!isWirelessSerial(serial) ? serial : extractHardwareSerialFromMdnsSerial(serial));

    let displayName = marketName || modelProp || serial;
    if (
      manufacturer &&
      displayName &&
      !displayName.toLowerCase().startsWith(manufacturer.toLowerCase())
    ) {
      const capMfg = manufacturer.charAt(0).toUpperCase() + manufacturer.slice(1);
      displayName = `${capMfg} ${displayName}`;
    }

    const screenSize = parseWmSize(wmRes.stdout);

    return {
      model: displayName,
      manufacturer,
      androidVersion,
      sdkVersion,
      hardwareSerial,
      screenSize,
    };
  }

  async getScreenSize(serial) {
    const res = await this.exec(['-s', serial, 'shell', 'wm', 'size'], { timeout: 5000 });
    return parseWmSize(res.stdout);
  }

  async forward(serial, localPort, remoteSpec) {
    await this.exec(['-s', serial, 'forward', `tcp:${localPort}`, remoteSpec], {
      timeout: 8000,
    });
  }

  async removeForward(serial, localPort) {
    try {
      await this.exec(['-s', serial, 'forward', '--remove', `tcp:${localPort}`], {
        timeout: 5000,
      });
    } catch (_) {
      // Tunnel may already be removed or device disconnected
    }
  }

  async shell(serial, command, timeout = 15000) {
    const res = await this.exec(['-s', serial, 'shell', command], { timeout });
    return res.stdout;
  }

  async push(serial, localPath, remotePath, { onProgress, signal } = {}) {
    return this._runTransfer(['-s', serial, 'push', localPath, remotePath], {
      onProgress,
      signal,
    });
  }

  async pull(serial, remotePath, localPath, { onProgress, signal } = {}) {
    return this._runTransfer(['-s', serial, 'pull', remotePath, localPath], {
      onProgress,
      signal,
    });
  }

  async installApk(serial, localApkPath, { onProgress, signal } = {}) {
    if (onProgress) onProgress({ percent: 15, stage: 'Installing APK…' });
    const res = await this._runTransfer(['-s', serial, 'install', '-r', localApkPath], {
      onProgress,
      signal,
    });
    if (/failure\s*\[([^\]]+)\]/i.test(res.stdout + '\n' + res.stderr)) {
      const m = (res.stdout + '\n' + res.stderr).match(/failure\s*\[([^\]]+)\]/i);
      throw new Error(`APK installation failed: ${m ? m[1] : 'Unknown error'}`);
    }
    if (onProgress) onProgress({ percent: 100, stage: 'Installed' });
    return res;
  }

  _runTransfer(args, { onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        return reject(Object.assign(new Error('Transfer cancelled'), { cancelled: true }));
      }
      const child = this.spawn(args);
      let stdout = '';
      let stderr = '';
      let settled = false;

      const onAbort = () => {
        if (!settled) {
          settled = true;
          try {
            child.kill('SIGTERM');
          } catch (_) {}
          reject(Object.assign(new Error('Transfer cancelled'), { cancelled: true }));
        }
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const handleChunk = (chunk, isErr) => {
        const text = chunk.toString('utf8');
        if (isErr) stderr += text;
        else stdout += text;
        if (onProgress) {
          const matches = text.match(/\[\s*(\d+)%\]/g);
          if (matches && matches.length > 0) {
            const last = matches[matches.length - 1];
            const pct = parseInt(last.replace(/[^\d]/g, ''), 10);
            if (!Number.isNaN(pct)) {
              onProgress({ percent: Math.min(100, Math.max(0, pct)) });
            }
          }
        }
      };

      child.stdout.on('data', (c) => handleChunk(c, false));
      child.stderr.on('data', (c) => handleChunk(c, true));

      child.on('error', (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        const classified = classifyAdbError(stderr, stdout, err);
        const wrapped = new Error(classified.message);
        wrapped.adbError = classified;
        reject(wrapped);
      });

      child.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          const classified = classifyAdbError(stderr, stdout, new Error(`ADB exited with code ${code}`));
          const wrapped = new Error(classified.message);
          wrapped.adbError = classified;
          wrapped.stdout = stdout;
          wrapped.stderr = stderr;
          return reject(wrapped);
        }
        if (onProgress) onProgress({ percent: 100 });
        resolve({ stdout, stderr });
      });
    });
  }

  startWatching(intervalMs = 2000) {
    if (this._pollTimer) return;
    const poll = async () => {
      try {
        const devices = await this.listDevices(true, this._activeSerial);
        const serialized = JSON.stringify(devices);
        if (serialized !== this._lastDevicesJson) {
          this._lastDevicesJson = serialized;
          this.emit('devices-changed', devices);
        }
      } catch (err) {
        this.emit('adb-error', err.adbError || classifyAdbError('', '', err));
      }
    };
    poll();
    this._pollTimer = setInterval(poll, intervalMs);
  }

  stopWatching() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}

module.exports = {
  AdbManager,
  getAdbPath,
  getResourcesBaseDir,
  escapeShellArg,
  classifyAdbError,
  parseDevicesOutput,
  dedupeDevices,
  extractHardwareSerialFromMdnsSerial,
  parseWmSize,
  isWirelessSerial,
};

'use strict';

const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const WIRELESS_STATES = new Set([
  'idle',
  'pairing',
  'paired',
  'connecting',
  'connected',
  'reconnecting',
  'failed',
]);

// Exponential reconnect backoff (ms) totaling 30 seconds before stopping
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

function buildQrPairingPayload(serviceName, password) {
  return `WIFI:T:ADB;S:${serviceName};P:${password};;`;
}

function generateQrCredentials() {
  const serviceName = `axiom-${crypto.randomBytes(4).toString('hex')}`;
  const password = crypto.randomBytes(6).toString('base64url');
  const payload = buildQrPairingPayload(serviceName, password);
  return { serviceName, password, payload };
}

function parseDeviceIpFromRoute(output) {
  const text = String(output || '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.includes('wlan')) {
      const m = line.match(/\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/);
      if (m && m[1] !== '127.0.0.1') return m[1];
    }
  }
  for (const line of lines) {
    const m = line.match(/\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/);
    if (m && m[1] !== '127.0.0.1') return m[1];
  }
  const inetMatch = text.match(/\binet\s+(\d{1,3}(?:\.\d{1,3}){3})\//);
  if (inetMatch && inetMatch[1] !== '127.0.0.1') return inetMatch[1];
  return null;
}

function parseMdnsServices(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const services = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of discovered') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const name = parts[0];
    const type = parts[1];
    const endpoint = parts[2];
    const lastColon = endpoint.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const host = endpoint.slice(0, lastColon).replace(/^\[|\]$/g, '');
    const port = parseInt(endpoint.slice(lastColon + 1), 10);
    if (!host || Number.isNaN(port)) continue;

    let kind = 'other';
    if (type.includes('_adb-tls-pairing')) kind = 'pairing';
    else if (type.includes('_adb-tls-connect')) kind = 'connect';
    else if (type.includes('_adb._tcp')) kind = 'tcpip';

    // Extract hardware serial if encoded in adb-<SERIAL>-<suffix>
    const serialMatch = name.match(/^adb-([^-.\s]+)-/);
    const hardwareSerial = serialMatch ? serialMatch[1] : '';

    services.push({
      name,
      type,
      kind,
      host,
      port,
      address: `${host}:${port}`,
      hardwareSerial,
    });
  }
  return services;
}

function findMatchingPairingService(services, serviceName) {
  if (!serviceName) return null;
  return (services || []).find(
    (s) => s.kind === 'pairing' && (s.name === serviceName || s.name.includes(serviceName))
  ) || null;
}

function findConnectService(services, { hardwareSerial = '', host = '' } = {}) {
  const candidates = (services || []).filter((s) => s.kind === 'connect' || s.kind === 'tcpip');
  if (hardwareSerial) {
    const bySerial = candidates.find(
      (s) => s.hardwareSerial && s.hardwareSerial.toLowerCase() === hardwareSerial.toLowerCase()
    );
    if (bySerial) return bySerial;
  }
  if (host) {
    const byHost = candidates.find((s) => s.host === host);
    if (byHost) return byHost;
  }
  return null;
}

function parseIpv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function isSameSubnet(ipA, ipB, netmask = '255.255.255.0') {
  const a = parseIpv4ToInt(ipA);
  const b = parseIpv4ToInt(ipB);
  const m = parseIpv4ToInt(netmask);
  if (a === null || b === null || m === null) return false;
  return ((a & m) >>> 0) === ((b & m) >>> 0);
}

function getLocalIpv4Interfaces() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push({
          name,
          address: info.address,
          netmask: info.netmask || '255.255.255.0',
        });
      }
    }
  }
  return out;
}

function probeTcpPort(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!host || !port) return resolve({ reachable: false, error: 'Missing host or port' });
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (reachable, error = null) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch (_) {}
      resolve({ reachable, error });
    };
    socket.setTimeout(timeoutMs, () => finish(false, 'Timed out'));
    socket.once('connect', () => finish(true, null));
    socket.once('error', (err) => finish(false, err.code || err.message));
  });
}

function classifyWirelessError(raw = '', context = 'connect') {
  const text = String(raw || '').trim();
  const lower = text.toLowerCase();

  if (
    lower.includes('wrong password') ||
    lower.includes('protocol fault') ||
    lower.includes('failed: invalid') ||
    (context === 'pair' && lower.includes('failed'))
  ) {
    return {
      code: 'WRONG_PAIRING_CODE',
      message:
        'Pairing failed — the 6-digit pairing code or QR session may be wrong or expired. Re-open "Pair device" on your phone and try again.',
    };
  }

  if (context === 'qr-timeout' || (context === 'pair' && lower.includes('timed out'))) {
    return {
      code: 'PAIRING_TIMEOUT',
      message:
        'Pairing timed out. Keep the "Wireless debugging" pairing screen open on your phone, confirm both devices are on the same Wi-Fi, and try again.',
    };
  }

  if (
    lower.includes('10061') ||
    lower.includes('connection refused') ||
    lower.includes('actively refused')
  ) {
    return {
      code: 'WIRELESS_DEBUGGING_OFF',
      message:
        'Connection refused by phone. Make sure Wireless debugging is turned ON and check the current IP:port (Android 11+ changes the port when toggled).',
    };
  }

  if (
    lower.includes('10065') ||
    lower.includes('10051') ||
    lower.includes('no route to host') ||
    lower.includes('network is unreachable') ||
    lower.includes('host unreachable')
  ) {
    return {
      code: 'DIFFERENT_NETWORK',
      message:
        'Phone is unreachable — confirm your phone and PC are on the exact same Wi-Fi network (and not a Guest network).',
    };
  }

  if (
    lower.includes('10060') ||
    lower.includes('timed out') ||
    lower.includes('cannot connect to') ||
    lower.includes('unable to connect')
  ) {
    return {
      code: 'FIREWALL_OR_ISOLATION',
      message:
        'Connection timed out. Check that: (1) phone and PC share the same Wi-Fi, (2) router AP/client isolation is off, and (3) Windows Firewall allows adb.exe on Private networks.',
    };
  }

  return {
    code: 'WIRELESS_ERROR',
    message: text || 'Wireless connection failed. Verify Wi-Fi settings and try again.',
  };
}

class WirelessManager extends EventEmitter {
  constructor(adbManager, settingsStore, options = {}) {
    super();
    this.adb = adbManager;
    this.settings = settingsStore;
    this._backoffSchedule = options.backoffSchedule || RECONNECT_BACKOFF_MS;
    this._qrLib = options.qrLib || null;

    // Explicit state machine: idle | pairing | paired | connecting | connected | reconnecting | failed
    this.state = 'idle';
    this.stateMessage = 'Ready for Wi-Fi connection';
    this.stateDetail = '';

    this._qrSession = null;
    this._qrPollTimer = null;
    this._qrTimeoutTimer = null;

    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._reconnectTarget = null;
    this._reconnectCancelled = false;

    // Track TCP/IP sessions started via USB so disconnect can optionally run `adb usb`
    this._tcpipOrigin = null; // { address, usbSerial, hardwareSerial }
  }

  getState() {
    return {
      state: this.state,
      message: this.stateMessage,
      detail: this.stateDetail,
      qrActive: Boolean(this._qrSession),
      reconnecting: this.state === 'reconnecting',
      attempt: this._reconnectAttempt,
      maxAttempts: this._backoffSchedule.length,
    };
  }

  transition(nextState, message = '', extra = {}) {
    if (!WIRELESS_STATES.has(nextState)) {
      throw new Error(`Invalid wireless state: ${nextState}`);
    }
    this.state = nextState;
    this.stateMessage = message || '';
    this.stateDetail = extra.detail || '';
    const payload = {
      state: this.state,
      message: this.stateMessage,
      detail: this.stateDetail,
      ...extra,
    };
    this.emit('state-changed', payload);
    return payload;
  }

  _getQrLib() {
    if (!this._qrLib) {
      this._qrLib = require('qrcode');
    }
    return this._qrLib;
  }

  async checkMdns() {
    try {
      const { stdout, stderr } = await this.adb.exec(['mdns', 'check'], { timeout: 5000 });
      const text = `${stdout}\n${stderr}`.trim();
      const available = /mdns daemon version/i.test(text) && !/not available|disabled|error/i.test(text);
      return {
        available,
        backend: text.split(/\r?\n/)[0] || '',
        message: available
          ? `mDNS active (${text.split(/\r?\n/)[0]})`
          : 'mDNS auto-discovery is unavailable on this system. Pair-with-code and manual IP:port still work.',
      };
    } catch (err) {
      return {
        available: false,
        backend: '',
        message:
          'mDNS auto-discovery is unavailable. You can still connect using Pair with code, Via USB, or Manual IP:port.',
      };
    }
  }

  async discoverMdns() {
    try {
      const { stdout } = await this.adb.exec(['mdns', 'services'], { timeout: 5000 });
      return parseMdnsServices(stdout);
    } catch (_) {
      return [];
    }
  }

  async getDeviceWifiIp(serial) {
    try {
      const routeOut = await this.adb.shell(serial, 'ip route', 5000);
      const ip = parseDeviceIpFromRoute(routeOut);
      if (ip) return ip;
    } catch (_) {}

    try {
      const addrOut = await this.adb.shell(serial, 'ip -f inet addr show wlan0', 5000);
      const ip = parseDeviceIpFromRoute(addrOut);
      if (ip) return ip;
    } catch (_) {}

    throw new Error(
      'Could not detect your phone’s Wi-Fi IP address. Connect your phone to the same Wi-Fi network as this PC.'
    );
  }

  // =========================================================================
  // Method 1: QR Pairing (Android 11+)
  // =========================================================================
  async startQrPairing({ timeoutMs = 120000, pollIntervalMs = 1200, onConnected } = {}) {
    this.cancelQrPairing(false);

    const creds = generateQrCredentials();
    const qr = this._getQrLib();
    const qrDataUrl = await qr.toDataURL(creds.payload, {
      margin: 2,
      width: 220,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#FFFFFF' },
    });

    const session = {
      ...creds,
      qrDataUrl,
      cancelled: false,
      inFlight: false,
    };
    this._qrSession = session;

    this.transition('pairing', 'Waiting for scan…', {
      method: 'qr',
      step: 'waiting',
      detail: 'On your phone: Developer options → Wireless debugging → Pair device with QR code',
    });

    const pollOnce = async () => {
      if (!this._qrSession || this._qrSession !== session || session.cancelled || session.inFlight) {
        return;
      }
      session.inFlight = true;
      try {
        const services = await this.discoverMdns();
        const match = findMatchingPairingService(services, session.serviceName);
        if (!match || session.cancelled) {
          session.inFlight = false;
          return;
        }

        this._clearQrTimers();
        this.transition('pairing', `Pairing with ${match.address}…`, {
          method: 'qr',
          step: 'pairing',
          address: match.address,
        });

        const pairRes = await this.adb.exec(['pair', match.address, session.password], {
          timeout: 15000,
        });
        const pairOut = `${pairRes.stdout}\n${pairRes.stderr}`;
        if (!/successfully paired/i.test(pairOut)) {
          throw new Error(pairOut || 'QR pairing rejected by device');
        }

        if (session.cancelled) return;
        this.transition('paired', 'Paired! Finding wireless connect port…', {
          method: 'qr',
          step: 'paired',
          host: match.host,
        });

        // Poll mDNS briefly for _adb-tls-connect._tcp on that host
        let connectSvc = null;
        for (let i = 0; i < 8 && !session.cancelled; i++) {
          const nextSvcs = await this.discoverMdns();
          connectSvc = findConnectService(nextSvcs, {
            hardwareSerial: match.hardwareSerial,
            host: match.host,
          });
          if (connectSvc) break;
          await new Promise((r) => setTimeout(r, 900));
        }

        if (session.cancelled) return;
        if (!connectSvc) {
          this._qrSession = null;
          this.transition('paired', 'Paired! Now enter the Wireless debugging IP:port in Manual connect.', {
            method: 'qr',
            step: 'manual-needed',
            host: match.host,
          });
          return;
        }

        const connected = await this.connectAddress(connectSvc.address, '', {
          method: 'tls',
          hardwareSerial: match.hardwareSerial,
        });
        this._qrSession = null;
        if (onConnected && connected.ok) {
          onConnected(connected);
        }
      } catch (err) {
        if (session.cancelled) return;
        this._clearQrTimers();
        this._qrSession = null;
        const classified = classifyWirelessError(err.message, 'pair');
        this.transition('failed', classified.message, {
          method: 'qr',
          code: classified.code,
        });
      }
    };

    this._qrPollTimer = setInterval(pollOnce, pollIntervalMs);
    this._qrTimeoutTimer = setTimeout(() => {
      if (this._qrSession === session && !session.cancelled) {
        this.cancelQrPairing(false);
        const classified = classifyWirelessError('timed out', 'qr-timeout');
        this.transition('failed', classified.message, {
          method: 'qr',
          code: classified.code,
        });
      }
    }, timeoutMs);

    return {
      ok: true,
      serviceName: creds.serviceName,
      payload: creds.payload,
      qrDataUrl,
    };
  }

  _clearQrTimers() {
    if (this._qrPollTimer) {
      clearInterval(this._qrPollTimer);
      this._qrPollTimer = null;
    }
    if (this._qrTimeoutTimer) {
      clearTimeout(this._qrTimeoutTimer);
      this._qrTimeoutTimer = null;
    }
  }

  cancelQrPairing(resetToIdle = true) {
    if (this._qrSession) {
      this._qrSession.cancelled = true;
      this._qrSession = null;
    }
    this._clearQrTimers();
    if (resetToIdle && (this.state === 'pairing' || this.state === 'failed')) {
      this.transition('idle', 'QR pairing cancelled');
    }
  }

  // =========================================================================
  // Method 2: Pair with 6-digit Code (Android 11+ fallback)
  // =========================================================================
  async pairWithCode({ address, host, port, pairingCode }) {
    let cleanHost = String(host || '').trim();
    let cleanPort = parseInt(String(port || '').trim(), 10);
    if (!cleanHost && address) {
      const trimmed = String(address).trim();
      const idx = trimmed.lastIndexOf(':');
      if (idx > 0) {
        cleanHost = trimmed.slice(0, idx);
        cleanPort = parseInt(trimmed.slice(idx + 1), 10);
      }
    }
    const cleanCode = String(pairingCode || '').replace(/\s+/g, '');

    if (!cleanHost || !cleanPort || cleanPort < 1 || cleanPort > 65535) {
      throw new Error('Enter a valid IP:port from "Pair device with pairing code" (e.g. 192.168.1.42:37123).');
    }
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new Error('Enter the 6-digit pairing code shown on your phone.');
    }

    const endpoint = `${cleanHost}:${cleanPort}`;
    this.transition('pairing', `Pairing with ${endpoint}…`, { method: 'code', address: endpoint });

    try {
      const { stdout, stderr } = await this.adb.exec(['pair', endpoint, cleanCode], {
        timeout: 15000,
      });
      const combined = `${stdout}\n${stderr}`;
      if (!/successfully paired/i.test(combined)) {
        throw new Error(combined || 'Pairing failed');
      }

      this.transition('paired', 'Paired! Looking up wireless connect port via mDNS…', {
        method: 'code',
        host: cleanHost,
      });

      // Auto-discover the _adb-tls-connect._tcp port on that host
      let connectSvc = null;
      for (let i = 0; i < 6; i++) {
        const services = await this.discoverMdns();
        connectSvc = findConnectService(services, { host: cleanHost });
        if (connectSvc) break;
        await new Promise((r) => setTimeout(r, 800));
      }

      if (connectSvc) {
        const res = await this.connectAddress(connectSvc.address, '', {
          method: 'tls',
          hardwareSerial: connectSvc.hardwareSerial,
        });
        return { ...res, paired: true, autoConnected: true };
      }

      return {
        ok: true,
        paired: true,
        autoConnected: false,
        host: cleanHost,
        message:
          'Paired successfully! Auto-discovery did not find the connect port — enter the main Wireless debugging IP:port under Manual.',
      };
    } catch (err) {
      const classified = classifyWirelessError(err.message, 'pair');
      this.transition('failed', classified.message, { method: 'code', code: classified.code });
      throw new Error(classified.message);
    }
  }

  // =========================================================================
  // Method 3: Via USB (any Android, incl. Android 10 & below)
  // =========================================================================
  async enableTcpipAndConnect(usbSerial, deviceModel = '', port = 5555) {
    this.transition('connecting', 'Reading phone Wi-Fi IP and enabling TCP/IP…', {
      method: 'usb',
    });

    try {
      let hardwareSerial = usbSerial;
      let resolvedModel = deviceModel;
      try {
        const info = await this.adb.getDeviceInfo(usbSerial);
        if (info.hardwareSerial) hardwareSerial = info.hardwareSerial;
        if (info.model) resolvedModel = info.model;
      } catch (_) {}

      const ip = await this.getDeviceWifiIp(usbSerial);
      await this.adb.exec(['-s', usbSerial, 'tcpip', String(port)], { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 1400));

      const address = `${ip}:${port}`;
      const res = await this.connectAddress(address, resolvedModel, {
        method: 'tcpip',
        hardwareSerial,
      });

      this._tcpipOrigin = { address, usbSerial, hardwareSerial };
      return {
        ...res,
        host: ip,
        port,
        address,
        hardwareSerial,
        startedViaTcpip: true,
      };
    } catch (err) {
      const classified = classifyWirelessError(err.message, 'connect');
      this.transition('failed', classified.message, { method: 'usb', code: classified.code });
      throw new Error(classified.message);
    }
  }

  /**
   * Security option: when a session was started via `adb tcpip`, turn Wi-Fi ADB back off on disconnect.
   */
  async cleanupTcpipOnDisconnect(disconnectedSerial) {
    if (!this.settings.get('disableTcpipOnDisconnect')) return { ran: false };
    if (!this._tcpipOrigin) return { ran: false };
    if (
      disconnectedSerial &&
      disconnectedSerial !== this._tcpipOrigin.address &&
      disconnectedSerial !== this._tcpipOrigin.usbSerial
    ) {
      return { ran: false };
    }

    const origin = this._tcpipOrigin;
    this._tcpipOrigin = null;

    // Try switching back to USB mode on either the wireless target or USB target
    for (const target of [origin.address, origin.usbSerial]) {
      if (!target) continue;
      try {
        await this.adb.exec(['-s', target, 'usb'], { timeout: 5000 });
        return { ran: true, target };
      } catch (_) {}
    }
    return { ran: false };
  }

  // =========================================================================
  // Method 4: Manual IP:Port & Saved Device Connect
  // =========================================================================
  async connectAddress(address, name = '', meta = {}) {
    const cleanAddr = String(address || '').trim();
    const lastColon = cleanAddr.lastIndexOf(':');
    if (lastColon <= 0) {
      throw new Error('Enter address as IP:port (for example, 192.168.1.42:5555).');
    }
    const host = cleanAddr.slice(0, lastColon);
    const port = parseInt(cleanAddr.slice(lastColon + 1), 10);
    if (!host || Number.isNaN(port) || port < 1 || port > 65535) {
      throw new Error('Invalid IP:port format.');
    }

    this.transition('connecting', `Connecting to ${cleanAddr}…`, {
      address: cleanAddr,
      method: meta.method || 'manual',
    });

    try {
      const { stdout, stderr } = await this.adb.exec(['connect', cleanAddr], { timeout: 12000 });
      const combined = `${stdout}\n${stderr}`.trim();
      if (!/connected to/i.test(combined)) {
        throw new Error(combined || `Could not connect to ${cleanAddr}`);
      }

      // Verify device actually responds online
      let resolvedName = name;
      let androidVersion = null;
      let hardwareSerial = meta.hardwareSerial || '';
      try {
        const info = await this.adb.getDeviceInfo(cleanAddr);
        if (info.model) resolvedName = info.model;
        if (info.androidVersion) androidVersion = info.androidVersion;
        if (info.hardwareSerial) hardwareSerial = info.hardwareSerial;
      } catch (_) {}

      const pairedDevices = this.settings.upsertPairedDevice({
        id: hardwareSerial || cleanAddr,
        hardwareSerial,
        name: resolvedName || cleanAddr,
        host,
        port,
        address: cleanAddr,
        method: meta.method || (port === 5555 ? 'tcpip' : 'tls'),
        androidVersion,
        autoReconnect: true,
      });

      this.transition('connected', `Connected to ${resolvedName || cleanAddr}`, {
        address: cleanAddr,
        hardwareSerial,
      });

      return {
        ok: true,
        address: cleanAddr,
        host,
        port,
        name: resolvedName || cleanAddr,
        hardwareSerial,
        pairedDevices,
      };
    } catch (err) {
      const classified = classifyWirelessError(err.message, 'connect');
      this.transition('failed', classified.message, {
        address: cleanAddr,
        code: classified.code,
      });
      throw new Error(classified.message);
    }
  }

  /**
   * Smart Saved Device Reconnect:
   * Looks up the CURRENT `_adb-tls-connect._tcp` port via mDNS first (since Android 11+
   * randomizes ports on toggle/reboot), then falls back to the saved last known address.
   */
  async resolveCurrentAddressForDevice(device) {
    if (!device) return null;
    const services = await this.discoverMdns();
    const fresh = findConnectService(services, {
      hardwareSerial: device.hardwareSerial || '',
      host: device.host || '',
    });
    if (fresh) {
      return { address: fresh.address, source: 'mdns', service: fresh };
    }
    return { address: device.address, source: 'saved', service: null };
  }

  async reconnectSavedDevice(deviceOrAddress) {
    const savedList = this.getPairedDevices();
    const device =
      typeof deviceOrAddress === 'string'
        ? savedList.find(
            (d) =>
              d.address === deviceOrAddress ||
              d.id === deviceOrAddress ||
              d.hardwareSerial === deviceOrAddress
          ) || { address: deviceOrAddress }
        : deviceOrAddress;

    const resolved = await this.resolveCurrentAddressForDevice(device);
    const targetAddress = (resolved && resolved.address) || device.address;
    return this.connectAddress(targetAddress, device.name || '', {
      method: device.method || 'tls',
      hardwareSerial: device.hardwareSerial || '',
    });
  }

  async disconnectAddress(address) {
    this.stopAutoReconnect();
    await this.adb.exec(['disconnect', address], { timeout: 8000 });
    this.transition('idle', 'Disconnected');
    return { ok: true };
  }

  getPairedDevices() {
    return this.settings.get('pairedDevices') || [];
  }

  removePairedDevice(idOrAddress) {
    return this.settings.removePairedDevice(idOrAddress);
  }

  // =========================================================================
  // Auto-Reconnect with Backoff (1s, 2s, 4s, 8s, 15s = 30s total)
  // =========================================================================
  startAutoReconnect(target, onReconnected) {
    if (!this.settings.get('autoReconnectWireless')) return false;
    this.stopAutoReconnect(false);

    const saved = this.getPairedDevices().find(
      (d) =>
        d.address === target ||
        d.hardwareSerial === target ||
        (typeof target === 'object' && target && (d.address === target.address || d.hardwareSerial === target.hardwareSerial))
    );

    const targetInfo =
      typeof target === 'object' && target
        ? target
        : {
            address: target,
            host: String(target || '').split(':')[0],
            hardwareSerial: (saved && saved.hardwareSerial) || '',
            name: (saved && saved.name) || target,
            method: (saved && saved.method) || 'tls',
          };

    this._reconnectTarget = targetInfo;
    this._reconnectAttempt = 0;
    this._reconnectCancelled = false;

    const scheduleNext = () => {
      if (this._reconnectCancelled || !this._reconnectTarget) return;
      if (this._reconnectAttempt >= this._backoffSchedule.length) {
        const addr = this._reconnectTarget.address;
        this._reconnectTarget = null;
        this.transition(
          'failed',
          `Could not reconnect to ${addr} after 30s. Check Wi-Fi and reconnect manually.`,
          { address: addr, status: 'failed' }
        );
        this.emit('reconnect-status', {
          status: 'failed',
          address: addr,
          message: `Could not reconnect to ${addr} after 30s. Check Wi-Fi and reconnect manually.`,
        });
        return;
      }

      const delayMs = this._backoffSchedule[this._reconnectAttempt];
      this._reconnectAttempt++;
      const attemptNum = this._reconnectAttempt;
      const maxAttempts = this._backoffSchedule.length;

      const msg = `Reconnecting (attempt ${attemptNum}/${maxAttempts})…`;
      this.transition('reconnecting', msg, {
        address: this._reconnectTarget.address,
        attempt: attemptNum,
        maxAttempts,
        delayMs,
      });
      this.emit('reconnect-status', {
        status: 'reconnecting',
        address: this._reconnectTarget.address,
        attempt: attemptNum,
        maxAttempts,
        delayMs,
        message: msg,
      });

      this._reconnectTimer = setTimeout(async () => {
        if (this._reconnectCancelled || !this._reconnectTarget) return;
        const currentTarget = this._reconnectTarget;
        try {
          const res = await this.reconnectSavedDevice(currentTarget);
          if (this._reconnectCancelled) return;
          this._reconnectTarget = null;
          this._reconnectTimer = null;
          this.emit('reconnect-status', {
            status: 'connected',
            address: res.address,
            message: `Reconnected to ${res.address}`,
          });
          if (onReconnected) onReconnected(res.address);
        } catch (_) {
          if (!this._reconnectCancelled) {
            scheduleNext();
          }
        }
      }, delayMs);
    };

    scheduleNext();
    return true;
  }

  stopAutoReconnect(resetState = true) {
    this._reconnectCancelled = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectTarget = null;
    this._reconnectAttempt = 0;
    if (resetState && this.state === 'reconnecting') {
      this.transition('idle', 'Reconnect cancelled');
      this.emit('reconnect-status', { status: 'cancelled', message: '' });
    }
  }

  // =========================================================================
  // Wireless Diagnostics ("Wireless check" + "Copy diagnostics")
  // =========================================================================
  async runDiagnostics({ targetAddress = '', usbSerial = '' } = {}) {
    const mdns = await this.checkMdns();
    const services = mdns.available ? await this.discoverMdns() : [];
    const pcIfaces = getLocalIpv4Interfaces();

    let phoneIp = '';
    let targetHost = '';
    let targetPort = 0;

    if (targetAddress && targetAddress.includes(':')) {
      const idx = targetAddress.lastIndexOf(':');
      targetHost = targetAddress.slice(0, idx);
      targetPort = parseInt(targetAddress.slice(idx + 1), 10) || 0;
      phoneIp = targetHost;
    } else if (services.length > 0) {
      const first = services.find((s) => s.kind === 'connect') || services[0];
      targetHost = first.host;
      targetPort = first.port;
      phoneIp = first.host;
    } else if (this.getPairedDevices().length > 0) {
      const first = this.getPairedDevices()[0];
      targetHost = first.host;
      targetPort = first.port;
      phoneIp = first.host;
    }

    if (!phoneIp && usbSerial) {
      try {
        phoneIp = await this.getDeviceWifiIp(usbSerial);
        targetHost = phoneIp;
        targetPort = 5555;
      } catch (_) {}
    }

    const sameSubnetMatch = phoneIp
      ? pcIfaces.find((iface) => isSameSubnet(iface.address, phoneIp, iface.netmask))
      : null;

    const portProbe =
      targetHost && targetPort
        ? await probeTcpPort(targetHost, targetPort, 2000)
        : { reachable: false, error: 'No target IP:port configured' };

    const checks = [
      {
        label: 'ADB mDNS discovery',
        ok: mdns.available,
        detail: mdns.available
          ? `${mdns.backend} (${services.length} service${services.length === 1 ? '' : 's'} visible)`
          : 'Unavailable — use Pair with code or Manual IP:port',
      },
      {
        label: 'PC Wi-Fi / LAN interface',
        ok: pcIfaces.length > 0,
        detail:
          pcIfaces.length > 0
            ? pcIfaces.map((i) => `${i.name}: ${i.address}`).join(', ')
            : 'No active non-loopback IPv4 network found',
      },
      {
        label: 'Shared subnet check',
        ok: Boolean(sameSubnetMatch),
        detail: !phoneIp
          ? 'No phone IP known yet (enter IP:port or plug in USB to check)'
          : sameSubnetMatch
          ? `Match — PC (${sameSubnetMatch.address}) & phone (${phoneIp}) share subnet`
          : `Mismatch — phone (${phoneIp}) is not on any PC subnet (${pcIfaces.map((i) => i.address).join(', ') || 'none'})`,
      },
      {
        label: 'Target port reachable',
        ok: portProbe.reachable,
        detail: !targetHost
          ? 'No target IP:port yet'
          : portProbe.reachable
          ? `${targetHost}:${targetPort} accepted TCP connection`
          : `${targetHost}:${targetPort} unreachable (${portProbe.error}) — check Wireless debugging, AP isolation, or Windows Firewall (allow adb.exe on Private networks)`,
      },
    ];

    const reportLines = [
      'AXIOM Wireless Diagnostics',
      `Timestamp: ${new Date().toISOString()}`,
      `Platform: ${process.platform} (${os.release()})`,
      ...checks.map((c) => `[${c.ok ? 'PASS' : 'FAIL'}] ${c.label}: ${c.detail}`),
    ];

    return {
      ok: true,
      mdns,
      checks,
      reportText: reportLines.join('\n'),
    };
  }
}

module.exports = {
  WirelessManager,
  WIRELESS_STATES,
  RECONNECT_BACKOFF_MS,
  buildQrPairingPayload,
  generateQrCredentials,
  parseDeviceIpFromRoute,
  parseMdnsServices,
  findMatchingPairingService,
  findConnectService,
  isSameSubnet,
  classifyWirelessError,
};

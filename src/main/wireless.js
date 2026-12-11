'use strict';

const { EventEmitter } = require('events');

function parseDeviceIpFromRoute(output) {
  const text = String(output || '');
  // Match `src 192.168.x.x` preferring wlan0 lines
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

    services.push({
      name,
      type,
      kind,
      host,
      port,
      address: `${host}:${port}`,
    });
  }
  return services;
}

class WirelessManager extends EventEmitter {
  constructor(adbManager, settingsStore) {
    super();
    this.adb = adbManager;
    this.settings = settingsStore;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._reconnectTarget = null;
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
      'Could not detect your phone’s Wi-Fi IP address. Ensure your phone and PC are on the same Wi-Fi network.'
    );
  }

  /**
   * M7: "Go Wireless" while connected via USB (works on Android 10 and below, and Android 11+ too).
   */
  async enableTcpipAndConnect(usbSerial, deviceModel = '', port = 5555) {
    const ip = await this.getDeviceWifiIp(usbSerial);
    await this.adb.exec(['-s', usbSerial, 'tcpip', String(port)], { timeout: 10000 });
    // Wait for adbd to restart in TCP/IP mode
    await new Promise((r) => setTimeout(r, 1400));

    const address = `${ip}:${port}`;
    const res = await this.connectAddress(address, deviceModel);
    return {
      ...res,
      host: ip,
      port,
      address,
    };
  }

  /**
   * M7: Android 11+ Wireless Debugging pairing via 6-digit code + IP:port.
   */
  async pairWireless({ host, port, pairingCode }) {
    const cleanHost = String(host || '').trim();
    const cleanPort = parseInt(String(port || '').trim(), 10);
    const cleanCode = String(pairingCode || '').replace(/\s+/g, '');

    if (!cleanHost || !cleanPort || cleanPort < 1 || cleanPort > 65535) {
      throw new Error('Enter a valid IP address and pairing port (e.g. 192.168.1.42:37123).');
    }
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new Error('Enter the 6-digit Wi-Fi pairing code shown on your phone.');
    }

    const endpoint = `${cleanHost}:${cleanPort}`;
    const { stdout, stderr } = await this.adb.exec(['pair', endpoint, cleanCode], {
      timeout: 15000,
    });
    const combined = `${stdout}\n${stderr}`;
    if (!/successfully paired/i.test(combined)) {
      throw new Error(combined.trim() || 'Pairing failed. Verify the IP, port, and 6-digit code.');
    }

    return {
      ok: true,
      message: `Paired with ${endpoint}. Now connect using your Wireless Debugging IP and port.`,
    };
  }

  async connectAddress(address, name = '') {
    const cleanAddr = String(address || '').trim();
    const lastColon = cleanAddr.lastIndexOf(':');
    if (lastColon <= 0) {
      throw new Error('Enter address as IP:port (for example, 192.168.1.42:5555).');
    }
    const host = cleanAddr.slice(0, lastColon);
    const port = parseInt(cleanAddr.slice(lastColon + 1), 10);
    if (!host || Number.isNaN(port)) {
      throw new Error('Invalid IP:port format.');
    }

    const { stdout, stderr } = await this.adb.exec(['connect', cleanAddr], { timeout: 12000 });
    const combined = `${stdout}\n${stderr}`.trim();
    if (!/connected to/i.test(combined)) {
      throw new Error(
        combined || `Could not connect to ${cleanAddr}. Check that Wireless Debugging is enabled.`
      );
    }

    let resolvedName = name;
    let androidVersion = null;
    try {
      const info = await this.adb.getDeviceInfo(cleanAddr);
      if (info.model) resolvedName = info.model;
      androidVersion = info.androidVersion || null;
    } catch (_) {}

    const pairedDevices = this.settings.upsertPairedDevice({
      id: cleanAddr,
      name: resolvedName || cleanAddr,
      host,
      port,
      address: cleanAddr,
      androidVersion,
      autoReconnect: true,
    });

    return {
      ok: true,
      address: cleanAddr,
      host,
      port,
      name: resolvedName || cleanAddr,
      pairedDevices,
    };
  }

  async disconnectAddress(address) {
    this.stopAutoReconnect();
    await this.adb.exec(['disconnect', address], { timeout: 8000 });
    return { ok: true };
  }

  async discoverMdns() {
    try {
      const { stdout } = await this.adb.exec(['mdns', 'services'], { timeout: 5000 });
      return parseMdnsServices(stdout);
    } catch (_) {
      return [];
    }
  }

  getPairedDevices() {
    return this.settings.get('pairedDevices') || [];
  }

  removePairedDevice(address) {
    return this.settings.removePairedDevice(address);
  }

  startAutoReconnect(address, onReconnected) {
    if (!this.settings.get('autoReconnectWireless')) return;
    this.stopAutoReconnect();
    this._reconnectTarget = address;
    this._reconnectAttempts = 0;

    const attempt = async () => {
      if (!this._reconnectTarget) return;
      this._reconnectAttempts++;
      if (this._reconnectAttempts > 6) {
        this.emit('reconnect-status', {
          status: 'failed',
          address: this._reconnectTarget,
          attempt: this._reconnectAttempts - 1,
        });
        this.stopAutoReconnect();
        return;
      }

      this.emit('reconnect-status', {
        status: 'reconnecting',
        address: this._reconnectTarget,
        attempt: this._reconnectAttempts,
      });

      try {
        await this.connectAddress(this._reconnectTarget);
        const reconnectedAddress = this._reconnectTarget;
        this.stopAutoReconnect();
        this.emit('reconnect-status', { status: 'connected', address: reconnectedAddress });
        if (onReconnected) onReconnected(reconnectedAddress);
      } catch (_) {
        const delayMs = Math.min(12000, 1500 * this._reconnectAttempts);
        this._reconnectTimer = setTimeout(attempt, delayMs);
      }
    };

    this._reconnectTimer = setTimeout(attempt, 1800);
  }

  stopAutoReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectTarget = null;
    this._reconnectAttempts = 0;
  }
}

module.exports = {
  WirelessManager,
  parseDeviceIpFromRoute,
  parseMdnsServices,
};

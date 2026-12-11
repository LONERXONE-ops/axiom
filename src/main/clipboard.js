'use strict';

const { EventEmitter } = require('events');

class ClipboardSync extends EventEmitter {
  constructor(controlChannel, electronClipboard) {
    super();
    this.control = controlChannel;
    this.clipboard = electronClipboard;
    this.enabled = true;
    this.windowFocused = false;
    this._lastText = '';
    this._pollTimer = null;

    this._onDeviceClipboard = ({ text }) => {
      if (!this.enabled) return;
      if (typeof text !== 'string') return;
      if (text === this._lastText) return;
      this._lastText = text;
      try {
        this.clipboard.writeText(text);
        this.emit('synced', { direction: 'phone-to-pc', length: text.length });
      } catch (err) {
        console.warn('[ClipboardSync] Failed to write PC clipboard:', err.message);
      }
    };

    this.control.on('clipboard', this._onDeviceClipboard);
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this._stopPolling();
    } else if (this.windowFocused && this.control.isConnected) {
      this._syncPcToPhone(false);
      this._startPolling();
    }
  }

  setWindowFocused(focused) {
    this.windowFocused = Boolean(focused);
    if (this.windowFocused && this.enabled && this.control.isConnected) {
      this._syncPcToPhone(false);
      this._startPolling();
    } else {
      this._stopPolling();
    }
  }

  onSessionConnected() {
    // Capture current PC clipboard baseline so we don't unexpectedly overwrite phone on connect
    try {
      this._lastText = this.clipboard.readText() || '';
    } catch (_) {
      this._lastText = '';
    }
    if (this.windowFocused && this.enabled) {
      this._startPolling();
    }
  }

  onSessionDisconnected() {
    this._stopPolling();
  }

  syncNowToPhone(paste = false) {
    return this._syncPcToPhone(paste, true);
  }

  _syncPcToPhone(paste = false, force = false) {
    if (!this.enabled || !this.control.isConnected) return false;
    let current = '';
    try {
      current = this.clipboard.readText() || '';
    } catch (_) {
      return false;
    }
    if (!current) return false;
    if (!force && current === this._lastText) return false;
    this._lastText = current;
    const ok = this.control.setClipboard(current, paste);
    if (ok) {
      this.emit('synced', { direction: 'pc-to-phone', length: current.length });
    }
    return ok;
  }

  _startPolling() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      if (this.windowFocused && this.enabled && this.control.isConnected) {
        this._syncPcToPhone(false);
      }
    }, 450);
  }

  _stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  destroy() {
    this._stopPolling();
    this.control.removeListener('clipboard', this._onDeviceClipboard);
  }
}

module.exports = { ClipboardSync };

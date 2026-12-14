'use strict';

const { EventEmitter } = require('events');

// Exact message IDs from scrcpy v5.0.1 control_msg.h
const CONTROL_MSG_TYPE = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATION_PANEL: 5,
  EXPAND_SETTINGS_PANEL: 6,
  COLLAPSE_PANELS: 7,
  GET_CLIPBOARD: 8,
  SET_CLIPBOARD: 9,
  SET_DISPLAY_POWER: 10,
  ROTATE_DEVICE: 11,
};

// Exact message IDs from scrcpy v5.0.1 device_msg.h
const DEVICE_MSG_TYPE = {
  CLIPBOARD: 0,
  ACK_CLIPBOARD: 1,
  UHID_OUTPUT: 2,
};

const KEY_ACTION = {
  DOWN: 0,
  UP: 1,
};

const MOTION_ACTION = {
  DOWN: 0,
  UP: 1,
  MOVE: 2,
  CANCEL: 3,
  HOVER_MOVE: 7,
};

const MOTION_BUTTON = {
  PRIMARY: 1,
  SECONDARY: 2,
  TERTIARY: 4,
};

const POINTER_ID_MOUSE = 0xffffffffffffffffn;
const POINTER_ID_GENERIC_FINGER = 0xfffffffffffffffen;

// Android KeyEvent keycodes
const ANDROID_KEYCODE = {
  HOME: 3,
  BACK: 4,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  TAB: 61,
  SPACE: 62,
  ENTER: 66,
  DEL: 67, // Backspace
  PAGE_UP: 92,
  PAGE_DOWN: 93,
  ESCAPE: 111,
  FORWARD_DEL: 112,
  MOVE_HOME: 122,
  MOVE_END: 123,
  APP_SWITCH: 187, // Recents
};

const MAX_INJECT_TEXT_BYTES = 300;
const MAX_CLIPBOARD_BYTES = (1 << 18) - 14; // 256 KiB - 14

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function floatToU16FP(f) {
  const clamped = clamp(Number(f) || 0, 0, 1);
  const u = Math.round(clamped * 0x10000);
  return u >= 0xffff ? 0xffff : u;
}

function floatToI16FP(f) {
  const clamped = clamp(Number(f) || 0, -1, 1);
  let i = Math.round(clamped * 0x8000);
  if (i >= 0x7fff) i = 0x7fff;
  if (i < -0x8000) i = -0x8000;
  return i;
}

function truncateUtf8(str, maxBytes) {
  const raw = Buffer.from(String(str || ''), 'utf8');
  if (raw.length <= maxBytes) return raw;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (raw[end] & 0xc0) === 0x80) {
    end--;
  }
  return raw.subarray(0, end);
}

function writePosition(buf, offset, x, y, screenWidth, screenHeight) {
  buf.writeInt32BE(Math.round(x) | 0, offset);
  buf.writeInt32BE(Math.round(y) | 0, offset + 4);
  buf.writeUInt16BE(clamp(Math.round(screenWidth), 0, 0xffff), offset + 8);
  buf.writeUInt16BE(clamp(Math.round(screenHeight), 0, 0xffff), offset + 10);
}

function serializeInjectKeycode({ action, keycode, repeat = 0, metastate = 0 }) {
  const buf = Buffer.allocUnsafe(14);
  buf[0] = CONTROL_MSG_TYPE.INJECT_KEYCODE;
  buf[1] = action & 0xff;
  buf.writeUInt32BE(keycode >>> 0, 2);
  buf.writeUInt32BE(repeat >>> 0, 6);
  buf.writeUInt32BE(metastate >>> 0, 10);
  return buf;
}

function serializeInjectText(text) {
  const textBuf = truncateUtf8(text, MAX_INJECT_TEXT_BYTES);
  const buf = Buffer.allocUnsafe(5 + textBuf.length);
  buf[0] = CONTROL_MSG_TYPE.INJECT_TEXT;
  buf.writeUInt32BE(textBuf.length, 1);
  textBuf.copy(buf, 5);
  return buf;
}

function serializeInjectTouchEvent({
  action,
  pointerId = POINTER_ID_MOUSE,
  x,
  y,
  screenWidth,
  screenHeight,
  pressure = 1.0,
  actionButton = MOTION_BUTTON.PRIMARY,
  buttons = MOTION_BUTTON.PRIMARY,
}) {
  const buf = Buffer.allocUnsafe(32);
  buf[0] = CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT;
  buf[1] = action & 0xff;
  buf.writeBigUInt64BE(BigInt.asUintN(64, BigInt(pointerId)), 2);
  writePosition(buf, 10, x, y, screenWidth, screenHeight);
  buf.writeUInt16BE(floatToU16FP(pressure), 22);
  buf.writeUInt32BE(actionButton >>> 0, 24);
  buf.writeUInt32BE(buttons >>> 0, 28);
  return buf;
}

function serializeInjectScrollEvent({
  x,
  y,
  screenWidth,
  screenHeight,
  hscroll = 0,
  vscroll = 0,
  buttons = 0,
}) {
  const buf = Buffer.allocUnsafe(21);
  buf[0] = CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT;
  writePosition(buf, 1, x, y, screenWidth, screenHeight);
  // scrcpy expects scroll values in [-16, 16] normalized by / 16 into [-1, 1]
  const hNorm = clamp((Number(hscroll) || 0) / 16, -1, 1);
  const vNorm = clamp((Number(vscroll) || 0) / 16, -1, 1);
  buf.writeInt16BE(floatToI16FP(hNorm), 13);
  buf.writeInt16BE(floatToI16FP(vNorm), 15);
  buf.writeUInt32BE(buttons >>> 0, 17);
  return buf;
}

function serializeBackOrScreenOn(action) {
  return Buffer.from([CONTROL_MSG_TYPE.BACK_OR_SCREEN_ON, action & 0xff]);
}

function serializeSetClipboard({ sequence = 0n, paste = false, text = '' }) {
  const textBuf = truncateUtf8(text, MAX_CLIPBOARD_BYTES);
  const buf = Buffer.allocUnsafe(14 + textBuf.length);
  buf[0] = CONTROL_MSG_TYPE.SET_CLIPBOARD;
  buf.writeBigUInt64BE(BigInt.asUintN(64, BigInt(sequence)), 1);
  buf[9] = paste ? 1 : 0;
  buf.writeUInt32BE(textBuf.length, 10);
  textBuf.copy(buf, 14);
  return buf;
}

function serializeSetDisplayPower(on) {
  return Buffer.from([CONTROL_MSG_TYPE.SET_DISPLAY_POWER, on ? 1 : 0]);
}

function serializeRotateDevice() {
  return Buffer.from([CONTROL_MSG_TYPE.ROTATE_DEVICE]);
}

/**
 * Incremental parser for device-to-client messages on the control socket.
 */
class DeviceMessageParser extends EventEmitter {
  constructor() {
    super();
    this._buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, incoming]) : incoming;
    this._drain();
  }

  reset() {
    this._buffer = Buffer.alloc(0);
  }

  _drain() {
    while (this._buffer.length > 0) {
      const type = this._buffer[0];
      if (type === DEVICE_MSG_TYPE.CLIPBOARD) {
        if (this._buffer.length < 5) return;
        const len = this._buffer.readUInt32BE(1);
        if (this._buffer.length < 5 + len) return;
        const text = this._buffer.subarray(5, 5 + len).toString('utf8');
        this._buffer = this._buffer.subarray(5 + len);
        this.emit('clipboard', { text });
      } else if (type === DEVICE_MSG_TYPE.ACK_CLIPBOARD) {
        if (this._buffer.length < 9) return;
        const sequence = this._buffer.readBigUInt64BE(1);
        this._buffer = this._buffer.subarray(9);
        this.emit('ack-clipboard', { sequence });
      } else if (type === DEVICE_MSG_TYPE.UHID_OUTPUT) {
        if (this._buffer.length < 5) return;
        const id = this._buffer.readUInt16BE(1);
        const size = this._buffer.readUInt16BE(3);
        if (this._buffer.length < 5 + size) return;
        const data = Buffer.from(this._buffer.subarray(5, 5 + size));
        this._buffer = this._buffer.subarray(5 + size);
        this.emit('uhid-output', { id, data });
      } else {
        this.emit('error', new Error(`Unknown device message type: ${type}`));
        this._buffer = Buffer.alloc(0);
        return;
      }
    }
  }
}

class ControlChannel extends EventEmitter {
  constructor() {
    super();
    this._socket = null;
    this._parser = new DeviceMessageParser();
    this._screenWidth = 0;
    this._screenHeight = 0;
    this._displayPowerOn = true;
    this._clipboardSeq = 1n;

    this._parser.on('clipboard', (msg) => this.emit('clipboard', msg));
    this._parser.on('ack-clipboard', (msg) => this.emit('ack-clipboard', msg));
    this._parser.on('error', (err) => this.emit('error', err));
  }

  attach(socket, screenWidth = 0, screenHeight = 0) {
    this.detach();
    this._socket = socket;
    this._screenWidth = screenWidth;
    this._screenHeight = screenHeight;
    this._displayPowerOn = true;

    this._onData = (chunk) => this._parser.push(chunk);
    this._onClose = () => {
      this._socket = null;
      this.emit('close');
    };
    socket.on('data', this._onData);
    socket.on('close', this._onClose);
  }

  detach() {
    if (this._socket) {
      if (this._onData) this._socket.removeListener('data', this._onData);
      if (this._onClose) this._socket.removeListener('close', this._onClose);
      this._socket = null;
    }
    this._parser.reset();
    this._displayPowerOn = true;
  }

  setScreenSize(width, height) {
    if (width > 0 && height > 0) {
      this._screenWidth = width;
      this._screenHeight = height;
    }
  }

  get isConnected() {
    return Boolean(this._socket && !this._socket.destroyed && this._socket.writable);
  }

  get displayPowerOn() {
    return this._displayPowerOn;
  }

  _write(buf) {
    if (!this.isConnected) return false;
    try {
      this._socket.write(buf);
      return true;
    } catch (_) {
      return false;
    }
  }

  sendKeycode(action, keycode, repeat = 0, metastate = 0) {
    return this._write(serializeInjectKeycode({ action, keycode, repeat, metastate }));
  }

  pressKey(keycode, metastate = 0) {
    const ok1 = this.sendKeycode(KEY_ACTION.DOWN, keycode, 0, metastate);
    const ok2 = this.sendKeycode(KEY_ACTION.UP, keycode, 0, metastate);
    return ok1 && ok2;
  }

  sendText(text) {
    if (!text) return false;
    // Chunk text safely under 300 UTF-8 bytes
    let remaining = String(text);
    while (remaining.length > 0) {
      const chunkBuf = truncateUtf8(remaining, MAX_INJECT_TEXT_BYTES);
      const chunkStr = chunkBuf.toString('utf8');
      if (!chunkStr.length) break;
      this._write(serializeInjectText(chunkStr));
      remaining = remaining.slice(chunkStr.length);
    }
    return true;
  }

  sendTouch({ action, x, y, normX, normY, screenWidth, screenHeight, pressure, actionButton, buttons, pointerId }) {
    // ALWAYS prefer the authoritative video session dimensions (this._screenWidth/Height)
    // because scrcpy's PositionMapper.map() drops any touch event whose screenSize does
    // not exactly equal the encoder's videoSize (e.g. 460x1024 vs 464x1024 padded or 720x1600 physical).
    const w = this._screenWidth || screenWidth;
    const h = this._screenHeight || screenHeight;
    if (!w || !h) return false;

    const mappedX =
      typeof normX === 'number' && !Number.isNaN(normX)
        ? Math.round(clamp(normX, 0, 1) * (w - 1))
        : clamp(x, 0, w - 1);
    const mappedY =
      typeof normY === 'number' && !Number.isNaN(normY)
        ? Math.round(clamp(normY, 0, 1) * (h - 1))
        : clamp(y, 0, h - 1);

    const p = pressure !== undefined ? pressure : action === MOTION_ACTION.UP ? 0.0 : 1.0;
    return this._write(
      serializeInjectTouchEvent({
        action,
        pointerId: pointerId !== undefined ? pointerId : POINTER_ID_MOUSE,
        x: mappedX,
        y: mappedY,
        screenWidth: w,
        screenHeight: h,
        pressure: p,
        actionButton: actionButton !== undefined ? actionButton : MOTION_BUTTON.PRIMARY,
        buttons: buttons !== undefined ? buttons : action === MOTION_ACTION.UP ? 0 : MOTION_BUTTON.PRIMARY,
      })
    );
  }

  sendScroll({ x, y, normX, normY, screenWidth, screenHeight, hscroll, vscroll, buttons = 0 }) {
    const w = this._screenWidth || screenWidth;
    const h = this._screenHeight || screenHeight;
    if (!w || !h) return false;

    const mappedX =
      typeof normX === 'number' && !Number.isNaN(normX)
        ? Math.round(clamp(normX, 0, 1) * (w - 1))
        : clamp(x, 0, w - 1);
    const mappedY =
      typeof normY === 'number' && !Number.isNaN(normY)
        ? Math.round(clamp(normY, 0, 1) * (h - 1))
        : clamp(y, 0, h - 1);

    return this._write(
      serializeInjectScrollEvent({
        x: mappedX,
        y: mappedY,
        screenWidth: w,
        screenHeight: h,
        hscroll,
        vscroll,
        buttons,
      })
    );
  }

  sendBackOrScreenOn() {
    const ok1 = this._write(serializeBackOrScreenOn(KEY_ACTION.DOWN));
    const ok2 = this._write(serializeBackOrScreenOn(KEY_ACTION.UP));
    return ok1 && ok2;
  }

  setDisplayPower(on) {
    const next = Boolean(on);
    const ok = this._write(serializeSetDisplayPower(next));
    if (ok) {
      this._displayPowerOn = next;
      this.emit('display-power-changed', { on: next });
    }
    return ok;
  }

  rotateDevice() {
    return this._write(serializeRotateDevice());
  }

  setClipboard(text, paste = false) {
    const seq = this._clipboardSeq++;
    return this._write(serializeSetClipboard({ sequence: seq, paste, text }));
  }

  pressNav(action) {
    switch (action) {
      case 'back':
        // In screen-off mode, inject KEYCODE_BACK directly so Back works cleanly
        // without accidentally waking the physical phone display.
        return this._displayPowerOn
          ? this.sendBackOrScreenOn()
          : this.pressKey(ANDROID_KEYCODE.BACK);
      case 'home':
        return this.pressKey(ANDROID_KEYCODE.HOME);
      case 'recents':
        return this.pressKey(ANDROID_KEYCODE.APP_SWITCH);
      case 'volumeUp':
        return this.pressKey(ANDROID_KEYCODE.VOLUME_UP);
      case 'volumeDown':
        return this.pressKey(ANDROID_KEYCODE.VOLUME_DOWN);
      case 'power':
        return this.pressKey(ANDROID_KEYCODE.POWER);
      case 'rotate':
        return this.rotateDevice();
      default:
        return false;
    }
  }
}

module.exports = {
  ControlChannel,
  DeviceMessageParser,
  CONTROL_MSG_TYPE,
  DEVICE_MSG_TYPE,
  KEY_ACTION,
  MOTION_ACTION,
  MOTION_BUTTON,
  ANDROID_KEYCODE,
  POINTER_ID_MOUSE,
  POINTER_ID_GENERIC_FINGER,
  floatToU16FP,
  floatToI16FP,
  serializeInjectKeycode,
  serializeInjectText,
  serializeInjectTouchEvent,
  serializeInjectScrollEvent,
  serializeBackOrScreenOn,
  serializeSetClipboard,
  serializeSetDisplayPower,
  serializeRotateDevice,
};

'use strict';

const { EventEmitter } = require('events');

// scrcpy v5.0.1 video stream protocol constants (see doc/develop.md & demuxer.c)
const CODEC_ID_H264 = 0x68323634; // "h264"
const CODEC_ID_H265 = 0x68323635; // "h265"
const CODEC_ID_AV1 = 0x00617631;  // "av1"
const PACKET_HEADER_SIZE = 12;
const MAX_PACKET_SIZE = 32 * 1024 * 1024; // 32 MiB sanity cap

const CODEC_NAMES = {
  [CODEC_ID_H264]: 'h264',
  [CODEC_ID_H265]: 'h265',
  [CODEC_ID_AV1]: 'av1',
};

/**
 * Incremental demuxer for scrcpy-server v5.0.1 video stream.
 *
 * Wire format after dummy byte + 64-byte device name:
 * 1. Codec ID: 4 bytes big-endian uint32 (0x68323634 = "h264")
 * 2. Sequence of packets, each starting with a 12-byte header:
 *    - If (header[0] & 0x80) !== 0 -> Session packet (12 bytes total, no payload):
 *        byte 3 bit 0: clientResized flag
 *        bytes 4..7:   video width (uint32 BE)
 *        bytes 8..11:  video height (uint32 BE)
 *    - If (header[0] & 0x80) === 0 -> Media packet (12 bytes header + packetSize payload):
 *        byte 0 bit 6 (0x40): config packet flag (SPS/PPS)
 *        byte 0 bit 5 (0x20): key frame flag
 *        bits 60..0:          PTS (61-bit unsigned integer, microseconds)
 *        bytes 8..11:         packetSize (uint32 BE)
 *        followed by `packetSize` bytes of Annex B H.264 data
 */
class VideoStreamDemuxer extends EventEmitter {
  constructor() {
    super();
    this._state = 'CODEC_ID';
    this._chunks = [];
    this._bufferedBytes = 0;
    this._pendingMeta = null;
    this._codecId = null;
    this._codecName = null;
    this._width = 0;
    this._height = 0;
    this._socket = null;
    this._closed = false;
  }

  attach(socket, initialBuffer = null) {
    this._socket = socket;
    if (initialBuffer && initialBuffer.length > 0) {
      this.push(initialBuffer);
    }
    socket.on('data', (chunk) => {
      if (!this._closed) {
        this.push(chunk);
      }
    });
    socket.on('close', () => {
      if (!this._closed) {
        this._closed = true;
        this.emit('end');
      }
    });
    socket.on('error', (err) => {
      if (!this._closed) {
        this.emit('error', err);
      }
    });
  }

  destroy() {
    this._closed = true;
    this._chunks = [];
    this._bufferedBytes = 0;
    this._pendingMeta = null;
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch (_) {}
      this._socket = null;
    }
  }

  push(chunk) {
    if (this._closed || !chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._chunks.push(buf);
    this._bufferedBytes += buf.length;
    this._drain();
  }

  _consume(n) {
    if (this._bufferedBytes < n) return null;
    if (this._chunks.length === 1) {
      const only = this._chunks[0];
      if (only.length === n) {
        this._chunks.length = 0;
        this._bufferedBytes = 0;
        return only;
      }
      const out = only.subarray(0, n);
      this._chunks[0] = only.subarray(n);
      this._bufferedBytes -= n;
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this._chunks[0];
      const need = n - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this._chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        this._chunks[0] = head.subarray(need);
        offset += need;
      }
    }
    this._bufferedBytes -= n;
    return out;
  }

  _drain() {
    while (!this._closed) {
      if (this._state === 'CODEC_ID') {
        if (this._bufferedBytes < 4) return;
        const buf = this._consume(4);
        const codecId = buf.readUInt32BE(0);
        if (codecId === 0) {
          this._closed = true;
          this.emit('error', new Error('Video stream was disabled by the Android device.'));
          return;
        }
        if (codecId === 1) {
          this._closed = true;
          this.emit('error', new Error('Video encoder configuration failed on the Android device.'));
          return;
        }
        const codecName = CODEC_NAMES[codecId];
        if (!codecName) {
          this._closed = true;
          this.emit(
            'error',
            new Error(`Unsupported video codec ID: 0x${codecId.toString(16).padStart(8, '0')}`)
          );
          return;
        }
        this._codecId = codecId;
        this._codecName = codecName;
        this.emit('codec', { codecId, codec: codecName });
        this._state = 'HEADER';
        continue;
      }

      if (this._state === 'HEADER') {
        if (this._bufferedBytes < PACKET_HEADER_SIZE) return;
        const header = this._consume(PACKET_HEADER_SIZE);
        const isSession = (header[0] & 0x80) !== 0;

        if (isSession) {
          const clientResized = (header[3] & 0x01) !== 0;
          const width = header.readUInt32BE(4);
          const height = header.readUInt32BE(8);
          if (!width || !height) {
            this._closed = true;
            this.emit('error', new Error(`Invalid video session dimensions: ${width}x${height}`));
            return;
          }
          this._width = width;
          this._height = height;
          this.emit('session', {
            codec: this._codecName,
            width,
            height,
            clientResized,
          });
          // Stay in HEADER state (session packets have no trailing payload)
          continue;
        }

        const isConfig = (header[0] & 0x40) !== 0;
        const isKeyFrame = (header[0] & 0x20) !== 0;
        const ptsBig = header.readBigUInt64BE(0) & 0x1fffffffffffffffn;
        const pts = Number(ptsBig);
        const packetSize = header.readUInt32BE(8);

        if (packetSize === 0 || packetSize > MAX_PACKET_SIZE) {
          this._closed = true;
          this.emit('error', new Error(`Invalid video packet size: ${packetSize}`));
          return;
        }

        this._pendingMeta = {
          isConfig,
          isKeyFrame,
          pts,
          packetSize,
          width: this._width,
          height: this._height,
          codec: this._codecName,
        };
        this._state = 'PAYLOAD';
        continue;
      }

      if (this._state === 'PAYLOAD') {
        const size = this._pendingMeta.packetSize;
        if (this._bufferedBytes < size) return;
        const payload = this._consume(size);
        const meta = this._pendingMeta;
        this._pendingMeta = null;
        this._state = 'HEADER';

        // Make an independent Uint8Array copy so IPC transfer is safe and clean
        const data = Buffer.from(payload);
        this.emit('packet', {
          ...meta,
          data,
          receivedAt: Date.now(),
        });
      }
    }
  }
}

module.exports = {
  VideoStreamDemuxer,
  CODEC_ID_H264,
  CODEC_ID_H265,
  CODEC_ID_AV1,
  PACKET_HEADER_SIZE,
};

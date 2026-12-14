'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { getResourcesBaseDir, classifyAdbError } = require('./adb');
const { VideoStreamDemuxer } = require('./video-stream');

const SERVER_VERSION = '5.0.1';
const SERVER_FILENAME = `scrcpy-server-v${SERVER_VERSION}`;
const DEVICE_SERVER_PATH = '/data/local/tmp/scrcpy-server.jar';
const DEVICE_NAME_FIELD_LENGTH = 64;

function getServerJarPath() {
  return path.join(getResourcesBaseDir(), SERVER_FILENAME);
}

function generateScid() {
  return crypto.randomInt(0, 0x7fffffff).toString(16).padStart(8, '0');
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 27183;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Connects a TCP socket to host:port and waits until at least `bytesNeeded` bytes
 * arrive (used for reading the 1-byte dummy byte that confirms the scrcpy server
 * is actively accepting connections behind the adb forward tunnel).
 */
function connectAndReadExact(port, bytesNeeded, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('Socket handshake timeout'));
      }
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };

    const onData = (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      if (buffer.length >= bytesNeeded) {
        settled = true;
        // Pause socket immediately so subsequent bytes (64-byte device name,
        // codec ID, session header) are never dropped while controlSocket connects.
        socket.pause();
        cleanup();
        resolve({
          socket,
          exact: buffer.subarray(0, bytesNeeded),
          remainder: buffer.subarray(bytesNeeded),
        });
      }
    };

    const onError = (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        socket.destroy();
        reject(err);
      }
    };

    const onClose = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Socket closed before receiving handshake'));
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function readExactFromSocket(socket, initialRemainder, bytesNeeded, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = initialRemainder ? Buffer.from(initialRemainder) : Buffer.alloc(0);
    if (buffer.length >= bytesNeeded) {
      return resolve({
        exact: buffer.subarray(0, bytesNeeded),
        remainder: buffer.subarray(bytesNeeded),
      });
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Timed out reading device metadata'));
      }
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };

    const onData = (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      if (buffer.length >= bytesNeeded) {
        settled = true;
        socket.pause();
        cleanup();
        resolve({
          exact: buffer.subarray(0, bytesNeeded),
          remainder: buffer.subarray(bytesNeeded),
        });
      }
    };

    const onError = (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const onClose = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Socket closed while reading device metadata'));
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.resume();
  });
}

function connectPlainSocket(port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('Control socket connect timeout'));
      }
    }, timeoutMs);

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });

    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

class DeviceServerSession extends EventEmitter {
  constructor(adbManager) {
    super();
    this.adb = adbManager;
    this.serial = null;
    this.scid = null;
    this.localPort = null;
    this.serverProc = null;
    this.videoSocket = null;
    this.controlSocket = null;
    this.demuxer = null;
    this.deviceName = '';
    this.realScreenSize = null;
    this.videoSize = null;
    this.active = false;
    this.stopping = false;
    this._forwardActive = false;
    this._serverLogs = [];
  }

  async start(serial, options = {}) {
    if (this.active) {
      await this.stop();
    }
    this.stopping = false;
    this.serial = serial;
    this.scid = generateScid();
    this.videoSize = null;
    this._serverLogs = [];

    const jarPath = getServerJarPath();
    if (!fs.existsSync(jarPath)) {
      throw new Error(`Device server binary not found at ${jarPath}`);
    }

    // Read real screen dimensions from device (never assume hardware specs)
    try {
      this.realScreenSize = await this.adb.getScreenSize(serial);
    } catch (_) {
      this.realScreenSize = null;
    }

    // 1. Push server binary to /data/local/tmp
    await this.adb.exec(['-s', serial, 'push', jarPath, DEVICE_SERVER_PATH], {
      timeout: 15000,
    });

    // 2. Open adb forward tunnel with random scid
    this.localPort = await findFreePort();
    const socketName = `localabstract:scrcpy_${this.scid}`;
    await this.adb.forward(serial, this.localPort, socketName);
    this._forwardActive = true;

    try {
      // 3. Build minimal non-default server launch args matching scrcpy v5.0.1.
      // Keeping the app_process command line well under 256 bytes avoids a Samsung
      // MediaCodec bug where CCodec::customConfigVideoEncoder overflows a fixed stack
      // buffer when copying /proc/self/cmdline.
      const maxSize = Number(options.maxSize) || 0;
      const maxFps = Number(options.maxFps) || 60;
      const bitrateBps = Math.round((Number(options.bitrateMbps) || 8) * 1000000);
      const stayAwake = options.stayAwake !== false;
      const clipboardAutosync = options.clipboardSync !== false;

      const serverArgs = [
        '-s',
        serial,
        'shell',
        `CLASSPATH=${DEVICE_SERVER_PATH}`,
        'app_process',
        '/',
        'com.genymobile.scrcpy.Server',
        SERVER_VERSION,
        `scid=${this.scid}`,
        'audio=false',
        'tunnel_forward=true',
      ];

      if (stayAwake) {
        // keep_active=true keeps the phone awake on BOTH USB and Wi-Fi (battery)
        // even while physical display power is turned off (16 bytes vs 15 for stay_awake=true).
        serverArgs.push('keep_active=true');
      }
      if (!clipboardAutosync) {
        serverArgs.push('clipboard_autosync=false');
      }
      if (maxSize > 0) {
        serverArgs.push(`max_size=${maxSize}`);
      }
      if (maxFps > 0) {
        serverArgs.push(`max_fps=${maxFps}`);
      }
      if (bitrateBps > 0 && bitrateBps !== 8000000) {
        serverArgs.push(`video_bit_rate=${bitrateBps}`);
      }

      let serverExitedEarly = false;
      let serverExitError = '';

      this.serverProc = this.adb.spawn(serverArgs);
      this.serverProc.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text) {
          this._serverLogs.push(text);
          if (this._serverLogs.length > 50) this._serverLogs.shift();
        }
      });
      this.serverProc.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text) {
          this._serverLogs.push(text);
          if (this._serverLogs.length > 50) this._serverLogs.shift();
        }
      });
      this.serverProc.on('close', (code) => {
        serverExitedEarly = true;
        serverExitError = this._serverLogs.slice(-5).join('\n') || `Server exited with code ${code}`;
        if (this.active && !this.stopping) {
          this.emit('disconnected', { reason: 'Server process exited', detail: serverExitError });
          this.stop();
        }
      });

      // 4. Connect video socket (first socket) and read 1 dummy byte to verify server is listening
      let videoConn = null;
      const maxAttempts = 60;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (this.stopping) {
          throw new Error('Connection cancelled');
        }
        if (serverExitedEarly) {
          const classified = classifyAdbError(serverExitError);
          throw new Error(classified.message || serverExitError || 'Device server exited prematurely');
        }
        try {
          videoConn = await connectAndReadExact(this.localPort, 1, 800);
          break;
        } catch (_) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      if (!videoConn) {
        throw new Error(
          'Timed out connecting to the Android device server. Make sure your screen is unlocked and USB debugging is allowed.'
        );
      }

      this.videoSocket = videoConn.socket;

      // 5. Connect control socket (second socket — no dummy byte!)
      try {
        this.controlSocket = await connectPlainSocket(this.localPort, 5000);
      } catch (err) {
        throw new Error(`Failed to open control channel: ${err.message}`);
      }

      // 6. Remove adb forward once both sockets are established
      await this._cleanupForward();

      // 7. Read 64-byte device name metadata on the first socket (videoSocket)
      let metaRes;
      try {
        metaRes = await readExactFromSocket(
          this.videoSocket,
          videoConn.remainder,
          DEVICE_NAME_FIELD_LENGTH,
          8000
        );
      } catch (err) {
        throw new Error(`Failed to read device metadata: ${err.message}`);
      }

      const nullIdx = metaRes.exact.indexOf(0);
      const nameBytes = nullIdx >= 0 ? metaRes.exact.subarray(0, nullIdx) : metaRes.exact;
      this.deviceName = nameBytes.toString('utf8').trim() || serial;

      // 8. Attach incremental video stream demuxer (passing any buffered remainder!)
      this.demuxer = new VideoStreamDemuxer();
      this.demuxer.on('codec', (info) => this.emit('codec', info));
      this.demuxer.on('session', (session) => {
        this.videoSize = { width: session.width, height: session.height };
        this.emit('session', session);
      });
      this.demuxer.on('packet', (pkt) => this.emit('packet', pkt));
      this.demuxer.on('error', (err) => {
        if (!this.stopping) {
          this.emit('stream-error', err);
          this.stop();
        }
      });
      this.demuxer.on('end', () => {
        if (this.active && !this.stopping) {
          this.emit('disconnected', { reason: 'Video stream ended' });
          this.stop();
        }
      });
      this.demuxer.attach(this.videoSocket, metaRes.remainder);
      this.videoSocket.resume();

      this.controlSocket.on('close', () => {
        if (this.active && !this.stopping) {
          this.emit('disconnected', { reason: 'Control connection closed' });
          this.stop();
        }
      });
      this.controlSocket.on('error', () => {
        // Handled by close event
      });

      this.active = true;

      return {
        serial: this.serial,
        scid: this.scid,
        deviceName: this.deviceName,
        realScreenSize: this.realScreenSize,
        videoSize: this.videoSize,
        controlSocket: this.controlSocket,
      };
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async _cleanupForward() {
    if (this._forwardActive && this.serial && this.localPort) {
      this._forwardActive = false;
      await this.adb.removeForward(this.serial, this.localPort);
    }
  }

  async stop(options = {}) {
    if (this.stopping) return;
    this.stopping = true;
    const wasActive = this.active;
    this.active = false;

    // Give caller a chance to restore screen power before tearing down control socket
    if (options.beforeClose && typeof options.beforeClose === 'function') {
      try {
        await options.beforeClose();
      } catch (_) {}
    }

    if (this.demuxer) {
      this.demuxer.destroy();
      this.demuxer = null;
    }

    if (this.controlSocket) {
      try {
        this.controlSocket.destroy();
      } catch (_) {}
      this.controlSocket = null;
    }

    if (this.videoSocket) {
      try {
        this.videoSocket.destroy();
      } catch (_) {}
      this.videoSocket = null;
    }

    if (this.serverProc) {
      try {
        this.serverProc.kill('SIGTERM');
      } catch (_) {}
      this.serverProc = null;
    }

    await this._cleanupForward();

    this.serial = null;
    this.localPort = null;
    this.scid = null;

    if (wasActive) {
      this.emit('stopped');
    }
  }
}

module.exports = {
  DeviceServerSession,
  SERVER_VERSION,
  SERVER_FILENAME,
  DEVICE_SERVER_PATH,
  DEVICE_NAME_FIELD_LENGTH,
  getServerJarPath,
  generateScid,
};

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { EventEmitter } = require('events');

const {
  AdbManager,
  getAdbPath,
  escapeShellArg,
  classifyAdbError,
  parseDevicesOutput,
  parseWmSize,
} = require('../src/main/adb');
const {
  SERVER_VERSION,
  getServerJarPath,
  generateScid,
} = require('../src/main/server');
const { VideoStreamDemuxer, CODEC_ID_H264 } = require('../src/main/video-stream');
const {
  ControlChannel,
  DeviceMessageParser,
  CONTROL_MSG_TYPE,
  DEVICE_MSG_TYPE,
  KEY_ACTION,
  MOTION_ACTION,
  ANDROID_KEYCODE,
  serializeInjectKeycode,
  serializeInjectText,
  serializeInjectTouchEvent,
  serializeInjectScrollEvent,
  serializeBackOrScreenOn,
  serializeSetClipboard,
  serializeSetDisplayPower,
  serializeRotateDevice,
} = require('../src/main/control');
const { ClipboardSync } = require('../src/main/clipboard');
const {
  FileTransferManager,
  parseLsOutput,
  parseMediaStorePhotos,
  normalizeRemotePath,
} = require('../src/main/files');
const { parseDeviceIpFromRoute, parseMdnsServices } = require('../src/main/wireless');
const { SettingsStore, PRESETS } = require('../src/main/settings');
const {
  WINDOW_PAD,
  GUTTER_COLLAPSED_W,
  GUTTER_EXPANDED_W,
  FILES_PANEL_W,
  SETTINGS_PANEL_W,
  computePhoneDimensions,
  computeSettingsWindowBounds,
  computeWindowBoundsForPhone,
  extractPhoneOriginFromWindowBounds,
  validatePhonePositionOnDisplays,
} = require('../src/main/window-layout');

test('M1: bundled resources exist and pinned server matches official SHA-256', async () => {
  const jarPath = getServerJarPath();
  assert.ok(fs.existsSync(jarPath), `Expected server jar at ${jarPath}`);
  assert.equal(SERVER_VERSION, '5.0.1');

  const sha = crypto.createHash('sha256').update(fs.readFileSync(jarPath)).digest('hex');
  assert.equal(sha, '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536');

  const adbPath = getAdbPath();
  assert.ok(fs.existsSync(adbPath), `Expected bundled adb at ${adbPath}`);

  // Verify bundled adb runs cleanly
  const adb = new AdbManager();
  const res = await adb.exec(['version']);
  assert.match(res.stdout, /Android Debug Bridge version/i);
});

test('M1: random scid, device parser, wm size parser, and friendly ADB errors', () => {
  const scid = generateScid();
  assert.match(scid, /^[0-9a-f]{8}$/);
  assert.ok(parseInt(scid, 16) <= 0x7fffffff);

  const sample = [
    'List of devices attached',
    'R5CT12345AB            device product:b0qxxx model:SM_S908B device:b0q transport_id:1',
    '192.168.1.42:5555      device product:husky model:Pixel_8_Pro device:husky transport_id:2',
    'ABCD98765              unauthorized transport_id:3',
    'OFFLINE01              offline transport_id:4',
  ].join('\n');

  const devices = parseDevicesOutput(sample);
  assert.equal(devices.length, 4);
  assert.equal(devices[0].model, 'SM S908B');
  assert.equal(devices[0].connectionType, 'usb');
  assert.equal(devices[1].connectionType, 'wifi');
  assert.equal(devices[2].statusCode, 'UNAUTHORIZED');
  assert.match(devices[2].friendlyStatus, /Allow/i);
  assert.equal(devices[3].statusCode, 'OFFLINE');

  assert.deepEqual(parseWmSize('Physical size: 1080x2400\n'), { width: 1080, height: 2400 });
  assert.deepEqual(
    parseWmSize('Physical size: 1440x3120\nOverride size: 1080x2340\n'),
    { width: 1080, height: 2340 }
  );

  assert.equal(classifyAdbError('error: device unauthorized').code, 'UNAUTHORIZED');
  assert.equal(classifyAdbError('error: device offline').code, 'OFFLINE');
  assert.equal(classifyAdbError('error: no devices/emulators found').code, 'NO_DEVICE');
  assert.equal(
    classifyAdbError("adb server version (40) doesn't match this client (41)").code,
    'ADB_CONFLICT'
  );
});

test('M1/M2: VideoStreamDemuxer parses v5.0.1 codec, session rotation, config & media packets across fragmented chunks', () => {
  const demuxer = new VideoStreamDemuxer();
  const events = [];
  demuxer.on('codec', (c) => events.push({ kind: 'codec', ...c }));
  demuxer.on('session', (s) => events.push({ kind: 'session', ...s }));
  demuxer.on('packet', (p) => events.push({ kind: 'packet', ...p }));

  // 4-byte codec ID "h264"
  const codecBuf = Buffer.alloc(4);
  codecBuf.writeUInt32BE(CODEC_ID_H264, 0);

  // 12-byte initial session packet: 1080x2400
  const sess1 = Buffer.alloc(12);
  sess1[0] = 0x80;
  sess1.writeUInt32BE(1080, 4);
  sess1.writeUInt32BE(2400, 8);

  // Config packet (SPS/PPS Annex B)
  const spsPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28, 0xac]);
  const cfgHdr = Buffer.alloc(12);
  cfgHdr[0] = 0x40; // config bit (bit 62)
  cfgHdr.writeUInt32BE(spsPayload.length, 8);

  // Keyframe media packet (PTS = 123456)
  const kfPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  const kfHdr = Buffer.alloc(12);
  kfHdr.writeBigUInt64BE((1n << 61n) | 123456n, 0);
  kfHdr.writeUInt32BE(kfPayload.length, 8);

  // Rotation session packet: 2400x1080
  const sess2 = Buffer.alloc(12);
  sess2[0] = 0x80;
  sess2[3] = 0x01; // clientResized
  sess2.writeUInt32BE(2400, 4);
  sess2.writeUInt32BE(1080, 8);

  const wire = Buffer.concat([codecBuf, sess1, cfgHdr, spsPayload, kfHdr, kfPayload, sess2]);

  // Feed 3 bytes at a time to stress TCP fragmentation handling
  for (let i = 0; i < wire.length; i += 3) {
    demuxer.push(wire.subarray(i, Math.min(wire.length, i + 3)));
  }

  assert.equal(events.length, 5);
  assert.equal(events[0].kind, 'codec');
  assert.equal(events[0].codec, 'h264');

  assert.equal(events[1].kind, 'session');
  assert.equal(events[1].width, 1080);
  assert.equal(events[1].height, 2400);

  assert.equal(events[2].kind, 'packet');
  assert.equal(events[2].isConfig, true);
  assert.equal(events[2].isKeyFrame, false);
  assert.deepEqual(events[2].data, spsPayload);

  assert.equal(events[3].kind, 'packet');
  assert.equal(events[3].isConfig, false);
  assert.equal(events[3].isKeyFrame, true);
  assert.equal(events[3].pts, 123456);
  assert.deepEqual(events[3].data, kfPayload);

  assert.equal(events[4].kind, 'session');
  assert.equal(events[4].width, 2400);
  assert.equal(events[4].height, 1080);
  assert.equal(events[4].clientResized, true);
});

test('M2: Annex B SPS parser builds exact avc1 codec string', () => {
  const code = fs.readFileSync(path.join(__dirname, '../src/renderer/decoder.js'), 'utf8');
  const sandbox = { window: {}, console };
  vm.runInNewContext(code, sandbox);

  const { buildAvcCodecStringFromAnnexB } = sandbox.window.AxiomDecoder;
  // High Profile (0x64), constraint 0x00, level 4.0 (0x28)
  const annexBHigh = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0xac, 0, 0, 0, 1, 0x68, 0xee]);
  assert.equal(buildAvcCodecStringFromAnnexB(annexBHigh), 'avc1.640028');

  // Constrained Baseline (0x42, 0xe0, 0x1f) with 3-byte start code
  const annexBBase = new Uint8Array([0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xda]);
  assert.equal(buildAvcCodecStringFromAnnexB(annexBBase), 'avc1.42e01f');
});

test('M3/M4: ControlMessage binary serialization matches scrcpy v5.0.1 spec', () => {
  const keyBuf = serializeInjectKeycode({
    action: KEY_ACTION.DOWN,
    keycode: ANDROID_KEYCODE.HOME,
    repeat: 0,
    metastate: 0,
  });
  assert.equal(keyBuf.length, 14);
  assert.equal(keyBuf[0], CONTROL_MSG_TYPE.INJECT_KEYCODE);
  assert.equal(keyBuf[1], 0);
  assert.equal(keyBuf.readUInt32BE(2), 3);

  const textBuf = serializeInjectText('Hello AXIOM');
  assert.equal(textBuf[0], CONTROL_MSG_TYPE.INJECT_TEXT);
  assert.equal(textBuf.readUInt32BE(1), 11);
  assert.equal(textBuf.subarray(5).toString('utf8'), 'Hello AXIOM');

  const touchBuf = serializeInjectTouchEvent({
    action: MOTION_ACTION.DOWN,
    x: 540,
    y: 1200,
    screenWidth: 1080,
    screenHeight: 2400,
    pressure: 1.0,
    actionButton: 1,
    buttons: 1,
  });
  assert.equal(touchBuf.length, 32);
  assert.equal(touchBuf[0], CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT);
  assert.equal(touchBuf.readInt32BE(10), 540);
  assert.equal(touchBuf.readInt32BE(14), 1200);
  assert.equal(touchBuf.readUInt16BE(18), 1080);
  assert.equal(touchBuf.readUInt16BE(20), 2400);
  assert.equal(touchBuf.readUInt16BE(22), 0xffff);

  const scrollBuf = serializeInjectScrollEvent({
    x: 100,
    y: 200,
    screenWidth: 1080,
    screenHeight: 2400,
    hscroll: 0,
    vscroll: 8, // 8/16 = 0.5 -> 0x4000
    buttons: 0,
  });
  assert.equal(scrollBuf.length, 21);
  assert.equal(scrollBuf[0], CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT);
  assert.equal(scrollBuf.readInt16BE(15), 16384);

  assert.deepEqual(serializeBackOrScreenOn(KEY_ACTION.DOWN), Buffer.from([4, 0]));
  assert.deepEqual(serializeSetDisplayPower(false), Buffer.from([10, 0]));
  assert.deepEqual(serializeSetDisplayPower(true), Buffer.from([10, 1]));
  assert.deepEqual(serializeRotateDevice(), Buffer.from([11]));
});

test('M5: ClipboardSync handles bidirectional sync without echo loops and respects toggle', () => {
  const parser = new DeviceMessageParser();
  const received = [];
  parser.on('clipboard', (m) => received.push(m.text));

  const payload = Buffer.from('Copied on Android 📱', 'utf8');
  const frame = Buffer.alloc(5 + payload.length);
  frame[0] = DEVICE_MSG_TYPE.CLIPBOARD;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  parser.push(frame.subarray(0, 7));
  parser.push(frame.subarray(7));
  assert.deepEqual(received, ['Copied on Android 📱']);

  // Mock socket & electron clipboard
  const written = [];
  const mockSocket = new EventEmitter();
  mockSocket.destroyed = false;
  mockSocket.writable = true;
  mockSocket.write = (buf) => written.push(buf);

  let pcClip = 'Initial PC clip';
  const mockClipboard = {
    readText: () => pcClip,
    writeText: (t) => {
      pcClip = t;
    },
  };

  const control = new ControlChannel();
  control.attach(mockSocket, 1080, 2400);

  const sync = new ClipboardSync(control, mockClipboard);
  sync.onSessionConnected();
  sync.setWindowFocused(true);

  // PC clipboard changes -> should send SET_CLIPBOARD to device
  pcClip = 'Hello from PC';
  sync.syncNowToPhone(false);
  assert.equal(written.length, 1);
  assert.equal(written[0][0], CONTROL_MSG_TYPE.SET_CLIPBOARD);

  // Phone clipboard arrives -> updates PC clipboard without echoing back to phone
  mockSocket.emit('data', frame);
  assert.equal(pcClip, 'Copied on Android 📱');
  sync._syncPcToPhone(false);
  assert.equal(written.length, 1); // No echo!

  // Turn off clipboard sync -> neither direction syncs
  sync.setEnabled(false);
  pcClip = 'Should not sync';
  sync._syncPcToPhone(false);
  assert.equal(written.length, 1);

  sync.destroy();
  control.detach();
});

test('M6: File listing parser handles spaces, special chars, and symlinks safely', () => {
  const lsSample = [
    'total 24',
    'drwxrwx--- 4 root everybody 4096 2026-04-01 12:34 .',
    'drwxrwx--- 4 root everybody 4096 2026-04-01 12:34 ..',
    'drwxrwx--- 2 u0_a1 media_rw 4096 2026-05-10 09:15 My Vacation Photos (2026)',
    "-rw-rw---- 1 u0_a1 media_rw 1048576 2026-05-11 18:22 report's [final] & draft.pdf",
    'lrw-r--r-- 1 root root 21 2026-01-01 00:00 sdcard -> /storage/self/primary',
  ].join('\n');

  const entries = parseLsOutput(lsSample, '/sdcard');
  assert.equal(entries.length, 3);
  assert.equal(entries[0].name, 'My Vacation Photos (2026)');
  assert.equal(entries[0].isDir, true);
  assert.equal(entries[1].name, "report's [final] & draft.pdf");
  assert.equal(entries[1].size, 1048576);
  assert.equal(entries[2].name, 'sdcard');
  assert.equal(entries[2].isSymlink, true);
  assert.equal(entries[2].linkTarget, '/storage/self/primary');

  assert.equal(escapeShellArg("/sdcard/it's a test; rm -rf /"), "'/sdcard/it'\\''s a test; rm -rf /'");
  assert.equal(normalizeRemotePath('/sdcard//Download/'), '/sdcard/Download');
});

test('M7: Wireless IP extraction and mDNS service parser work accurately', () => {
  const route = '192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.87\n';
  assert.equal(parseDeviceIpFromRoute(route), '192.168.1.87');

  const mdns = [
    'List of discovered mdns services',
    'adb-R5CT123-abc\t_adb-tls-pairing._tcp\t192.168.1.87:37421',
    'adb-R5CT123-abc\t_adb-tls-connect._tcp\t192.168.1.87:41905',
  ].join('\n');
  const services = parseMdnsServices(mdns);
  assert.equal(services.length, 2);
  assert.equal(services[0].kind, 'pairing');
  assert.equal(services[0].port, 37421);
  assert.equal(services[1].kind, 'connect');
  assert.equal(services[1].address, '192.168.1.87:41905');
});

test('M8: Settings presets, paired devices persistence, security flags, and zero "scrcpy" in UI', () => {
  const tmpFile = path.join(os.tmpdir(), `axiom-test-settings-${Date.now()}.json`);
  const store = new SettingsStore(tmpFile);
  assert.equal(store.get('preset'), 'balanced');
  assert.equal(store.get('maxSize'), PRESETS.balanced.maxSize);
  assert.equal(store.get('maxFps'), PRESETS.balanced.maxFps);
  assert.equal(store.get('bitrateMbps'), PRESETS.balanced.bitrateMbps);
  assert.equal(store.get('showStats'), false);

  store.update({ preset: 'high' });
  assert.equal(store.get('maxSize'), 1920);
  assert.equal(store.get('bitrateMbps'), 16);

  store.update({ preset: 'custom', maxSize: 1600, maxFps: 90, bitrateMbps: 12 });
  assert.equal(store.get('maxSize'), 1600);
  assert.equal(store.get('maxFps'), 90);

  store.upsertPairedDevice({ name: 'Pixel 8', host: '192.168.1.42', port: 5555, address: '192.168.1.42:5555' });
  assert.equal(store.get('pairedDevices').length, 1);
  fs.unlinkSync(tmpFile);

  // Verify zero mention of "scrcpy" anywhere in renderer UI files
  const rendererDir = path.join(__dirname, '../src/renderer');
  for (const entry of fs.readdirSync(rendererDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    const content = fs.readFileSync(path.join(rendererDir, file), 'utf8');
    // Ignore technical comment lines in JS, check user-facing text / full HTML & CSS
    if (file.endsWith('.html') || file.endsWith('.css')) {
      assert.ok(!/scrcpy/i.test(content), `Found forbidden "scrcpy" string in ${file}`);
    } else {
      const stripped = content.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(!/scrcpy/i.test(stripped), `Found forbidden "scrcpy" string in ${file}`);
    }
  }

  // Verify pure black & white monochrome app-wide CSS (every hex color has R===G===B)
  const css = fs.readFileSync(path.join(rendererDir, 'styles.css'), 'utf8');
  const hexMatches = css.match(/#[0-9a-fA-F]{6}\b/g) || [];
  for (const hex of hexMatches) {
    const r = hex.slice(1, 3).toLowerCase();
    const g = hex.slice(3, 5).toLowerCase();
    const b = hex.slice(5, 7).toLowerCase();
    assert.ok(r === g && g === b, `Expected monochrome B&W hex in styles.css, found ${hex}`);
  }

  // Verify transparent logo cutout assets exist
  assert.ok(fs.existsSync(path.join(__dirname, '../resources/icons/icon.png')));
  assert.ok(fs.existsSync(path.join(__dirname, '../resources/icons/icon.ico')));
  assert.ok(fs.existsSync(path.join(__dirname, '../src/renderer/assets/logo-cutout.png')));

  // Verify hardened Electron BrowserWindow security & transparent click-through settings
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  assert.match(mainJs, /contextIsolation:\s*true/);
  assert.match(mainJs, /nodeIntegration:\s*false/);
  assert.match(mainJs, /sandbox:\s*true/);
  assert.match(mainJs, /transparent:\s*useTransparent/);
  assert.match(mainJs, /setIgnoreMouseEvents\(true,\s*\{\s*forward:\s*true\s*\}\)/);
  assert.match(mainJs, /disp\.workArea/);
  assert.match(mainJs, /window:clean-close/);
});

test('M1: DeviceServerSession.start() cleans up forward tunnel if server exits early', async () => {
  const { DeviceServerSession } = require('../src/main/server');
  let forwardRemoved = false;
  let spawnedArgs = null;

  const mockAdb = {
    getScreenSize: async () => ({ width: 720, height: 1600 }),
    exec: async () => ({ stdout: '', stderr: '' }),
    forward: async () => {},
    removeForward: async () => {
      forwardRemoved = true;
    },
    spawn: (args) => {
      spawnedArgs = args;
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setTimeout(() => {
        proc.stderr.emit('data', Buffer.from('Simulated early abort'));
        proc.emit('close', 134);
      }, 20);
      return proc;
    },
  };

  const session = new DeviceServerSession(mockAdb);
  await assert.rejects(
    () => session.start('MOCK123', { maxSize: 1280, maxFps: 60, bitrateMbps: 8 }),
    /Simulated early abort|exited/i
  );
  assert.equal(forwardRemoved, true, 'Expected adb forward tunnel to be removed on early server exit');
  assert.equal(session.serial, null);
  assert.equal(session.localPort, null);

  // Guard Samsung MediaCodec /proc/self/cmdline length constraint (< 180 chars for app_process cmdline)
  const appProcessIdx = spawnedArgs.indexOf('app_process');
  const cmdline = spawnedArgs.slice(appProcessIdx).join(' ');
  assert.ok(
    cmdline.length < 180,
    `Expected short app_process cmdline for Samsung safety, got ${cmdline.length} chars: ${cmdline}`
  );
});

test('Part 2: QR pairing payload format, mDNS matching, and full QR state transitions', async () => {
  const {
    WirelessManager,
    buildQrPairingPayload,
    generateQrCredentials,
    parseMdnsServices,
    findMatchingPairingService,
    findConnectService,
  } = require('../src/main/wireless');

  assert.equal(
    buildQrPairingPayload('axiom-1234abcd', 'SecretPass9'),
    'WIFI:T:ADB;S:axiom-1234abcd;P:SecretPass9;;'
  );
  const creds = generateQrCredentials();
  assert.match(creds.payload, /^WIFI:T:ADB;S:axiom-[0-9a-f]{8};P:[A-Za-z0-9_-]+;;$/);

  const mdnsRaw = [
    'List of discovered mdns services',
    'axiom-9988aabb\t_adb-tls-pairing._tcp\t192.168.1.50:37911',
    'adb-R8YY90CR03K-xyz\t_adb-tls-connect._tcp\t192.168.1.50:42111',
  ].join('\n');
  const parsed = parseMdnsServices(mdnsRaw);
  assert.equal(parsed.length, 2);
  assert.equal(findMatchingPairingService(parsed, 'axiom-9988aabb').address, '192.168.1.50:37911');
  assert.equal(findConnectService(parsed, { hardwareSerial: 'R8YY90CR03K' }).address, '192.168.1.50:42111');
  assert.equal(findConnectService(parsed, { host: '192.168.1.50' }).port, 42111);

  // Full QR flow with mocked adb
  const tmpFile = path.join(os.tmpdir(), `axiom-qr-test-${Date.now()}.json`);
  const store = new SettingsStore(tmpFile);
  let activeServiceName = '';
  let paired = false;
  const mockAdb = {
    exec: async (args) => {
      if (args[0] === 'mdns' && args[1] === 'services') {
        const lines = ['List of discovered mdns services'];
        if (activeServiceName && !paired) {
          lines.push(`${activeServiceName}\t_adb-tls-pairing._tcp\t192.168.1.50:37911`);
        }
        if (paired) {
          lines.push('adb-R8YY90CR03K-xyz\t_adb-tls-connect._tcp\t192.168.1.50:42111');
        }
        return { stdout: lines.join('\n'), stderr: '' };
      }
      if (args[0] === 'pair') {
        paired = true;
        return { stdout: 'Successfully paired to 192.168.1.50:37911', stderr: '' };
      }
      if (args[0] === 'connect') {
        return { stdout: `connected to ${args[1]}`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    getDeviceInfo: async () => ({
      model: 'Samsung SM-A065F',
      androidVersion: '16',
      hardwareSerial: 'R8YY90CR03K',
    }),
  };

  const wm = new WirelessManager(mockAdb, store);
  const states = [];
  wm.on('state-changed', (s) => states.push(s.state));

  const connectedResult = await new Promise(async (resolve, reject) => {
    const startRes = await wm.startQrPairing({
      timeoutMs: 5000,
      pollIntervalMs: 25,
      onConnected: (info) => resolve(info),
    });
    activeServiceName = startRes.serviceName;
    assert.ok(startRes.qrDataUrl.startsWith('data:image/png;base64,'));
    setTimeout(() => reject(new Error('QR test timed out')), 3000);
  });

  assert.equal(connectedResult.address, '192.168.1.50:42111');
  assert.ok(states.includes('pairing'));
  assert.ok(states.includes('paired'));
  assert.ok(states.includes('connecting'));
  assert.equal(states[states.length - 1], 'connected');
  wm.cancelQrPairing(false);
  fs.unlinkSync(tmpFile);
});

test('Part 2: Wireless reconnect backoff schedule, mDNS port refresh, and immediate cancel', async () => {
  const { WirelessManager, RECONNECT_BACKOFF_MS } = require('../src/main/wireless');

  // Verify default backoff schedule totals 30 seconds (1s, 2s, 4s, 8s, 15s)
  assert.deepEqual(RECONNECT_BACKOFF_MS, [1000, 2000, 4000, 8000, 15000]);
  assert.equal(RECONNECT_BACKOFF_MS.reduce((a, b) => a + b, 0), 30000);

  const tmpFile = path.join(os.tmpdir(), `axiom-reconn-test-${Date.now()}.json`);
  const store = new SettingsStore(tmpFile);
  store.upsertPairedDevice({
    hardwareSerial: 'R8YY90CR03K',
    name: 'Samsung SM-A065F',
    host: '192.168.1.50',
    port: 39000,
    address: '192.168.1.50:39000',
  });

  // Test 1: Backoff retries and exhausts to failed
  let connectTries = 0;
  const failingAdb = {
    exec: async (args) => {
      if (args[0] === 'mdns') return { stdout: '', stderr: '' };
      if (args[0] === 'connect') {
        connectTries++;
        throw new Error('cannot connect to 192.168.1.50:39000: timed out');
      }
      return { stdout: '', stderr: '' };
    },
    getDeviceInfo: async () => ({}),
  };

  const wmFail = new WirelessManager(failingAdb, store, { backoffSchedule: [15, 20, 25] });
  const events = [];
  wmFail.on('state-changed', (s) => events.push(s.state));

  await new Promise((resolve) => {
    wmFail.on('reconnect-status', (st) => {
      if (st.status === 'failed') resolve();
    });
    wmFail.startAutoReconnect('192.168.1.50:39000');
  });

  assert.equal(connectTries, 3);
  assert.equal(wmFail.state, 'failed');
  assert.equal(events.filter((s) => s === 'reconnecting').length, 3);

  // Test 2: Cancel immediately aborts pending retry and returns to idle
  const wmCancel = new WirelessManager(failingAdb, store, { backoffSchedule: [500, 1000] });
  wmCancel.startAutoReconnect('192.168.1.50:39000');
  assert.equal(wmCancel.state, 'reconnecting');
  wmCancel.stopAutoReconnect(true);
  assert.equal(wmCancel.state, 'idle');

  // Test 3: Reconnect resolves fresh randomized mDNS port for saved device
  let connectedTarget = '';
  const mdnsRefreshAdb = {
    exec: async (args) => {
      if (args[0] === 'mdns') {
        return {
          stdout: 'adb-R8YY90CR03K-new\t_adb-tls-connect._tcp\t192.168.1.50:44444\n',
          stderr: '',
        };
      }
      if (args[0] === 'connect') {
        connectedTarget = args[1];
        return { stdout: `connected to ${args[1]}`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    getDeviceInfo: async () => ({ model: 'Samsung SM-A065F', hardwareSerial: 'R8YY90CR03K' }),
  };

  const wmRefresh = new WirelessManager(mdnsRefreshAdb, store);
  const res = await wmRefresh.reconnectSavedDevice('R8YY90CR03K');
  assert.equal(connectedTarget, '192.168.1.50:44444');
  assert.equal(res.address, '192.168.1.50:44444');
  fs.unlinkSync(tmpFile);
});

test('Part 2: Device deduplication merges USB + Wi-Fi for the same hardware serial', () => {
  const { dedupeDevices } = require('../src/main/adb');

  const raw = [
    {
      serial: 'R8YY90CR03K',
      hardwareSerial: 'R8YY90CR03K',
      state: 'device',
      statusCode: 'READY',
      friendlyStatus: 'Ready',
      model: 'Samsung SM-A065F',
      connectionType: 'usb',
    },
    {
      serial: '192.168.1.50:5555',
      hardwareSerial: 'R8YY90CR03K',
      state: 'device',
      statusCode: 'READY',
      friendlyStatus: 'Ready',
      model: 'Samsung SM-A065F',
      connectionType: 'wifi',
    },
    {
      serial: 'OTHER999',
      hardwareSerial: 'OTHER999',
      state: 'device',
      statusCode: 'READY',
      friendlyStatus: 'Ready',
      model: 'Pixel 8',
      connectionType: 'usb',
    },
  ];

  const merged = dedupeDevices(raw);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].hardwareSerial, 'R8YY90CR03K');
  assert.equal(merged[0].connectionBadge, 'USB / Wi-Fi');
  assert.equal(merged[0].usbSerial, 'R8YY90CR03K');
  assert.equal(merged[0].wifiSerial, '192.168.1.50:5555');
  assert.equal(merged[0].serial, 'R8YY90CR03K');

  // When Wi-Fi is the active session, keep Wi-Fi as the primary serial while still deduped
  const mergedWifiActive = dedupeDevices(raw, '192.168.1.50:5555');
  assert.equal(mergedWifiActive.length, 2);
  assert.equal(mergedWifiActive[0].serial, '192.168.1.50:5555');
  assert.equal(mergedWifiActive[0].connectionType, 'wifi');
  assert.equal(mergedWifiActive[0].connectionBadge, 'USB / Wi-Fi');
});

test('Part 2: Wi-Fi preset selection, subnet check, error classifier, and TCP/IP adb usb cleanup', async () => {
  const { resolveStreamOptions, PRESETS, WIFI_PRESETS } = require('../src/main/settings');
  const { WirelessManager, isSameSubnet, classifyWirelessError } = require('../src/main/wireless');

  // Balanced on USB vs Wi-Fi
  const usbBal = resolveStreamOptions({ preset: 'balanced', ...PRESETS.balanced, wifiAutoTune: true }, 'usb');
  const wifiBal = resolveStreamOptions({ preset: 'balanced', ...PRESETS.balanced, wifiAutoTune: true }, 'wifi');
  assert.equal(usbBal.maxSize, 1280);
  assert.equal(usbBal.bitrateMbps, 8);
  assert.equal(wifiBal.maxSize, WIFI_PRESETS.balanced.maxSize);
  assert.equal(wifiBal.bitrateMbps, WIFI_PRESETS.balanced.bitrateMbps);
  assert.ok(wifiBal.maxSize < usbBal.maxSize);
  assert.ok(wifiBal.bitrateMbps < usbBal.bitrateMbps);
  assert.equal(wifiBal.wifiTuned, true);

  // Custom preset is NOT overridden on Wi-Fi
  const wifiCustom = resolveStreamOptions({ preset: 'custom', maxSize: 1600, maxFps: 50, bitrateMbps: 10, wifiAutoTune: true }, 'wifi');
  assert.equal(wifiCustom.maxSize, 1600);
  assert.equal(wifiCustom.bitrateMbps, 10);
  assert.equal(wifiCustom.wifiTuned, false);

  // wifiAutoTune: false uses USB preset values on Wi-Fi
  const wifiNoTune = resolveStreamOptions({ preset: 'high', ...PRESETS.high, wifiAutoTune: false }, 'wifi');
  assert.equal(wifiNoTune.maxSize, 1920);
  assert.equal(wifiNoTune.bitrateMbps, 16);

  // Subnet check & friendly error messages
  assert.equal(isSameSubnet('192.168.1.10', '192.168.1.88', '255.255.255.0'), true);
  assert.equal(isSameSubnet('192.168.1.10', '192.168.2.88', '255.255.255.0'), false);
  assert.equal(classifyWirelessError('wrong password', 'pair').code, 'WRONG_PAIRING_CODE');
  assert.equal(classifyWirelessError('Connection refused (10061)', 'connect').code, 'WIRELESS_DEBUGGING_OFF');
  assert.match(classifyWirelessError('cannot connect: timed out (10060)', 'connect').message, /Windows Firewall/i);

  // Security: cleanupTcpipOnDisconnect runs `adb usb` when enabled
  const tmpFile = path.join(os.tmpdir(), `axiom-tcpip-test-${Date.now()}.json`);
  const store = new SettingsStore(tmpFile);
  let ranUsbArgs = null;
  const mockAdb = {
    exec: async (args) => {
      if (args.includes('usb')) ranUsbArgs = args;
      if (args[0] === 'connect') return { stdout: `connected to ${args[1]}`, stderr: '' };
      return { stdout: '', stderr: '' };
    },
    shell: async () => '192.168.1.0/24 dev wlan0 src 192.168.1.77',
    getDeviceInfo: async () => ({ model: 'Test Phone', hardwareSerial: 'SER123' }),
  };

  const wm = new WirelessManager(mockAdb, store);
  await wm.enableTcpipAndConnect('SER123', 'Test Phone', 5555);
  const cleanup = await wm.cleanupTcpipOnDisconnect('192.168.1.77:5555');
  assert.equal(cleanup.ran, true);
  assert.deepEqual(ranUsbArgs, ['-s', '192.168.1.77:5555', 'usb']);
  fs.unlinkSync(tmpFile);
});

test('M4: Screen-off mode sends direct BACK keycode without waking physical display', () => {
  const written = [];
  const mockSocket = new EventEmitter();
  mockSocket.destroyed = false;
  mockSocket.writable = true;
  mockSocket.write = (buf) => written.push(buf);

  const control = new ControlChannel();
  control.attach(mockSocket, 720, 1600);

  // Screen ON: Back uses BACK_OR_SCREEN_ON (type 4)
  control.pressNav('back');
  assert.equal(written[0][0], CONTROL_MSG_TYPE.BACK_OR_SCREEN_ON);

  // Turn physical display OFF
  written.length = 0;
  control.setDisplayPower(false);
  assert.equal(control.displayPowerOn, false);
  assert.deepEqual(written[0], Buffer.from([CONTROL_MSG_TYPE.SET_DISPLAY_POWER, 0]));

  // Screen OFF: Back injects KEYCODE_BACK directly (type 0, keycode 4) so physical screen stays off
  written.length = 0;
  control.pressNav('back');
  assert.equal(written[0][0], CONTROL_MSG_TYPE.INJECT_KEYCODE);
  assert.equal(written[0].readUInt32BE(2), ANDROID_KEYCODE.BACK);
  assert.equal(written[1][0], CONTROL_MSG_TYPE.INJECT_KEYCODE);
  assert.equal(written[1][1], KEY_ACTION.UP);

  control.detach();
});

test('M3: ControlChannel remaps cursor touch/scroll to authoritative videoSize and labels fit in gutter', () => {
  const written = [];
  const mockSocket = new EventEmitter();
  mockSocket.destroyed = false;
  mockSocket.writable = true;
  mockSocket.write = (buf) => written.push(buf);

  const control = new ControlChannel();
  // Authoritative videoSize from server session packet (e.g. Samsung 720x1600 scaled to max_size=1024 -> 460x1024)
  control.attach(mockSocket, 460, 1024);

  // Renderer sends stale/macroblock-padded screenWidth=464 or physical 720x1600 alongside normX/normY
  const okTouch = control.sendTouch({
    action: MOTION_ACTION.DOWN,
    normX: 0.5,
    normY: 0.25,
    x: 360,
    y: 400,
    screenWidth: 464,
    screenHeight: 1024,
  });
  assert.equal(okTouch, true);
  assert.equal(written.length, 1);
  // Must serialize exact videoSize 460x1024 (PositionMapper drops events if screenSize != videoSize)
  assert.equal(written[0].readUInt16BE(18), 460);
  assert.equal(written[0].readUInt16BE(20), 1024);
  assert.equal(written[0].readInt32BE(10), Math.round(0.5 * 459));
  assert.equal(written[0].readInt32BE(14), Math.round(0.25 * 1023));

  written.length = 0;
  const okScroll = control.sendScroll({
    normX: 0.5,
    normY: 0.5,
    x: 360,
    y: 800,
    screenWidth: 720,
    screenHeight: 1600,
    hscroll: 0,
    vscroll: -4,
  });
  assert.equal(okScroll, true);
  assert.equal(written[0].readUInt16BE(9), 460);
  assert.equal(written[0].readUInt16BE(11), 1024);
  assert.equal(written[0].readInt32BE(1), Math.round(0.5 * 459));
  assert.equal(written[0].readInt32BE(5), Math.round(0.5 * 1023));

  // Verify expanded gutter leaves enough transparent clearance for full bubble hover labels
  assert.ok(GUTTER_EXPANDED_W >= 200, `Expected GUTTER_EXPANDED_W >= 200 for unclipped labels, got ${GUTTER_EXPANDED_W}`);

  control.detach();
});

test('UI1/UI2/UI3/UI6/UI7: Layout math keeps phone pixel-identical across bubble/files toggles, edge flips, scale & display validation', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const dims = computePhoneDimensions({
    connected: true,
    streamWidth: 460,
    streamHeight: 1024,
    scale: 1.0,
    workArea,
  });

  // Case A: Centered phone on right gutter — opening/closing bubbles must keep phone pixel-identical
  const phoneX = 600;
  const phoneY = 180;
  const collapsed = computeWindowBoundsForPhone({
    phoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: false,
    filesOpen: false,
    currentSide: 'right',
    workArea,
  });
  const expanded = computeWindowBoundsForPhone({
    phoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: true,
    filesOpen: false,
    currentSide: 'right',
    workArea,
  });
  const withFiles = computeWindowBoundsForPhone({
    phoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: true,
    filesOpen: true,
    currentSide: 'right',
    workArea,
  });

  // Exact window width = phoneW + gutterW + filesW + 2*WINDOW_PAD
  assert.equal(collapsed.width, dims.phoneW + GUTTER_COLLAPSED_W + 2 * WINDOW_PAD);
  assert.equal(expanded.width, dims.phoneW + GUTTER_EXPANDED_W + 2 * WINDOW_PAD);
  assert.equal(withFiles.width, dims.phoneW + GUTTER_EXPANDED_W + FILES_PANEL_W + 2 * WINDOW_PAD);
  assert.equal(collapsed.height, expanded.height);
  assert.equal(collapsed.x, expanded.x);
  assert.equal(collapsed.y, expanded.y);

  // Recovered on-screen phone origin is pixel-identical across all states
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(collapsed, collapsed.gutterSide, collapsed.sideW),
    { phoneX, phoneY }
  );
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(expanded, expanded.gutterSide, expanded.sideW),
    { phoneX, phoneY }
  );
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(withFiles, withFiles.gutterSide, withFiles.sideW),
    { phoneX, phoneY }
  );

  // Case A2: Side Settings panel opens on opposite side of logo (left) WITHOUT moving phone
  const withSettings = computeWindowBoundsForPhone({
    phoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: false,
    filesOpen: false,
    settingsOpen: true,
    currentSide: 'right',
    workArea,
  });
  assert.equal(withSettings.gutterSide, 'right');
  assert.equal(withSettings.settingsSide, 'left');
  assert.equal(withSettings.width, dims.phoneW + GUTTER_COLLAPSED_W + SETTINGS_PANEL_W + 2 * WINDOW_PAD);
  assert.equal(withSettings.x, phoneX - WINDOW_PAD - SETTINGS_PANEL_W);
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(withSettings, withSettings.leftExtW),
    { phoneX, phoneY }
  );

  // Near left screen edge: Settings panel automatically falls back to right side, STILL keeping phone fixed
  const nearLeftSettings = computeWindowBoundsForPhone({
    phoneX: 40,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: false,
    filesOpen: false,
    settingsOpen: true,
    currentSide: 'right',
    workArea,
  });
  assert.equal(nearLeftSettings.settingsSide, 'right');
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(nearLeftSettings, nearLeftSettings.leftExtW),
    { phoneX: 40, phoneY }
  );

  // Case A3: Dedicated floating Settings sibling window sits pixel-exact beside phone without touching mainWindow
  const setWinLeft = computeSettingsWindowBounds({
    phoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    gutterSide: 'right',
    gutterW: GUTTER_COLLAPSED_W,
    filesW: 0,
    workArea,
  });
  assert.equal(setWinLeft.side, 'left');
  assert.equal(setWinLeft.x, phoneX - 8 - (SETTINGS_PANEL_W - 8));
  assert.equal(setWinLeft.y, phoneY);
  assert.equal(setWinLeft.height, dims.phoneH);

  const setWinNearLeft = computeSettingsWindowBounds({
    phoneX: 40,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    gutterSide: 'right',
    gutterW: GUTTER_COLLAPSED_W,
    filesW: 0,
    workArea,
  });
  assert.equal(setWinNearLeft.side, 'right');
  assert.ok(setWinNearLeft.x >= 40 + dims.phoneW);

  // Case B: Phone parked near right edge — opening bubbles flips gutter to 'left' WITHOUT moving the phone!
  const nearRightPhoneX = workArea.width - dims.phoneW - GUTTER_COLLAPSED_W - WINDOW_PAD - 10;
  const edgeCollapsed = computeWindowBoundsForPhone({
    phoneX: nearRightPhoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: false,
    filesOpen: false,
    currentSide: 'right',
    workArea,
  });
  const edgeExpanded = computeWindowBoundsForPhone({
    phoneX: nearRightPhoneX,
    phoneY,
    phoneW: dims.phoneW,
    phoneH: dims.phoneH,
    bubblesOpen: true,
    filesOpen: false,
    currentSide: edgeCollapsed.gutterSide,
    workArea,
  });
  assert.equal(edgeCollapsed.gutterSide, 'right');
  assert.equal(edgeExpanded.gutterSide, 'left');
  // Window x shifts left to host the expanded gutter on the left, keeping the phone pixel-identical!
  assert.equal(edgeExpanded.x, nearRightPhoneX - WINDOW_PAD - GUTTER_EXPANDED_W);
  assert.deepEqual(
    extractPhoneOriginFromWindowBounds(edgeCollapsed, edgeCollapsed.gutterSide, edgeCollapsed.sideW),
    extractPhoneOriginFromWindowBounds(edgeExpanded, edgeExpanded.gutterSide, edgeExpanded.sideW)
  );

  // Case C: Phone scaling (Ctrl+Scroll) scales smoothly and clamps within [0.65, 1.8]
  const scaledUp = computePhoneDimensions({
    connected: true,
    streamWidth: 460,
    streamHeight: 1024,
    scale: 1.25,
    workArea,
  });
  assert.ok(scaledUp.phoneH > dims.phoneH && scaledUp.phoneW > dims.phoneW);

  // Case D: Saved position validated against connected displays (restores on 2nd monitor, resets if unplugged)
  const disp1 = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const disp2 = { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } };
  const onDisp2 = validatePhonePositionOnDisplays(
    { x: 2200, y: 120 },
    dims.phoneW,
    dims.phoneH,
    [disp1, disp2],
    disp1.workArea
  );
  assert.equal(onDisp2.restored, true);
  assert.equal(onDisp2.phoneX, 2200);
  assert.equal(onDisp2.phoneY, 120);

  const unplugged = validatePhonePositionOnDisplays(
    { x: 2200, y: 120 },
    dims.phoneW,
    dims.phoneH,
    [disp1],
    disp1.workArea
  );
  assert.equal(unplugged.restored, false);
  assert.ok(unplugged.phoneX >= disp1.workArea.x && unplugged.phoneX < disp1.workArea.width);

  // Settings persistence for phoneScale and windowPosition
  const tmpFile = path.join(os.tmpdir(), `axiom-layout-settings-${Date.now()}.json`);
  const store = new SettingsStore(tmpFile);
  store.update({ phoneScale: 1.35, windowPosition: { x: 420, y: 110 } });
  const reloaded = new SettingsStore(tmpFile);
  assert.equal(reloaded.get('phoneScale'), 1.35);
  assert.deepEqual(reloaded.get('windowPosition'), { x: 420, y: 110 });
  fs.unlinkSync(tmpFile);

  // Verify BrowserWindow anti-ghost-titlebar options & Tray presence in main.js
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  assert.match(mainJs, /frame:\s*false/);
  assert.match(mainJs, /thickFrame:\s*false/);
  assert.match(mainJs, /resizable:\s*true/);
  assert.match(mainJs, /flushTransparentFrame/);
  assert.match(mainJs, /skipTaskbar:\s*false/);
  assert.match(mainJs, /new Tray\(/);
  assert.match(mainJs, /Hide AXIOM/);
  assert.match(mainJs, /Show AXIOM/);
  assert.match(mainJs, /label:\s*'Quit'/);
});

test('UI4: QualitySmoother uses 5s rolling average and ~2s hysteresis without flicker', () => {
  const code = fs.readFileSync(path.join(__dirname, '../src/renderer/decoder.js'), 'utf8');
  const sandbox = { window: {}, console };
  vm.runInNewContext(code, sandbox);
  const { QualitySmoother } = sandbox.window.AxiomDecoder;

  const smoother = new QualitySmoother({ windowMs: 5000, holdMs: 2000 });

  // Brief jitter spike for 1s must NOT flicker out of 'good'
  smoother.recordJitter(40, 1000);
  assert.equal(smoother.evaluate(1000).quality, 'good');
  smoother.recordJitter(40, 2000);
  assert.equal(smoother.evaluate(2000).quality, 'good'); // only 1s elapsed (< 2s hold)

  // Sustained fair jitter for >= 2s switches cleanly to 'fair'
  smoother.recordJitter(40, 3100);
  assert.equal(smoother.evaluate(3100).quality, 'fair');

  // Single good sample must NOT immediately bounce back to 'good' (rolling 5s avg + 2s hold)
  smoother.recordJitter(5, 3600);
  assert.equal(smoother.evaluate(3600).quality, 'fair');

  // After old high samples age out of 5s window AND good holds for >= 2s, recovers to 'good'
  smoother.recordJitter(5, 8500);
  assert.equal(smoother.evaluate(8500).quality, 'fair'); // candidate='good' starts timer at 8500
  smoother.recordJitter(5, 9500);
  assert.equal(smoother.evaluate(9500).quality, 'fair'); // 1s < 2s hold
  smoother.recordJitter(5, 10600);
  assert.equal(smoother.evaluate(10600).quality, 'good'); // 2.1s >= 2s hold -> switched!
});

test('UI5: Bubbles have aria-labels, visible labels, fixed group order, gear Settings, distinct Recents & Screen-off', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles.css'), 'utf8');

  // Every bubble button has aria-label and a .bubble-label span
  const bubbleMatches = [...html.matchAll(/<button[^>]*class="bubble-btn[^"]*"[^>]*>[\s\S]*?<\/button>/g)];
  assert.ok(bubbleMatches.length >= 20, 'Expected disconnected + connected bubble buttons');
  for (const [block] of bubbleMatches) {
    assert.match(block, /aria-label="[^"]+"/, `Missing aria-label on bubble: ${block.slice(0, 100)}`);
    assert.match(block, /<span class="bubble-label">[^<]+<\/span>/, 'Missing visible bubble-label span');
  }

  // Connected bubble groups appear in exact fixed order: navigation, volume, system, tools
  const groupOrder = [...html.matchAll(/data-group="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groupOrder, ['navigation', 'volume', 'system', 'tools']);

  // Recents and Screen-off SVGs are distinct
  const recentsMatch = html.match(/data-nav="recents"[\s\S]*?(<svg[\s\S]*?<\/svg>)/);
  const screenOffMatch = html.match(/data-bubble="screenOff"[\s\S]*?(<svg[\s\S]*?<\/svg>)/);
  assert.ok(recentsMatch && screenOffMatch);
  assert.notEqual(recentsMatch[1], screenOffMatch[1]);

  // Hover AND keyboard focus reveal labels, and page/body stay transparent
  assert.match(css, /\.bubble-btn:focus-visible \.bubble-label/);
  assert.match(css, /background:\s*transparent\s*!important/);

  // Bottom phone corners: canvas is clipped cleanly (no desynchronized swapchain bleed)
  const decoderJs = fs.readFileSync(path.join(__dirname, '../src/renderer/decoder.js'), 'utf8');
  assert.match(decoderJs, /getContext\('2d',\s*\{\s*alpha:\s*false\s*\}\)/);
  assert.match(css, /#mirror-canvas[\s\S]*border-bottom-left-radius/);
  assert.match(css, /\.phone-cutout[\s\S]*clip-path:\s*inset\(0 round var\(--radius-phone\)\)/);

  // Toasts live inside #phone-cutout; Settings runs in dedicated sibling settings-window.html; bezel has icon-only wake & Wi-Fi/USB
  const phoneMainMatch = html.match(/<main id="phone-cutout"[\s\S]*?<\/main>/);
  assert.ok(phoneMainMatch && phoneMainMatch[0].includes('id="toast-container"'));
  assert.ok(phoneMainMatch && phoneMainMatch[0].includes('id="bezel-screen-off-btn"'));
  assert.ok(phoneMainMatch && phoneMainMatch[0].includes('id="conn-icon-wifi"'));
  assert.ok(phoneMainMatch && phoneMainMatch[0].includes('id="conn-icon-usb"'));
  assert.ok(!html.includes('id="screen-off-banner"'), 'Bulky in-screen screen-off overlay should be replaced by bezel icon');
  assert.ok(fs.existsSync(path.join(__dirname, '../src/renderer/settings-window.html')));
  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  assert.match(appJs, /connIconWifi\.toggleAttribute\('hidden'/);
  assert.match(css, /\.bubble-btn\.is-active:hover/);

  // Dark scrollbars + color-scheme: dark (eliminates bright white default Windows scrollbars)
  assert.match(css, /color-scheme:\s*dark/);
  assert.match(css, /::-webkit-scrollbar-thumb/);

  // Settings view updates toggles in-place (no scroll jump) and preserves scrollTop on re-render
  const settingsViewJs = fs.readFileSync(path.join(__dirname, '../src/renderer/settings-view.js'), 'utf8');
  assert.match(settingsViewJs, /savedScrollTop/);
  assert.match(settingsViewJs, /rerender:\s*false/);

  // Main process disables menu bar & enforces dark theme + transparent material on Windows
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  assert.match(mainJs, /nativeTheme\.themeSource\s*=\s*'dark'/);
  assert.match(mainJs, /Menu\.setApplicationMenu\(null\)/);
  assert.match(mainJs, /backgroundMaterial:\s*'none'/);
});

test('M6+: MediaStore photo parser, PC->Phone MediaStore scan, and instant cached drag-out wiring', async () => {
  const sampleMediaStore = [
    'Row: 0 _data=/storage/emulated/0/DCIM/Camera/My Cat Photo.jpg, _display_name=My Cat Photo.jpg, date_modified=1797517000, _size=1428590',
    'Row: 1 _data=/storage/emulated/0/Pictures/Screenshots/Shot 1.png, _display_name=Shot 1.png, date_modified=1797516000, _size=384210',
    'Row: 2 _data=/storage/emulated/0/Download/readme.txt, _display_name=readme.txt, date_modified=1797515000, _size=120',
  ].join('\n');

  const photos = parseMediaStorePhotos(sampleMediaStore, 10);
  assert.equal(photos.length, 2);
  assert.equal(photos[0].name, 'My Cat Photo.jpg');
  assert.equal(photos[0].path, '/storage/emulated/0/DCIM/Camera/My Cat Photo.jpg');
  assert.equal(photos[0].size, 1428590);
  assert.equal(photos[1].name, 'Shot 1.png');

  // Verify pushItems triggers Android MediaStore scan so pushed photos show up immediately in Gallery
  const shellCmds = [];
  const mockAdb = {
    shell: async (_serial, cmd) => {
      shellCmds.push(cmd);
      return '';
    },
    push: async () => {},
    pull: async () => {},
  };
  const fm = new FileTransferManager(mockAdb);
  const res = await fm.pushItems('SER1', ['C:\\fake\\pic.jpg'], '/sdcard/Download');
  assert.equal(res[0].ok, true);
  assert.ok(
    shellCmds.some((c) => c.includes('content call --uri content://media --method scan_file') && c.includes('/sdcard/Download/pic.jpg')),
    'Expected MediaStore scan command after pushing image'
  );

  // Verify Photos grid tab, instant sync drag-out, and copy-image wiring exist
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const mainJs = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const preloadJs = fs.readFileSync(path.join(__dirname, '../src/preload.js'), 'utf8');
  assert.ok(html.includes('id="photos-grid"') && html.includes('id="transfer-pill"'));
  assert.match(mainJs, /files:drag-out-sync/);
  assert.match(mainJs, /files:recent-photos/);
  assert.match(mainJs, /files:copy-image/);
  assert.match(preloadJs, /startDragOutNow/);
  assert.match(preloadJs, /copyPhoneImage/);
});

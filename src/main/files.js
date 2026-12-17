'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { escapeShellArg } = require('./adb');

function normalizeRemotePath(p) {
  if (!p || typeof p !== 'string') return '/sdcard';
  let clean = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!clean.startsWith('/')) clean = '/' + clean;
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function joinRemotePath(dir, name) {
  const base = normalizeRemotePath(dir);
  const cleanName = String(name || '').replace(/^\/+/, '');
  return base === '/' ? `/${cleanName}` : `${base}/${cleanName}`;
}

/**
 * Parses Android toybox/busybox `ls -la` output safely, including filenames with
 * spaces, quotes, brackets, unicode, and symlinks (`name -> target`).
 */
function parseLsOutput(stdout, parentDir) {
  const normalizedParent = normalizeRemotePath(parentDir);
  const lines = String(stdout || '').split(/\r?\n/);
  const entries = [];

  // Matches standard Android toybox/GNU `ls -la` rows:
  // perms links owner group size_or_dev date time name
  const rowRegex =
    /^([dlcbps-])([rwxstST-]{9})\S*\s+\d+\s+\S+\s+\S+\s+(?:(\d+)|(\d+,\s*\d+))\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s+[+-]\d{4})?|[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4}))\s+(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith('total ')) continue;
    const match = line.match(rowRegex);
    if (!match) continue;

    const typeChar = match[1];
    const sizeStr = match[3];
    const dateStr = match[5].trim();
    let rawName = match[6];
    let linkTarget = null;

    if (typeChar === 'l') {
      const arrowIdx = rawName.indexOf(' -> ');
      if (arrowIdx > 0) {
        linkTarget = rawName.slice(arrowIdx + 4);
        rawName = rawName.slice(0, arrowIdx);
      }
    }

    if (rawName === '.' || rawName === '..') continue;

    const isDir = typeChar === 'd';
    const isSymlink = typeChar === 'l';
    const size = sizeStr ? parseInt(sizeStr, 10) : 0;
    const timestamp = Date.parse(dateStr.replace(/\.\d+/, '')) || 0;

    entries.push({
      name: rawName,
      path: joinRemotePath(normalizedParent, rawName),
      isDir,
      isSymlink,
      linkTarget,
      size: Number.isNaN(size) ? 0 : size,
      modified: dateStr,
      timestamp,
      extension: isDir ? '' : path.posix.extname(rawName).toLowerCase(),
    });
  }

  return entries;
}

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.bmp']);
const MEDIA_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.3gp',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.flac',
]);

/**
 * Parses `adb shell content query --uri content://media/external/images/media` output.
 * Handles commas/spaces inside filenames safely by matching key=value column boundaries.
 */
function parseMediaStorePhotos(stdout, limit = 36) {
  const lines = String(stdout || '').split(/\r?\n/);
  const photos = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('Row:')) continue;

    const dataMatch = line.match(/_data=([^,]+?)(?:,\s*(?:_display_name|date_modified|_size)=|$)/);
    const nameMatch = line.match(/_display_name=([^,]+?)(?:,\s*(?:_data|date_modified|_size)=|$)/);
    const modMatch = line.match(/date_modified=(\d+)/);
    const sizeMatch = line.match(/_size=(\d+)/);

    const remotePath = dataMatch ? normalizeRemotePath(dataMatch[1].trim()) : '';
    if (!remotePath || remotePath === '/' || seen.has(remotePath)) continue;

    const ext = path.posix.extname(remotePath).toLowerCase();
    if (ext && !IMAGE_EXTENSIONS.has(ext)) continue;

    seen.add(remotePath);
    const name = (nameMatch && nameMatch[1].trim()) || path.posix.basename(remotePath);
    const modifiedSec = modMatch ? parseInt(modMatch[1], 10) : 0;
    const size = sizeMatch ? parseInt(sizeMatch[1], 10) : 0;

    photos.push({
      name,
      path: remotePath,
      size: Number.isNaN(size) ? 0 : size,
      timestamp: Number.isNaN(modifiedSec) ? 0 : modifiedSec * 1000,
      extension: ext,
    });
    if (photos.length >= limit) break;
  }

  return photos;
}

class FileTransferManager extends EventEmitter {
  constructor(adbManager) {
    super();
    this.adb = adbManager;
    this.activeTransfers = new Map();
    this.dragCacheDir = path.join(os.tmpdir(), 'axiom-drag-cache');
    this.photoCacheDir = path.join(os.tmpdir(), 'axiom-photo-cache');
    this._cachedByRemote = new Map(); // remotePath -> localPath
  }

  async listDirectory(serial, remotePath = '/sdcard') {
    const target = normalizeRemotePath(remotePath);
    // Append trailing slash inside single quotes so symlinks like /sdcard resolve to directory contents
    const probePath = target === '/' ? '/' : `${target}/`;
    const cmd = `ls -la ${escapeShellArg(probePath)} 2>&1`;
    const stdout = await this.adb.shell(serial, cmd, 12000);

    if (/No such file or directory/i.test(stdout) && !stdout.includes('\n')) {
      throw new Error(`Folder not found: ${target}`);
    }
    if (/Permission denied/i.test(stdout) && !stdout.includes('\n')) {
      throw new Error(`Permission denied reading ${target}`);
    }

    const entries = parseLsOutput(stdout, target);

    // Resolve whether symlinks point to directories for smoother navigation
    const symlinks = entries.filter((e) => e.isSymlink);
    if (symlinks.length > 0 && symlinks.length <= 20) {
      const checks = symlinks
        .map((s, idx) => `[ -d ${escapeShellArg(s.path)} ] && echo "D:${idx}"`)
        .join('; ');
      try {
        const res = await this.adb.shell(serial, checks, 5000);
        for (const line of res.split(/\r?\n/)) {
          const m = line.match(/^D:(\d+)$/);
          if (m) {
            const idx = parseInt(m[1], 10);
            if (symlinks[idx]) symlinks[idx].isDir = true;
          }
        }
      } catch (_) {}
    }

    return {
      path: target,
      entries,
    };
  }

  _createTransfer(meta) {
    const id = crypto.randomBytes(6).toString('hex');
    const controller = new AbortController();
    const record = {
      id,
      controller,
      status: 'running',
      percent: 0,
      ...meta,
    };
    this.activeTransfers.set(id, record);
    this._emitTransfer(record);
    return record;
  }

  _emitTransfer(record) {
    this.emit('transfer-update', {
      id: record.id,
      type: record.type,
      name: record.name,
      target: record.target,
      status: record.status,
      percent: record.percent,
      stage: record.stage || '',
      error: record.error || null,
    });
  }

  cancelTransfer(transferId) {
    const rec = this.activeTransfers.get(transferId);
    if (!rec) return false;
    rec.status = 'cancelled';
    rec.controller.abort();
    this._emitTransfer(rec);
    this.activeTransfers.delete(transferId);
    return true;
  }

  async pushItems(serial, localPaths, targetFolder = '/sdcard/Download') {
    const destDir = normalizeRemotePath(targetFolder);
    // Ensure destination directory exists on device
    try {
      await this.adb.shell(serial, `mkdir -p ${escapeShellArg(destDir)}`, 6000);
    } catch (_) {}

    const results = [];
    for (const localPath of localPaths) {
      const name = path.basename(localPath);
      const remoteDest = joinRemotePath(destDir, name);
      const rec = this._createTransfer({
        type: 'push',
        name,
        target: destDir,
        stage: `Sending to ${destDir}`,
      });

      try {
        await this.adb.push(serial, localPath, destDir, {
          signal: rec.controller.signal,
          onProgress: ({ percent }) => {
            rec.percent = percent;
            this._emitTransfer(rec);
          },
        });
        // Trigger Android MediaStore scan so pushed photos/videos show up immediately in Gallery & apps
        this.scanMediaFile(serial, remoteDest).catch(() => {});
        rec.status = 'completed';
        rec.percent = 100;
        rec.stage = `Saved to ${destDir}`;
        this._emitTransfer(rec);
        results.push({ ok: true, name, remotePath: remoteDest });
      } catch (err) {
        if (err.cancelled) {
          rec.status = 'cancelled';
          rec.stage = 'Cancelled';
          this._emitTransfer(rec);
          results.push({ ok: false, cancelled: true, name });
        } else {
          rec.status = 'error';
          rec.error = err.message;
          this._emitTransfer(rec);
          results.push({ ok: false, name, error: err.message });
        }
      } finally {
        this.activeTransfers.delete(rec.id);
      }
    }
    return results;
  }

  async installApk(serial, localApkPath) {
    const name = path.basename(localApkPath);
    const rec = this._createTransfer({
      type: 'install',
      name,
      target: 'Device Apps',
      stage: 'Installing APK…',
    });

    try {
      await this.adb.installApk(serial, localApkPath, {
        signal: rec.controller.signal,
        onProgress: ({ percent, stage }) => {
          rec.percent = percent;
          if (stage) rec.stage = stage;
          this._emitTransfer(rec);
        },
      });
      rec.status = 'completed';
      rec.percent = 100;
      rec.stage = 'Installed successfully';
      this._emitTransfer(rec);
      return { ok: true, name };
    } catch (err) {
      if (err.cancelled) {
        rec.status = 'cancelled';
        rec.stage = 'Cancelled';
        this._emitTransfer(rec);
        return { ok: false, cancelled: true, name };
      }
      rec.status = 'error';
      rec.error = err.message;
      this._emitTransfer(rec);
      return { ok: false, name, error: err.message };
    } finally {
      this.activeTransfers.delete(rec.id);
    }
  }

  async pullToLocal(serial, remotePath, localDestPath) {
    const cleanRemote = normalizeRemotePath(remotePath);
    const name = path.posix.basename(cleanRemote);
    const rec = this._createTransfer({
      type: 'pull',
      name,
      target: localDestPath,
      stage: 'Downloading…',
    });

    try {
      fs.mkdirSync(path.dirname(localDestPath), { recursive: true });
      await this.adb.pull(serial, cleanRemote, localDestPath, {
        signal: rec.controller.signal,
        onProgress: ({ percent }) => {
          rec.percent = percent;
          this._emitTransfer(rec);
        },
      });
      rec.status = 'completed';
      rec.percent = 100;
      rec.stage = 'Downloaded';
      this._emitTransfer(rec);
      return { ok: true, name, localPath: localDestPath };
    } catch (err) {
      if (err.cancelled) {
        rec.status = 'cancelled';
        rec.stage = 'Cancelled';
        this._emitTransfer(rec);
        return { ok: false, cancelled: true, name };
      }
      rec.status = 'error';
      rec.error = err.message;
      this._emitTransfer(rec);
      return { ok: false, name, error: err.message };
    } finally {
      this.activeTransfers.delete(rec.id);
    }
  }

  async scanMediaFile(serial, remotePath) {
    const clean = normalizeRemotePath(remotePath);
    const ext = path.posix.extname(clean).toLowerCase();
    // Always scan media files or folders (directories may contain photos/videos)
    if (ext && !MEDIA_EXTENSIONS.has(ext)) return false;
    const escaped = escapeShellArg(clean);
    const fileUri = escapeShellArg(`file://${clean}`);
    const cmd = `content call --uri content://media --method scan_file --arg ${escaped} >/dev/null 2>&1 || am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${fileUri} >/dev/null 2>&1`;
    try {
      await this.adb.shell(serial, cmd, 5000);
      return true;
    } catch (_) {
      return false;
    }
  }

  async pushBuffer(serial, filename, dataBuffer, targetFolder = '/sdcard/Download') {
    const safeName = String(filename || `drop-${Date.now()}.png`).replace(/[<>:"/\\|?*]/g, '_');
    const stageDir = path.join(this.dragCacheDir, 'upload-' + crypto.randomBytes(4).toString('hex'));
    fs.mkdirSync(stageDir, { recursive: true });
    const tempFile = path.join(stageDir, safeName);
    fs.writeFileSync(tempFile, Buffer.from(dataBuffer));
    try {
      return await this.pushItems(serial, [tempFile], targetFolder);
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }

  async listRecentPhotos(serial, limit = 30) {
    // Primary: Android MediaStore query (exact Gallery order, includes Camera/Screenshots/Downloads/WhatsApp)
    try {
      const cmd =
        'content query --uri content://media/external/images/media --projection _data:_display_name:date_modified:_size --sort "date_modified DESC" 2>/dev/null';
      const stdout = await this.adb.shell(serial, cmd, 10000);
      const parsed = parseMediaStorePhotos(stdout, limit);
      if (parsed.length > 0) {
        return parsed;
      }
    } catch (_) {}

    // Fallback: scan common image directories via ls -la
    const dirs = [
      '/sdcard/DCIM/Camera',
      '/sdcard/DCIM/Screenshots',
      '/sdcard/Pictures/Screenshots',
      '/sdcard/Pictures',
      '/sdcard/Download',
    ];
    const collected = [];
    const seen = new Set();
    for (const dir of dirs) {
      try {
        const res = await this.listDirectory(serial, dir);
        for (const entry of res.entries || []) {
          if (!entry.isDir && IMAGE_EXTENSIONS.has(entry.extension) && !seen.has(entry.path)) {
            seen.add(entry.path);
            collected.push({
              name: entry.name,
              path: entry.path,
              size: entry.size,
              timestamp: entry.timestamp,
              extension: entry.extension,
            });
          }
        }
      } catch (_) {}
    }
    collected.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return collected.slice(0, limit);
  }

  getCachedLocalPath(remotePath) {
    const clean = normalizeRemotePath(remotePath);
    const existing = this._cachedByRemote.get(clean);
    if (existing && fs.existsSync(existing)) {
      return existing;
    }
    return null;
  }

  async ensurePhotoCached(serial, remotePath) {
    const clean = normalizeRemotePath(remotePath);
    const existing = this.getCachedLocalPath(clean);
    if (existing) return existing;

    const baseName = path.posix.basename(clean).replace(/[<>:"/\\|?*]/g, '_');
    const hash = crypto.createHash('sha1').update(clean).digest('hex').slice(0, 10);
    const dir = path.join(this.photoCacheDir, hash);
    fs.mkdirSync(dir, { recursive: true });
    const localPath = path.join(dir, baseName);

    await this.adb.pull(serial, clean, localPath, {});
    this._cachedByRemote.set(clean, localPath);
    return localPath;
  }

  async pullToDragCache(serial, remotePath) {
    const cleanRemote = normalizeRemotePath(remotePath);
    const existing = this.getCachedLocalPath(cleanRemote);
    if (existing) {
      return existing;
    }
    const baseName = path.posix.basename(cleanRemote);
    // Sanitize Windows-illegal filename chars for local temp cache
    const safeName = baseName.replace(/[<>:"/\\|?*]/g, '_');
    const sessionDir = path.join(this.dragCacheDir, crypto.randomBytes(4).toString('hex'));
    fs.mkdirSync(sessionDir, { recursive: true });
    const cachedPath = path.join(sessionDir, safeName);

    const res = await this.pullToLocal(serial, cleanRemote, cachedPath);
    if (!res.ok) {
      throw new Error(res.error || 'Failed to prepare file for drag');
    }
    this._cachedByRemote.set(cleanRemote, cachedPath);
    return cachedPath;
  }

  cleanupDragCache() {
    this._cachedByRemote.clear();
    for (const dir of [this.dragCacheDir, this.photoCacheDir]) {
      try {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch (_) {}
    }
  }
}

module.exports = {
  FileTransferManager,
  parseLsOutput,
  parseMediaStorePhotos,
  normalizeRemotePath,
  joinRemotePath,
};

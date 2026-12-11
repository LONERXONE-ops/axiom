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

class FileTransferManager extends EventEmitter {
  constructor(adbManager) {
    super();
    this.adb = adbManager;
    this.activeTransfers = new Map();
    this.dragCacheDir = path.join(os.tmpdir(), 'axiom-drag-cache');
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

  async pullToDragCache(serial, remotePath) {
    const cleanRemote = normalizeRemotePath(remotePath);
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
    return cachedPath;
  }

  cleanupDragCache() {
    try {
      if (fs.existsSync(this.dragCacheDir)) {
        fs.rmSync(this.dragCacheDir, { recursive: true, force: true });
      }
    } catch (_) {}
  }
}

module.exports = {
  FileTransferManager,
  parseLsOutput,
  normalizeRemotePath,
  joinRemotePath,
};

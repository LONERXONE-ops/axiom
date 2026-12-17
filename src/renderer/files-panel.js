'use strict';

/**
 * M6 Phone Media & Files Panel + Transfer Queue UI.
 * - Photos tab: Recent phone Gallery grid with cached thumbnails for INSTANT 0ms drag-out
 *   directly into Chrome, Claude, Discord, Desktop, or Explorer, plus 1-click Copy Image & Download.
 * - Files tab: Full folder browser with breadcrumbs, refresh, sort, hover-prefetch drag-out, & Download.
 * - Drop PC files directly onto the phone or Files panel to push + trigger Android MediaStore scan.
 */
(function initAxiomFilesPanel(global) {
  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    const val = n / Math.pow(1024, i);
    return `${val >= 10 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  class AxiomFilesPanel {
    constructor(elements, callbacks = {}) {
      this.el = elements;
      this.isConnected = callbacks.isConnected || (() => false);
      this.onToast = callbacks.onToast || (() => {});

      this.activeTab = 'photos';
      this.currentPath = '/sdcard';
      this.entries = [];
      this.photos = [];
      this.thumbCache = new Map();
      this.sortBy = 'name';
      this.sortDir = 'asc';
      this.loading = false;
      this._thumbRunId = 0;
      this.transfers = new Map();

      this._bindEvents();
      this._syncTabUI();
    }

    _bindEvents() {
      this.el.refreshBtn.addEventListener('click', () => {
        if (this.activeTab === 'photos') {
          this.loadPhotos(true);
        } else {
          this.loadDirectory(this.currentPath);
        }
      });
      this.el.closeBtn.addEventListener('click', () => this.setOpen(false));

      if (this.el.tabPhotos) {
        this.el.tabPhotos.addEventListener('click', () => this.setTab('photos'));
      }
      if (this.el.tabFiles) {
        this.el.tabFiles.addEventListener('click', () => this.setTab('files'));
      }

      this.el.sortSelect.addEventListener('change', () => {
        this.sortBy = this.el.sortSelect.value;
        this._renderEntries();
      });
      this.el.sortDirBtn.addEventListener('click', () => {
        this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
        this.el.sortDirBtn.textContent = this.sortDir === 'asc' ? 'Asc' : 'Desc';
        this.el.sortDirBtn.setAttribute(
          'aria-label',
          `Sort order: ${this.sortDir === 'asc' ? 'ascending' : 'descending'}`
        );
        this._renderEntries();
      });
    }

    setTab(tab) {
      const next = tab === 'files' ? 'files' : 'photos';
      if (this.activeTab === next) return;
      this.activeTab = next;
      this._syncTabUI();
      if (!this.isOpen()) return;
      if (!this.isConnected()) {
        this._renderDisconnected();
        return;
      }
      if (this.activeTab === 'photos') {
        this.loadPhotos(false);
      } else {
        this.loadDirectory(this.currentPath);
      }
    }

    _syncTabUI() {
      const isPhotos = this.activeTab === 'photos';
      if (this.el.tabPhotos) {
        this.el.tabPhotos.classList.toggle('is-active', isPhotos);
        this.el.tabPhotos.setAttribute('aria-selected', String(isPhotos));
      }
      if (this.el.tabFiles) {
        this.el.tabFiles.classList.toggle('is-active', !isPhotos);
        this.el.tabFiles.setAttribute('aria-selected', String(!isPhotos));
      }
      if (this.el.browserBar) this.el.browserBar.hidden = isPhotos;
      if (this.el.photosGrid) this.el.photosGrid.hidden = !isPhotos;
      if (this.el.list) this.el.list.hidden = isPhotos;
      if (this.el.hint) {
        this.el.hint.textContent = isPhotos
          ? 'Drag any photo straight to Chrome, apps, or Desktop · Drop PC files onto the phone to send.'
          : 'Drag any file out to your PC, or drop PC files here to copy into this folder.';
      }
    }

    setOpen(open) {
      const next = Boolean(open);
      this.el.panel.classList.toggle('is-open', next);
      this.el.panel.setAttribute('aria-hidden', String(!next));
      if (this.el.toggleBtn) {
        this.el.toggleBtn.classList.toggle('is-active', next);
        this.el.toggleBtn.setAttribute('aria-pressed', String(next));
      }
      this._syncTabUI();
      if (next && this.isConnected()) {
        if (this.activeTab === 'photos') {
          this.loadPhotos(false);
        } else {
          this.loadDirectory(this.currentPath);
        }
      } else if (next && !this.isConnected()) {
        this._renderDisconnected();
      }
    }

    isOpen() {
      return this.el.panel.classList.contains('is-open');
    }

    onConnectionChanged(connected) {
      if (!connected) {
        this._thumbRunId++;
        this.entries = [];
        this.photos = [];
        this.thumbCache.clear();
        if (this.isOpen()) this._renderDisconnected();
      } else if (this.isOpen()) {
        if (this.activeTab === 'photos') {
          this.loadPhotos(true);
        } else {
          this.loadDirectory(this.currentPath);
        }
      }
    }

    _startNativeDrag(remotePath, labelName) {
      // Try synchronous instant OS drag first (0ms delay when photo/file is already cached!)
      const syncRes = window.axiom.startDragOutNow(remotePath);
      if (syncRes && syncRes.ok) {
        return;
      }
      if (syncRes && !syncRes.needsPull && syncRes.error) {
        this.onToast(syncRes.error, 'error');
        return;
      }
      // Fallback: pull to drag cache then start native drag
      this.onToast(`Preparing ${labelName}…`, 'info');
      window.axiom.startDragOut(remotePath).then((res) => {
        if (!res.ok && res.error) {
          this.onToast(res.error, 'error');
        }
      });
    }

    // =========================================================================
    // Photos Tab (Recent Gallery Grid -> Instant Drag-Out to PC & Copy Image)
    // =========================================================================
    async loadPhotos(forceRefresh = false) {
      if (!this.isConnected()) {
        this._renderDisconnected();
        return;
      }
      if (!forceRefresh && this.photos.length > 0 && this.el.photosGrid.children.length > 0) {
        return;
      }
      const runId = ++this._thumbRunId;
      this.el.photosGrid.innerHTML = `<div class="files-state"><span class="spinner" aria-hidden="true"></span><span>Loading recent photos…</span></div>`;

      const res = await window.axiom.listRecentPhotos(30);
      if (runId !== this._thumbRunId) return;

      if (!res.ok) {
        this.el.photosGrid.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'files-state files-state-error';
        const msg = document.createElement('p');
        msg.textContent = res.error || 'Could not load phone photos.';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-secondary btn-sm';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => this.loadPhotos(true));
        box.append(msg, retry);
        this.el.photosGrid.appendChild(box);
        return;
      }

      this.photos = res.photos || [];
      this._renderPhotosGrid(runId);
    }

    _renderPhotosGrid(runId) {
      const grid = this.el.photosGrid;
      grid.innerHTML = '';

      if (this.photos.length === 0) {
        grid.innerHTML = `<div class="files-state"><p>No recent photos found on phone.</p></div>`;
        return;
      }

      const frag = document.createDocumentFragment();
      const pending = [];

      for (const photo of this.photos) {
        const tile = document.createElement('div');
        tile.className = 'photo-tile';
        tile.setAttribute('role', 'listitem');
        tile.setAttribute('draggable', 'true');
        tile.title = `${photo.name} (${formatBytes(photo.size)}) · Drag to Chrome, Desktop, or apps`;

        tile.addEventListener('dragstart', (e) => {
          e.preventDefault();
          this._startNativeDrag(photo.path, photo.name);
        });

        const imgWrap = document.createElement('div');
        imgWrap.className = 'photo-thumb-wrap';

        const cachedUrl = this.thumbCache.get(photo.path);
        if (cachedUrl) {
          const img = document.createElement('img');
          img.className = 'photo-thumb-img';
          img.src = cachedUrl;
          img.alt = photo.name;
          img.draggable = false;
          imgWrap.appendChild(img);
        } else {
          const ph = document.createElement('span');
          ph.className = 'photo-thumb-placeholder';
          ph.textContent = photo.extension ? photo.extension.replace('.', '').toUpperCase() : 'IMG';
          imgWrap.appendChild(ph);
          pending.push({ photo, imgWrap });
        }

        const actions = document.createElement('div');
        actions.className = 'photo-tile-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'photo-action-btn';
        copyBtn.title = 'Copy image (Ctrl+V into any app)';
        copyBtn.setAttribute('aria-label', `Copy ${photo.name}`);
        copyBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="8" height="8" rx="1.4"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg>`;
        copyBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await window.axiom.copyPhoneImage(photo.path);
          if (res.ok) {
            this.onToast('Copied photo — press Ctrl+V to paste', 'success');
          } else {
            this.onToast(res.error || 'Could not copy photo', 'error');
          }
        });

        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'photo-action-btn';
        dlBtn.title = `Save "${photo.name}" to…`;
        dlBtn.setAttribute('aria-label', `Download ${photo.name}`);
        dlBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.5v8m0 0-3-3m3 3 3-3M3 13h10"/></svg>`;
        dlBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await window.axiom.downloadFile(photo.path, false);
          if (res.ok) {
            this.onToast(`Saved ${photo.name}`, 'success');
          } else if (!res.cancelled && res.error) {
            this.onToast(res.error, 'error');
          }
        });

        actions.append(copyBtn, dlBtn);
        tile.append(imgWrap, actions);
        frag.appendChild(tile);
      }

      grid.appendChild(frag);
      this._hydrateThumbnails(pending, runId);
    }

    async _hydrateThumbnails(queue, runId) {
      const concurrency = 3;
      let idx = 0;
      const worker = async () => {
        while (idx < queue.length && runId === this._thumbRunId && this.isConnected()) {
          const item = queue[idx++];
          try {
            const res = await window.axiom.getPhotoThumbnail(item.photo.path);
            if (runId !== this._thumbRunId) return;
            if (res && res.ok && res.dataUrl) {
              this.thumbCache.set(item.photo.path, res.dataUrl);
              item.imgWrap.innerHTML = '';
              const img = document.createElement('img');
              img.className = 'photo-thumb-img';
              img.src = res.dataUrl;
              img.alt = item.photo.name;
              img.draggable = false;
              item.imgWrap.appendChild(img);
            }
          } catch (_) {}
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
    }

    // =========================================================================
    // Files Tab (Full Folder Browser)
    // =========================================================================
    async loadDirectory(remotePath) {
      if (!this.isConnected()) {
        this._renderDisconnected();
        return;
      }
      this.loading = true;
      this.currentPath = remotePath || '/sdcard';
      this._renderBreadcrumbs();
      this.el.list.innerHTML = `<div class="files-state"><span class="spinner" aria-hidden="true"></span><span>Loading folder…</span></div>`;

      const res = await window.axiom.listFiles(this.currentPath);
      this.loading = false;

      if (!res.ok) {
        this.el.list.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'files-state files-state-error';
        const msg = document.createElement('p');
        msg.textContent = res.error || 'Could not read folder.';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-secondary btn-sm';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => this.loadDirectory(this.currentPath));
        box.append(msg, retry);
        this.el.list.appendChild(box);
        return;
      }

      this.currentPath = res.path;
      this.entries = res.entries || [];
      this._renderBreadcrumbs();
      this._renderEntries();
    }

    _renderDisconnected() {
      this._renderBreadcrumbs();
      if (this.el.photosGrid) {
        this.el.photosGrid.innerHTML = `<div class="files-state"><p>Connect a phone to view and drag photos.</p></div>`;
      }
      this.el.list.innerHTML = `<div class="files-state"><p>Connect a phone to browse and transfer files.</p></div>`;
    }

    _renderBreadcrumbs() {
      const container = this.el.breadcrumbs;
      container.innerHTML = '';

      const parts = this.currentPath.split('/').filter(Boolean);
      const rootBtn = document.createElement('button');
      rootBtn.type = 'button';
      rootBtn.className = 'crumb-btn';
      rootBtn.textContent = '/';
      rootBtn.title = 'Root directory';
      rootBtn.addEventListener('click', () => this.loadDirectory('/'));
      container.appendChild(rootBtn);

      let acc = '';
      parts.forEach((seg, idx) => {
        acc += '/' + seg;
        const target = acc;
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        sep.setAttribute('aria-hidden', 'true');
        container.appendChild(sep);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = idx === parts.length - 1 ? 'crumb-btn is-current' : 'crumb-btn';
        btn.textContent = seg;
        btn.addEventListener('click', () => this.loadDirectory(target));
        container.appendChild(btn);
      });
    }

    _getSortedEntries() {
      const dirMult = this.sortDir === 'asc' ? 1 : -1;
      return [...this.entries].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        if (this.sortBy === 'size') {
          return (a.size - b.size) * dirMult || a.name.localeCompare(b.name);
        }
        if (this.sortBy === 'date') {
          return (a.timestamp - b.timestamp) * dirMult || a.name.localeCompare(b.name);
        }
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * dirMult;
      });
    }

    _renderEntries() {
      const list = this.el.list;
      list.innerHTML = '';

      const sorted = this._getSortedEntries();
      if (sorted.length === 0) {
        list.innerHTML = `<div class="files-state"><p>This folder is empty.</p></div>`;
        return;
      }

      const frag = document.createDocumentFragment();
      for (const item of sorted) {
        const row = document.createElement('div');
        row.className = 'file-row';
        row.setAttribute('draggable', 'true');
        row.title = item.isDir
          ? `Click to open ${item.name} · Drag to PC to export`
          : `${item.name} (${formatBytes(item.size)}) · Drag to Desktop or apps`;

        // Pre-cache modest files on hover so dragstart is 0ms instant on Windows!
        if (!item.isDir && item.size > 0 && item.size <= 12 * 1024 * 1024) {
          row.addEventListener(
            'pointerenter',
            () => {
              if (this.isConnected()) {
                window.axiom.prefetchFile(item.path).catch(() => {});
              }
            },
            { once: true }
          );
        }

        row.addEventListener('dragstart', (e) => {
          e.preventDefault();
          this._startNativeDrag(item.path, item.name);
        });

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'file-row-main';
        mainBtn.addEventListener('click', () => {
          if (item.isDir) {
            this.loadDirectory(item.path);
          }
        });

        const iconSpan = document.createElement('span');
        iconSpan.className = item.isDir ? 'file-icon file-icon-dir' : 'file-icon';
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.innerHTML = item.isDir
          ? `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.4l1.6 1.8H16A1.5 1.5 0 0 1 17.5 7.3v7.2A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"/></svg>`
          : `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 3.5h6.5L15.5 7.5v9A1.5 1.5 0 0 1 14 18H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5Z"/><path d="M11.5 3.5V8H15.5"/></svg>`;

        const info = document.createElement('span');
        info.className = 'file-meta';

        const nameEl = document.createElement('span');
        nameEl.className = 'file-name';
        nameEl.textContent = item.name;

        const subEl = document.createElement('span');
        subEl.className = 'file-sub tabular';
        subEl.textContent = item.isDir
          ? item.modified || 'Folder'
          : `${formatBytes(item.size)} · ${item.modified || ''}`;

        info.append(nameEl, subEl);
        mainBtn.append(iconSpan, info);

        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'icon-btn icon-btn-sm file-dl-btn';
        dlBtn.title = `Download "${item.name}" to…`;
        dlBtn.setAttribute('aria-label', `Download ${item.name} to computer`);
        dlBtn.innerHTML = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M10 3v10m0 0-3.5-3.5M10 13l3.5-3.5M3.5 15.5h13"/></svg>`;
        dlBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await window.axiom.downloadFile(item.path, item.isDir);
          if (res.ok) {
            this.onToast(`Saved ${item.name}`, 'success');
          } else if (!res.cancelled && res.error) {
            this.onToast(res.error, 'error');
          }
        });

        row.append(mainBtn, dlBtn);
        frag.appendChild(row);
      }

      list.appendChild(frag);
    }

    handleTransferUpdate(update) {
      if (!update || !update.id) return;
      this.transfers.set(update.id, update);
      this._renderTransfers();

      if (update.status === 'completed' && update.type === 'push' && this.isOpen()) {
        if (this.activeTab === 'photos') {
          this.loadPhotos(true);
        } else if (this.currentPath === update.target) {
          this.loadDirectory(this.currentPath);
        }
      }

      if (update.status === 'completed' || update.status === 'cancelled') {
        setTimeout(() => {
          this.transfers.delete(update.id);
          this._renderTransfers();
        }, 4200);
      }
    }

    _renderTransfers() {
      const container = this.el.transfers;
      const items = Array.from(this.transfers.values());
      if (items.length === 0) {
        container.innerHTML = '';
        container.hidden = true;
        return;
      }

      container.hidden = false;
      container.innerHTML = '';

      for (const t of items) {
        const card = document.createElement('div');
        card.className = `transfer-item is-${t.status}`;

        const top = document.createElement('div');
        top.className = 'transfer-top';

        const name = document.createElement('span');
        name.className = 'transfer-name';
        name.textContent = t.name;

        const right = document.createElement('div');
        right.className = 'transfer-actions';

        const pct = document.createElement('span');
        pct.className = 'transfer-pct tabular';
        pct.textContent =
          t.status === 'error'
            ? 'Failed'
            : t.status === 'cancelled'
            ? 'Cancelled'
            : `${Math.round(t.percent || 0)}%`;
        right.appendChild(pct);

        if (t.status === 'running') {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-link-danger';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => window.axiom.cancelTransfer(t.id));
          right.appendChild(cancelBtn);
        } else if (t.status === 'error') {
          const dismissBtn = document.createElement('button');
          dismissBtn.type = 'button';
          dismissBtn.className = 'btn-link-muted';
          dismissBtn.textContent = 'Dismiss';
          dismissBtn.addEventListener('click', () => {
            this.transfers.delete(t.id);
            this._renderTransfers();
          });
          right.appendChild(dismissBtn);
        }

        top.append(name, right);

        const barTrack = document.createElement('div');
        barTrack.className = 'transfer-bar-track';
        const barFill = document.createElement('div');
        barFill.className = 'transfer-bar-fill';
        barFill.style.width = `${Math.max(2, Math.min(100, t.percent || 0))}%`;
        barTrack.appendChild(barFill);

        const detail = document.createElement('div');
        detail.className = 'transfer-detail';
        detail.textContent = t.error || t.stage || '';

        card.append(top, barTrack, detail);
        container.appendChild(card);
      }
    }
  }

  global.AxiomFilesPanel = { AxiomFilesPanel, formatBytes };
})(window);

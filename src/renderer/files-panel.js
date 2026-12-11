'use strict';

/**
 * M6 Phone Files Panel (collapsible sidebar) + Transfer Queue UI.
 * - Browse folders with clickable breadcrumbs, refresh, and sort by name / date / size.
 * - Drag OUT from the panel to PC Desktop/Explorer (pulls to temp cache -> native startDrag).
 * - "Download to..." button per item.
 * - Progress bars, cancel button, and friendly errors without blocking the UI.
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

      this.currentPath = '/sdcard';
      this.entries = [];
      this.sortBy = 'name';
      this.sortDir = 'asc';
      this.loading = false;
      this.transfers = new Map();

      this._bindEvents();
    }

    _bindEvents() {
      this.el.refreshBtn.addEventListener('click', () => this.loadDirectory(this.currentPath));
      this.el.closeBtn.addEventListener('click', () => this.setOpen(false));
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

    setOpen(open) {
      const next = Boolean(open);
      this.el.panel.classList.toggle('is-open', next);
      this.el.panel.setAttribute('aria-hidden', String(!next));
      if (this.el.toggleBtn) {
        this.el.toggleBtn.classList.toggle('is-active', next);
        this.el.toggleBtn.setAttribute('aria-pressed', String(next));
      }
      if (next && this.isConnected()) {
        this.loadDirectory(this.currentPath);
      } else if (next && !this.isConnected()) {
        this._renderDisconnected();
      }
    }

    isOpen() {
      return this.el.panel.classList.contains('is-open');
    }

    onConnectionChanged(connected) {
      if (!connected) {
        this.entries = [];
        if (this.isOpen()) this._renderDisconnected();
      } else if (this.isOpen()) {
        this.loadDirectory(this.currentPath);
      }
    }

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
        // Folders always grouped first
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
          ? `Double-click to open ${item.name} • Drag to PC to export`
          : `${item.name} (${formatBytes(item.size)}) • Drag to desktop to export`;

        row.addEventListener('dragstart', (e) => {
          e.preventDefault();
          window.axiom.startDragOut(item.path).then((res) => {
            if (!res.ok && res.error) {
              this.onToast(res.error, 'error');
            }
          });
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
        // Refresh if user is currently browsing the push destination
        if (this.currentPath === update.target) {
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

'use strict';

/**
 * M2–M8 Settings view (accessible modal workspace):
 * - Stream presets (Low / Balanced / High / Custom) + custom max size, FPS, bitrate
 * - FPS + latency overlay toggle (hidden by default)
 * - Screen-off on connect + stay awake toggles (M4)
 * - Clipboard sync toggle (M5)
 * - Configurable drag-drop destination folder (M6)
 * - Auto-reconnect wireless toggle (M7)
 * - Configurable keyboard shortcuts recorder (M3)
 */
(function initAxiomSettingsView(global) {
  const SHORTCUT_LABELS = {
    back: 'Back',
    home: 'Home',
    recents: 'Recents / App switcher',
    power: 'Power button',
    rotate: 'Rotate display',
    screenOff: 'Toggle phone screen off',
    volumeUp: 'Volume up',
    volumeDown: 'Volume down',
    fullscreen: 'Toggle fullscreen',
  };

  const PRESET_DEFS = [
    { id: 'low', title: 'Low', desc: '720p · 30 fps · 4 Mbps — ideal for slower Wi-Fi' },
    { id: 'balanced', title: 'Balanced', desc: '1280p · 60 fps · 8 Mbps — default recommended' },
    { id: 'high', title: 'High', desc: '1920p · 60 fps · 16 Mbps — sharp USB mirroring' },
    { id: 'custom', title: 'Custom', desc: 'Set exact resolution cap, frame rate, and bitrate' },
  ];

  class AxiomSettingsView {
    constructor(modalEl, callbacks = {}) {
      this.modalEl = modalEl;
      this.onSettingsUpdated = callbacks.onSettingsUpdated || (() => {});
      this.onOpenOnboarding = callbacks.onOpenOnboarding || (() => {});
      this.onToast = callbacks.onToast || (() => {});
      this.settings = null;
      this.activeTab = 'display';
      this.recordingAction = null;

      this._bindGlobalKeyRecorder();
    }

    open(currentSettings) {
      this.settings = JSON.parse(JSON.stringify(currentSettings));
      this.recordingAction = null;
      this.render();
      this.modalEl.hidden = false;
      this.modalEl.setAttribute('aria-hidden', 'false');
      const closeBtn = this.modalEl.querySelector('[data-action="close-settings"]');
      if (closeBtn) closeBtn.focus();
    }

    close() {
      this.recordingAction = null;
      this.modalEl.hidden = true;
      this.modalEl.setAttribute('aria-hidden', 'true');
    }

    isOpen() {
      return !this.modalEl.hidden;
    }

    async _patch(patch) {
      const updated = await window.axiom.updateSettings(patch);
      this.settings = updated;
      this.onSettingsUpdated(updated);
      this.render();
    }

    _bindGlobalKeyRecorder() {
      window.addEventListener('keydown', (e) => {
        if (!this.isOpen()) return;
        if (this.recordingAction) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            this.recordingAction = null;
            this.render();
            return;
          }
          const combo = global.AxiomInput.getShortcutStringFromEvent(e);
          if (!combo) return;
          const action = this.recordingAction;
          this.recordingAction = null;
          this._patch({ shortcuts: { [action]: combo } });
          return;
        }
        if (e.key === 'Escape') {
          this.close();
        }
      });
    }

    render() {
      if (!this.settings) return;
      const s = this.settings;

      const tabs = [
        { id: 'display', label: 'Display & Stream' },
        { id: 'controls', label: 'Controls & Shortcuts' },
        { id: 'sync', label: 'Clipboard & Files' },
        { id: 'about', label: 'About AXIOM' },
      ];

      this.modalEl.innerHTML = `
        <div class="modal-backdrop" data-action="close-settings"></div>
        <div class="modal-card modal-card-lg" role="dialog" aria-modal="true" aria-labelledby="settings-title">
          <div class="modal-header">
            <div>
              <h2 id="settings-title" class="modal-title">Settings</h2>
              <p class="modal-subtitle">Stream changes take effect on your next connection.</p>
            </div>
            <button type="button" class="icon-btn" data-action="close-settings" aria-label="Close settings">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
            </button>
          </div>
          <div class="settings-layout">
            <nav class="settings-nav" aria-label="Settings sections">
              ${tabs
                .map(
                  (t) => `
                <button type="button" class="settings-tab ${
                  this.activeTab === t.id ? 'is-active' : ''
                }" data-tab="${t.id}" aria-current="${this.activeTab === t.id ? 'page' : 'false'}">
                  ${t.label}
                </button>`
                )
                .join('')}
            </nav>
            <div class="settings-body" id="settings-body-content"></div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-action="reset-settings">Reset to defaults</button>
            <button type="button" class="btn btn-primary" data-action="close-settings">Done</button>
          </div>
        </div>
      `;

      const body = this.modalEl.querySelector('#settings-body-content');

      if (this.activeTab === 'display') {
        body.innerHTML = `
          <section class="settings-section">
            <h3 class="settings-heading">Quality preset</h3>
            <div class="preset-grid" role="radiogroup" aria-label="Video quality preset">
              ${PRESET_DEFS.map(
                (p) => `
                <label class="radio-card ${s.preset === p.id ? 'is-selected' : ''}">
                  <input type="radio" name="preset" value="${p.id}" ${s.preset === p.id ? 'checked' : ''} />
                  <span class="radio-dot" aria-hidden="true"></span>
                  <span class="radio-copy">
                    <span class="radio-title">${p.title}</span>
                    <span class="radio-desc">${p.desc}</span>
                  </span>
                </label>`
              ).join('')}
            </div>

            <div class="custom-grid ${s.preset === 'custom' ? '' : 'is-dimmed'}">
              <div class="field">
                <label class="field-label" for="set-max-size">Max dimension (px, 0 = native)</label>
                <input id="set-max-size" class="input tabular" type="number" min="0" max="4096" step="64" value="${s.maxSize}" />
              </div>
              <div class="field">
                <label class="field-label" for="set-max-fps">Frame rate (fps)</label>
                <input id="set-max-fps" class="input tabular" type="number" min="15" max="120" step="5" value="${s.maxFps}" />
              </div>
              <div class="field">
                <label class="field-label" for="set-bitrate">Bitrate (Mbps)</label>
                <input id="set-bitrate" class="input tabular" type="number" min="1" max="50" step="1" value="${s.bitrateMbps}" />
              </div>
            </div>
          </section>

          <section class="settings-section">
            <h3 class="settings-heading">Display & power</h3>
            ${this._renderToggle(
              'showStats',
              'Show FPS & latency indicator',
              'Display a live performance overlay in the top-right corner of the mirror stage.',
              s.showStats
            )}
            ${this._renderToggle(
              'screenOffOnConnect',
              'Turn phone screen off while connected',
              'Keep mirroring and full control active while the physical display stays dark. Screen automatically restores on disconnect.',
              s.screenOffOnConnect
            )}
            ${this._renderToggle(
              'stayAwake',
              'Keep phone awake while connected',
              'Prevent the device from sleeping during an active session.',
              s.stayAwake
            )}
            ${this._renderToggle(
              'alwaysOnTop',
              'Always on top',
              'Keep the AXIOM window floating above other desktop apps.',
              s.alwaysOnTop
            )}
          </section>
        `;
      } else if (this.activeTab === 'controls') {
        const rows = Object.entries(SHORTCUT_LABELS)
          .map(([action, label]) => {
            const isRec = this.recordingAction === action;
            const current = global.AxiomInput.formatShortcutForDisplay(s.shortcuts[action] || '');
            return `
              <div class="shortcut-row">
                <span class="shortcut-label">${label}</span>
                <button type="button" class="shortcut-chip ${isRec ? 'is-recording' : ''}" data-record="${action}">
                  ${isRec ? 'Press keys… (Esc to cancel)' : current || 'Unassigned'}
                </button>
              </div>
            `;
          })
          .join('');
        body.innerHTML = `
          <section class="settings-section">
            <h3 class="settings-heading">Keyboard shortcuts</h3>
            <p class="settings-help">Click any shortcut to record a new key combination. Shortcuts apply when the mirror stage is active.</p>
            <div class="shortcut-list">${rows}</div>
          </section>
        `;
      } else if (this.activeTab === 'sync') {
        body.innerHTML = `
          <section class="settings-section">
            <h3 class="settings-heading">Clipboard & transfers</h3>
            ${this._renderToggle(
              'clipboardSync',
              'Bidirectional clipboard sync',
              'Automatically sync text between your PC clipboard (when AXIOM is focused) and your Android phone.',
              s.clipboardSync
            )}
            ${this._renderToggle(
              'wifiAutoTune',
              'Auto-tune stream for Wi-Fi',
              'Automatically use lower resolution and bitrate on Wi-Fi for smoother latency (ignored when Custom preset is selected).',
              s.wifiAutoTune
            )}
            ${this._renderToggle(
              'autoReconnectWireless',
              'Auto-reconnect paired Wi-Fi devices',
              'Automatically retry with backoff (up to 30s) if a wireless session drops unexpectedly.',
              s.autoReconnectWireless
            )}
            ${this._renderToggle(
              'disableTcpipOnDisconnect',
              'Disable Wi-Fi ADB on disconnect (USB TCP/IP)',
              'Runs adb usb when disconnecting a session started via USB TCP/IP to turn port 5555 back off.',
              s.disableTcpipOnDisconnect
            )}
            <div class="field" style="margin-top: 14px;">
              <label class="field-label" for="set-push-folder">Default destination folder on phone</label>
              <div class="field-inline">
                <input id="set-push-folder" class="input" type="text" value="${this._escapeAttr(
                  s.pushFolder
                )}" placeholder="/sdcard/Download" />
                <button type="button" class="btn btn-secondary" id="save-push-folder">Save</button>
              </div>
              <p class="field-hint">Files and folders dragged onto AXIOM are copied here.</p>
            </div>
          </section>
        `;
      } else {
        body.innerHTML = `
          <section class="settings-section">
            <div class="about-hero">
              <div class="about-wordmark">AXIOM <span class="badge-muted">v1.0.0</span></div>
              <p class="about-tagline">Mirror and control your Android phone from your desktop over USB or Wi-Fi.</p>
              <p class="about-credit">Built by <strong>LONERXONE</strong> · Open source under Apache License 2.0.</p>
            </div>
            <div class="about-actions">
              <button type="button" class="btn btn-secondary" data-action="open-onboarding">Open 3-step setup guide</button>
            </div>
            <div class="about-meta">
              <p><strong>Security:</strong> Sandboxed renderer, strict context isolation, zero remote content, bundled platform-tools.</p>
              <p><strong>Third-party licenses:</strong> Included in <code>/third_party</code> alongside this installation.</p>
            </div>
          </section>
        `;
      }

      this._wireEvents();
    }

    _renderToggle(key, title, desc, checked) {
      return `
        <label class="toggle-row">
          <span class="toggle-copy">
            <span class="toggle-title">${title}</span>
            <span class="toggle-desc">${desc}</span>
          </span>
          <span class="toggle-control">
            <input type="checkbox" data-toggle="${key}" ${checked ? 'checked' : ''} />
            <span class="toggle-track" aria-hidden="true"></span>
          </span>
        </label>
      `;
    }

    _escapeAttr(str) {
      return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    }

    _wireEvents() {
      this.modalEl.querySelectorAll('[data-action="close-settings"]').forEach((btn) => {
        btn.addEventListener('click', () => this.close());
      });

      this.modalEl.querySelectorAll('[data-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.activeTab = btn.dataset.tab;
          this.recordingAction = null;
          this.render();
        });
      });

      const resetBtn = this.modalEl.querySelector('[data-action="reset-settings"]');
      if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
          const updated = await window.axiom.resetSettings();
          this.settings = updated;
          this.onSettingsUpdated(updated);
          this.render();
          this.onToast('Settings reset to defaults', 'info');
        });
      }

      const onboardingBtn = this.modalEl.querySelector('[data-action="open-onboarding"]');
      if (onboardingBtn) {
        onboardingBtn.addEventListener('click', () => {
          this.close();
          this.onOpenOnboarding();
        });
      }

      this.modalEl.querySelectorAll('input[name="preset"]').forEach((radio) => {
        radio.addEventListener('change', () => {
          this._patch({ preset: radio.value });
        });
      });

      const maxSizeEl = this.modalEl.querySelector('#set-max-size');
      const maxFpsEl = this.modalEl.querySelector('#set-max-fps');
      const bitrateEl = this.modalEl.querySelector('#set-bitrate');
      const onCustomChange = () => {
        this._patch({
          preset: 'custom',
          maxSize: Number(maxSizeEl.value) || 0,
          maxFps: Number(maxFpsEl.value) || 60,
          bitrateMbps: Number(bitrateEl.value) || 8,
        });
      };
      if (maxSizeEl) maxSizeEl.addEventListener('change', onCustomChange);
      if (maxFpsEl) maxFpsEl.addEventListener('change', onCustomChange);
      if (bitrateEl) bitrateEl.addEventListener('change', onCustomChange);

      this.modalEl.querySelectorAll('input[data-toggle]').forEach((input) => {
        input.addEventListener('change', () => {
          this._patch({ [input.dataset.toggle]: input.checked });
        });
      });

      this.modalEl.querySelectorAll('[data-record]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.recordingAction = btn.dataset.record;
          this.render();
        });
      });

      const saveFolderBtn = this.modalEl.querySelector('#save-push-folder');
      const folderInput = this.modalEl.querySelector('#set-push-folder');
      if (saveFolderBtn && folderInput) {
        saveFolderBtn.addEventListener('click', async () => {
          const val = folderInput.value.trim();
          if (!val.startsWith('/')) {
            this.onToast('Phone folder path must start with /', 'error');
            return;
          }
          await this._patch({ pushFolder: val });
          this.onToast(`Destination set to ${val}`, 'success');
        });
      }
    }
  }

  global.AxiomSettingsView = { AxiomSettingsView };
})(window);

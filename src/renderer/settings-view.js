'use strict';

/**
 * M2–M8 Settings view (monochrome in-phone sheet, zero scroll-jump on toggle):
 * - 4-tab segmented control that fits cleanly without horizontal scrollbars
 * - 2x2 stream preset grid (Low / Balanced / High / Custom) + conditional custom fields
 * - Grouped settings cards with in-place toggle updates & preserved scroll position
 * - Keyboard shortcut recorder (M3), Screen-off / Stay awake (M4), Clipboard / Files / Wireless (M5–M7)
 */
(function initAxiomSettingsView(global) {
  const SHORTCUT_LABELS = {
    back: 'Back',
    home: 'Home',
    recents: 'Recents',
    power: 'Power',
    rotate: 'Rotate',
    screenOff: 'Screen off',
    volumeUp: 'Volume up',
    volumeDown: 'Volume down',
    fullscreen: 'Fullscreen',
  };

  const PRESET_DEFS = [
    { id: 'low', title: 'Low', meta: '720p · 30fps · 4M' },
    { id: 'balanced', title: 'Balanced', meta: '1280p · 60fps · 8M' },
    { id: 'high', title: 'High', meta: '1920p · 60fps · 16M' },
    { id: 'custom', title: 'Custom', meta: 'Manual tuning' },
  ];

  class AxiomSettingsView {
    constructor(panelEl, callbacks = {}) {
      this.panelEl = panelEl;
      this.onSettingsUpdated = callbacks.onSettingsUpdated || (() => {});
      this.onOpenOnboarding = callbacks.onOpenOnboarding || (() => {});
      this.onOpenChanged = callbacks.onOpenChanged || (() => {});
      this.onToast = callbacks.onToast || (() => {});
      this.settings = null;
      this.activeTab = 'display';
      this.recordingAction = null;
      this._open = false;

      this._bindGlobalKeyRecorder();
    }

    open(currentSettings) {
      this.settings = JSON.parse(JSON.stringify(currentSettings));
      this.recordingAction = null;
      this._open = true;
      this.render({ preserveScroll: false });
      this.panelEl.setAttribute('aria-hidden', 'false');
      this.onOpenChanged(true);
    }

    setVisualOpen(visible) {
      this.panelEl.classList.toggle('is-open', Boolean(visible));
      if (visible) {
        const closeBtn = this.panelEl.querySelector('[data-action="close-settings"]');
        if (closeBtn) closeBtn.focus();
      }
    }

    close() {
      if (!this._open) return;
      this._open = false;
      this.recordingAction = null;
      this.panelEl.classList.remove('is-open');
      this.panelEl.setAttribute('aria-hidden', 'true');
      this.onOpenChanged(false);
    }

    isOpen() {
      return this._open;
    }

    /**
     * Persists a settings patch.
     * - When `rerender` is false (e.g. checkbox toggles), updates settings in place
     *   without tearing down the DOM so scroll position & toggle animation stay intact.
     * - When `rerender` is true (e.g. preset change or shortcut record), preserves
     *   the exact scrollTop of #settings-body-content so the view never jumps to the top.
     */
    async _patch(patch, options = {}) {
      const rerender = options.rerender !== false;
      const updated = await window.axiom.updateSettings(patch);
      this.settings = updated;
      this.onSettingsUpdated(updated);
      if (rerender) {
        this.render({ preserveScroll: true });
      }
    }

    _bindGlobalKeyRecorder() {
      window.addEventListener('keydown', (e) => {
        if (!this.isOpen()) return;
        if (this.recordingAction) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') {
            this.recordingAction = null;
            this.render({ preserveScroll: true });
            return;
          }
          const combo = global.AxiomInput.getShortcutStringFromEvent(e);
          if (!combo) return;
          const action = this.recordingAction;
          this.recordingAction = null;
          this._patch({ shortcuts: { [action]: combo } }, { rerender: true });
          return;
        }
        if (e.key === 'Escape') {
          this.close();
        }
      });
    }

    render(options = {}) {
      if (!this.settings) return;
      const preserveScroll = options.preserveScroll !== false;
      const prevBody = this.panelEl.querySelector('#settings-body-content');
      const savedScrollTop = preserveScroll && prevBody ? prevBody.scrollTop : 0;

      const s = this.settings;

      const tabs = [
        { id: 'display', label: 'Stream' },
        { id: 'controls', label: 'Keys' },
        { id: 'sync', label: 'Sync' },
        { id: 'about', label: 'About' },
      ];

      this.panelEl.innerHTML = `
        <div class="settings-panel-inner" role="region" aria-labelledby="settings-title">
          <div class="modal-header settings-header">
            <h2 id="settings-title" class="modal-title">Settings</h2>
            <button type="button" class="icon-btn icon-btn-sm" data-action="close-settings" aria-label="Close settings">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
            </button>
          </div>
          <div class="settings-nav-wrap">
            <nav class="settings-nav" role="tablist" aria-label="Settings sections">
              ${tabs
                .map(
                  (t) => `
                <button type="button" role="tab" class="settings-tab ${
                  this.activeTab === t.id ? 'is-active' : ''
                }" data-tab="${t.id}" aria-selected="${this.activeTab === t.id ? 'true' : 'false'}">
                  ${t.label}
                </button>`
                )
                .join('')}
            </nav>
          </div>
          <div class="settings-body" id="settings-body-content"></div>
          <div class="modal-footer settings-footer">
            <button type="button" class="btn btn-ghost btn-sm" data-action="reset-settings">Reset</button>
            <button type="button" class="btn btn-primary btn-sm" data-action="close-settings">Done</button>
          </div>
        </div>
      `;

      const body = this.panelEl.querySelector('#settings-body-content');

      if (this.activeTab === 'display') {
        body.innerHTML = `
          <section class="settings-section">
            <div class="settings-heading-row">
              <h3 class="settings-heading">Quality preset</h3>
              <span class="settings-note">Applies on reconnect</span>
            </div>
            <div class="preset-grid" role="radiogroup" aria-label="Video quality preset">
              ${PRESET_DEFS.map(
                (p) => `
                <label class="preset-tile ${s.preset === p.id ? 'is-selected' : ''}">
                  <input type="radio" name="preset" value="${p.id}" ${s.preset === p.id ? 'checked' : ''} />
                  <span class="preset-tile-title">${p.title}</span>
                  <span class="preset-tile-meta tabular">${p.meta}</span>
                </label>`
              ).join('')}
            </div>

            ${
              s.preset === 'custom'
                ? `<div class="settings-card settings-card-pad">
                    <div class="custom-grid">
                      <div class="field">
                        <label class="field-label" for="set-max-size">Max px</label>
                        <input id="set-max-size" class="input tabular" type="number" min="0" max="4096" step="64" value="${s.maxSize}" />
                      </div>
                      <div class="field">
                        <label class="field-label" for="set-max-fps">FPS</label>
                        <input id="set-max-fps" class="input tabular" type="number" min="15" max="120" step="5" value="${s.maxFps}" />
                      </div>
                      <div class="field">
                        <label class="field-label" for="set-bitrate">Mbps</label>
                        <input id="set-bitrate" class="input tabular" type="number" min="1" max="50" step="1" value="${s.bitrateMbps}" />
                      </div>
                    </div>
                    <p class="field-hint" style="margin-top:6px;">Set Max px to 0 for native phone resolution.</p>
                  </div>`
                : ''
            }
          </section>

          <section class="settings-section">
            <h3 class="settings-heading">Display & power</h3>
            <div class="settings-card">
              ${this._renderToggle(
                'screenOffOnConnect',
                'Screen off on connect',
                'Keep physical screen dark while controlling',
                s.screenOffOnConnect
              )}
              ${this._renderToggle(
                'stayAwake',
                'Keep phone awake',
                'Prevent sleep while mirrored',
                s.stayAwake
              )}
              ${this._renderToggle(
                'alwaysOnTop',
                'Always on top',
                'Float AXIOM above other windows',
                s.alwaysOnTop
              )}
              ${this._renderToggle(
                'showStats',
                'FPS & latency HUD',
                'Show live stream stats overlay',
                s.showStats
              )}
            </div>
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
                  ${isRec ? 'Press keys…' : current || 'None'}
                </button>
              </div>
            `;
          })
          .join('');
        body.innerHTML = `
          <section class="settings-section">
            <div class="settings-heading-row">
              <h3 class="settings-heading">Shortcuts</h3>
              <span class="settings-note">Click to rebind</span>
            </div>
            <div class="settings-card shortcut-card">${rows}</div>
            <p class="field-hint" style="margin-top:8px;">Tip: Ctrl+Scroll scales the phone · Ctrl+0 resets to 100%.</p>
          </section>
        `;
      } else if (this.activeTab === 'sync') {
        body.innerHTML = `
          <section class="settings-section">
            <h3 class="settings-heading">Clipboard & Wi-Fi</h3>
            <div class="settings-card">
              ${this._renderToggle(
                'clipboardSync',
                'Clipboard sync',
                'Two-way sync between PC and phone',
                s.clipboardSync
              )}
              ${this._renderToggle(
                'wifiAutoTune',
                'Auto-tune for Wi-Fi',
                'Lower bitrate/size on Wi-Fi unless Custom',
                s.wifiAutoTune
              )}
              ${this._renderToggle(
                'autoReconnectWireless',
                'Auto-reconnect Wi-Fi',
                'Retry automatically if Wi-Fi drops',
                s.autoReconnectWireless
              )}
              ${this._renderToggle(
                'disableTcpipOnDisconnect',
                'Turn off TCP/IP on disconnect',
                'Runs adb usb after USB wireless sessions',
                s.disableTcpipOnDisconnect
              )}
            </div>
          </section>

          <section class="settings-section">
            <h3 class="settings-heading">Drag & drop destination</h3>
            <div class="settings-card settings-card-pad">
              <div class="field-inline">
                <input id="set-push-folder" class="input input-sm" type="text" value="${this._escapeAttr(
                  s.pushFolder
                )}" placeholder="/sdcard/Download" aria-label="Destination folder on phone" />
                <button type="button" class="btn btn-secondary btn-sm" id="save-push-folder">Save</button>
              </div>
              <p class="field-hint" style="margin-top:6px;">Files dragged onto the phone are copied here.</p>
            </div>
          </section>
        `;
      } else {
        body.innerHTML = `
          <section class="settings-section">
            <div class="about-hero">
              <img class="about-logo" src="./assets/logo-cutout.png" alt="AXIOM" />
              <div class="about-wordmark">AXIOM <span class="badge-muted">v1.0.0</span></div>
              <p class="about-tagline">Mirror and control Android over USB or Wi-Fi.</p>
              <p class="about-credit">by <strong>LONERXONE</strong> · Apache 2.0</p>
            </div>
            <button type="button" class="btn btn-secondary btn-block" data-action="open-onboarding">
              Open 3-step setup guide
            </button>
            <div class="about-meta">
              <p><strong>Security:</strong> Sandboxed renderer, context isolation, zero remote content, bundled platform-tools.</p>
              <p><strong>Licenses:</strong> Third-party notices included in <code>/third_party</code>.</p>
            </div>
          </section>
        `;
      }

      if (savedScrollTop > 0) {
        body.scrollTop = savedScrollTop;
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
      this.panelEl.querySelectorAll('[data-action="close-settings"]').forEach((btn) => {
        btn.addEventListener('click', () => this.close());
      });

      this.panelEl.querySelectorAll('[data-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.activeTab = btn.dataset.tab;
          this.recordingAction = null;
          this.render({ preserveScroll: false });
        });
      });

      const resetBtn = this.panelEl.querySelector('[data-action="reset-settings"]');
      if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
          const updated = await window.axiom.resetSettings();
          this.settings = updated;
          this.onSettingsUpdated(updated);
          this.render({ preserveScroll: true });
          this.onToast('Settings reset to defaults', 'info');
        });
      }

      const onboardingBtn = this.panelEl.querySelector('[data-action="open-onboarding"]');
      if (onboardingBtn) {
        onboardingBtn.addEventListener('click', () => {
          this.close();
          this.onOpenOnboarding();
        });
      }

      this.panelEl.querySelectorAll('input[name="preset"]').forEach((radio) => {
        radio.addEventListener('change', () => {
          this._patch({ preset: radio.value }, { rerender: true });
        });
      });

      const maxSizeEl = this.panelEl.querySelector('#set-max-size');
      const maxFpsEl = this.panelEl.querySelector('#set-max-fps');
      const bitrateEl = this.panelEl.querySelector('#set-bitrate');
      const onCustomChange = () => {
        this._patch(
          {
            preset: 'custom',
            maxSize: Number(maxSizeEl.value) || 0,
            maxFps: Number(maxFpsEl.value) || 60,
            bitrateMbps: Number(bitrateEl.value) || 8,
          },
          { rerender: false }
        );
      };
      if (maxSizeEl) maxSizeEl.addEventListener('change', onCustomChange);
      if (maxFpsEl) maxFpsEl.addEventListener('change', onCustomChange);
      if (bitrateEl) bitrateEl.addEventListener('change', onCustomChange);

      // Update toggle switches in-place (zero DOM teardown -> zero scroll jump!)
      this.panelEl.querySelectorAll('input[data-toggle]').forEach((input) => {
        input.addEventListener('change', () => {
          this._patch({ [input.dataset.toggle]: input.checked }, { rerender: false });
        });
      });

      this.panelEl.querySelectorAll('[data-record]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.recordingAction = btn.dataset.record;
          this.render({ preserveScroll: true });
        });
      });

      const saveFolderBtn = this.panelEl.querySelector('#save-push-folder');
      const folderInput = this.panelEl.querySelector('#set-push-folder');
      if (saveFolderBtn && folderInput) {
        saveFolderBtn.addEventListener('click', async () => {
          const val = folderInput.value.trim();
          if (!val.startsWith('/')) {
            this.onToast('Phone folder path must start with /', 'error');
            return;
          }
          await this._patch({ pushFolder: val }, { rerender: false });
          this.onToast(`Destination set to ${val}`, 'success');
        });
      }
    }
  }

  global.AxiomSettingsView = { AxiomSettingsView };
})(window);

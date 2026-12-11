'use strict';

(function initAxiomApp() {
  const el = {
    deviceSelect: document.getElementById('device-select'),
    statusDot: document.getElementById('status-dot'),
    statusLabel: document.getElementById('status-label'),
    connTypeBadge: document.getElementById('conn-type-badge'),
    connTypeIcon: document.getElementById('conn-type-icon'),
    connTypeText: document.getElementById('conn-type-text'),
    btnConnect: document.getElementById('btn-connect'),
    btnPin: document.getElementById('btn-pin'),
    btnFullscreen: document.getElementById('btn-fullscreen'),
    btnWireless: document.getElementById('btn-wireless'),
    btnFiles: document.getElementById('btn-files'),
    btnSettings: document.getElementById('btn-settings'),
    btnScreenOff: document.getElementById('btn-screen-off'),
    btnGoWirelessRail: document.getElementById('btn-go-wireless-rail'),
    stage: document.getElementById('stage'),
    emptyState: document.getElementById('empty-state'),
    emptyIcon: document.getElementById('empty-icon'),
    emptyTitle: document.getElementById('empty-title'),
    emptyDesc: document.getElementById('empty-desc'),
    deviceCards: document.getElementById('device-cards'),
    btnEmptyRefresh: document.getElementById('btn-empty-refresh'),
    btnEmptyWireless: document.getElementById('btn-empty-wireless'),
    btnEmptyRestartAdb: document.getElementById('btn-empty-restart-adb'),
    btnEmptyGuide: document.getElementById('btn-empty-guide'),
    canvasFrame: document.getElementById('canvas-frame'),
    canvas: document.getElementById('mirror-canvas'),
    dropOverlay: document.getElementById('drop-overlay'),
    dropTargetLabel: document.getElementById('drop-target-label'),
    statsHud: document.getElementById('stats-hud'),
    hudFps: document.getElementById('hud-fps'),
    hudLatency: document.getElementById('hud-latency'),
    hudRes: document.getElementById('hud-res'),
    screenOffBanner: document.getElementById('screen-off-banner'),
    btnWakeScreen: document.getElementById('btn-wake-screen'),
    reconnectBanner: document.getElementById('reconnect-banner'),
    reconnectText: document.getElementById('reconnect-text'),
    btnCancelReconnect: document.getElementById('btn-cancel-reconnect'),
    filesPanel: document.getElementById('files-panel'),
    filesRefresh: document.getElementById('files-refresh'),
    filesClose: document.getElementById('files-close'),
    filesSort: document.getElementById('files-sort'),
    filesSortDir: document.getElementById('files-sort-dir'),
    filesBreadcrumbs: document.getElementById('files-breadcrumbs'),
    filesList: document.getElementById('files-list'),
    transfersTray: document.getElementById('transfers-tray'),
    settingsModal: document.getElementById('settings-modal'),
    onboardingModal: document.getElementById('onboarding-modal'),
    wirelessModal: document.getElementById('wireless-modal'),
    apkModal: document.getElementById('apk-modal'),
    toastContainer: document.getElementById('toast-container'),
  };

  const state = {
    settings: null,
    devices: [],
    selectedSerial: '',
    session: {
      connected: false,
      connecting: false,
      serial: null,
      deviceName: '',
      connectionType: 'usb',
      displayPowerOn: true,
      screenWidth: 0,
      screenHeight: 0,
    },
    lastAdbError: null,
    streamWidth: 0,
    streamHeight: 0,
    wirelessTab: 'usb',
    mdnsServices: [],
    pairedDevices: [],
  };

  function showToast(message, kind = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast is-${kind}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3400);
  }

  function isAnyModalOpen() {
    return (
      !el.settingsModal.hidden ||
      !el.onboardingModal.hidden ||
      !el.wirelessModal.hidden ||
      !el.apkModal.hidden
    );
  }

  // Fit canvas inside stage keeping exact device aspect ratio (M2)
  function fitCanvasToStage() {
    if (!state.session.connected) return;
    const w = state.streamWidth || state.session.screenWidth || 9;
    const h = state.streamHeight || state.session.screenHeight || 16;
    const frameRect = el.canvasFrame.getBoundingClientRect();
    if (!frameRect.width || !frameRect.height) return;

    const scale = Math.min(frameRect.width / w, frameRect.height / h);
    const displayW = Math.max(1, Math.floor(w * scale));
    const displayH = Math.max(1, Math.floor(h * scale));
    el.canvas.style.width = `${displayW}px`;
    el.canvas.style.height = `${displayH}px`;
  }

  const stageResizeObserver = new ResizeObserver(() => fitCanvasToStage());
  stageResizeObserver.observe(el.stage);

  // Initialize WebCodecs H.264 decoder (M2)
  const decoder = new window.AxiomDecoder.AxiomVideoDecoder(el.canvas, {
    onResize: ({ width, height }) => {
      state.streamWidth = width;
      state.streamHeight = height;
      inputController.setDeviceSize(width, height);
      fitCanvasToStage();
      el.hudRes.textContent = `${width}×${height}`;
    },
    onStats: ({ fps, latencyMs, width, height }) => {
      if (state.settings && state.settings.showStats && state.session.connected) {
        el.hudFps.textContent = `${fps} fps`;
        el.hudLatency.textContent = `${latencyMs} ms`;
        if (width && height) el.hudRes.textContent = `${width}×${height}`;
      }
    },
    onError: (msg) => {
      showToast(msg, 'error');
    },
  });

  // Initialize Input Controller (M3)
  const inputController = new window.AxiomInput.AxiomInputController(el.canvas, {
    isActive: () => state.session.connected,
    getShortcuts: () => (state.settings ? state.settings.shortcuts : {}),
    isModalOpen: isAnyModalOpen,
    onShortcutAction: (action) => {
      if (action === 'fullscreen') {
        window.axiom.toggleFullscreen();
        return;
      }
      if (!state.session.connected) return;
      if (action === 'screenOff') {
        toggleDisplayPower();
      } else {
        window.axiom.pressNav(action);
      }
    },
  });

  // Initialize Phone Files Panel (M6)
  const filesPanel = new window.AxiomFilesPanel.AxiomFilesPanel(
    {
      panel: el.filesPanel,
      toggleBtn: el.btnFiles,
      refreshBtn: el.filesRefresh,
      closeBtn: el.filesClose,
      sortSelect: el.filesSort,
      sortDirBtn: el.filesSortDir,
      breadcrumbs: el.filesBreadcrumbs,
      list: el.filesList,
      transfers: el.transfersTray,
    },
    {
      isConnected: () => state.session.connected,
      onToast: showToast,
    }
  );

  // Initialize Settings View
  const settingsView = new window.AxiomSettingsView.AxiomSettingsView(el.settingsModal, {
    onSettingsUpdated: (updated) => applySettings(updated),
    onOpenOnboarding: () => onboarding.open(),
    onToast: showToast,
  });

  // Initialize Onboarding Guide (M8)
  const onboarding = new window.AxiomOnboarding.AxiomOnboarding(el.onboardingModal, {
    onComplete: (updated) => applySettings(updated),
    onDeviceReady: (serial) => {
      state.selectedSerial = serial;
      connectDevice(serial);
    },
  });

  function applySettings(settings) {
    state.settings = settings;
    el.btnPin.classList.toggle('is-active', Boolean(settings.alwaysOnTop));
    el.btnPin.setAttribute('aria-pressed', String(Boolean(settings.alwaysOnTop)));
    el.statsHud.hidden = !(settings.showStats && state.session.connected);
    el.dropTargetLabel.textContent = `Destination: ${settings.pushFolder || '/sdcard/Download'}`;
    updateRailTooltips();
  }

  function updateRailTooltips() {
    if (!state.settings || !state.settings.shortcuts) return;
    const sc = state.settings.shortcuts;
    const fmt = window.AxiomInput.formatShortcutForDisplay;
    document.querySelectorAll('.rail-btn[data-nav]').forEach((btn) => {
      const action = btn.dataset.nav;
      const base = btn.dataset.tooltip || action;
      btn.title = sc[action] ? `${base} (${fmt(sc[action])})` : base;
    });
    el.btnScreenOff.title = sc.screenOff
      ? `Toggle phone screen off (${fmt(sc.screenOff)})`
      : 'Toggle phone screen off';
  }

  function renderConnBadge(type, visible) {
    el.connTypeBadge.hidden = !visible;
    if (!visible) return;
    const isWifi = type === 'wifi';
    el.connTypeBadge.classList.toggle('is-wifi', isWifi);
    el.connTypeText.textContent = isWifi ? 'Wi-Fi' : 'USB';
    el.connTypeIcon.innerHTML = isWifi
      ? `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2.5 6.2a8 8 0 0 1 11 0M4.8 8.6a5 5 0 0 1 6.4 0M7 11a1.8 1.8 0 0 1 2 0"/><circle cx="8" cy="13" r=".8" fill="currentColor" stroke="none"/></svg>`
      : `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.5v11M5 5.5 8 2.5l3 3M5 9.5v-1.2M11 8.8v1.2"/><circle cx="8" cy="13.2" r="1.1"/></svg>`;
  }

  function updateUI() {
    const s = state.session;
    const selected = state.devices.find((d) => d.serial === state.selectedSerial);

    // Top bar device picker
    el.deviceSelect.innerHTML = '';
    if (state.devices.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No device detected';
      el.deviceSelect.appendChild(opt);
      el.deviceSelect.disabled = true;
    } else {
      el.deviceSelect.disabled = s.connected || s.connecting;
      for (const dev of state.devices) {
        const opt = document.createElement('option');
        opt.value = dev.serial;
        const tag = dev.connectionType === 'wifi' ? 'Wi-Fi' : 'USB';
        const suffix = dev.state === 'device' ? tag : dev.friendlyStatus;
        opt.textContent = `${dev.model} (${suffix})`;
        el.deviceSelect.appendChild(opt);
      }
      if (!selected && state.devices.length > 0) {
        const firstReady = state.devices.find((d) => d.state === 'device') || state.devices[0];
        state.selectedSerial = firstReady.serial;
      }
      el.deviceSelect.value = state.selectedSerial;
    }

    const activeDevice = state.devices.find((d) => d.serial === state.selectedSerial);

    // Status dot, connection badge, and primary CTA
    el.statusDot.className = 'status-dot';
    if (s.connected) {
      el.statusDot.classList.add('is-connected');
      el.statusLabel.textContent = s.deviceName ? `Connected · ${s.deviceName}` : 'Connected';
      renderConnBadge(s.connectionType, true);
      el.btnConnect.textContent = 'Disconnect';
      el.btnConnect.className = 'btn btn-danger btn-sm';
      el.btnConnect.disabled = false;
    } else if (s.connecting) {
      el.statusDot.classList.add('is-warn');
      el.statusLabel.textContent = 'Connecting…';
      renderConnBadge(s.connectionType, true);
      el.btnConnect.textContent = 'Connecting…';
      el.btnConnect.className = 'btn btn-primary btn-sm';
      el.btnConnect.disabled = true;
    } else if (state.lastAdbError && state.lastAdbError.code === 'ADB_CONFLICT') {
      el.statusDot.classList.add('is-error');
      el.statusLabel.textContent = 'ADB conflict';
      renderConnBadge('usb', false);
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.className = 'btn btn-primary btn-sm';
      el.btnConnect.disabled = true;
    } else if (activeDevice) {
      if (activeDevice.state === 'device') {
        el.statusDot.classList.add('is-ready');
        el.statusLabel.textContent = 'Ready';
        el.btnConnect.disabled = false;
      } else {
        el.statusDot.classList.add('is-warn');
        el.statusLabel.textContent = activeDevice.friendlyStatus;
        el.btnConnect.disabled = true;
      }
      renderConnBadge(activeDevice.connectionType, true);
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.className = 'btn btn-primary btn-sm';
    } else {
      el.statusDot.classList.add('is-idle');
      el.statusLabel.textContent = 'No device';
      renderConnBadge('usb', false);
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.className = 'btn btn-primary btn-sm';
      el.btnConnect.disabled = true;
    }

    // Side control rail enablement
    document.querySelectorAll('.rail-btn[data-nav]').forEach((btn) => {
      btn.disabled = !s.connected;
    });
    el.btnScreenOff.disabled = !s.connected;
    el.btnScreenOff.classList.toggle('is-active', s.connected && !s.displayPowerOn);
    el.btnScreenOff.setAttribute('aria-pressed', String(s.connected && !s.displayPowerOn));
    el.screenOffBanner.hidden = !(s.connected && !s.displayPowerOn);

    // Go Wireless rail button enabled when connected over USB
    el.btnGoWirelessRail.disabled = !(s.connected && s.connectionType === 'usb');

    // Stage visibility
    el.canvasFrame.hidden = !s.connected;
    el.emptyState.hidden = s.connected;
    el.statsHud.hidden = !(s.connected && state.settings && state.settings.showStats);

    if (!s.connected) {
      renderEmptyState();
    } else {
      fitCanvasToStage();
    }
  }

  function renderEmptyState() {
    el.btnEmptyRestartAdb.hidden = true;
    el.emptyIcon.className = 'empty-icon';
    el.deviceCards.innerHTML = '';
    el.deviceCards.hidden = true;

    if (state.session.connecting) {
      el.emptyTitle.textContent = 'Starting mirror session…';
      el.emptyDesc.textContent = 'Initializing video stream and control channel on your phone.';
      return;
    }

    if (state.lastAdbError && state.lastAdbError.code === 'ADB_CONFLICT') {
      el.emptyIcon.classList.add('is-error');
      el.emptyTitle.textContent = 'ADB server conflict';
      el.emptyDesc.textContent = state.lastAdbError.message;
      el.btnEmptyRestartAdb.hidden = false;
      return;
    }

    if (state.devices.length === 0) {
      el.emptyTitle.textContent = 'Connect an Android device';
      el.emptyDesc.textContent =
        'Plug in your phone via USB with USB debugging enabled, or pair over Wi-Fi.';
      return;
    }

    const readyDevices = state.devices.filter((d) => d.state === 'device');
    const unauth = state.devices.find((d) => d.state === 'unauthorized');
    const offline = state.devices.find((d) => d.state === 'offline');

    if (readyDevices.length > 0) {
      el.emptyTitle.textContent =
        readyDevices.length > 1 ? 'Choose a device to mirror' : `${readyDevices[0].model} is ready`;
      el.emptyDesc.textContent =
        readyDevices.length > 1
          ? 'Multiple Android devices are connected. Pick one below to start mirroring.'
          : 'Click Connect to mirror and control your phone.';
    } else if (unauth) {
      el.emptyIcon.classList.add('is-warn');
      el.emptyTitle.textContent = 'Tap "Allow" on your phone';
      el.emptyDesc.textContent =
        'Your device is connected but waiting for USB debugging authorization. Unlock your phone and accept the prompt.';
    } else if (offline) {
      el.emptyIcon.classList.add('is-warn');
      el.emptyTitle.textContent = 'Device is offline';
      el.emptyDesc.textContent =
        'Unplug and reconnect your USB cable, or toggle USB debugging off and back on.';
    }

    // Show quick device cards (especially helpful for multiple devices)
    el.deviceCards.hidden = false;
    for (const dev of state.devices) {
      const row = document.createElement('div');
      row.className = 'device-card-row';

      const info = document.createElement('div');
      info.className = 'device-card-info';

      const name = document.createElement('div');
      name.className = 'device-card-name';
      name.textContent = dev.model;

      const meta = document.createElement('div');
      meta.className = 'device-card-meta tabular';
      const dims = dev.screenSize ? ` · ${dev.screenSize.width}×${dev.screenSize.height}` : '';
      const ver = dev.androidVersion ? ` · Android ${dev.androidVersion}` : '';
      meta.textContent = `${dev.connectionType === 'wifi' ? 'Wi-Fi' : 'USB'} · ${dev.friendlyStatus}${ver}${dims}`;

      info.append(name, meta);

      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = dev.state === 'device' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
      actionBtn.textContent = dev.state === 'device' ? 'Connect' : 'Unavailable';
      actionBtn.disabled = dev.state !== 'device';
      actionBtn.addEventListener('click', () => {
        state.selectedSerial = dev.serial;
        connectDevice(dev.serial);
      });

      row.append(info, actionBtn);
      el.deviceCards.appendChild(row);
    }
  }

  async function refreshDevices() {
    const res = await window.axiom.listDevices();
    if (!res.ok) {
      state.lastAdbError = res.error;
      state.devices = [];
    } else {
      state.lastAdbError = null;
      state.devices = res.devices || [];
    }
    updateUI();
  }

  async function connectDevice(serial) {
    const target = serial || state.selectedSerial;
    if (!target) {
      showToast('Select a ready Android device first.', 'error');
      return;
    }
    decoder.reset();
    const res = await window.axiom.connect(target);
    if (!res.ok) {
      const msg = (res.error && res.error.message) || 'Failed to connect to device.';
      showToast(msg, 'error');
      await refreshDevices();
    }
  }

  async function toggleDisplayPower() {
    const nextOn = !state.session.displayPowerOn;
    const res = await window.axiom.setDisplayPower(nextOn);
    if (!res.ok && res.error) {
      showToast(res.error, 'error');
    }
  }

  // =========================================================================
  // M7 Wireless Modal (Go Wireless USB->Wi-Fi, Android 11+ Pair, mDNS, Saved)
  // =========================================================================
  async function openWirelessModal(defaultTab) {
    state.wirelessTab = defaultTab || (state.session.connected && state.session.connectionType === 'usb' ? 'usb' : 'pair');
    const pairedRes = await window.axiom.getPairedDevices();
    state.pairedDevices = (pairedRes && pairedRes.devices) || [];
    renderWirelessModal();
    el.wirelessModal.hidden = false;
    el.wirelessModal.setAttribute('aria-hidden', 'false');
    refreshMdns();
  }

  function closeWirelessModal() {
    el.wirelessModal.hidden = true;
    el.wirelessModal.setAttribute('aria-hidden', 'true');
  }

  async function refreshMdns() {
    const res = await window.axiom.discoverMdns();
    state.mdnsServices = (res && res.services) || [];
    if (!el.wirelessModal.hidden) renderWirelessModal();
  }

  function renderWirelessModal() {
    const usbDevice =
      (state.session.connected && state.session.connectionType === 'usb' && state.session.serial) ||
      (state.devices.find((d) => d.state === 'device' && d.connectionType === 'usb') || {}).serial ||
      null;

    const pairingServices = state.mdnsServices.filter((s) => s.kind === 'pairing');
    const connectServices = state.mdnsServices.filter((s) => s.kind === 'connect' || s.kind === 'tcpip');

    el.wirelessModal.innerHTML = `
      <div class="modal-backdrop" data-action="close-wireless"></div>
      <div class="modal-card modal-card-md" role="dialog" aria-modal="true" aria-labelledby="wireless-title">
        <div class="modal-header">
          <div>
            <h2 id="wireless-title" class="modal-title">Wireless Connection</h2>
            <p class="modal-subtitle">Switch a USB phone to Wi-Fi or pair via Android 11+ Wireless Debugging.</p>
          </div>
          <button type="button" class="icon-btn" data-action="close-wireless" aria-label="Close wireless dialog">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
          </button>
        </div>

        <div class="modal-body">
          <div class="wireless-tabs">
            <button type="button" class="btn btn-sm ${state.wirelessTab === 'usb' ? 'btn-primary' : 'btn-secondary'}" data-wtab="usb">
              Go Wireless (USB → Wi-Fi)
            </button>
            <button type="button" class="btn btn-sm ${state.wirelessTab === 'pair' ? 'btn-primary' : 'btn-secondary'}" data-wtab="pair">
              Android 11+ Pairing
            </button>
            <button type="button" class="btn btn-sm ${state.wirelessTab === 'saved' ? 'btn-primary' : 'btn-secondary'}" data-wtab="saved">
              Paired Devices (${state.pairedDevices.length})
            </button>
          </div>

          ${
            state.wirelessTab === 'usb'
              ? `
            <div class="wireless-card">
              <h3>Switch USB device to Wi-Fi (Android 10 & below, or any USB phone)</h3>
              <p>Enables TCP/IP mode on port 5555, reads your phone's local Wi-Fi IP, and connects wirelessly so you can unplug the USB cable.</p>
              <button type="button" id="btn-do-go-wireless" class="btn btn-primary" ${usbDevice ? '' : 'disabled'}>
                ${usbDevice ? 'Enable Wi-Fi & Connect' : 'Connect a phone via USB first'}
              </button>
            </div>
          `
              : ''
          }

          ${
            state.wirelessTab === 'pair'
              ? `
            <div class="wireless-card">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <h3 style="margin:0;">mDNS Auto-Discovery</h3>
                <button type="button" id="btn-mdns-refresh" class="btn btn-secondary btn-xs">Scan network</button>
              </div>
              <p>On your phone, open <strong>Developer options → Wireless debugging</strong> to broadcast pairing & connect endpoints.</p>
              <div class="mdns-list">
                ${
                  pairingServices.length === 0 && connectServices.length === 0
                    ? `<div class="mdns-sub">No Wireless Debugging broadcasts found yet. You can enter IP & port manually below.</div>`
                    : [
                        ...pairingServices.map(
                          (svc) => `
                          <div class="mdns-row">
                            <div class="mdns-meta">
                              <div class="mdns-title">Pairing endpoint</div>
                              <div class="mdns-sub">${svc.address}</div>
                            </div>
                            <button type="button" class="btn btn-secondary btn-xs" data-fill-pair="${svc.host}|${svc.port}">Use for pairing</button>
                          </div>`
                        ),
                        ...connectServices.map(
                          (svc) => `
                          <div class="mdns-row">
                            <div class="mdns-meta">
                              <div class="mdns-title">Connect endpoint</div>
                              <div class="mdns-sub">${svc.address}</div>
                            </div>
                            <button type="button" class="btn btn-primary btn-xs" data-direct-connect="${svc.address}">Connect</button>
                          </div>`
                        ),
                      ].join('')
                }
              </div>
            </div>

            <div class="wireless-card">
              <h3>Step 1: Pair with pairing code</h3>
              <p>Tap <strong>Pair device with pairing code</strong> on your phone and enter the details below.</p>
              <div class="form-grid-3">
                <div class="field">
                  <label class="field-label" for="pair-host">IP address</label>
                  <input id="pair-host" class="input tabular" type="text" placeholder="192.168.1.42" />
                </div>
                <div class="field">
                  <label class="field-label" for="pair-port">Pairing port</label>
                  <input id="pair-port" class="input tabular" type="number" placeholder="37123" />
                </div>
                <div class="field">
                  <label class="field-label" for="pair-code">6-digit code</label>
                  <input id="pair-code" class="input tabular" type="text" maxlength="6" placeholder="482910" />
                </div>
              </div>
              <button type="button" id="btn-do-pair" class="btn btn-secondary">Pair device</button>
            </div>

            <div class="wireless-card">
              <h3>Step 2: Connect over Wi-Fi</h3>
              <p>Enter the main <strong>IP address & Port</strong> shown on the Wireless debugging screen.</p>
              <div class="form-grid-2">
                <div class="field">
                  <label class="field-label" for="conn-address">IP:Port</label>
                  <input id="conn-address" class="input tabular" type="text" placeholder="192.168.1.42:41289" />
                </div>
                <div class="field" style="justify-content:flex-end;">
                  <button type="button" id="btn-do-wifi-connect" class="btn btn-primary">Connect</button>
                </div>
              </div>
            </div>
          `
              : ''
          }

          ${
            state.wirelessTab === 'saved'
              ? `
            <div class="wireless-card">
              <h3>Remembered wireless devices</h3>
              <p>AXIOM remembers paired devices and can auto-reconnect when a Wi-Fi session drops.</p>
              <div class="paired-list">
                ${
                  state.pairedDevices.length === 0
                    ? `<div class="paired-sub">No paired wireless devices saved yet.</div>`
                    : state.pairedDevices
                        .map(
                          (d) => `
                          <div class="paired-row">
                            <div class="paired-meta">
                              <div class="paired-title">${d.name}</div>
                              <div class="paired-sub">${d.address}</div>
                            </div>
                            <div style="display:flex;gap:6px;">
                              <button type="button" class="btn btn-primary btn-xs" data-direct-connect="${d.address}">Connect</button>
                              <button type="button" class="btn btn-ghost btn-xs" data-forget-paired="${d.address}">Forget</button>
                            </div>
                          </div>`
                        )
                        .join('')
                }
              </div>
            </div>
          `
              : ''
          }

          <div id="wireless-feedback" class="test-banner" hidden></div>
        </div>

        <div class="modal-footer">
          <span class="field-hint">Phone and PC must be on the same Wi-Fi network.</span>
          <button type="button" class="btn btn-secondary" data-action="close-wireless">Close</button>
        </div>
      </div>
    `;

    const feedback = el.wirelessModal.querySelector('#wireless-feedback');
    const setFeedback = (kind, msg) => {
      feedback.hidden = false;
      feedback.className = `test-banner is-${kind}`;
      feedback.textContent = msg;
    };

    el.wirelessModal.querySelectorAll('[data-action="close-wireless"]').forEach((b) => {
      b.addEventListener('click', closeWirelessModal);
    });
    el.wirelessModal.querySelectorAll('[data-wtab]').forEach((b) => {
      b.addEventListener('click', () => {
        state.wirelessTab = b.dataset.wtab;
        renderWirelessModal();
      });
    });

    const goBtn = el.wirelessModal.querySelector('#btn-do-go-wireless');
    if (goBtn) {
      goBtn.addEventListener('click', async () => {
        goBtn.disabled = true;
        goBtn.textContent = 'Switching to Wi-Fi…';
        const res = await window.axiom.goWireless(usbDevice);
        if (res.ok) {
          setFeedback('ok', `Connected wirelessly at ${res.address}. Switching mirror session…`);
          await refreshDevices();
          state.selectedSerial = res.address;
          closeWirelessModal();
          await connectDevice(res.address);
          showToast(`Switched to Wi-Fi (${res.address}). You can unplug USB.`, 'success');
        } else {
          setFeedback('error', res.error || 'Could not enable wireless mode.');
          goBtn.disabled = false;
          goBtn.textContent = 'Enable Wi-Fi & Connect';
        }
      });
    }

    const mdnsBtn = el.wirelessModal.querySelector('#btn-mdns-refresh');
    if (mdnsBtn) {
      mdnsBtn.addEventListener('click', () => refreshMdns());
    }

    el.wirelessModal.querySelectorAll('[data-fill-pair]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [host, port] = btn.dataset.fillPair.split('|');
        const hostEl = el.wirelessModal.querySelector('#pair-host');
        const portEl = el.wirelessModal.querySelector('#pair-port');
        const codeEl = el.wirelessModal.querySelector('#pair-code');
        if (hostEl) hostEl.value = host;
        if (portEl) portEl.value = port;
        if (codeEl) codeEl.focus();
      });
    });

    const pairBtn = el.wirelessModal.querySelector('#btn-do-pair');
    if (pairBtn) {
      pairBtn.addEventListener('click', async () => {
        const host = el.wirelessModal.querySelector('#pair-host').value.trim();
        const port = el.wirelessModal.querySelector('#pair-port').value.trim();
        const pairingCode = el.wirelessModal.querySelector('#pair-code').value.trim();
        pairBtn.disabled = true;
        const res = await window.axiom.pairWireless({ host, port, pairingCode });
        pairBtn.disabled = false;
        if (res.ok) {
          setFeedback('ok', res.message);
          refreshMdns();
        } else {
          setFeedback('error', res.error || 'Pairing failed.');
        }
      });
    }

    const doWifiConnect = async (address) => {
      const res = await window.axiom.connectWireless(address);
      if (res.ok) {
        setFeedback('ok', `Connected to ${res.address}. Starting mirror…`);
        await refreshDevices();
        state.selectedSerial = res.address;
        closeWirelessModal();
        await connectDevice(res.address);
        showToast(`Connected over Wi-Fi (${res.address})`, 'success');
      } else {
        setFeedback('error', res.error || 'Could not connect.');
      }
    };

    const connectBtn = el.wirelessModal.querySelector('#btn-do-wifi-connect');
    if (connectBtn) {
      connectBtn.addEventListener('click', async () => {
        const addr = el.wirelessModal.querySelector('#conn-address').value.trim();
        connectBtn.disabled = true;
        await doWifiConnect(addr);
        connectBtn.disabled = false;
      });
    }

    el.wirelessModal.querySelectorAll('[data-direct-connect]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await doWifiConnect(btn.dataset.directConnect);
        btn.disabled = false;
      });
    });

    el.wirelessModal.querySelectorAll('[data-forget-paired]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await window.axiom.removePairedDevice(btn.dataset.forgetPaired);
        state.pairedDevices = (res && res.devices) || [];
        renderWirelessModal();
      });
    });
  }

  // =========================================================================
  // M6 Drag & Drop Push + APK Install-or-Copy Prompt
  // =========================================================================
  function promptApkAction(filePath, fileName) {
    return new Promise((resolve) => {
      el.apkModal.innerHTML = `
        <div class="modal-backdrop" data-apk="cancel"></div>
        <div class="modal-card modal-card-sm" role="dialog" aria-modal="true" aria-labelledby="apk-title">
          <div class="modal-header">
            <div>
              <h2 id="apk-title" class="modal-title">Android Package Dropped</h2>
              <p class="modal-subtitle">${fileName}</p>
            </div>
            <button type="button" class="icon-btn" data-apk="cancel" aria-label="Cancel">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
            </button>
          </div>
          <div class="modal-body">
            <p style="margin:0;color:var(--ink-secondary);">
              Would you like to install this APK on your phone, or copy it to
              <code>${(state.settings && state.settings.pushFolder) || '/sdcard/Download'}</code>?
            </p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-apk="cancel">Cancel</button>
            <div class="modal-footer-right">
              <button type="button" class="btn btn-secondary" data-apk="copy">Copy file</button>
              <button type="button" class="btn btn-primary" data-apk="install">Install app</button>
            </div>
          </div>
        </div>
      `;
      el.apkModal.hidden = false;
      el.apkModal.setAttribute('aria-hidden', 'false');

      const finish = (choice) => {
        el.apkModal.hidden = true;
        el.apkModal.setAttribute('aria-hidden', 'true');
        resolve(choice);
      };

      el.apkModal.querySelectorAll('[data-apk]').forEach((btn) => {
        btn.addEventListener('click', () => finish(btn.dataset.apk));
      });
    });
  }

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    if (state.session.connected) {
      el.dropOverlay.hidden = false;
    }
  });

  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = state.session.connected ? 'copy' : 'none';
  });

  window.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      el.dropOverlay.hidden = true;
    }
  });

  window.addEventListener('drop', async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    dragDepth = 0;
    el.dropOverlay.hidden = true;

    if (!state.session.connected) {
      showToast('Connect a phone before dropping files.', 'error');
      return;
    }

    const droppedFiles = Array.from(e.dataTransfer.files)
      .map((f) => ({
        name: f.name,
        path: window.axiom.getPathForFile(f),
      }))
      .filter((f) => Boolean(f.path));

    if (droppedFiles.length === 0) return;

    const regularPaths = [];
    const apkFiles = [];
    for (const f of droppedFiles) {
      if (f.name.toLowerCase().endsWith('.apk')) apkFiles.push(f);
      else regularPaths.push(f.path);
    }

    if (!filesPanel.isOpen()) {
      filesPanel.setOpen(true);
    }

    const targetFolder = (state.settings && state.settings.pushFolder) || '/sdcard/Download';

    if (regularPaths.length > 0) {
      window.axiom.pushFiles(regularPaths, targetFolder).then((res) => {
        if (!res.ok && res.error) showToast(res.error, 'error');
      });
    }

    for (const apk of apkFiles) {
      const choice = await promptApkAction(apk.path, apk.name);
      if (choice === 'install') {
        const res = await window.axiom.installApk(apk.path);
        if (res.ok) showToast(`Installed ${apk.name}`, 'success');
        else if (!res.cancelled) showToast(res.error || `Failed to install ${apk.name}`, 'error');
      } else if (choice === 'copy') {
        const res = await window.axiom.pushFiles([apk.path], targetFolder);
        if (!res.ok && res.error) showToast(res.error, 'error');
      }
    }
  });

  // =========================================================================
  // Wire Button & IPC Events
  // =========================================================================
  el.deviceSelect.addEventListener('change', () => {
    state.selectedSerial = el.deviceSelect.value;
    updateUI();
  });

  el.btnConnect.addEventListener('click', () => {
    if (state.session.connected) {
      window.axiom.disconnect();
    } else {
      connectDevice(state.selectedSerial);
    }
  });

  el.btnPin.addEventListener('click', async () => {
    const next = !(state.settings && state.settings.alwaysOnTop);
    const res = await window.axiom.setAlwaysOnTop(next);
    if (res.ok && state.settings) {
      state.settings.alwaysOnTop = res.alwaysOnTop;
      applySettings(state.settings);
    }
  });

  el.btnFullscreen.addEventListener('click', () => window.axiom.toggleFullscreen());
  el.btnWireless.addEventListener('click', () => openWirelessModal());
  el.btnGoWirelessRail.addEventListener('click', () => openWirelessModal('usb'));
  el.btnFiles.addEventListener('click', () => filesPanel.setOpen(!filesPanel.isOpen()));
  el.btnSettings.addEventListener('click', () => {
    if (state.settings) settingsView.open(state.settings);
  });

  document.querySelectorAll('.rail-btn[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.session.connected) {
        window.axiom.pressNav(btn.dataset.nav);
      }
    });
  });

  el.btnScreenOff.addEventListener('click', () => toggleDisplayPower());
  el.btnWakeScreen.addEventListener('click', () => window.axiom.setDisplayPower(true));
  el.btnCancelReconnect.addEventListener('click', () => {
    window.axiom.cancelAutoReconnect();
    el.reconnectBanner.hidden = true;
  });

  el.btnEmptyRefresh.addEventListener('click', () => refreshDevices());
  el.btnEmptyWireless.addEventListener('click', () => openWirelessModal('pair'));
  el.btnEmptyGuide.addEventListener('click', () => onboarding.open());
  el.btnEmptyRestartAdb.addEventListener('click', async () => {
    el.btnEmptyRestartAdb.disabled = true;
    const res = await window.axiom.restartAdb();
    el.btnEmptyRestartAdb.disabled = false;
    if (res.ok) {
      state.lastAdbError = null;
      state.devices = res.devices || [];
      showToast('ADB server restarted', 'success');
      updateUI();
    } else {
      showToast((res.error && res.error.message) || 'Failed to restart ADB', 'error');
    }
  });

  // Main-process IPC subscriptions
  window.axiom.onDevicesChanged((devices) => {
    state.lastAdbError = null;
    state.devices = devices || [];
    updateUI();
  });

  window.axiom.onAdbError((err) => {
    state.lastAdbError = err;
    updateUI();
  });

  window.axiom.onSessionState((session) => {
    const wasConnected = state.session.connected;
    state.session = session;
    if (!session.connected && wasConnected) {
      decoder.reset();
      state.streamWidth = 0;
      state.streamHeight = 0;
    }
    if (session.connected && session.screenWidth && session.screenHeight) {
      inputController.setDeviceSize(session.screenWidth, session.screenHeight);
    }
    filesPanel.onConnectionChanged(session.connected);
    updateUI();
  });

  window.axiom.onVideoSession((session) => {
    decoder.handleSession(session);
  });

  window.axiom.onVideoPacket((packet) => {
    decoder.handlePacket(packet);
  });

  window.axiom.onVideoError(({ message }) => {
    showToast(message || 'Video stream error', 'error');
  });

  window.axiom.onDisplayPower(({ on }) => {
    state.session.displayPowerOn = Boolean(on);
    updateUI();
  });

  window.axiom.onTransferUpdate((update) => {
    filesPanel.handleTransferUpdate(update);
  });

  window.axiom.onWirelessReconnect((status) => {
    if (status.status === 'reconnecting') {
      el.reconnectBanner.hidden = false;
      el.reconnectText.textContent = `Reconnecting to ${status.address} (attempt ${status.attempt}/6)…`;
    } else if (status.status === 'connected') {
      el.reconnectBanner.hidden = true;
      showToast(`Reconnected to ${status.address}`, 'success');
    } else {
      el.reconnectBanner.hidden = true;
      showToast(`Could not auto-reconnect to ${status.address}`, 'error');
    }
  });

  window.axiom.onWindowState(({ fullscreen, alwaysOnTop }) => {
    el.btnFullscreen.classList.toggle('is-active', Boolean(fullscreen));
    el.btnFullscreen.setAttribute('aria-pressed', String(Boolean(fullscreen)));
    if (alwaysOnTop !== undefined) {
      el.btnPin.classList.toggle('is-active', Boolean(alwaysOnTop));
      el.btnPin.setAttribute('aria-pressed', String(Boolean(alwaysOnTop)));
    }
    setTimeout(fitCanvasToStage, 60);
  });

  // Boot sequence
  async function boot() {
    const [settings, session] = await Promise.all([
      window.axiom.getSettings(),
      window.axiom.getSessionState(),
    ]);
    state.session = session;
    applySettings(settings);
    await refreshDevices();

    if (!settings.onboardingCompleted) {
      onboarding.open();
    }
  }

  boot();
})();

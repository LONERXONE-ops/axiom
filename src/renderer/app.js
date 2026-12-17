'use strict';

(function initAxiomApp() {
  const el = {
    app: document.getElementById('app'),
    phoneCutout: document.getElementById('phone-cutout'),
    phoneDragBezel: document.getElementById('phone-drag-bezel'),
    bezelScreenOffBtn: document.getElementById('bezel-screen-off-btn'),
    phoneConnChip: document.getElementById('phone-conn-chip'),
    connIconWifi: document.getElementById('conn-icon-wifi'),
    connIconUsb: document.getElementById('conn-icon-usb'),
    stage: document.getElementById('stage'),
    sideGutter: document.getElementById('side-gutter'),
    logoFloater: document.getElementById('logo-floater'),
    bubblesCluster: document.getElementById('bubbles-cluster'),
    bubConnect: document.getElementById('bub-connect'),
    bubScreenOff: document.getElementById('bub-screen-off'),
    bubFiles: document.getElementById('bub-files'),
    bubWireless: document.getElementById('bub-wireless'),
    devicePickerWrap: document.getElementById('device-picker-wrap'),
    deviceSelect: document.getElementById('device-select'),
    statusDot: document.getElementById('status-dot'),
    statusLabel: document.getElementById('status-label'),
    btnConnect: document.getElementById('btn-connect'),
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
    scalePill: document.getElementById('scale-pill'),
    scalePillText: document.getElementById('scale-pill-text'),
    transferPill: document.getElementById('transfer-pill'),
    transferPillText: document.getElementById('transfer-pill-text'),
    transferPillPct: document.getElementById('transfer-pill-pct'),
    transferPillCancel: document.getElementById('transfer-pill-cancel'),
    wifiQualityHint: document.getElementById('wifi-quality-hint'),
    reconnectBanner: document.getElementById('reconnect-banner'),
    reconnectTitle: document.getElementById('reconnect-title'),
    reconnectText: document.getElementById('reconnect-text'),
    btnCancelReconnect: document.getElementById('btn-cancel-reconnect'),
    filesPanel: document.getElementById('files-panel'),
    filesRefresh: document.getElementById('files-refresh'),
    filesClose: document.getElementById('files-close'),
    tabPhotos: document.getElementById('tab-photos'),
    tabFiles: document.getElementById('tab-files'),
    filesBrowserBar: document.getElementById('files-browser-bar'),
    filesSort: document.getElementById('files-sort'),
    filesSortDir: document.getElementById('files-sort-dir'),
    filesBreadcrumbs: document.getElementById('files-breadcrumbs'),
    photosGrid: document.getElementById('photos-grid'),
    filesList: document.getElementById('files-list'),
    filesHint: document.getElementById('files-hint'),
    transfersTray: document.getElementById('transfers-tray'),
    settingsPanel: document.getElementById('settings-panel'),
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
    bubblesOpen: false,
    settingsOpen: false,
    gutterSide: 'right',
    transparent: true,
    phoneScale: 1.0,
    isDraggingWindow: false,
    ignoreMouse: false,
    lastAdbError: null,
    streamWidth: 0,
    streamHeight: 0,
    wifiQuality: 'good',
    wirelessTab: 'qr',
    wirelessState: { state: 'idle', message: 'Ready for Wi-Fi connection' },
    mdnsStatus: { available: true, message: '' },
    qrDataUrl: '',
    qrServiceName: '',
    mdnsServices: [],
    pairedDevices: [],
    diagnostics: null,
    diagRunning: false,
    reconnecting: false,
  };

  const MIN_PHONE_SCALE = 0.65;
  const MAX_PHONE_SCALE = 1.8;
  let scalePersistTimer = null;
  let scalePillTimer = null;

  function showToast(message, kind = 'info') {
    if (!message) return;
    // Keep toast stack clean and compact inside the phone screen (max 2 visible)
    while (el.toastContainer.children.length >= 2) {
      el.toastContainer.firstElementChild.remove();
    }
    const toast = document.createElement('div');
    toast.className = `toast is-${kind}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('is-leaving');
      setTimeout(() => toast.remove(), 180);
    }, 2800);
  }

  function isAnyModalOpen() {
    return (
      !el.onboardingModal.hidden ||
      !el.wirelessModal.hidden ||
      !el.apkModal.hidden
    );
  }

  // =========================================================================
  // Click-Through Management (transparent desktop areas forward clicks behind)
  // =========================================================================
  function setClickThrough(ignore) {
    if (!state.transparent) return;
    if (state.ignoreMouse === ignore) return;
    state.ignoreMouse = ignore;
    window.axiom.setIgnoreMouseEvents(ignore);
  }

  function isPointInteractive(clientX, clientY) {
    if (isAnyModalOpen() || state.isDraggingWindow) return true;
    const hitEls = document.elementsFromPoint(clientX, clientY);
    for (const node of hitEls) {
      if (!node || !node.classList) continue;
      if (node.classList.contains('phone-cutout')) return true;
      if (node.classList.contains('logo-floater')) return true;
      if (node.classList.contains('bubble-btn') && state.bubblesOpen) return true;
      if (node.classList.contains('files-panel') && filesPanel.isOpen()) return true;
      if (node.classList.contains('settings-panel') && settingsView.isOpen()) return true;
    }
    return false;
  }

  window.addEventListener('mousemove', (e) => {
    if (!state.transparent) return;
    setClickThrough(!isPointInteractive(e.clientX, e.clientY));
  });

  // Immediately disable click-through whenever pointer enters phone or logo
  el.phoneCutout.addEventListener('pointerenter', () => setClickThrough(false));
  el.canvas.addEventListener('pointerenter', () => setClickThrough(false));
  el.logoFloater.addEventListener('pointerenter', () => setClickThrough(false));
  if (el.settingsPanel) el.settingsPanel.addEventListener('pointerenter', () => setClickThrough(false));

  // =========================================================================
  // Deterministic Main-Driven Window Layout (phone size & screen pos invariant)
  // =========================================================================
  function applyGutterSide(side) {
    const next = side === 'left' ? 'left' : 'right';
    state.gutterSide = next;
    el.app.classList.toggle('gutter-left', next === 'left');
    el.app.classList.toggle('gutter-right', next === 'right');
  }

  function applyTransparencyMode(transparent) {
    state.transparent = Boolean(transparent);
    document.body.classList.toggle('is-opaque-fallback', !state.transparent);
    if (!state.transparent) {
      state.ignoreMouse = false;
    }
  }

  function applyLayoutSnapshot(layout) {
    if (!layout || !layout.ok) return;
    if (layout.transparent !== undefined) applyTransparencyMode(layout.transparent);
    if (layout.gutterSide) applyGutterSide(layout.gutterSide);
    el.app.classList.toggle('settings-left', layout.settingsSide === 'left');
    el.app.classList.toggle('settings-right', layout.settingsSide === 'right');
    if (typeof layout.scale === 'number') state.phoneScale = layout.scale;

    if (layout.phoneW > 0 && layout.phoneH > 0) {
      el.phoneCutout.style.width = `${layout.phoneW}px`;
      el.phoneCutout.style.height = `${layout.phoneH}px`;
    }
    if (layout.gutterW > 0 && el.sideGutter) {
      el.sideGutter.style.width = `${layout.gutterW}px`;
    }
    if (layout.canvasW > 0 && layout.canvasH > 0) {
      el.canvas.style.width = `${layout.canvasW}px`;
      el.canvas.style.height = `${layout.canvasH}px`;
    }
  }

  function fitCanvasToStage() {
    if (!state.session.connected) return;
    const w = state.streamWidth || state.session.screenWidth || 0;
    const h = state.streamHeight || state.session.screenHeight || 0;
    if (!w || !h) return;
    const stageRect = el.stage.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height) return;

    const availW = Math.max(160, Math.floor(stageRect.width));
    const availH = Math.max(160, Math.floor(stageRect.height));
    const scale = Math.min(availW / w, availH / h);
    const displayW = Math.max(1, Math.floor(w * scale));
    const displayH = Math.max(1, Math.floor(h * scale));

    el.canvas.style.width = `${displayW}px`;
    el.canvas.style.height = `${displayH}px`;
  }

  async function syncWindowLayout(extra = {}) {
    const res = await window.axiom.applyLayout({
      connected: Boolean(state.session.connected),
      streamWidth: state.streamWidth || state.session.screenWidth || 0,
      streamHeight: state.streamHeight || state.session.screenHeight || 0,
      bubblesOpen: extra.bubblesOpen !== undefined ? extra.bubblesOpen : state.bubblesOpen,
      filesOpen: extra.filesOpen !== undefined ? extra.filesOpen : filesPanel.isOpen(),
      settingsOpen: extra.settingsOpen !== undefined ? extra.settingsOpen : settingsView.isOpen(),
      scale: extra.scale !== undefined ? extra.scale : state.phoneScale,
      persistScale: Boolean(extra.persistScale),
    });
    applyLayoutSnapshot(res);
    return res;
  }

  function showScaleFeedback(scale) {
    if (!el.scalePill || !el.scalePillText) return;
    el.scalePillText.textContent = `${Math.round(scale * 100)}%`;
    el.scalePill.hidden = false;
    clearTimeout(scalePillTimer);
    scalePillTimer = setTimeout(() => {
      el.scalePill.hidden = true;
    }, 950);
  }

  function stepPhoneScale(deltaStep, immediatePersist = false) {
    const next = Math.round(
      Math.max(MIN_PHONE_SCALE, Math.min(MAX_PHONE_SCALE, state.phoneScale + deltaStep)) * 100
    ) / 100;
    if (next === state.phoneScale && !immediatePersist) {
      showScaleFeedback(next);
      return;
    }
    state.phoneScale = next;
    showScaleFeedback(next);
    syncWindowLayout({ scale: next, persistScale: immediatePersist });
    if (!immediatePersist) {
      clearTimeout(scalePersistTimer);
      scalePersistTimer = setTimeout(() => {
        syncWindowLayout({ scale: state.phoneScale, persistScale: true });
      }, 260);
    }
  }

  // Ctrl/Cmd + Scroll wheel scales the phone cutout smoothly and remembers scale
  window.addEventListener(
    'wheel',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || isAnyModalOpen()) return;
      if (!e.target.closest('#phone-cutout') && !e.target.closest('#logo-floater')) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      stepPhoneScale(e.deltaY < 0 ? 0.05 : -0.05);
    },
    { passive: false }
  );

  // Ctrl/Cmd + 0 resets phone scale to 100%
  window.addEventListener('keydown', (e) => {
    const isMac = window.axiom && window.axiom.platform === 'darwin';
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (!mod || e.altKey || e.key !== '0' || isAnyModalOpen()) return;
    const tag = document.activeElement ? document.activeElement.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    e.preventDefault();
    state.phoneScale = 1.0;
    showScaleFeedback(1.0);
    syncWindowLayout({ scale: 1.0, persistScale: true });
  });

  // =========================================================================
  // Hovering Logo Drag vs. Click-to-Toggle Bubbles + Phone Bezel Drag
  // =========================================================================
  function syncBubbleTabIndex() {
    const buttons = el.bubblesCluster.querySelectorAll('.bubble-btn');
    for (const btn of buttons) {
      btn.setAttribute('tabindex', state.bubblesOpen ? '0' : '-1');
    }
  }

  function setBubblesOpen(open) {
    const next = Boolean(open);
    if (state.bubblesOpen === next) return;
    state.bubblesOpen = next;
    el.app.classList.toggle('is-bubbles-open', next);
    el.logoFloater.setAttribute('aria-expanded', String(next));
    el.bubblesCluster.setAttribute('aria-hidden', String(!next));
    syncBubbleTabIndex();
    syncWindowLayout();
  }

  function bindWindowDragSurface(targetEl, options = {}) {
    const threshold = options.threshold !== undefined ? options.threshold : 5;
    let activePointer = null;
    let startX = 0;
    let startY = 0;
    let dragged = false;

    targetEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (options.shouldIgnore && options.shouldIgnore(e)) return;

      activePointer = e.pointerId;
      startX = e.screenX;
      startY = e.screenY;
      dragged = false;
      state.isDraggingWindow = true;
      setClickThrough(false);
      try {
        targetEl.setPointerCapture(e.pointerId);
      } catch (_) {}
      window.axiom.startWindowDrag();
    });

    targetEl.addEventListener('pointermove', (e) => {
      if (activePointer !== e.pointerId) return;
      const dist = Math.hypot(e.screenX - startX, e.screenY - startY);
      if (dist >= threshold) {
        dragged = true;
      }
      if (dragged) {
        window.axiom.moveWindowDrag();
      }
    });

    const finishDrag = (e) => {
      if (activePointer !== e.pointerId) return;
      const wasDragged = dragged;
      activePointer = null;
      dragged = false;
      state.isDraggingWindow = false;
      try {
        if (targetEl.hasPointerCapture(e.pointerId)) {
          targetEl.releasePointerCapture(e.pointerId);
        }
      } catch (_) {}
      window.axiom.endWindowDrag();
      if (!wasDragged && options.onClick) {
        options.onClick();
      }
    };

    targetEl.addEventListener('pointerup', finishDrag);
    targetEl.addEventListener('pointercancel', finishDrag);
  }

  // Logo floater: click toggles bubbles, drag moves window
  bindWindowDragSurface(el.logoFloater, {
    threshold: 5,
    onClick: () => setBubblesOpen(!state.bubblesOpen),
  });

  // Connected phone top bezel: drags window without intercepting canvas touch or bezel wake button
  bindWindowDragSurface(el.phoneDragBezel, {
    threshold: 3,
    shouldIgnore: (e) => Boolean(e.target.closest('button')),
  });

  // Disconnected empty screen background: drags window (ignoring interactive controls inside)
  bindWindowDragSurface(el.emptyState, {
    threshold: 4,
    shouldIgnore: (e) => Boolean(e.target.closest('button, select, input, .device-card-row')),
  });

  // Clicking outside the logo & bubbles collapses open bubbles.
  // If user clicked directly on the live phone canvas, collapse after pointerup so the tap still lands!
  window.addEventListener('pointerdown', (e) => {
    if (!state.bubblesOpen) return;
    if (e.target.closest('#logo-floater') || e.target.closest('#bubbles-cluster')) return;
    if (e.target === el.canvas) {
      window.addEventListener('pointerup', () => setBubblesOpen(false), { once: true });
      return;
    }
    setBubblesOpen(false);
  });

  // =========================================================================
  // Core Subsystems (Decoder, Input, Files, Settings, Onboarding)
  // =========================================================================
  const decoder = new window.AxiomDecoder.AxiomVideoDecoder(el.canvas, {
    onResize: ({ width, height }) => {
      const prevLandscape = state.streamWidth > state.streamHeight;
      const nextLandscape = width > height;
      const firstDimensions = state.streamWidth === 0 || state.streamHeight === 0;
      state.streamWidth = width;
      state.streamHeight = height;
      inputController.setDeviceSize(width, height);
      el.hudRes.textContent = `${width}×${height}`;
      if (firstDimensions || prevLandscape !== nextLandscape) {
        syncWindowLayout();
      } else {
        fitCanvasToStage();
      }
    },
    onStats: ({ fps, latencyMs, quality, width, height }) => {
      if (state.session.connected) {
        if (state.session.connectionType === 'wifi' && quality) {
          state.wifiQuality = quality;
          updateConnectionIcon('wifi', quality, latencyMs);
          el.wifiQualityHint.hidden = quality !== 'poor';
        } else {
          el.wifiQualityHint.hidden = true;
        }
      }
      if (state.settings && state.settings.showStats && state.session.connected) {
        el.hudFps.textContent = `${fps} fps`;
        el.hudLatency.textContent = `${latencyMs} ms`;
        if (width && height) el.hudRes.textContent = `${width}×${height}`;
      }
    },
    onError: (msg) => showToast(msg, 'error'),
  });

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

  const filesPanel = new window.AxiomFilesPanel.AxiomFilesPanel(
    {
      panel: el.filesPanel,
      toggleBtn: el.bubFiles,
      refreshBtn: el.filesRefresh,
      closeBtn: el.filesClose,
      tabPhotos: el.tabPhotos,
      tabFiles: el.tabFiles,
      browserBar: el.filesBrowserBar,
      sortSelect: el.filesSort,
      sortDirBtn: el.filesSortDir,
      breadcrumbs: el.filesBreadcrumbs,
      photosGrid: el.photosGrid,
      list: el.filesList,
      hint: el.filesHint,
      transfers: el.transfersTray,
    },
    {
      isConnected: () => state.session.connected,
      onToast: showToast,
    }
  );

  const origSetFilesOpen = filesPanel.setOpen.bind(filesPanel);
  filesPanel.setOpen = (open) => {
    if (open && state.settingsOpen) {
      window.axiom.closeSettingsWindow();
    }
    origSetFilesOpen(open);
    syncWindowLayout();
  };

  const settingsView = {
    isOpen: () => state.settingsOpen,
    open: async () => {
      if (filesPanel.isOpen()) {
        origSetFilesOpen(false);
        await syncWindowLayout({ filesOpen: false });
      }
      await window.axiom.openSettingsWindow();
    },
    close: async () => {
      await window.axiom.closeSettingsWindow();
    },
    toggle: async () => {
      if (state.settingsOpen) {
        await window.axiom.closeSettingsWindow();
      } else {
        await settingsView.open();
      }
    },
  };

  const onboarding = new window.AxiomOnboarding.AxiomOnboarding(el.onboardingModal, {
    onComplete: (updated) => applySettings(updated),
    onDeviceReady: (serial) => {
      state.selectedSerial = serial;
      connectDevice(serial);
    },
  });

  const origOnboardingOpen = onboarding.open.bind(onboarding);
  onboarding.open = () => {
    setClickThrough(false);
    setBubblesOpen(false);
    origOnboardingOpen();
  };

  function applySettings(settings) {
    state.settings = settings;
    const pinned = Boolean(settings.alwaysOnTop);
    document.querySelectorAll('[data-bubble="pin"]').forEach((btn) => {
      btn.classList.toggle('is-active', pinned);
      btn.setAttribute('aria-pressed', String(pinned));
    });
    el.statsHud.hidden = !(settings.showStats && state.session.connected);
    el.dropTargetLabel.textContent = settings.pushFolder || '/sdcard/Download';
    updateBubbleTooltips();
  }

  function updateBubbleTooltips() {
    if (!state.settings || !state.settings.shortcuts) return;
    const sc = state.settings.shortcuts;
    const fmt = window.AxiomInput.formatShortcutForDisplay;
    document.querySelectorAll('.bubble-btn[data-nav]').forEach((btn) => {
      const action = btn.dataset.nav;
      const base = btn.dataset.label || action;
      btn.title = sc[action] ? `${base} (${fmt(sc[action])})` : base;
    });
    el.bubScreenOff.title = sc.screenOff
      ? `Screen-off (${fmt(sc.screenOff)})`
      : 'Screen-off';
  }

  function updateConnectionIcon(type, quality = 'good', latencyMs = null) {
    const isWifi = type === 'wifi';
    // Use toggleAttribute on SVGElement (`.hidden` is HTMLElement-only and does not remove SVG hidden attr!)
    if (el.connIconWifi) el.connIconWifi.toggleAttribute('hidden', !isWifi);
    if (el.connIconUsb) el.connIconUsb.toggleAttribute('hidden', isWifi);
    el.phoneConnChip.classList.remove('quality-good', 'quality-fair', 'quality-poor');
    if (isWifi) {
      const q = quality === 'poor' || quality === 'fair' ? quality : 'good';
      el.phoneConnChip.classList.add(`quality-${q}`);
      const qLabel = q === 'poor' ? 'Poor' : q === 'fair' ? 'Fair' : 'Good';
      const lat = typeof latencyMs === 'number' && latencyMs > 0 ? ` · ${latencyMs} ms` : '';
      const tip = `Wi-Fi · ${qLabel}${lat}`;
      el.phoneConnChip.title = tip;
      el.phoneConnChip.setAttribute('aria-label', tip);
    } else {
      el.phoneConnChip.title = 'Connected via USB';
      el.phoneConnChip.setAttribute('aria-label', 'Connected via USB');
    }
  }

  function updateUI() {
    const s = state.session;
    el.app.classList.toggle('is-connected', s.connected);

    // Populate multi-device selector
    el.deviceSelect.innerHTML = '';
    if (state.devices.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No device detected';
      el.deviceSelect.appendChild(opt);
      el.devicePickerWrap.hidden = true;
    } else {
      for (const dev of state.devices) {
        const opt = document.createElement('option');
        opt.value = dev.serial;
        const tag = dev.connectionBadge || (dev.connectionType === 'wifi' ? 'Wi-Fi' : 'USB');
        const suffix = dev.state === 'device' ? tag : dev.friendlyStatus;
        opt.textContent = `${dev.model} (${suffix})`;
        el.deviceSelect.appendChild(opt);
      }
      if (!state.devices.some((d) => d.serial === state.selectedSerial)) {
        const firstReady = state.devices.find((d) => d.state === 'device') || state.devices[0];
        state.selectedSerial = firstReady.serial;
      }
      el.deviceSelect.value = state.selectedSerial;
      el.devicePickerWrap.hidden = state.devices.length <= 1;
    }

    const activeDevice = state.devices.find((d) => d.serial === state.selectedSerial);

    // Status & Connect buttons
    el.statusDot.className = 'status-dot';
    let canConnect = false;
    if (s.connected) {
      el.statusDot.classList.add('is-connected');
      el.statusLabel.textContent = s.deviceName || 'Connected';
      el.phoneConnChip.hidden = false;
      updateConnectionIcon(s.connectionType, state.wifiQuality);
    } else if (s.connecting) {
      el.statusDot.classList.add('is-warn');
      el.statusLabel.textContent = 'Connecting…';
      el.phoneConnChip.hidden = true;
      el.btnConnect.textContent = 'Connecting…';
      el.btnConnect.disabled = true;
    } else if (state.lastAdbError && state.lastAdbError.code === 'ADB_CONFLICT') {
      el.statusDot.classList.add('is-error');
      el.statusLabel.textContent = 'ADB conflict';
      el.phoneConnChip.hidden = true;
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.disabled = true;
    } else if (activeDevice) {
      el.phoneConnChip.hidden = true;
      if (activeDevice.state === 'device') {
        el.statusDot.classList.add('is-ready');
        el.statusLabel.textContent = 'Ready';
        canConnect = true;
      } else {
        el.statusDot.classList.add('is-warn');
        el.statusLabel.textContent = activeDevice.friendlyStatus;
      }
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.disabled = !canConnect;
    } else {
      el.statusDot.classList.add('is-idle');
      el.statusLabel.textContent = 'No device';
      el.phoneConnChip.hidden = true;
      el.btnConnect.textContent = 'Connect';
      el.btnConnect.disabled = true;
    }

    // Disconnected Connect bubble
    el.bubConnect.disabled = !canConnect;
    el.bubConnect.classList.toggle('is-active', canConnect);

    // Active toggle bubbles (Screen-off, Wireless connected, Files open)
    const screenOffActive = s.connected && !s.displayPowerOn;
    el.bubScreenOff.classList.toggle('is-active', screenOffActive);
    el.bubScreenOff.setAttribute('aria-pressed', String(screenOffActive));
    if (el.bezelScreenOffBtn) {
      el.bezelScreenOffBtn.hidden = !screenOffActive;
    }

    const wifiActive = s.connected && s.connectionType === 'wifi';
    el.bubWireless.classList.toggle('is-active', wifiActive);
    el.bubWireless.setAttribute('aria-pressed', String(wifiActive));

    // Stage visibility (keep phone layout intact during Wi-Fi auto-reconnect!)
    const showMirrorStage = s.connected || state.reconnecting;
    el.canvasFrame.hidden = !showMirrorStage;
    el.emptyState.hidden = showMirrorStage;
    el.statsHud.hidden = !(s.connected && state.settings && state.settings.showStats);
    if (!s.connected || s.connectionType !== 'wifi') {
      el.wifiQualityHint.hidden = true;
    }

    if (!showMirrorStage) {
      renderEmptyState();
    } else {
      fitCanvasToStage();
    }
  }

  function renderEmptyState() {
    el.btnEmptyRestartAdb.hidden = true;
    el.emptyIcon.className = 'empty-logo-ring';
    el.deviceCards.innerHTML = '';
    el.deviceCards.hidden = true;

    if (state.session.connecting) {
      el.emptyTitle.textContent = 'Connecting…';
      el.emptyDesc.textContent = 'Starting display stream and control channel.';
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
      el.emptyTitle.textContent = 'Connect a phone';
      el.emptyDesc.textContent =
        'Plug in via USB with USB debugging enabled, or connect over Wi-Fi.';
      return;
    }

    const readyDevices = state.devices.filter((d) => d.state === 'device');
    const unauth = state.devices.find((d) => d.state === 'unauthorized');
    const offline = state.devices.find((d) => d.state === 'offline');

    if (readyDevices.length > 0) {
      el.emptyTitle.textContent =
        readyDevices.length > 1 ? 'Choose a device' : readyDevices[0].model;
      el.emptyDesc.textContent =
        readyDevices.length > 1
          ? 'Multiple devices detected. Select one and press Connect.'
          : 'Press Connect to mirror and control your phone.';
    } else if (unauth) {
      el.emptyIcon.classList.add('is-warn');
      el.emptyTitle.textContent = 'Tap "Allow" on your phone';
      el.emptyDesc.textContent = 'Unlock your phone and accept the USB debugging prompt.';
    } else if (offline) {
      el.emptyIcon.classList.add('is-warn');
      el.emptyTitle.textContent = 'Device is offline';
      el.emptyDesc.textContent = 'Reconnect your USB cable or toggle USB debugging.';
    }

    el.deviceCards.hidden = false;
    for (const dev of state.devices) {
      const row = document.createElement('div');
      row.className = `device-card-row ${dev.serial === state.selectedSerial ? 'is-selected' : ''}`;
      row.addEventListener('click', () => {
        state.selectedSerial = dev.serial;
        updateUI();
      });

      const info = document.createElement('div');
      info.className = 'device-card-info';

      const name = document.createElement('div');
      name.className = 'device-card-name';
      name.textContent = dev.model;

      const meta = document.createElement('div');
      meta.className = 'device-card-meta tabular';
      const dims = dev.screenSize ? ` · ${dev.screenSize.width}×${dev.screenSize.height}` : '';
      const ver = dev.androidVersion ? ` · Android ${dev.androidVersion}` : '';
      const badge = dev.connectionBadge || (dev.connectionType === 'wifi' ? 'Wi-Fi' : 'USB');
      meta.textContent = `${badge} · ${dev.friendlyStatus}${ver}${dims}`;

      info.append(name, meta);
      row.appendChild(info);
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
    } else if (res.ok && nextOn) {
      showToast('Phone screen on', 'info');
    }
  }

  // =========================================================================
  // Part 2: Complete 4-Method Wireless Panel (QR / Code / USB / Manual + Saved + Diagnostics)
  // =========================================================================
  function formatRelativeTime(ts) {
    if (!ts) return 'Never';
    const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (sec < 60) return 'Just now';
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
  }

  async function openWirelessModal(defaultTab) {
    setClickThrough(false);
    setBubblesOpen(false);
    const [mdnsStatus, pairedRes, wsState] = await Promise.all([
      window.axiom.checkMdns(),
      window.axiom.getPairedDevices(),
      window.axiom.getWirelessState(),
    ]);
    state.mdnsStatus = mdnsStatus || { available: false, message: '' };
    state.pairedDevices = (pairedRes && pairedRes.devices) || [];
    state.wirelessState = wsState || { state: 'idle', message: '' };
    state.diagnostics = null;

    if (defaultTab) {
      state.wirelessTab = defaultTab;
    } else if (state.session.connected && state.session.connectionType === 'usb') {
      state.wirelessTab = 'usb';
    } else if (state.mdnsStatus.available) {
      state.wirelessTab = 'qr';
    } else {
      state.wirelessTab = 'code';
    }

    el.wirelessModal.hidden = false;
    el.wirelessModal.setAttribute('aria-hidden', 'false');
    renderWirelessModal();

    if (state.mdnsStatus.available) {
      refreshMdns();
      if (state.wirelessTab === 'qr') {
        startQrFlow();
      }
    }
  }

  function closeWirelessModal() {
    window.axiom.cancelQrPairing();
    state.qrDataUrl = '';
    el.wirelessModal.hidden = true;
    el.wirelessModal.setAttribute('aria-hidden', 'true');
  }

  async function startQrFlow() {
    if (!state.mdnsStatus.available) return;
    state.qrDataUrl = '';
    renderWirelessModal();
    const res = await window.axiom.startQrPairing();
    if (res && res.ok) {
      state.qrDataUrl = res.qrDataUrl;
      state.qrServiceName = res.serviceName;
    } else if (res && res.error) {
      showToast(res.error, 'error');
    }
    if (!el.wirelessModal.hidden) renderWirelessModal();
  }

  async function refreshMdns() {
    if (!state.mdnsStatus.available) return;
    const res = await window.axiom.discoverMdns();
    state.mdnsServices = (res && res.services) || [];
    if (!el.wirelessModal.hidden) renderWirelessModal();
  }

  function renderWirelessModal() {
    const usbDeviceObj = state.devices.find(
      (d) => d.state === 'device' && (d.usbSerial || d.connectionType === 'usb')
    );
    const usbSerial =
      (state.session.connected && state.session.connectionType === 'usb' && state.session.serial) ||
      (usbDeviceObj && (usbDeviceObj.usbSerial || usbDeviceObj.serial)) ||
      null;

    const ws = state.wirelessState || { state: 'idle', message: '' };
    const mdnsOk = Boolean(state.mdnsStatus && state.mdnsStatus.available);
    const connectServices = state.mdnsServices.filter((s) => s.kind === 'connect' || s.kind === 'tcpip');
    const pairingServices = state.mdnsServices.filter((s) => s.kind === 'pairing');

    const tabs = [
      ...(mdnsOk ? [{ id: 'qr', label: 'QR' }] : []),
      { id: 'code', label: 'Code' },
      { id: 'usb', label: 'Via USB' },
      { id: 'manual', label: 'Manual' },
      { id: 'check', label: 'Check' },
    ];

    if (!mdnsOk && state.wirelessTab === 'qr') {
      state.wirelessTab = 'code';
    }

    el.wirelessModal.innerHTML = `
      <div class="modal-backdrop" data-action="close-wireless"></div>
      <div class="modal-card modal-card-md" role="dialog" aria-modal="true" aria-labelledby="wireless-title">
        <div class="modal-header">
          <div>
            <h2 id="wireless-title" class="modal-title">Wireless</h2>
            <p class="modal-subtitle">Android 11+ QR/Code or Android 10 & below via USB.</p>
          </div>
          <button type="button" class="icon-btn" data-action="close-wireless" aria-label="Close wireless panel">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
          </button>
        </div>

        <div class="modal-body">
          <!-- Explicit Wireless State Machine Banner -->
          <div class="wireless-state-bar is-${ws.state || 'idle'}">
            <span class="state-badge">${ws.state || 'idle'}</span>
            <span>${ws.message || 'Ready for Wi-Fi connection'}</span>
          </div>

          ${
            !mdnsOk
              ? `<div class="test-banner is-warn" style="margin-bottom:10px;">${state.mdnsStatus.message || 'mDNS unavailable — Code, USB, and Manual modes remain available.'}</div>`
              : ''
          }

          <div class="wireless-tabs">
            ${tabs
              .map(
                (t) => `<button type="button" class="btn btn-xs ${
                  state.wirelessTab === t.id ? 'btn-primary' : 'btn-secondary'
                }" data-wtab="${t.id}">${t.label}</button>`
              )
              .join('')}
          </div>

          ${
            state.wirelessTab === 'qr' && mdnsOk
              ? `<div class="wireless-card">
                  <h3>QR Pairing (Android 11+)</h3>
                  <div class="qr-frame">
                    ${
                      state.qrDataUrl
                        ? `<img class="qr-img" src="${state.qrDataUrl}" alt="Android Wireless Debugging QR code" />`
                        : `<span class="spinner" aria-hidden="true"></span><span class="field-hint">Generating QR code…</span>`
                    }
                    <ol class="qr-steps">
                      <li>On phone: <strong>Developer options → Wireless debugging</strong></li>
                      <li>Tap <strong>Pair device with QR code</strong> and scan above</li>
                      <li>AXIOM pairs and connects automatically</li>
                    </ol>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button type="button" id="btn-qr-regen" class="btn btn-secondary btn-xs" style="flex:1;">New QR</button>
                    <button type="button" id="btn-qr-cancel" class="btn btn-ghost btn-xs">Cancel</button>
                  </div>
                </div>`
              : ''
          }

          ${
            state.wirelessTab === 'code'
              ? `<div class="wireless-card">
                  <h3>Pair with 6-digit code (Android 11+)</h3>
                  <p>Tap <strong>Pair device with pairing code</strong> in Wireless debugging.</p>
                  ${
                    mdnsOk && pairingServices.length > 0
                      ? `<div class="mdns-list" style="margin-bottom:8px;">
                          ${pairingServices
                            .map(
                              (svc) => `<div class="mdns-row">
                                <div class="mdns-meta"><div class="mdns-title">Detected pairing</div><div class="mdns-sub">${svc.address}</div></div>
                                <button type="button" class="btn btn-secondary btn-xs" data-fill-pair="${svc.address}">Fill</button>
                              </div>`
                            )
                            .join('')}
                        </div>`
                      : ''
                  }
                  <div class="form-grid-2">
                    <div class="field">
                      <label class="field-label" for="pair-endpoint">IP:Port</label>
                      <input id="pair-endpoint" class="input tabular" type="text" placeholder="192.168.1.42:37123" />
                    </div>
                    <div class="field">
                      <label class="field-label" for="pair-code">6-digit code</label>
                      <input id="pair-code" class="input tabular" type="text" maxlength="6" placeholder="482910" />
                    </div>
                  </div>
                  <button type="button" id="btn-do-pair" class="btn btn-primary btn-block">Pair &amp; Connect</button>
                </div>`
              : ''
          }

          ${
            state.wirelessTab === 'usb'
              ? `<div class="wireless-card">
                  <h3>Switch via USB (Android 10 &amp; below, or any USB phone)</h3>
                  <p>Reads your phone's Wi-Fi IP, enables TCP/IP port 5555, connects, and switches the mirror session to Wi-Fi so you can unplug.</p>
                  <button type="button" id="btn-do-go-wireless" class="btn btn-primary btn-block" ${usbSerial ? '' : 'disabled'}>
                    ${usbSerial ? 'Switch USB Phone to Wi-Fi' : 'Plug in a phone via USB first'}
                  </button>
                </div>`
              : ''
          }

          ${
            state.wirelessTab === 'manual'
              ? `<div class="wireless-card">
                  <h3>Manual IP:Port Connect</h3>
                  <p>Enter the IP address and port shown on the Wireless debugging screen (or port 5555 for TCP/IP).</p>
                  <div class="form-grid-2">
                    <div class="field">
                      <label class="field-label" for="conn-address">IP:Port</label>
                      <input id="conn-address" class="input tabular" type="text" placeholder="192.168.1.42:41289" />
                    </div>
                    <div class="field" style="justify-content:flex-end;">
                      <button type="button" id="btn-do-wifi-connect" class="btn btn-primary">Connect</button>
                    </div>
                  </div>
                  ${
                    mdnsOk && connectServices.length > 0
                      ? `<div class="mdns-list">
                          ${connectServices
                            .map(
                              (svc) => `<div class="mdns-row">
                                <div class="mdns-meta"><div class="mdns-title">Discovered</div><div class="mdns-sub">${svc.address}</div></div>
                                <button type="button" class="btn btn-primary btn-xs" data-direct-connect="${svc.address}">Connect</button>
                              </div>`
                            )
                            .join('')}
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          }

          ${
            state.wirelessTab === 'check'
              ? `<div class="wireless-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                    <h3 style="margin:0;">Wireless Diagnostics</h3>
                    <button type="button" id="btn-run-diag" class="btn btn-primary btn-xs" ${state.diagRunning ? 'disabled' : ''}>
                      ${state.diagRunning ? 'Checking…' : 'Wireless check'}
                    </button>
                  </div>
                  <p>Checks ADB mDNS, shared PC/phone subnet, and target TCP port reachability.</p>
                  ${
                    state.diagnostics
                      ? `<div class="diag-list">
                          ${state.diagnostics.checks
                            .map(
                              (c) => `<div class="diag-row ${c.ok ? '' : 'is-fail'}">
                                <div class="diag-head"><span>${c.label}</span><span>${c.ok ? 'PASS' : 'FAIL'}</span></div>
                                <div class="diag-detail">${c.detail}</div>
                              </div>`
                            )
                            .join('')}
                        </div>
                        <button type="button" id="btn-copy-diag" class="btn btn-secondary btn-xs btn-block">Copy diagnostics</button>`
                      : `<div class="field-hint">Click "Wireless check" to inspect your network.</div>`
                  }
                </div>`
              : ''
          }

          <!-- Saved Devices (always accessible below tabs) -->
          <div class="wireless-card">
            <h3>Saved Devices (${state.pairedDevices.length})</h3>
            <div class="paired-list">
              ${
                state.pairedDevices.length === 0
                  ? `<div class="paired-sub">No saved Wi-Fi devices yet.</div>`
                  : state.pairedDevices
                      .map((d) => {
                        const isOnline = state.devices.some(
                          (dev) =>
                            dev.state === 'device' &&
                            (dev.wifiSerial === d.address ||
                              dev.serial === d.address ||
                              (d.hardwareSerial && dev.hardwareSerial === d.hardwareSerial))
                        );
                        return `<div class="paired-row">
                          <div class="paired-meta">
                            <div class="paired-title"><span class="paired-dot ${isOnline ? 'is-online' : ''}" aria-hidden="true"></span>${d.name}</div>
                            <div class="paired-sub">${d.address} · ${formatRelativeTime(d.lastConnected)}</div>
                          </div>
                          <div style="display:flex;gap:5px;">
                            <button type="button" class="btn btn-primary btn-xs" data-reconnect-saved="${d.id || d.address}">Reconnect</button>
                            <button type="button" class="btn btn-ghost btn-xs" data-forget-paired="${d.id || d.address}">Forget</button>
                          </div>
                        </div>`;
                      })
                      .join('')
              }
            </div>
          </div>

          <p class="security-note">Security: Avoid enabling wireless debugging on public or untrusted Wi-Fi networks.</p>
        </div>

        <div class="modal-footer">
          <span class="field-hint">Phone &amp; PC must share Wi-Fi.</span>
          <button type="button" class="btn btn-secondary btn-sm" data-action="close-wireless">Close</button>
        </div>
      </div>
    `;

    el.wirelessModal.querySelectorAll('[data-action="close-wireless"]').forEach((b) =>
      b.addEventListener('click', closeWirelessModal)
    );
    el.wirelessModal.querySelectorAll('[data-wtab]').forEach((b) =>
      b.addEventListener('click', () => {
        const nextTab = b.dataset.wtab;
        if (state.wirelessTab === 'qr' && nextTab !== 'qr') {
          window.axiom.cancelQrPairing();
        }
        state.wirelessTab = nextTab;
        renderWirelessModal();
        if (nextTab === 'qr' && mdnsOk) startQrFlow();
        if (nextTab === 'check' && !state.diagnostics) runDiagNow(usbSerial);
      })
    );

    const qrRegen = el.wirelessModal.querySelector('#btn-qr-regen');
    if (qrRegen) qrRegen.addEventListener('click', () => startQrFlow());
    const qrCancel = el.wirelessModal.querySelector('#btn-qr-cancel');
    if (qrCancel) {
      qrCancel.addEventListener('click', () => {
        window.axiom.cancelQrPairing();
        state.qrDataUrl = '';
        renderWirelessModal();
      });
    }

    el.wirelessModal.querySelectorAll('[data-fill-pair]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const ep = el.wirelessModal.querySelector('#pair-endpoint');
        const code = el.wirelessModal.querySelector('#pair-code');
        if (ep) ep.value = btn.dataset.fillPair;
        if (code) code.focus();
      })
    );

    const pairBtn = el.wirelessModal.querySelector('#btn-do-pair');
    if (pairBtn) {
      pairBtn.addEventListener('click', async () => {
        const endpoint = el.wirelessModal.querySelector('#pair-endpoint').value.trim();
        const pairingCode = el.wirelessModal.querySelector('#pair-code').value.trim();
        pairBtn.disabled = true;
        const res = await window.axiom.pairWireless({ address: endpoint, pairingCode });
        pairBtn.disabled = false;
        if (res.ok && res.autoConnected) {
          await refreshDevices();
          closeWirelessModal();
          showToast(`Paired & connected over Wi-Fi (${res.address})`, 'success');
        } else if (res.ok) {
          showToast(res.message || 'Paired! Enter connect IP:port in Manual.', 'success');
          state.wirelessTab = 'manual';
          renderWirelessModal();
        } else {
          showToast(res.error || 'Pairing failed.', 'error');
        }
      });
    }

    const goBtn = el.wirelessModal.querySelector('#btn-do-go-wireless');
    if (goBtn) {
      goBtn.addEventListener('click', async () => {
        goBtn.disabled = true;
        goBtn.textContent = 'Switching to Wi-Fi…';
        const res = await window.axiom.goWireless(usbSerial);
        if (res.ok) {
          await refreshDevices();
          closeWirelessModal();
          showToast(`Switched to Wi-Fi (${res.address}) — you can unplug USB now.`, 'success');
        } else {
          showToast(res.error || 'Could not switch to Wi-Fi.', 'error');
          goBtn.disabled = false;
          goBtn.textContent = 'Switch USB Phone to Wi-Fi';
        }
      });
    }

    const doManualConnect = async (address) => {
      const res = await window.axiom.connectWireless(address);
      if (res.ok) {
        await refreshDevices();
        state.selectedSerial = res.address;
        closeWirelessModal();
        await connectDevice(res.address);
        showToast(`Connected over Wi-Fi (${res.address})`, 'success');
      } else {
        showToast(res.error || 'Could not connect.', 'error');
      }
    };

    const connectBtn = el.wirelessModal.querySelector('#btn-do-wifi-connect');
    if (connectBtn) {
      connectBtn.addEventListener('click', async () => {
        const addr = el.wirelessModal.querySelector('#conn-address').value.trim();
        connectBtn.disabled = true;
        await doManualConnect(addr);
        connectBtn.disabled = false;
      });
    }

    el.wirelessModal.querySelectorAll('[data-direct-connect]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await doManualConnect(btn.dataset.directConnect);
        btn.disabled = false;
      })
    );

    el.wirelessModal.querySelectorAll('[data-reconnect-saved]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await window.axiom.reconnectSavedWireless(btn.dataset.reconnectSaved);
        btn.disabled = false;
        if (res.ok) {
          await refreshDevices();
          closeWirelessModal();
          showToast(`Reconnected over Wi-Fi (${res.address})`, 'success');
        } else {
          showToast(res.error || 'Could not reconnect.', 'error');
        }
      })
    );

    el.wirelessModal.querySelectorAll('[data-forget-paired]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const res = await window.axiom.removePairedDevice(btn.dataset.forgetPaired);
        state.pairedDevices = (res && res.devices) || [];
        renderWirelessModal();
      })
    );

    const runDiagBtn = el.wirelessModal.querySelector('#btn-run-diag');
    if (runDiagBtn) runDiagBtn.addEventListener('click', () => runDiagNow(usbSerial));

    const copyDiagBtn = el.wirelessModal.querySelector('#btn-copy-diag');
    if (copyDiagBtn && state.diagnostics) {
      copyDiagBtn.addEventListener('click', async () => {
        await window.axiom.copyTextToClipboard(state.diagnostics.reportText);
        showToast('Diagnostics copied to clipboard', 'success');
      });
    }
  }

  async function runDiagNow(usbSerial) {
    state.diagRunning = true;
    renderWirelessModal();
    const res = await window.axiom.runWirelessDiagnostics({
      targetAddress:
        (state.session.connectionType === 'wifi' && state.session.serial) ||
        (state.pairedDevices[0] && state.pairedDevices[0].address) ||
        '',
      usbSerial: usbSerial || '',
    });
    state.diagRunning = false;
    state.diagnostics = res && res.ok ? res : null;
    if (!el.wirelessModal.hidden) renderWirelessModal();
  }

  // =========================================================================
  // M6 Drag & Drop Push + APK Prompt
  // =========================================================================
  function promptApkAction(filePath, fileName) {
    setClickThrough(false);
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
              Install this APK on your phone, or copy it to
              <code>${(state.settings && state.settings.pushFolder) || '/sdcard/Download'}</code>?
            </p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost btn-sm" data-apk="cancel">Cancel</button>
            <div class="modal-footer-right">
              <button type="button" class="btn btn-secondary btn-sm" data-apk="copy">Copy</button>
              <button type="button" class="btn btn-primary btn-sm" data-apk="install">Install</button>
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
      el.apkModal.querySelectorAll('[data-apk]').forEach((btn) =>
        btn.addEventListener('click', () => finish(btn.dataset.apk))
      );
    });
  }

  let dragDepth = 0;
  let activeTransferPillId = null;
  if (el.transferPillCancel) {
    el.transferPillCancel.addEventListener('click', () => {
      if (activeTransferPillId) window.axiom.cancelTransfer(activeTransferPillId);
    });
  }

  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    setClickThrough(false);
    dragDepth++;
    if (state.session.connected) {
      const targetDir =
        e.target && e.target.closest && e.target.closest('#files-panel') && filesPanel.activeTab === 'files'
          ? filesPanel.currentPath
          : (state.settings && state.settings.pushFolder) || '/sdcard/Download';
      el.dropTargetLabel.textContent = targetDir;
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
    if (dragDepth === 0) el.dropOverlay.hidden = true;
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

    const droppedRaw = Array.from(e.dataTransfer.files);
    const regularPaths = [];
    const blobFiles = [];
    const apkFiles = [];

    for (const f of droppedRaw) {
      const p = window.axiom.getPathForFile(f);
      if (p) {
        if (f.name.toLowerCase().endsWith('.apk')) apkFiles.push({ name: f.name, path: p });
        else regularPaths.push(p);
      } else {
        blobFiles.push(f);
      }
    }

    const droppedOnFilesList =
      Boolean(e.target && e.target.closest && e.target.closest('#files-panel') && filesPanel.activeTab === 'files');
    const targetFolder = droppedOnFilesList
      ? filesPanel.currentPath
      : (state.settings && state.settings.pushFolder) || '/sdcard/Download';

    if (regularPaths.length > 0) {
      window.axiom.pushFiles(regularPaths, targetFolder).then((res) => {
        if (!res.ok && res.error) showToast(res.error, 'error');
      });
    }
    for (const blob of blobFiles) {
      try {
        const arrBuf = await blob.arrayBuffer();
        const res = await window.axiom.pushBuffer(
          blob.name || `image-${Date.now()}.png`,
          new Uint8Array(arrBuf),
          targetFolder
        );
        if (!res.ok && res.error) showToast(res.error, 'error');
      } catch (err) {
        showToast(err.message || 'Could not send dropped file.', 'error');
      }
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
  // Wire Bubble & Button Actions
  // =========================================================================
  document.querySelectorAll('.bubble-btn[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.session.connected) window.axiom.pressNav(btn.dataset.nav);
    });
  });

  document.querySelectorAll('.bubble-btn[data-bubble]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.bubble;
      if (action === 'connect') {
        setBubblesOpen(false);
        connectDevice(state.selectedSerial);
      } else if (action === 'disconnect') {
        setBubblesOpen(false);
        await window.axiom.disconnect();
      } else if (action === 'screenOff') {
        await toggleDisplayPower();
      } else if (action === 'files') {
        filesPanel.setOpen(!filesPanel.isOpen());
      } else if (action === 'wireless') {
        openWirelessModal();
      } else if (action === 'settings') {
        await settingsView.toggle();
      } else if (action === 'pin') {
        const next = !(state.settings && state.settings.alwaysOnTop);
        const res = await window.axiom.setAlwaysOnTop(next);
        if (res.ok && state.settings) {
          state.settings.alwaysOnTop = res.alwaysOnTop;
          applySettings(state.settings);
        }
      } else if (action === 'minimize') {
        setBubblesOpen(false);
        window.axiom.windowMinimize();
      } else if (action === 'close') {
        await window.axiom.windowClose();
      }
    });
  });

  el.deviceSelect.addEventListener('change', () => {
    state.selectedSerial = el.deviceSelect.value;
    updateUI();
  });
  el.btnConnect.addEventListener('click', () => connectDevice(state.selectedSerial));
  if (el.bezelScreenOffBtn) {
    el.bezelScreenOffBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.axiom.setDisplayPower(true);
    });
  }
  el.btnCancelReconnect.addEventListener('click', async () => {
    state.reconnecting = false;
    el.reconnectBanner.hidden = true;
    await window.axiom.cancelAutoReconnect();
    await window.axiom.disconnect();
    updateUI();
  });
  el.btnEmptyRefresh.addEventListener('click', () => refreshDevices());
  el.btnEmptyWireless.addEventListener('click', () => openWirelessModal());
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

    if (session.connected && !wasConnected) {
      setBubblesOpen(false);
      // Only seed input size if video:session has not already delivered exact videoSize
      if (!state.streamWidth && session.screenWidth && session.screenHeight) {
        inputController.setDeviceSize(session.screenWidth, session.screenHeight);
      }
      filesPanel.onConnectionChanged(true);
      updateUI();
      syncWindowLayout();
      return;
    }

    if (!session.connected && wasConnected) {
      decoder.reset();
      state.streamWidth = 0;
      state.streamHeight = 0;
      setBubblesOpen(false);
      filesPanel.onConnectionChanged(false);
      updateUI();
      syncWindowLayout();
      return;
    }

    updateUI();
  });

  window.axiom.onVideoSession((session) => decoder.handleSession(session));
  window.axiom.onVideoPacket((packet) => decoder.handlePacket(packet));
  window.axiom.onVideoError(({ message }) => showToast(message || 'Video stream error', 'error'));
  window.axiom.onDisplayPower(({ on }) => {
    state.session.displayPowerOn = Boolean(on);
    updateUI();
  });
  window.axiom.onTransferUpdate((update) => {
    filesPanel.handleTransferUpdate(update);
    // Show sleek in-phone transfer progress pill when pushing/pulling without sidebar open
    if (!el.transferPill || !update) return;
    if (update.status === 'running') {
      activeTransferPillId = update.id;
      const verb = update.type === 'push' ? 'Sending' : update.type === 'install' ? 'Installing' : 'Pulling';
      el.transferPillText.textContent = `${verb} ${update.name}`;
      el.transferPillPct.textContent = `${Math.round(update.percent || 0)}%`;
      el.transferPill.hidden = false;
    } else if (activeTransferPillId === update.id || !filesPanel.isOpen()) {
      if (activeTransferPillId === update.id) {
        activeTransferPillId = null;
        el.transferPill.hidden = true;
      }
      if (update.status === 'completed' && update.type === 'push') {
        showToast(`Sent ${update.name} to phone`, 'success');
      } else if (update.status === 'error' && update.error) {
        showToast(update.error, 'error');
      }
    }
  });

  window.axiom.onWirelessReconnect((status) => {
    if (status.status === 'reconnecting') {
      state.reconnecting = true;
      el.reconnectBanner.hidden = false;
      el.reconnectTitle.textContent = 'Reconnecting…';
      el.reconnectText.textContent = status.message || `Trying ${status.address}…`;
      updateUI();
    } else if (status.status === 'connected') {
      state.reconnecting = false;
      el.reconnectBanner.hidden = true;
      showToast(`Reconnected to ${status.address}`, 'success');
      updateUI();
    } else {
      state.reconnecting = false;
      el.reconnectBanner.hidden = true;
      if (status.message) showToast(status.message, 'error');
      updateUI();
    }
  });

  window.axiom.onWirelessState((wsState) => {
    state.wirelessState = wsState;
    if (wsState.state === 'connected' && !el.wirelessModal.hidden && state.wirelessTab === 'qr') {
      closeWirelessModal();
      showToast(wsState.message || 'Connected over Wi-Fi', 'success');
    } else if (!el.wirelessModal.hidden) {
      renderWirelessModal();
    }
  });

  window.axiom.onWindowState(({ alwaysOnTop, transparent, gutterSide, layout }) => {
    if (layout) applyLayoutSnapshot(layout);
    else {
      if (transparent !== undefined) applyTransparencyMode(transparent);
      if (gutterSide) applyGutterSide(gutterSide);
    }
    if (alwaysOnTop !== undefined && state.settings) {
      state.settings.alwaysOnTop = Boolean(alwaysOnTop);
      applySettings(state.settings);
    }
    requestAnimationFrame(() => fitCanvasToStage());
  });

  window.axiom.onLayoutChanged((layout) => {
    applyLayoutSnapshot(layout);
  });

  window.axiom.onSettingsOpenChanged(({ open }) => {
    state.settingsOpen = Boolean(open);
    document.querySelectorAll('[data-bubble="settings"]').forEach((btn) => {
      btn.classList.toggle('is-active', state.settingsOpen);
      btn.setAttribute('aria-pressed', String(state.settingsOpen));
    });
  });

  window.axiom.onSettingsChanged((updated) => {
    if (updated) applySettings(updated);
  });

  window.axiom.onOpenOnboarding(() => {
    onboarding.open();
  });

  async function boot() {
    const [settings, session, bounds] = await Promise.all([
      window.axiom.getSettings(),
      window.axiom.getSessionState(),
      window.axiom.getWindowBounds(),
    ]);
    if (settings && typeof settings.phoneScale === 'number') {
      state.phoneScale = settings.phoneScale;
    }
    if (bounds) {
      applyLayoutSnapshot(bounds);
    }
    state.session = session;
    applySettings(settings);
    syncBubbleTabIndex();
    await refreshDevices();
    await syncWindowLayout();

    if (!settings.onboardingCompleted) {
      onboarding.open();
    }
  }

  boot();
})();

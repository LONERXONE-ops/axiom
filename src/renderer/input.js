'use strict';

/**
 * M3 Input handler:
 * - Maps mouse pointer (tap, long press, drag/swipe, scroll wheel) from canvas space -> device space.
 * - Handles keyboard text injection + special keys (Enter, Backspace, arrows, Tab, Esc, Delete, Home/End).
 * - Handles configurable keyboard shortcuts (Ctrl/Cmd+B back, Ctrl/Cmd+H home, Ctrl/Cmd+S recents, etc.).
 */
(function initAxiomInput(global) {
  const MOTION_ACTION = { DOWN: 0, UP: 1, MOVE: 2 };
  const KEY_ACTION = { DOWN: 0, UP: 1 };
  const MOTION_BUTTON = { PRIMARY: 1, SECONDARY: 2, TERTIARY: 4 };

  const SPECIAL_KEY_MAP = {
    Enter: 66,
    Backspace: 67,
    Tab: 61,
    Escape: 111,
    ArrowUp: 19,
    ArrowDown: 20,
    ArrowLeft: 21,
    ArrowRight: 22,
    Delete: 112,
    Home: 122,
    End: 123,
    PageUp: 92,
    PageDown: 93,
  };

  function getShortcutStringFromEvent(e) {
    const parts = [];
    const isMac = window.axiom && window.axiom.platform === 'darwin';
    const hasMod = isMac ? e.metaKey : e.ctrlKey;
    if (hasMod) parts.push('Mod');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    let key = e.key;
    if (!key) return '';
    if (['Control', 'Meta', 'Alt', 'Shift'].includes(key)) return '';
    if (key.length === 1) key = key.toUpperCase();
    parts.push(key);
    return parts.join('+');
  }

  function formatShortcutForDisplay(shortcut) {
    if (!shortcut) return '';
    const isMac = window.axiom && window.axiom.platform === 'darwin';
    return shortcut
      .replace(/Mod/g, isMac ? 'Cmd' : 'Ctrl')
      .replace(/ArrowUp/g, 'Up')
      .replace(/ArrowDown/g, 'Down')
      .replace(/ArrowLeft/g, 'Left')
      .replace(/ArrowRight/g, 'Right');
  }

  class AxiomInputController {
    constructor(canvas, options = {}) {
      this.canvas = canvas;
      this.isActive = options.isActive || (() => false);
      this.getShortcuts = options.getShortcuts || (() => ({}));
      this.onShortcutAction = options.onShortcutAction || (() => {});
      this.isModalOpen = options.isModalOpen || (() => false);

      this.deviceWidth = 0;
      this.deviceHeight = 0;
      this._pointerDown = false;
      this._activePointerId = null;
      this._activeButtons = 0;

      this._bindEvents();
    }

    setDeviceSize(width, height) {
      if (width > 0 && height > 0) {
        this.deviceWidth = width;
        this.deviceHeight = height;
      }
    }

    mapClientToDevice(clientX, clientY) {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return null;
      }
      const normX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const normY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const w = this.deviceWidth || this.canvas.width || 0;
      const h = this.deviceHeight || this.canvas.height || 0;
      return {
        normX,
        normY,
        x: w > 0 ? Math.round(normX * (w - 1)) : 0,
        y: h > 0 ? Math.round(normY * (h - 1)) : 0,
        screenWidth: w,
        screenHeight: h,
      };
    }

    _mouseButtonToAndroid(btn) {
      if (btn === 0) return MOTION_BUTTON.PRIMARY;
      if (btn === 2) return MOTION_BUTTON.SECONDARY;
      if (btn === 1) return MOTION_BUTTON.TERTIARY;
      return MOTION_BUTTON.PRIMARY;
    }

    _bindEvents() {
      this.canvas.addEventListener('contextmenu', (e) => {
        if (this.isActive()) e.preventDefault();
      });

      this.canvas.addEventListener('pointerdown', (e) => {
        if (!this.isActive()) return;
        if (e.button === 2) {
          // Right-click triggers Back cleanly on Android
          e.preventDefault();
          window.axiom.pressNav('back');
          return;
        }
        if (e.button !== 0 && e.button !== 1) return;
        const pos = this.mapClientToDevice(e.clientX, e.clientY);
        if (!pos) return;

        e.preventDefault();
        this.canvas.focus({ preventScroll: true });
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch (_) {}

        this._pointerDown = true;
        this._activePointerId = e.pointerId;
        const btn = this._mouseButtonToAndroid(e.button);
        this._activeButtons = btn;

        window.axiom.sendTouch({
          action: MOTION_ACTION.DOWN,
          normX: pos.normX,
          normY: pos.normY,
          x: pos.x,
          y: pos.y,
          screenWidth: pos.screenWidth,
          screenHeight: pos.screenHeight,
          pressure: 1.0,
          actionButton: btn,
          buttons: btn,
        });
      });

      this.canvas.addEventListener('pointermove', (e) => {
        if (!this._pointerDown || e.pointerId !== this._activePointerId || !this.isActive()) return;
        const pos = this.mapClientToDevice(e.clientX, e.clientY);
        if (!pos) return;
        window.axiom.sendTouch({
          action: MOTION_ACTION.MOVE,
          normX: pos.normX,
          normY: pos.normY,
          x: pos.x,
          y: pos.y,
          screenWidth: pos.screenWidth,
          screenHeight: pos.screenHeight,
          pressure: 1.0,
          actionButton: 0,
          buttons: this._activeButtons,
        });
      });

      const releasePointer = (e) => {
        if (!this._pointerDown || e.pointerId !== this._activePointerId) return;
        this._pointerDown = false;
        this._activePointerId = null;
        try {
          if (this.canvas.hasPointerCapture(e.pointerId)) {
            this.canvas.releasePointerCapture(e.pointerId);
          }
        } catch (_) {}
        if (!this.isActive()) return;
        const pos = this.mapClientToDevice(e.clientX, e.clientY);
        if (!pos) return;

        window.axiom.sendTouch({
          action: MOTION_ACTION.UP,
          normX: pos.normX,
          normY: pos.normY,
          x: pos.x,
          y: pos.y,
          screenWidth: pos.screenWidth,
          screenHeight: pos.screenHeight,
          pressure: 0.0,
          actionButton: this._activeButtons,
          buttons: 0,
        });
        this._activeButtons = 0;
      };

      this.canvas.addEventListener('pointerup', releasePointer);
      this.canvas.addEventListener('pointercancel', releasePointer);

      // Scroll wheel -> smooth Android scroll injection (Ctrl/Cmd+wheel scales the phone window)
      this.canvas.addEventListener(
        'wheel',
        (e) => {
          if (e.ctrlKey || e.metaKey) return;
          if (!this.isActive()) return;
          const pos = this.mapClientToDevice(e.clientX, e.clientY);
          if (!pos) return;
          e.preventDefault();

          // Convert wheel delta into scrcpy [-16, 16] scroll ticks (positive vscroll scrolls up)
          const unit = e.deltaMode === 1 ? 1.5 : 0.02;
          const hscroll = Math.max(-16, Math.min(16, -e.deltaX * unit));
          const vscroll = Math.max(-16, Math.min(16, -e.deltaY * unit));

          if (Math.abs(hscroll) > 0.001 || Math.abs(vscroll) > 0.001) {
            window.axiom.sendScroll({
              normX: pos.normX,
              normY: pos.normY,
              x: pos.x,
              y: pos.y,
              screenWidth: pos.screenWidth,
              screenHeight: pos.screenHeight,
              hscroll,
              vscroll,
              buttons: 0,
            });
          }
        },
        { passive: false }
      );

      // Keyboard events (shortcuts + text injection + special keys)
      window.addEventListener('keydown', (e) => {
        // Don't intercept typing inside app inputs/modals
        const tag = document.activeElement ? document.activeElement.tagName : '';
        const inInput =
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          (document.activeElement && document.activeElement.isContentEditable);
        if (inInput || this.isModalOpen()) return;

        // Check configurable shortcuts first
        const combo = getShortcutStringFromEvent(e);
        if (combo) {
          const shortcuts = this.getShortcuts() || {};
          for (const [action, bound] of Object.entries(shortcuts)) {
            if (bound && bound.toLowerCase() === combo.toLowerCase()) {
              e.preventDefault();
              this.onShortcutAction(action);
              return;
            }
          }
        }

        if (!this.isActive()) return;

        // Paste shortcut Ctrl/Cmd+V -> sync clipboard & paste onto Android
        const isMac = window.axiom && window.axiom.platform === 'darwin';
        const mod = isMac ? e.metaKey : e.ctrlKey;
        if (mod && !e.altKey && e.key.toLowerCase() === 'v') {
          e.preventDefault();
          window.axiom.syncClipboardNow(true);
          return;
        }

        // Special keys (Enter, Backspace, arrows, Tab, Esc, Delete, Home/End)
        const androidKey = SPECIAL_KEY_MAP[e.key];
        if (androidKey !== undefined) {
          e.preventDefault();
          window.axiom.sendKeycode({
            action: KEY_ACTION.DOWN,
            keycode: androidKey,
            repeat: e.repeat ? 1 : 0,
            metastate: 0,
          });
          return;
        }

        // Printable text injection
        if (!mod && !e.altKey && e.key && e.key.length === 1) {
          e.preventDefault();
          window.axiom.sendText(e.key);
        }
      });

      window.addEventListener('keyup', (e) => {
        const tag = document.activeElement ? document.activeElement.tagName : '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || this.isModalOpen()) return;
        if (!this.isActive()) return;

        const androidKey = SPECIAL_KEY_MAP[e.key];
        if (androidKey !== undefined) {
          e.preventDefault();
          window.axiom.sendKeycode({
            action: KEY_ACTION.UP,
            keycode: androidKey,
            repeat: 0,
            metastate: 0,
          });
        }
      });
    }
  }

  global.AxiomInput = {
    AxiomInputController,
    getShortcutStringFromEvent,
    formatShortcutForDisplay,
  };
})(window);

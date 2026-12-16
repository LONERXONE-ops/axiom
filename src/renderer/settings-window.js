'use strict';

(function initSettingsWindow() {
  const panelEl = document.getElementById('settings-panel');
  const toastEl = document.getElementById('settings-toast-container');

  function showToast(message, kind = 'info') {
    if (!message || !toastEl) return;
    while (toastEl.children.length >= 2) {
      toastEl.firstElementChild.remove();
    }
    const toast = document.createElement('div');
    toast.className = `toast is-${kind}`;
    toast.textContent = message;
    toastEl.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('is-leaving');
      setTimeout(() => toast.remove(), 180);
    }, 2600);
  }

  const view = new window.AxiomSettingsView.AxiomSettingsView(panelEl, {
    onSettingsUpdated: () => {},
    onOpenOnboarding: () => {
      window.axiom.openOnboardingFromSettings();
    },
    onOpenChanged: (isOpen) => {
      if (!isOpen) {
        window.axiom.closeSettingsWindow();
      }
    },
    onToast: showToast,
  });

  window.axiom.onSettingsSync((settings) => {
    if (!settings) return;
    view.open(settings);
    view.setVisualOpen(true);
  });

  // Boot immediately with current settings
  window.axiom.getSettings().then((settings) => {
    if (settings) {
      view.open(settings);
      view.setVisualOpen(true);
    }
  });
})();

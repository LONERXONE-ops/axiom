'use strict';

/**
 * M8 First-run onboarding guide (3-step USB debugging walkthrough + "Test connection" button).
 * Follows VIXEN onboarding laws: explicit step progress (1 of 3), single spotlighted CTA,
 * honest decline ("Skip for now" + X), and verified high contrast.
 */
(function initAxiomOnboarding(global) {
  const STEPS = [
    {
      num: 1,
      title: 'Enable Developer Options',
      body: 'Open Settings → About phone on your Android device and tap "Build number" 7 times until you see "You are now a developer!".',
      tip: 'On Samsung Galaxy phones, look under Settings → About phone → Software information.',
    },
    {
      num: 2,
      title: 'Turn on USB Debugging',
      body: 'Go back to Settings → System → Developer options, scroll down to Debugging, and turn on "USB debugging".',
      tip: 'If you plan to connect over Wi-Fi on Android 11+, you can also enable "Wireless debugging" here.',
    },
    {
      num: 3,
      title: 'Connect & tap Allow',
      body: 'Plug your phone into this computer with a data-capable USB cable. Unlock your phone and tap "Allow" on the RSA fingerprint prompt.',
      tip: 'Check "Always allow from this computer" so you will not be prompted again.',
    },
  ];

  class AxiomOnboarding {
    constructor(modalEl, callbacks = {}) {
      this.modalEl = modalEl;
      this.onComplete = callbacks.onComplete || (() => {});
      this.onDeviceReady = callbacks.onDeviceReady || (() => {});
      this.stepIndex = 0;
      this.testResult = null;
      this.testing = false;
    }

    open() {
      this.stepIndex = 0;
      this.testResult = null;
      this.testing = false;
      this.render();
      this.modalEl.hidden = false;
      this.modalEl.setAttribute('aria-hidden', 'false');
    }

    close(markDone = true) {
      this.modalEl.hidden = true;
      this.modalEl.setAttribute('aria-hidden', 'true');
      if (markDone) {
        window.axiom.updateSettings({ onboardingCompleted: true }).then((s) => {
          this.onComplete(s);
        });
      }
    }

    isOpen() {
      return !this.modalEl.hidden;
    }

    async _runTestConnection() {
      this.testing = true;
      this.testResult = null;
      this.render();

      const res = await window.axiom.listDevices();
      this.testing = false;

      if (!res.ok) {
        this.testResult = {
          kind: 'error',
          text: (res.error && res.error.message) || 'Could not query ADB.',
        };
      } else if (!res.devices || res.devices.length === 0) {
        this.testResult = {
          kind: 'warn',
          text: 'No device found yet. Check that your USB cable supports data and USB debugging is turned on.',
        };
      } else {
        const ready = res.devices.find((d) => d.state === 'device');
        const unauth = res.devices.find((d) => d.state === 'unauthorized');
        if (ready) {
          this.testResult = {
            kind: 'ok',
            text: `Detected ${ready.model} (${ready.connectionType === 'wifi' ? 'Wi-Fi' : 'USB'}) — ready to connect!`,
            serial: ready.serial,
          };
        } else if (unauth) {
          this.testResult = {
            kind: 'warn',
            text: `${unauth.model} detected — unlock your phone and tap "Allow" on the USB debugging prompt.`,
          };
        } else {
          this.testResult = {
            kind: 'warn',
            text: `Device detected (${res.devices[0].friendlyStatus}). Reconnect cable and try again.`,
          };
        }
      }
      this.render();
    }

    render() {
      const step = STEPS[this.stepIndex];
      const isLast = this.stepIndex === STEPS.length - 1;

      this.modalEl.innerHTML = `
        <div class="modal-backdrop" data-action="skip"></div>
        <div class="modal-card modal-card-md" role="dialog" aria-modal="true" aria-labelledby="onboard-title">
          <div class="modal-header">
            <div>
              <div class="step-kicker tabular">Step ${step.num} of ${STEPS.length} · About 1 minute</div>
              <h2 id="onboard-title" class="modal-title">Connect your Android phone</h2>
            </div>
            <button type="button" class="icon-btn" data-action="skip" aria-label="Close setup guide">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l10 10M15 5 5 15"/></svg>
            </button>
          </div>

          <div class="onboard-stepper" role="tablist" aria-label="Setup steps">
            ${STEPS.map(
              (st, idx) => `
              <button type="button" class="stepper-item ${idx === this.stepIndex ? 'is-current' : ''} ${
                idx < this.stepIndex ? 'is-done' : ''
              }" data-step="${idx}">
                <span class="stepper-num tabular">${idx < this.stepIndex ? '✓' : st.num}</span>
                <span class="stepper-label">${st.title}</span>
              </button>`
            ).join('')}
          </div>

          <div class="onboard-body">
            <h3 class="onboard-step-title">${step.title}</h3>
            <p class="onboard-step-copy">${step.body}</p>
            <div class="onboard-tip">
              <span class="tip-badge">Tip</span>
              <span>${step.tip}</span>
            </div>

            ${
              isLast
                ? `
              <div class="onboard-test-box">
                <button type="button" class="btn btn-secondary" data-action="test" ${
                  this.testing ? 'disabled' : ''
                }>
                  ${this.testing ? 'Checking devices…' : 'Test connection'}
                </button>
                ${
                  this.testResult
                    ? `<div class="test-banner is-${this.testResult.kind}">${this.testResult.text}</div>`
                    : ''
                }
              </div>
            `
                : ''
            }
          </div>

          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-action="skip">Skip for now</button>
            <div class="modal-footer-right">
              ${
                this.stepIndex > 0
                  ? `<button type="button" class="btn btn-secondary" data-action="prev">Back</button>`
                  : ''
              }
              ${
                isLast
                  ? `<button type="button" class="btn btn-primary" data-action="finish">${
                      this.testResult && this.testResult.serial ? 'Connect now' : 'Start using AXIOM'
                    }</button>`
                  : `<button type="button" class="btn btn-primary" data-action="next">Next step</button>`
              }
            </div>
          </div>
        </div>
      `;

      this.modalEl.querySelectorAll('[data-action="skip"]').forEach((b) => {
        b.addEventListener('click', () => this.close(true));
      });
      this.modalEl.querySelectorAll('[data-step]').forEach((b) => {
        b.addEventListener('click', () => {
          this.stepIndex = Number(b.dataset.step);
          this.render();
        });
      });
      const prevBtn = this.modalEl.querySelector('[data-action="prev"]');
      if (prevBtn) {
        prevBtn.addEventListener('click', () => {
          this.stepIndex = Math.max(0, this.stepIndex - 1);
          this.render();
        });
      }
      const nextBtn = this.modalEl.querySelector('[data-action="next"]');
      if (nextBtn) {
        nextBtn.addEventListener('click', () => {
          this.stepIndex = Math.min(STEPS.length - 1, this.stepIndex + 1);
          this.render();
        });
      }
      const testBtn = this.modalEl.querySelector('[data-action="test"]');
      if (testBtn) {
        testBtn.addEventListener('click', () => this._runTestConnection());
      }
      const finishBtn = this.modalEl.querySelector('[data-action="finish"]');
      if (finishBtn) {
        finishBtn.addEventListener('click', () => {
          const serial = this.testResult && this.testResult.serial;
          this.close(true);
          if (serial) this.onDeviceReady(serial);
        });
      }
    }
  }

  global.AxiomOnboarding = { AxiomOnboarding };
})(window);

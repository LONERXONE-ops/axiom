# AXIOM

**Mirror and fully control your Android phone from your PC over USB or Wi-Fi.**

Built by **LONERXONE** · Open source under **Apache License 2.0** · Repo: [github.com/LONERXONE-ops/axiom](https://github.com/LONERXONE-ops/axiom)

---

## Screenshots

> _Screenshots placeholder — add desktop capture images here before publishing v1.0:_
>
> - `docs/screenshots/mirror-stage.png` — Live Android mirroring with side control rail and top status bar
> - `docs/screenshots/files-panel.png` — Collapsible Phone Files sidebar with drag-and-drop transfers
> - `docs/screenshots/wireless-modal.png` — USB-to-Wi-Fi handoff, Android 11+ Wireless Debugging pairing, and mDNS discovery
> - `docs/screenshots/settings.png` — Stream quality presets, shortcuts, clipboard sync, and power controls

---

## Features

- **Zero-setup bundles:** Official Android Platform-Tools (`adb`) for Windows, macOS, and Linux plus the pinned Android display server (`v5.0.1`) are bundled directly inside the app — no terminal or separate SDK install required.
- **Low-latency mirroring:** WebCodecs H.264 decoding with automatic hardware-to-software fallback, exact SPS-derived `avc1` codec negotiation, aspect-ratio locking, dynamic rotation/resolution adaptation, always-on-top, fullscreen, and an optional FPS + latency HUD.
- **No hardware assumptions:** Queries each device's real screen resolution (`wm size`), defaults to 1280p / 60 fps / 8 Mbps, and supports Low / Balanced / High / Custom presets in Settings.
- **Full PC control:** Mouse tap, long press, drag/swipe, right-click back, smooth scroll wheel, keyboard text injection + special keys, side navigation rail (Back, Home, Recents, Volume Up/Down, Power, Rotate), and configurable keyboard shortcuts.
- **Screen-off mode:** Keep mirroring and controlling your phone while its physical screen is turned off (`stay_awake` keeps the phone responsive; screen automatically restores on disconnect).
- **Bidirectional clipboard sync:** Syncs text between PC (when AXIOM is focused) and Android automatically, with a toggle in Settings.
- **Two-way file transfer:**
  - Drag files or folders onto AXIOM to send them to a configurable phone folder (default `/sdcard/Download`). Dropping an `.apk` asks whether to **Install** or **Copy**.
  - Collapsible **Phone Files** sidebar with breadcrumbs, refresh, sorting (name/date/size), **Download to…**, and native **drag out** to your desktop/file explorer with progress bars and cancel support.
- **Wireless mirroring:** One-click **Go Wireless** (TCP/IP over port 5555) from USB, Android 11+ Wireless Debugging pairing (6-digit code + IP:port) with mDNS auto-discovery, remembered paired devices, and automatic reconnect on drop.
- **Multi-device & onboarding:** Built-in device picker when multiple Android devices are connected, plus a 3-step first-run USB debugging guide with a live **Test connection** button.
- **Hardened Electron security:** `contextIsolation: true`, `nodeIntegration: false`, sandboxed renderer, minimal preload IPC surface, strict CSP, and zero remote content.

---

## Install

Download the latest release installer for your platform from [GitHub Releases](https://github.com/LONERXONE-ops/axiom/releases):

- **Windows:** `AXIOM Setup 1.0.0.exe` (NSIS installer)
- **macOS:** `AXIOM-1.0.0.dmg` (Intel & Apple Silicon)
- **Linux:** `AXIOM-1.0.0.AppImage` (`chmod +x AXIOM-*.AppImage && ./AXIOM-*.AppImage`)

### Run from Source (Development)

Requirements: Node.js 20+ and npm.

```bash
git clone https://github.com/LONERXONE-ops/axiom.git
cd axiom
npm install
npm start
```

### Build Installers

```bash
npm run build:win    # Windows NSIS installer -> dist/
npm run build:mac    # macOS DMG -> dist/
npm run build:linux  # Linux AppImage -> dist/
```

Tagging and pushing a release (`git tag v1.0.0 && git push origin v1.0.0`) triggers the GitHub Actions workflow in `.github/workflows/release.yml` to build all three platforms and publish a GitHub Release automatically.

---

## Phone Setup

1. **Enable Developer Options:** On your Android phone, open **Settings → About phone** and tap **Build number** 7 times.
2. **Enable USB Debugging:** Go to **Settings → System → Developer options** and turn on **USB debugging**.
3. **Connect & Allow:** Plug your phone into your PC with a data-capable USB cable, unlock your phone, and tap **Allow** on the USB debugging authorization dialog.
4. **(Optional) Wireless Debugging (Android 11+):** Enable **Developer options → Wireless debugging**, click **Wireless** in AXIOM, and pair with the 6-digit pairing code or click a discovered mDNS endpoint.

---

## Wireless Test Checklist (Manual)

> **Android 11+ vs. Android 10 & below:**
> - **Android 11+** includes built-in **Wireless Debugging** over TLS (`_adb-tls-pairing._tcp` and `_adb-tls-connect._tcp`). Ports randomize every time Wireless Debugging is toggled or the phone reboots — AXIOM resolves the current port automatically via mDNS before reconnecting.
> - **Android 10 & below** (and any phone connected by USB) uses **Via USB (`adb tcpip 5555`)**. When the default security setting *Disable Wi-Fi ADB on disconnect* is enabled, AXIOM runs `adb usb` on manual disconnect to turn port 5555 back off.
> - **Security note:** Avoid enabling wireless debugging on public or untrusted Wi-Fi networks.

- [ ] **Method 1 — QR Pairing (Android 11+):** Open the Wireless bubble → **QR** tab. On your phone go to **Developer options → Wireless debugging → Pair device with QR code** and scan the QR. Confirm live status advances `Waiting for scan` → `Pairing` → `Paired` → `Connecting` → `Connected` and the mirror starts automatically.
- [ ] **Method 2 — Pair with Code (Android 11+):** Open **Code** tab, tap **Pair device with pairing code** on phone, enter `IP:port` + 6-digit code, click **Pair & Connect**. Confirm AXIOM pairs and auto-connects via mDNS (or prompts for the manual connect port if mDNS is unavailable).
- [ ] **Method 3 — Via USB (Android 10 & below / any USB phone):** Connect via USB, open **Via USB** tab, click **Switch USB Phone to Wi-Fi**. Confirm the running session switches to Wi-Fi, the phone appears only **once** in the device picker (deduped with `USB / Wi-Fi` badge), you can unplug the USB cable, and manual Disconnect turns Wi-Fi ADB off (`adb usb`).
- [ ] **Method 4 — Manual IP:Port:** Open **Manual** tab, type the `IP:port` from Wireless debugging (or `:5555`), click **Connect**, and confirm mirroring starts.
- [ ] **Saved Devices & Port Change:** Toggle Wireless debugging OFF then ON on Android 11+ (so the port changes), click **Reconnect** next to the saved device in the Wireless panel, and confirm AXIOM finds the new mDNS port and reconnects.
- [ ] **Drop-and-Reconnect Test:** While mirroring over Wi-Fi, toggle phone Wi-Fi **OFF** for ~5 seconds, then **ON**. Confirm AXIOM displays the **Reconnecting…** overlay inside the phone screen without breaking window layout, retries with backoff (`1s, 2s, 4s, 8s, 15s`), and resumes mirroring automatically when Wi-Fi returns. Repeat and click **Disconnect** mid-retry to verify retries stop immediately.
- [ ] **Wi-Fi Stream Tuning & Quality Indicator:** Verify Wi-Fi sessions use the Wi-Fi-tuned preset (lower resolution/bitrate unless Custom is selected), display `WI-FI · Good / Fair / Poor`, and show the poor-connection hint when signal degrades.
- [ ] **Wireless Check Diagnostics:** Open the **Check** tab, click **Wireless check**, verify mDNS, subnet match, and port reachability results, and test **Copy diagnostics**.

---

## Troubleshooting

| Issue | Fix |
|---|---|
| **No device detected** | Ensure your USB cable transfers data (not charge-only), USB debugging is enabled, and Windows USB drivers for your phone OEM are installed. |
| **Device unauthorized** | Unlock your phone and tap **Allow** on the RSA fingerprint dialog. If it does not appear, toggle USB debugging off and back on. |
| **Device offline** | Unplug and reconnect the cable, switch USB mode to **File Transfer**, or click **Refresh devices**. |
| **ADB server conflict** | Another tool (such as Android Studio) is running a different ADB version. Click **Restart ADB** in AXIOM's status card to reset the server cleanly. |
| **Wi-Fi connection fails** | Confirm your PC and phone are on the same Wi-Fi network and local firewall rules allow outbound connections to your phone's IP. |
| **Black screen on certain apps** | Banking and DRM-protected apps set Android's `FLAG_SECURE`, which blocks screen capture at the OS level. |

---

## Credits

**AXIOM by LONERXONE**

---

## Third-Party Licenses

AXIOM bundles unmodified third-party open-source components under their respective licenses. Full license and attribution texts are included in [`/third_party`](./third_party/THIRD_PARTY_LICENSES.md):

- **scrcpy-server (`v5.0.1`)** by Genymobile / Romain Vimont — Licensed under the Apache License 2.0 ([`third_party/scrcpy-LICENSE.txt`](./third_party/scrcpy-LICENSE.txt), [`third_party/NOTICE.txt`](./third_party/NOTICE.txt)).
- **Android SDK Platform-Tools (`adb`)** by The Android Open Source Project — Licensed under the Apache License 2.0 ([`third_party/android-platform-tools-NOTICE.txt`](./third_party/android-platform-tools-NOTICE.txt)).
- **Electron** — Licensed under the MIT License.

---

## License

Copyright © 2026 LONERXONE. Licensed under the [Apache License 2.0](./LICENSE).

'use strict';

/**
 * Pure, deterministic window geometry & display validation math for AXIOM.
 *
 * Core invariant:
 *   Opening/closing bubbles or the Phone Files panel NEVER rescales the phone
 *   and NEVER moves the phone's on-screen (phoneX, phoneY, phoneW, phoneH) rect.
 *   Only the transparent side gutter grows/shrinks on the side away from the
 *   nearest screen edge, and window (x, y, width, height) adjusts around the
 *   fixed phone rect so the phone stays pixel-identical.
 */

const WINDOW_PAD = 6;
const BEZEL_H = 18;
const PHONE_BORDER = 2; // 1px border on each side of .phone-cutout
const BASE_PHONE_W = 276;
const BASE_PHONE_H = 576;
const MIN_SCALE = 0.65;
const MAX_SCALE = 1.8;

const GUTTER_COLLAPSED_W = 50; // 8px gap + 36px hovering logo + 6px outer breathing room
const GUTTER_EXPANDED_W = 214; // 8px gap + 36px logo + 7px gap + 65px 2-col bubbles + 98px label room (clears col 2)
const FILES_PANEL_W = 296;     // 8px gap + 288px files panel
const SETTINGS_PANEL_W = 296;  // 8px gap + 288px side settings panel

function clampScale(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n)) return 1.0;
  const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, n));
  return Math.round(clamped * 100) / 100;
}

/**
 * Computes the exact phone cutout outer dimensions (phoneW, phoneH) and canvas
 * dimensions (canvasW, canvasH). Notice this NEVER depends on bubblesOpen,
 * filesOpen, or gutterSide — so toggling UI controls can never rescale the phone.
 */
function computePhoneDimensions({
  connected = false,
  streamWidth = 0,
  streamHeight = 0,
  scale = 1.0,
  workArea = { x: 0, y: 0, width: 1440, height: 900 },
}) {
  const s = clampScale(scale);
  const maxPhoneH = Math.max(260, workArea.height - 2 * WINDOW_PAD - 8);
  const maxPhoneW = Math.max(196, workArea.width - 2 * WINDOW_PAD - GUTTER_COLLAPSED_W - 8);

  if (!connected || !streamWidth || !streamHeight) {
    let phoneH = Math.min(maxPhoneH, Math.max(360, Math.round(BASE_PHONE_H * s)));
    let phoneW = Math.min(maxPhoneW, Math.max(210, Math.round(BASE_PHONE_W * s)));
    return { phoneW, phoneH, canvasW: 0, canvasH: 0, scale: s };
  }

  const isLandscape = streamWidth > streamHeight;
  const baseH = isLandscape ? Math.round(BASE_PHONE_H * 0.6) : BASE_PHONE_H;
  const targetPhoneH = Math.min(maxPhoneH, Math.max(240, Math.round(baseH * s)));
  const stageH = Math.max(160, targetPhoneH - BEZEL_H - PHONE_BORDER);

  let canvasH = stageH;
  let canvasW = Math.max(160, Math.round((canvasH * streamWidth) / streamHeight));

  if (canvasW + PHONE_BORDER > maxPhoneW) {
    canvasW = Math.max(160, maxPhoneW - PHONE_BORDER);
    canvasH = Math.max(160, Math.round((canvasW * streamHeight) / streamWidth));
  }

  const phoneW = canvasW + PHONE_BORDER;
  const phoneH = canvasH + BEZEL_H + PHONE_BORDER;
  return { phoneW, phoneH, canvasW, canvasH, scale: s };
}

/**
 * Chooses which side of the fixed phone rect ('right' | 'left') should host the
 * transparent gutter/bubbles/files so they expand away from the nearest screen edge.
 */
function chooseGutterSide({
  phoneX,
  phoneW,
  sideW,
  currentSide = 'right',
  workArea = { x: 0, y: 0, width: 1440, height: 900 },
}) {
  const spaceRight = workArea.x + workArea.width - (phoneX + phoneW + WINDOW_PAD);
  const spaceLeft = phoneX - WINDOW_PAD - workArea.x;
  const needed = Math.max(GUTTER_COLLAPSED_W, sideW);

  if (currentSide === 'left') {
    if (spaceLeft >= needed) return 'left';
    if (spaceRight >= needed || spaceRight > spaceLeft) return 'right';
    return 'left';
  }

  if (spaceRight >= needed) return 'right';
  if (spaceLeft >= needed || spaceLeft > spaceRight) return 'left';
  return 'right';
}

/**
 * Chooses which side ('left' | 'right') should host the floating Settings side panel.
 * Prefers the side OPPOSITE the hovering logo/gutter so Settings opens immediately beside
 * the phone while the logo stays floating on the other side, falling back cleanly if tight.
 */
function chooseSettingsSide({
  phoneX,
  phoneW,
  gutterSide,
  gutterTotalW,
  workArea = { x: 0, y: 0, width: 1440, height: 900 },
}) {
  const spaceRight = workArea.x + workArea.width - (phoneX + phoneW + WINDOW_PAD);
  const spaceLeft = phoneX - WINDOW_PAD - workArea.x;
  const preferred = gutterSide === 'right' ? 'left' : 'right';

  if (preferred === 'left') {
    if (spaceLeft >= SETTINGS_PANEL_W) return 'left';
    if (spaceRight >= gutterTotalW + SETTINGS_PANEL_W) return 'right';
    return spaceLeft >= spaceRight - gutterTotalW ? 'left' : 'right';
  }
  if (spaceRight >= SETTINGS_PANEL_W) return 'right';
  if (spaceLeft >= gutterTotalW + SETTINGS_PANEL_W) return 'left';
  return spaceRight >= spaceLeft - gutterTotalW ? 'right' : 'left';
}

/**
 * Computes exact screen bounds for the dedicated floating Settings side window
 * positioned beside the fixed phone rect — allowing Settings to open and close
 * without EVER resizing or moving the main phone BrowserWindow (zero jump!).
 */
function computeSettingsWindowBounds({
  phoneX,
  phoneY,
  phoneW,
  phoneH,
  gutterSide = 'right',
  gutterW = GUTTER_COLLAPSED_W,
  filesW = 0,
  workArea = { x: 0, y: 0, width: 1440, height: 900 },
}) {
  const panelW = SETTINGS_PANEL_W - 8; // 288px panel
  const gap = 8;
  const gutterTotalW = gutterW + filesW;
  const side = chooseSettingsSide({
    phoneX,
    phoneW,
    gutterSide,
    gutterTotalW,
    workArea,
  });

  let rawX;
  if (side === 'left') {
    rawX =
      gutterSide === 'left'
        ? phoneX - gutterTotalW - gap - panelW
        : phoneX - gap - panelW;
  } else {
    rawX =
      gutterSide === 'right'
        ? phoneX + phoneW + gutterTotalW + gap
        : phoneX + phoneW + gap;
  }

  const minX = workArea.x + WINDOW_PAD;
  const maxX = Math.max(minX, workArea.x + workArea.width - panelW - WINDOW_PAD);
  const x = Math.round(Math.max(minX, Math.min(maxX, rawX)));

  const maxH = Math.max(320, workArea.height - 2 * WINDOW_PAD);
  const height = Math.round(Math.min(maxH, Math.max(360, phoneH)));
  const minY = workArea.y + WINDOW_PAD;
  const maxY = Math.max(minY, workArea.y + workArea.height - height - WINDOW_PAD);
  const y = Math.round(Math.max(minY, Math.min(maxY, phoneY)));

  return { x, y, width: panelW, height, side };
}

/**
 * Computes exact BrowserWindow bounds around a FIXED phone rect (phoneX, phoneY, phoneW, phoneH).
 * Guarantees that the phone's on-screen coordinates remain pixel-identical regardless of
 * bubblesOpen, filesOpen, settingsOpen, or left/right flips.
 */
function computeWindowBoundsForPhone({
  phoneX,
  phoneY,
  phoneW,
  phoneH,
  bubblesOpen = false,
  filesOpen = false,
  settingsOpen = false,
  currentSide = 'right',
  workArea = { x: 0, y: 0, width: 1440, height: 900 },
}) {
  const gutterW = bubblesOpen ? GUTTER_EXPANDED_W : GUTTER_COLLAPSED_W;
  const filesW = filesOpen ? FILES_PANEL_W : 0;
  const sideW = gutterW + filesW;

  const gutterSide = chooseGutterSide({
    phoneX,
    phoneW,
    sideW,
    currentSide,
    workArea,
  });

  const settingsW = settingsOpen ? SETTINGS_PANEL_W : 0;
  const settingsSide = settingsOpen
    ? chooseSettingsSide({ phoneX, phoneW, gutterSide, gutterTotalW: sideW, workArea })
    : null;

  const leftExtW =
    (gutterSide === 'left' ? sideW : 0) + (settingsSide === 'left' ? settingsW : 0);
  const rightExtW =
    (gutterSide === 'right' ? sideW : 0) + (settingsSide === 'right' ? settingsW : 0);

  const width = Math.round(phoneW + leftExtW + rightExtW + 2 * WINDOW_PAD);
  const height = Math.round(phoneH + 2 * WINDOW_PAD);
  const x = Math.round(phoneX - WINDOW_PAD - leftExtW);
  const y = Math.round(phoneY - WINDOW_PAD);

  return {
    x,
    y,
    width,
    height,
    gutterSide,
    gutterW,
    filesW,
    sideW,
    settingsSide,
    settingsW,
    leftExtW,
    rightExtW,
    phoneRect: {
      x: Math.round(phoneX),
      y: Math.round(phoneY),
      width: Math.round(phoneW),
      height: Math.round(phoneH),
    },
  };
}

/**
 * Inverse mapping: recovers the phone cutout's exact on-screen (phoneX, phoneY)
 * from BrowserWindow bounds. Accepts either (winBounds, leftExtW) or legacy
 * (winBounds, gutterSide, sideW).
 */
function extractPhoneOriginFromWindowBounds(winBounds, gutterSideOrLeftExt, sideW = 0) {
  const leftExt =
    typeof gutterSideOrLeftExt === 'number'
      ? gutterSideOrLeftExt
      : gutterSideOrLeftExt === 'left'
        ? sideW
        : 0;
  const phoneX = Math.round(winBounds.x + WINDOW_PAD + leftExt);
  const phoneY = Math.round(winBounds.y + WINDOW_PAD);
  return { phoneX, phoneY };
}

/**
 * Validates a persisted phone origin (x, y) against all currently connected displays.
 * If the saved position is still visible on a connected display, clamps gently inside
 * that display's workArea; otherwise centers on primaryWorkArea.
 */
function validatePhonePositionOnDisplays(
  savedPos,
  phoneW,
  phoneH,
  displays = [],
  primaryWorkArea = { x: 0, y: 0, width: 1440, height: 900 }
) {
  const minVisible = 80;

  if (
    savedPos &&
    typeof savedPos.x === 'number' &&
    typeof savedPos.y === 'number' &&
    Number.isFinite(savedPos.x) &&
    Number.isFinite(savedPos.y)
  ) {
    let bestDisplay = null;
    let bestOverlap = 0;

    for (const disp of displays) {
      const wa = disp && disp.workArea;
      if (!wa) continue;
      const overlapX = Math.max(
        0,
        Math.min(savedPos.x + phoneW, wa.x + wa.width) - Math.max(savedPos.x, wa.x)
      );
      const overlapY = Math.max(
        0,
        Math.min(savedPos.y + phoneH, wa.y + wa.height) - Math.max(savedPos.y, wa.y)
      );
      const area = overlapX * overlapY;
      if (overlapX >= minVisible && overlapY >= minVisible && area > bestOverlap) {
        bestOverlap = area;
        bestDisplay = wa;
      }
    }

    if (bestDisplay) {
      const minX = bestDisplay.x + WINDOW_PAD;
      const maxX = Math.max(minX, bestDisplay.x + bestDisplay.width - phoneW - WINDOW_PAD);
      const minY = bestDisplay.y + WINDOW_PAD;
      const maxY = Math.max(minY, bestDisplay.y + bestDisplay.height - phoneH - WINDOW_PAD);
      return {
        phoneX: Math.round(Math.max(minX, Math.min(maxX, savedPos.x))),
        phoneY: Math.round(Math.max(minY, Math.min(maxY, savedPos.y))),
        workArea: bestDisplay,
        restored: true,
      };
    }
  }

  const totalW = phoneW + GUTTER_COLLAPSED_W + 2 * WINDOW_PAD;
  const totalH = phoneH + 2 * WINDOW_PAD;
  const centeredWinX = primaryWorkArea.x + Math.round((primaryWorkArea.width - totalW) / 2);
  const centeredWinY = primaryWorkArea.y + Math.round((primaryWorkArea.height - totalH) / 2);
  return {
    phoneX: centeredWinX + WINDOW_PAD,
    phoneY: centeredWinY + WINDOW_PAD,
    workArea: primaryWorkArea,
    restored: false,
  };
}

module.exports = {
  WINDOW_PAD,
  BEZEL_H,
  PHONE_BORDER,
  BASE_PHONE_W,
  BASE_PHONE_H,
  MIN_SCALE,
  MAX_SCALE,
  GUTTER_COLLAPSED_W,
  GUTTER_EXPANDED_W,
  FILES_PANEL_W,
  SETTINGS_PANEL_W,
  clampScale,
  computePhoneDimensions,
  chooseGutterSide,
  chooseSettingsSide,
  computeSettingsWindowBounds,
  computeWindowBoundsForPhone,
  extractPhoneOriginFromWindowBounds,
  validatePhonePositionOnDisplays,
};

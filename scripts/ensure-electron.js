'use strict';

/**
 * Ensures the Electron runtime binary is extracted in node_modules/electron/dist.
 * Automatically recovers when npm 11+ skips Electron's postinstall script via
 * allowScripts, or when Node 26+ breaks electron's bundled extract-zip step.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const electronDir = path.join(rootDir, 'node_modules', 'electron');
const distDir = path.join(electronDir, 'dist');
const pathFile = path.join(electronDir, 'path.txt');

function getPlatformBinaryRelPath() {
  switch (process.platform) {
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'win32':
      return 'electron.exe';
    default:
      return 'electron';
  }
}

function isBinaryReady() {
  if (!fs.existsSync(pathFile)) return false;
  const rel = fs.readFileSync(pathFile, 'utf8').trim();
  if (!rel) return false;
  return fs.existsSync(path.join(distDir, rel));
}

function extractZipCrossPlatform(zipPath, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  if (process.platform === 'win32') {
    try {
      // Built-in Windows bsdtar handles .zip cleanly and fast
      execFileSync('tar', ['-xf', zipPath, '-C', targetDir], { stdio: 'inherit' });
      return;
    } catch (_) {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'inherit' }
      );
      return;
    }
  }

  execFileSync('unzip', ['-qo', zipPath, '-d', targetDir], { stdio: 'inherit' });
}

async function main() {
  if (!fs.existsSync(electronDir)) {
    console.error('[AXIOM] node_modules/electron not found. Run `npm install` first.');
    process.exit(1);
  }

  if (isBinaryReady()) {
    return;
  }

  const pkg = require(path.join(electronDir, 'package.json'));
  const checksums = require(path.join(electronDir, 'checksums.json'));
  const { downloadArtifact } = require(require.resolve('@electron/get', {
    paths: [electronDir, rootDir],
  }));

  console.log(`[AXIOM] Preparing Electron v${pkg.version} runtime (${process.platform}-${process.arch})...`);

  const zipPath = await downloadArtifact({
    version: pkg.version,
    artifactName: 'electron',
    checksums,
    platform: process.platform,
    arch: process.arch,
  });

  extractZipCrossPlatform(zipPath, distDir);

  const relBin = getPlatformBinaryRelPath();
  fs.writeFileSync(pathFile, relBin, 'utf8');

  const dtsInDist = path.join(distDir, 'electron.d.ts');
  const dtsTarget = path.join(electronDir, 'electron.d.ts');
  if (fs.existsSync(dtsInDist) && !fs.existsSync(dtsTarget)) {
    fs.renameSync(dtsInDist, dtsTarget);
  }

  if (!isBinaryReady()) {
    throw new Error(`Electron binary missing after extraction at ${path.join(distDir, relBin)}`);
  }

  console.log('[AXIOM] Electron runtime ready.');
}

main().catch((err) => {
  console.error('[AXIOM] Failed to prepare Electron runtime:', err.message);
  process.exit(1);
});

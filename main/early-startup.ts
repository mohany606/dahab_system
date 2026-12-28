/**
 * Must be the first import of the main process: it fixes the data directory, takes
 * the single-instance lock and selects live or Demo mode before anything else runs.
 */
import { app } from 'electron';
import log from 'electron-log/main';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseEnv } from 'node:util';
import { installDemoNetworkGuard } from './demo/network-guard';
import { applyStartupMode } from './demo/startup';
import { getSingleInstanceLockData } from './window-options';

if (process.env.FLO_E2E_USER_DATA_DIR) {
  // Use isolated profile directory in E2E tests.
  app.setPath('userData', path.resolve(process.env.FLO_E2E_USER_DATA_DIR));
} else if (process.platform === 'linux') {
  // Set explicit paths on Linux to avoid temporary mount directories.
  app.name = 'flo-desktop';
  app.setPath('userData', path.join(os.homedir(), '.config', 'flo-desktop'));
}

// Locked on the live directory in both modes, so only one instance runs.
export const gotSingleInstanceLock = app.requestSingleInstanceLock(getSingleInstanceLockData());
if (!gotSingleInstanceLock) {
  console.log('[Lock] Another instance is already running. Quitting.');
  app.quit();
  process.exit(0);
}

if (
  !app.isPackaged &&
  process.env.NODE_ENV !== 'test' &&
  !process.env.GOOGLE_DRIVE_CLIENT_ID?.trim() &&
  !process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim()
) {
  try {
    // Load the pair together without applying unrelated local settings to Electron.
    const localEnv = parseEnv(readFileSync(path.join(app.getAppPath(), '.env'), 'utf8'));
    const clientId = localEnv.GOOGLE_DRIVE_CLIENT_ID?.trim();
    const clientSecret = localEnv.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
    if (clientId && clientSecret) {
      process.env.GOOGLE_DRIVE_CLIENT_ID = clientId;
      process.env.GOOGLE_DRIVE_CLIENT_SECRET = clientSecret;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('[Startup] Could not read local Google Drive configuration.');
    }
  }
}

const startup = applyStartupMode(app, process.argv);
if (startup.demoDirectory) {
  const logFile = path.join(startup.demoDirectory, 'logs', 'main.log');
  log.transports.file.resolvePathFn = () => logFile;
  installDemoNetworkGuard();
}

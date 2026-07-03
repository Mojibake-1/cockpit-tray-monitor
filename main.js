const { app, BrowserWindow, Menu, ipcMain, screen, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const COCKPIT_DIR = path.join(os.homedir(), '.antigravity_cockpit');
const CLAUDE_STATUSLINE_FILE = path.join(COCKPIT_DIR, 'claude_statusline.json');
const CC_SWITCH_DB_FILE = path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
const CODEX_ACCOUNTS_FILE = path.join(COCKPIT_DIR, 'codex_accounts.json');
const CODEX_ACCOUNTS_DIR = path.join(COCKPIT_DIR, 'codex_accounts');
const WIDGET_STATE_FILE = path.join(COCKPIT_DIR, 'widget-window.json');
// Generous initial width; the renderer reports its real content width and the
// window is shrunk to fit so the transparent strip never blocks the taskbar.
const WIDGET_WIDTH = 560;
const WIDGET_HEIGHT = 34;

let mainWindow = null;
let didRestorePosition = false;
let refreshState = { status: 'idle', message: '' };
let latestCcSwitch = { available: false, message: 'Waiting for CC Switch usage' };
let ccSwitchTimer = null;
let topmostTimer = null;
let claudeUsageTimer = null;
let codexUsageTimer = null;
let claudePolling = false;
let codexPolling = false;
const CLAUDE_POLL_BASE_MS = 180000;   // 3 min — the /usage endpoint 429s hard, so poll slowly
const CLAUDE_POLL_MAX_MS = 900000;    // 15 min cap while backing off after a 429
const CODEX_POLL_MS = 300000;         // 5 min — stays inside the 10 min stale window.
let claudePollDelayMs = CLAUDE_POLL_BASE_MS;
// Last successful reads — reused if a file is caught mid-rewrite (avoids "--" flicker).
let lastCodex = null;
let lastClaude = null;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
}

function logLine(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    fs.appendFileSync(path.join(__dirname, 'startup.log'), line, 'utf8');
  } catch (error) {
    // Logging must never break the widget.
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return null;
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch (error) {
    return null;
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function clampWindowBounds(bounds) {
  const width = Math.max(60, Math.min(800, Math.round(bounds.width || WIDGET_WIDTH)));
  const height = WIDGET_HEIGHT;
  const x = Number.isFinite(bounds.x) ? Math.round(bounds.x) : 0;
  const y = Number.isFinite(bounds.y) ? Math.round(bounds.y) : 0;
  const area = screen.getPrimaryDisplay().bounds;

  return {
    x: clamp(x, area.x, area.x + Math.max(0, area.width - width)),
    y: clamp(y, area.y, area.y + Math.max(0, area.height - height)),
    width,
    height
  };
}

function setSafeBounds(bounds) {
  const safe = clampWindowBounds(bounds);
  mainWindow.setBounds(safe);
  return safe;
}

function saveBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  try {
    const current = mainWindow.getBounds();
    const b = clampWindowBounds(current);
    if (b.x !== current.x || b.y !== current.y || b.width !== current.width || b.height !== current.height) {
      mainWindow.setBounds(b);
    }
    const state = { x: b.x, y: b.y, width: b.width };
    fs.mkdirSync(COCKPIT_DIR, { recursive: true });
    fs.writeFileSync(WIDGET_STATE_FILE, JSON.stringify(state), 'utf8');
    logLine(`saveBounds ${JSON.stringify(state)}`);
  } catch (error) {
    // Persistence must never break the widget.
  }
}

// Re-assert top-most so the widget stays above the taskbar even after it loses
// focus or the taskbar repaints (which is what made it "disappear").
function keepOnTop() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.moveTop();
}

function readClaudeStatus() {
  const status = readJson(CLAUDE_STATUSLINE_FILE);
  const stat = safeStat(CLAUDE_STATUSLINE_FILE);

  if (!status) {
    // Caught mid-rewrite or missing — keep showing the last good values.
    return lastClaude ? { ...lastClaude, stale: true } : {
      available: false,
      message: 'Claude statusline data is unavailable',
      file: CLAUDE_STATUSLINE_FILE
    };
  }

  const quota = status.quota || {};
  const model = status.model || {};

  lastClaude = {
    available: true,
    file: CLAUDE_STATUSLINE_FILE,
    updatedAt: status.updated_at || status.timestamp || (stat ? stat.mtime.toISOString() : null),
    // Fall back to the file's mtime so the renderer can always age the data and
    // flag it as stale, even if the JSON omits an explicit timestamp.
    updatedAtUnix: status.updated_at_unix || (stat ? Math.floor(stat.mtimeMs / 1000) : null),
    model: model.display_name || model.name || status.model_display || status.model || 'Claude',
    hourlyRemaining: quota.hourly_percentage ?? null,
    hourlyUsed: quota.hourly_used_percentage ?? null,
    weeklyRemaining: quota.weekly_percentage ?? null,
    weeklyUsed: quota.weekly_used_percentage ?? null,
    hourlyReset: quota.hourly_reset_at || quota.hourly_reset || null,
    weeklyReset: quota.weekly_reset_at || quota.weekly_reset || null,
    hourlyResetUnix: quota.hourly_reset_time || quota.hourly_reset_unix || null,
    weeklyResetUnix: quota.weekly_reset_time || quota.weekly_reset_unix || null
  };
  return lastClaude;
}

// Codex rate limits live under the current account file's `quota` block, which
// uses the same normalized schema as the Claude statusline (percentage = remaining,
// 300-min primary window = 5h, 10080-min secondary window = weekly).
function readCodexStatus() {
  const registry = readJson(CODEX_ACCOUNTS_FILE);
  const currentId = registry && registry.current_account_id;
  if (!currentId) {
    return lastCodex ? { ...lastCodex, stale: true } : { available: false, message: 'No current Codex account' };
  }

  const accountFile = path.join(CODEX_ACCOUNTS_DIR, `${currentId}.json`);
  const account = readJson(accountFile);
  const quota = account && account.quota;
  if (!quota || (quota.hourly_percentage == null && quota.weekly_percentage == null)) {
    // Caught mid-rewrite or genuinely empty — keep showing the last good values.
    return lastCodex ? { ...lastCodex, stale: true } : { available: false, message: 'Codex quota unavailable', file: accountFile };
  }

  lastCodex = {
    available: true,
    file: accountFile,
    plan: account.plan_type || null,
    email: account.email || null,
    updatedAtUnix: account.usage_updated_at || null,
    hourlyRemaining: quota.hourly_percentage ?? null,
    weeklyRemaining: quota.weekly_percentage ?? null,
    hourlyResetUnix: quota.hourly_reset_time || quota.hourly_reset_unix || null,
    weeklyResetUnix: quota.weekly_reset_time || quota.weekly_reset_unix || null
  };
  return lastCodex;
}

function sendSnapshot() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.webContents.send('snapshot', {
    codex: readCodexStatus(),
    claude: readClaudeStatus(),
    ccSwitch: latestCcSwitch,
    refresh: refreshState
  });
}

function getPythonCommand() {
  if (process.env.PYTHON) {
    return { command: process.env.PYTHON, args: [] };
  }

  return { command: 'python', args: [] };
}

function queryCcSwitchUsage() {
  const helperPath = path.join(__dirname, 'read-cc-switch-usage.py');
  if (!fs.existsSync(helperPath)) {
    latestCcSwitch = {
      available: false,
      message: 'Missing CC Switch usage helper',
      file: helperPath
    };
    sendSnapshot();
    return;
  }

  const python = getPythonCommand();
  const child = spawn(python.command, [...python.args, helperPath, CC_SWITCH_DB_FILE], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.on('error', (error) => {
    latestCcSwitch = {
      available: false,
      message: error.message
    };
    sendSnapshot();
  });

  child.on('close', (code) => {
    if (code !== 0) {
      latestCcSwitch = {
        available: false,
        message: (stderr || `CC Switch helper exited with ${code}`).trim()
      };
      sendSnapshot();
      return;
    }

    try {
      latestCcSwitch = JSON.parse(stdout);
    } catch (error) {
      latestCcSwitch = {
        available: false,
        message: `Invalid CC Switch helper output: ${error.message}`
      };
    }
    sendSnapshot();
  });
}

function runClaudeRefresh() {
  const helperPath = path.join(__dirname, 'refresh-claude-code-quota.js');
  if (!fs.existsSync(helperPath)) {
    refreshState = {
      status: 'error',
      message: 'Missing Claude refresh helper'
    };
    sendSnapshot();
    return;
  }

  refreshState = { status: 'refreshing', message: 'Refreshing Claude quota' };
  sendSnapshot();

  const child = spawn(process.execPath, [helperPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      COCKPIT_CLAUDE_STATUS_FILE: CLAUDE_STATUSLINE_FILE
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.on('error', (error) => {
    refreshState = { status: 'error', message: error.message };
    sendSnapshot();
  });

  child.on('close', (code) => {
    if (code === 0) {
      refreshState = {
        status: 'success',
        message: (stdout || 'Claude quota refreshed').trim()
      };
    } else {
      refreshState = {
        status: 'error',
        message: (stderr || stdout || `Claude refresh exited with ${code}`).trim()
      };
    }
    sendSnapshot();
  });
}

function scheduleNextClaudePoll(delayMs) {
  if (claudeUsageTimer) {
    clearTimeout(claudeUsageTimer);
  }
  claudeUsageTimer = setTimeout(runClaudeUsagePoll, delayMs);
}

// Headless quota refresh: read the OAuth token Claude Code already stored and
// pull the real /usage numbers from Anthropic's first-party endpoint, so the
// widget stays correct even with no interactive terminal session. The endpoint
// 429s aggressively (no Retry-After), so we poll slowly, back off on 429, and
// always leave the last good file in place on any failure.
function runClaudeUsagePoll() {
  const helperPath = path.join(__dirname, 'claude-usage-poll.js');
  if (!fs.existsSync(helperPath)) {
    refreshState = { status: 'error', message: 'Missing Claude usage poller' };
    sendSnapshot();
    return;
  }
  if (claudePolling) {
    return;
  }
  claudePolling = true;
  refreshState = { status: 'refreshing', message: 'Refreshing Claude quota' };
  sendSnapshot();

  const child = spawn(process.execPath, [helperPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      COCKPIT_CLAUDE_STATUS_FILE: CLAUDE_STATUSLINE_FILE
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  child.on('error', (error) => {
    claudePolling = false;
    refreshState = { status: 'error', message: error.message };
    sendSnapshot();
    scheduleNextClaudePoll(claudePollDelayMs);
  });

  child.on('close', (code) => {
    claudePolling = false;
    if (code === 0) {
      refreshState = { status: 'success', message: (stdout || 'Claude quota refreshed').trim() };
      claudePollDelayMs = CLAUDE_POLL_BASE_MS;
    } else if (code === 3) {
      // Rate-limited — exponential backoff up to the cap.
      claudePollDelayMs = Math.min(CLAUDE_POLL_MAX_MS, Math.max(CLAUDE_POLL_BASE_MS, claudePollDelayMs * 2));
      refreshState = { status: 'error', message: (stderr || 'Claude usage endpoint rate-limited').trim() };
    } else {
      // Expired token / auth / transient — keep the normal cadence and surface why.
      claudePollDelayMs = CLAUDE_POLL_BASE_MS;
      refreshState = { status: 'error', message: (stderr || stdout || `Claude usage poll exited with ${code}`).trim() };
    }
    sendSnapshot();
    scheduleNextClaudePoll(claudePollDelayMs);
  });
}

function runCodexUsagePoll() {
  const helperPath = path.join(__dirname, 'codex-usage-poll.js');
  if (!fs.existsSync(helperPath) || codexPolling) {
    return;
  }
  codexPolling = true;
  const child = spawn(process.execPath, [helperPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      COCKPIT_CODEX_ACCOUNTS_FILE: CODEX_ACCOUNTS_FILE,
      COCKPIT_CODEX_ACCOUNTS_DIR: CODEX_ACCOUNTS_DIR
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.on('error', (error) => {
    codexPolling = false;
    logLine(`codex poll error ${error.message}`);
    sendSnapshot();
  });
  child.on('close', (code) => {
    codexPolling = false;
    logLine(code === 0
      ? `codex poll ok ${(stdout || '').trim()}`
      : `codex poll failed ${(stderr || stdout || `exit ${code}`).trim()}`);
    sendSnapshot();
  });
}

function positionWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  const display = screen.getPrimaryDisplay();
  const bounds = display.bounds;
  const workArea = display.workArea;
  const taskbarTop = workArea.y + workArea.height;
  const taskbarHeight = Math.max(0, bounds.y + bounds.height - taskbarTop);
  const width = WIDGET_WIDTH;
  const height = WIDGET_HEIGHT;
  const taskbarInsetY = Math.max(0, Math.round((taskbarHeight - height) / 2));
  const b = setSafeBounds({
    x: bounds.x + 10,
    y: taskbarHeight > height ? taskbarTop + taskbarInsetY : bounds.y + bounds.height - height,
    width,
    height
  });
  logLine(`position ${JSON.stringify(b)} bounds=${JSON.stringify(bounds)} workArea=${JSON.stringify(workArea)}`);
}

function restorePosition() {
  positionWindow();
  saveBounds();
}

function createWindow() {
  didRestorePosition = false;
  mainWindow = new BrowserWindow({
    width: WIDGET_WIDTH,
    height: WIDGET_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: true,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'taskbar-widget.html'));
  mainWindow.webContents.on('did-finish-load', () => logLine('renderer did-finish-load'));
  mainWindow.webContents.on('render-process-gone', (_event, details) => logLine(`renderer gone ${JSON.stringify(details)}`));
  mainWindow.webContents.on('console-message', (_event, level, message) => logLine(`console level=${level} ${message}`));
  mainWindow.once('ready-to-show', () => {
    restorePosition();
    didRestorePosition = true;
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.show();
    mainWindow.moveTop();
    logLine('ready-to-show');
    sendSnapshot();
  });

  // Re-claim top-most the moment focus leaves, so it never slips behind the taskbar.
  mainWindow.on('blur', keepOnTop);

  const contextMenu = Menu.buildFromTemplate([
    { label: 'Refresh Claude quota', click: runClaudeUsagePoll },
    { label: 'Refresh Codex quota', click: runCodexUsagePoll },
    { label: 'Refresh CC Switch usage', click: queryCcSwitchUsage },
    { type: 'separator' },
    { label: 'Reset position (bottom-left)', click: () => { positionWindow(); saveBounds(); } },
    { label: 'Open Cockpit data folder', click: () => shell.openPath(COCKPIT_DIR) },
    { label: 'Quit', click: () => app.quit() }
  ]);

  mainWindow.webContents.on('context-menu', () => {
    contextMenu.popup({ window: mainWindow });
  });
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }
    logLine('second-instance');
    restorePosition();
    mainWindow.show();
    keepOnTop();
    saveBounds();
  });
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) {
    return;
  }

  app.setName('Cockpit Quota Monitor');
  createWindow();
  queryCcSwitchUsage();
  ccSwitchTimer = setInterval(queryCcSwitchUsage, 15000);
  // Keep it pinned above the taskbar continuously (the "always foreground" fix).
  topmostTimer = setInterval(keepOnTop, 1500);
  fs.watchFile(CLAUDE_STATUSLINE_FILE, { interval: 5000 }, sendSnapshot);
  // Pull the real Claude quota immediately, then keep it fresh on a slow,
  // self-rescheduling timer (runClaudeUsagePoll schedules its own next run).
  runClaudeUsagePoll();
  runCodexUsagePoll();
  codexUsageTimer = setInterval(runCodexUsagePoll, CODEX_POLL_MS);
  ['display-added', 'display-removed', 'display-metrics-changed'].forEach((event) => {
    screen.on(event, restorePosition);
  });
});

ipcMain.handle('refresh-claude', () => {
  runClaudeUsagePoll();
  return true;
});

ipcMain.handle('refresh-cc-switch', () => {
  queryCcSwitchUsage();
  return true;
});

// Renderer reports its real content width; shrink the window to fit without
// shifting its saved left edge, so text length changes cannot walk it rightward.
ipcMain.on('content-size', (_event, size) => {
  if (!mainWindow || mainWindow.isDestroyed() || !size || !didRestorePosition) {
    return;
  }
  const w = Math.max(60, Math.min(800, Math.ceil(Number(size.width) || WIDGET_WIDTH)));
  const b = mainWindow.getBounds();
  if (w === b.width) {
    return;
  }
  setSafeBounds({ x: b.x, y: b.y, width: w, height: WIDGET_HEIGHT });
  saveBounds();
});

app.on('window-all-closed', () => {});

app.on('before-quit', () => {
  if (ccSwitchTimer) {
    clearInterval(ccSwitchTimer);
  }
  if (topmostTimer) {
    clearInterval(topmostTimer);
  }
  if (claudeUsageTimer) {
    clearTimeout(claudeUsageTimer);
  }
  if (codexUsageTimer) {
    clearInterval(codexUsageTimer);
  }
  fs.unwatchFile(CLAUDE_STATUSLINE_FILE);
});

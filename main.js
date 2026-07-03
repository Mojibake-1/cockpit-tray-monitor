const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, screen, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// On macOS there is no taskbar to overlay, so the widget becomes a menu bar
// extra (Tray with a text title) instead of an always-on-top strip window.
const IS_MAC = process.platform === 'darwin';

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
let tray = null;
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
    weeklyResetUnix: quota.weekly_reset_time || quota.weekly_reset_unix || null,
    fableWeeklyRemaining: quota.fable_weekly_percentage ?? null,
    fableWeeklyResetUnix: quota.fable_weekly_reset_time || null,
    fableWeeklySeverity: quota.fable_weekly_severity || null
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
  const snapshot = {
    codex: readCodexStatus(),
    claude: readClaudeStatus(),
    ccSwitch: latestCcSwitch,
    refresh: refreshState
  };

  if (tray) {
    updateTray(snapshot);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('snapshot', snapshot);
  }
}

function getPythonCommand() {
  if (process.env.PYTHON) {
    return { command: process.env.PYTHON, args: [] };
  }

  // macOS/Linux ship no bare `python`; the interpreter is `python3`.
  return { command: process.platform === 'win32' ? 'python' : 'python3', args: [] };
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
  // No accounts registry means Codex was never set up here — skip the poll so it
  // doesn't fail every cycle (Codex is hidden from the tray in that case too).
  if (process.env.COCKPIT_HIDE_CODEX !== '0' && !fs.existsSync(CODEX_ACCOUNTS_FILE)) {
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

// ---- macOS menu bar (Tray) rendering ---------------------------------------
// Mirrors the renderer's formatting rules (percent text, countdown, the 10 min
// stale window) so both platforms report identically.

const STALE_AFTER_SECONDS = 600;

function pctText(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return '--';
  }
  return `${Math.round(Number(value))}`;
}

function formatCountdown(unix) {
  const ts = Number(unix);
  if (!Number.isFinite(ts) || ts <= 0) return '--';
  const ms = ts * 1000 - Date.now();
  if (ms <= 0) return '0m';
  const mins = Math.max(0, Math.floor(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

// A live 5-hour window always resets in the future; a past reset means the
// numbers are frozen even if the file's timestamp looks fresh.
function isStaleData(data) {
  if (!data || !data.available) return false;
  const ts = Number(data.updatedAtUnix);
  if (Number.isFinite(ts) && ts > 0 && Math.floor(Date.now() / 1000) - ts > STALE_AFTER_SECONDS) {
    return true;
  }
  const reset = Number(data.hourlyResetUnix);
  return Number.isFinite(reset) && reset > 0 && Math.floor(Date.now() / 1000) > reset + 120;
}

// `95·98 2d5h` = 5H remaining · 7D remaining, then the weekly reset countdown —
// same fields the Windows strip shows.
function quotaPair(data) {
  if (!data || !data.available) return '--';
  let text = `${pctText(data.hourlyRemaining)}·${pctText(data.weeklyRemaining)}`;
  const reset = formatCountdown(data.weeklyResetUnix);
  if (reset !== '--') {
    text += ` ${reset}`;
  }
  return isStaleData(data) ? `${text}!` : text;
}

// Fable weekly cap gets its own color cue: the API's severity if present, else
// a traffic-light threshold on remaining %. macOS renders these emoji in color
// inside the otherwise-monochrome menu bar title.
function fableDot(data) {
  const severity = data && data.fableWeeklySeverity;
  const remaining = Number(data && data.fableWeeklyRemaining);
  if (severity === 'critical' || (Number.isFinite(remaining) && remaining < 15)) return '🔴';
  if (severity === 'warning' || (Number.isFinite(remaining) && remaining < 40)) return '🟡';
  return '🟢';
}

function hasFable(data) {
  return data && data.available && data.fableWeeklyRemaining != null;
}

function formatTokensYi(tokens) {
  const value = Number(tokens || 0);
  if (!Number.isFinite(value) || value <= 0) return '0亿';
  return `${(value / 100000000).toFixed(2)}亿`;
}

function formatMoney(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return '$--';
  return `$${amount.toFixed(amount >= 100 ? 0 : 2)}`;
}

function providerMenuLabel(name, data) {
  if (!data || !data.available) {
    return `${name}：暂不可用${data && data.message ? `（${data.message}）` : ''}`;
  }
  const plan = data.plan ? ` [${data.plan}]` : '';
  const reset = formatCountdown(data.weeklyResetUnix);
  const stale = isStaleData(data) ? '（数据已过期）' : '';
  return `${name}${plan}：5H 剩 ${pctText(data.hourlyRemaining)}% · 7D 剩 ${pctText(data.weeklyRemaining)}%` +
    (reset === '--' ? '' : ` · ${reset} 后重置`) + stale;
}

function usageMenuLabel(usage) {
  if (!usage || !usage.available) {
    return `CC Switch：${(usage && usage.message) || '用量不可用'}`;
  }
  const tokens = usage.total_tokens ?? usage.totalTokens ?? usage.tokens ?? 0;
  const cost = usage.total_cost_usd ?? usage.totalCostUsd ?? usage.cost_usd ?? 0;
  return `CC Switch ${usage.date || '今日'}：${formatTokensYi(tokens)} tokens · ${formatMoney(cost)} · ${usage.request_count || 0} 次请求`;
}

// Codex is hidden on machines that never configured it (no accounts registry),
// so the title/menu don't carry a permanent "X --". Force-hide with
// COCKPIT_HIDE_CODEX=1; force-show with COCKPIT_HIDE_CODEX=0.
function codexHidden(snapshot) {
  if (process.env.COCKPIT_HIDE_CODEX === '1') return true;
  if (process.env.COCKPIT_HIDE_CODEX === '0') return false;
  const codex = snapshot.codex;
  return !(codex && (codex.available || codex.stale));
}

function buildTrayMenu(snapshot) {
  const items = [
    { label: providerMenuLabel('Claude Code', snapshot.claude), enabled: false }
  ];
  if (hasFable(snapshot.claude)) {
    const claude = snapshot.claude;
    const reset = formatCountdown(claude.fableWeeklyResetUnix);
    items.push({
      label: `${fableDot(claude)} Fable：周剩 ${pctText(claude.fableWeeklyRemaining)}%` +
        (reset === '--' ? '' : ` · ${reset} 后重置`),
      enabled: false
    });
  }
  if (!codexHidden(snapshot)) {
    items.push({ label: providerMenuLabel('Codex', snapshot.codex), enabled: false });
  }
  items.push(
    { label: usageMenuLabel(snapshot.ccSwitch), enabled: false },
    { type: 'separator' },
    { label: 'Refresh Claude quota', click: runClaudeUsagePoll }
  );
  if (!codexHidden(snapshot)) {
    items.push({ label: 'Refresh Codex quota', click: runCodexUsagePoll });
  }
  items.push(
    { label: 'Refresh CC Switch usage', click: queryCcSwitchUsage },
    { type: 'separator' },
    { label: 'Open Cockpit data folder', click: () => shell.openPath(COCKPIT_DIR) },
    { label: 'Quit', role: 'quit' }
  );
  return Menu.buildFromTemplate(items);
}

function updateTray(snapshot) {
  if (!tray || tray.isDestroyed()) {
    return;
  }
  const hideCodex = codexHidden(snapshot);
  const claude = snapshot.claude;
  const parts = [`C ${quotaPair(claude)}`];
  if (hasFable(claude)) {
    const reset = formatCountdown(claude.fableWeeklyResetUnix);
    parts.push(`${fableDot(claude)}F ${pctText(claude.fableWeeklyRemaining)}` +
      (reset === '--' ? '' : ` ${reset}`));
  }
  if (!hideCodex) {
    parts.push(`X ${quotaPair(snapshot.codex)}`);
  }
  const usage = snapshot.ccSwitch;
  if (usage && usage.available) {
    const tokens = usage.total_tokens ?? usage.totalTokens ?? usage.tokens ?? 0;
    const cost = usage.total_cost_usd ?? usage.totalCostUsd ?? usage.cost_usd ?? 0;
    parts.push(`${formatTokensYi(tokens)} ${formatMoney(cost)}`);
  }
  tray.setTitle(parts.join('  '), { fontType: 'monospacedDigit' });
  tray.setToolTip('Cockpit Quota Monitor — C: Claude Code 5H·7D 剩余%' +
    (hasFable(claude) ? ' / F: Fable 周剩余%(🟢🟡🔴)' : '') +
    (hideCodex ? '' : ' / X: Codex 5H·7D 剩余%') + ' / 今日 CC Switch 用量');
  tray.setContextMenu(buildTrayMenu(snapshot));
}

function createTray() {
  // Empty image + text title = a text-only menu bar extra.
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle('C --', { fontType: 'monospacedDigit' });
  logLine('tray created');
  sendSnapshot();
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
  if (IS_MAC) {
    // Menu bar extra only: no Dock icon, no floating window, no taskbar games.
    if (app.dock) {
      app.dock.hide();
    }
    createTray();
  } else {
    createWindow();
    // Keep it pinned above the taskbar continuously (the "always foreground" fix).
    topmostTimer = setInterval(keepOnTop, 1500);
    ['display-added', 'display-removed', 'display-metrics-changed'].forEach((event) => {
      screen.on(event, restorePosition);
    });
  }
  queryCcSwitchUsage();
  ccSwitchTimer = setInterval(queryCcSwitchUsage, 15000);
  fs.watchFile(CLAUDE_STATUSLINE_FILE, { interval: 5000 }, sendSnapshot);
  // Pull the real Claude quota immediately, then keep it fresh on a slow,
  // self-rescheduling timer (runClaudeUsagePoll schedules its own next run).
  runClaudeUsagePoll();
  runCodexUsagePoll();
  codexUsageTimer = setInterval(runCodexUsagePoll, CODEX_POLL_MS);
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

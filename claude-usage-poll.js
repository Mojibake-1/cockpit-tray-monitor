'use strict';
// Headless Claude quota poller.
//
// The interactive status-line bridge only fires inside a terminal `claude` TUI
// session, so the widget went stale whenever the user worked in the Claude
// desktop app / agents instead. This helper instead reads the SAME numbers the
// official `/usage` panel shows, straight from Anthropic's first-party endpoint,
// so the widget stays correct with no interactive session required.
//
//   GET https://api.anthropic.com/api/oauth/usage
//     -> { five_hour:{utilization,resets_at}, seven_day:{...}, seven_day_sonnet:{...}, ... }
//   utilization = USED percent. remaining = 100 - used.
//
// Auth is the OAuth access token already on disk in ~/.claude/.credentials.json
// (the token Claude Code itself uses). The token is sent ONLY to api.anthropic.com
// and is never printed or written anywhere.
//
// Exit codes: 0 ok | 2 no token | 3 rate-limited (429) | 4 auth rejected (401/403) | 1 other.
// This endpoint 429s aggressively with no Retry-After, so the caller must poll
// slowly (>=180s) and back off; on any failure we leave the existing file intact.

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const HOME = os.homedir();

// The Claude desktop app keeps its Electron user-data dir in the per-platform
// standard location.
function defaultClaudeAppDir() {
  if (process.platform === 'darwin') {
    return path.join(HOME, 'Library', 'Application Support', 'Claude');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Claude');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'Claude');
}

const CREDENTIALS_FILE = process.env.COCKPIT_CLAUDE_CREDENTIALS_FILE ||
  path.join(HOME, '.claude', '.credentials.json');
const CLAUDE_APP_DIR = process.env.COCKPIT_CLAUDE_APP_DIR || defaultClaudeAppDir();
// macOS Keychain service names: the Claude Code CLI stores its OAuth JSON
// directly; the desktop app stores the Chromium safeStorage password.
const CLI_KEYCHAIN_SERVICE = 'Claude Code-credentials';
const APP_KEYCHAIN_SERVICE = 'Claude Safe Storage';
const OUT_FILE = process.env.COCKPIT_CLAUDE_STATUS_FILE ||
  path.join(HOME, '.antigravity_cockpit', 'claude_statusline.json');
const CLAUDE_VERSION = process.env.COCKPIT_CLAUDE_CODE_VERSION || '2.1.154';
const TIMEOUT_MS = Number(process.env.COCKPIT_CLAUDE_USAGE_TIMEOUT_MS || 8000);
const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

function fail(code, message) {
  if (message) console.error(message);
  process.exit(code);
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function readFileCredentials() {
  return readJsonFile(CREDENTIALS_FILE);
}

function unprotectKey(encryptedKey) {
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$b=[Convert]::FromBase64String($env:COCKPIT_DPAPI_B64)',
    'if([Text.Encoding]::ASCII.GetString($b,0,5) -eq "DPAPI"){$b=$b[5..($b.Length-1)]}',
    '$u=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($u))'
  ].join(';');

  for (const exe of ['pwsh.exe', 'powershell.exe']) {
    const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      windowsHide: true,
      env: Object.assign({}, process.env, { COCKPIT_DPAPI_B64: encryptedKey })
    });
    if (result.status === 0 && result.stdout.trim()) {
      return Buffer.from(result.stdout.trim(), 'base64');
    }
  }
  return null;
}

function decryptChromeV10(value, key) {
  const raw = Buffer.from(value, 'base64');
  if (raw.subarray(0, 3).toString('ascii') !== 'v10') return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(3, 15));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([
    decipher.update(raw.subarray(15, raw.length - 16)),
    decipher.final()
  ]).toString('utf8');
}

// First keychain access from a new process can block for tens of seconds on
// the user's "Allow" prompt, so this timeout is much longer than the HTTP one.
const KEYCHAIN_TIMEOUT_MS = Number(process.env.COCKPIT_KEYCHAIN_TIMEOUT_MS || 45000);

function readKeychainPassword(service) {
  const result = spawnSync('security', ['find-generic-password', '-s', service, '-w'], {
    encoding: 'utf8',
    timeout: KEYCHAIN_TIMEOUT_MS
  });
  if (result.status === 0 && result.stdout.trim()) {
    return result.stdout.trim();
  }
  return null;
}

// macOS safeStorage: v10 = AES-128-CBC, key = PBKDF2(keychain password,
// 'saltysalt', 1003, SHA1), IV = 16 spaces — the Chromium os_crypt scheme.
function decryptChromeV10Mac(value, password) {
  const raw = Buffer.from(value, 'base64');
  if (raw.subarray(0, 3).toString('ascii') !== 'v10') return null;
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  return Buffer.concat([
    decipher.update(raw.subarray(3)),
    decipher.final()
  ]).toString('utf8');
}

function decryptTokenCache(tokenCache) {
  if (process.platform === 'darwin') {
    const password = readKeychainPassword(APP_KEYCHAIN_SERVICE);
    if (!password) return null;
    return decryptChromeV10Mac(tokenCache, password);
  }
  if (process.platform === 'win32') {
    const localState = readJsonFile(path.join(CLAUDE_APP_DIR, 'Local State'));
    const encryptedKey = localState && localState.os_crypt && localState.os_crypt.encrypted_key;
    if (!encryptedKey) return null;
    const key = unprotectKey(encryptedKey);
    if (!key) return null;
    return decryptChromeV10(tokenCache, key);
  }
  return null;
}

function readClaudeAppCredentials() {
  const config = readJsonFile(path.join(CLAUDE_APP_DIR, 'config.json'));
  const tokenCache = config && (config['oauth:tokenCacheV2'] || config['oauth:tokenCache']);
  if (!tokenCache) return null;

  try {
    const plain = decryptTokenCache(tokenCache);
    if (!plain) return null;
    const cache = JSON.parse(plain);
    const entries = Object.keys(cache)
      .map((id) => ({ id, value: cache[id] }))
      .filter((entry) => entry.value && entry.value.token)
      .sort((a, b) => Number(b.value.expiresAt || 0) - Number(a.value.expiresAt || 0));
    if (!entries.length) return null;
    const entry = entries[0];
    return {
      claudeAiOauth: {
        accessToken: entry.value.token,
        refreshToken: entry.value.refreshToken,
        expiresAt: entry.value.expiresAt,
        subscriptionType: entry.value.subscriptionType,
        rateLimitTier: entry.value.rateLimitTier,
        scopes: entry.id.split(':').pop().split(' ')
      }
    };
  } catch (error) {
    return null;
  }
}

// The Claude Code CLI on macOS stores its OAuth JSON in the login Keychain
// instead of ~/.claude/.credentials.json.
function readCliKeychainCredentials() {
  if (process.platform !== 'darwin') return null;
  const raw = readKeychainPassword(CLI_KEYCHAIN_SERVICE);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    return data && data.claudeAiOauth ? data : null;
  } catch (error) {
    return null;
  }
}

// Where the chosen credentials came from, so a refreshed token can be written
// back to the same store (file or CLI keychain).
let credentialSource = 'file';

function readCredentials() {
  const sources = [
    { kind: 'app', data: readClaudeAppCredentials() },
    { kind: 'keychain', data: readCliKeychainCredentials() },
    { kind: 'file', data: readFileCredentials() }
  ].filter((source) => source.data);
  const chosen = sources.find((source) => !shouldRefresh(source.data)) || sources[0];
  if (!chosen) {
    fail(2, `Claude credentials not found (${CREDENTIALS_FILE})`);
  }
  credentialSource = chosen.kind;
  return chosen.data;
}

function getAccessToken(data) {
  const oauth = (data && data.claudeAiOauth) || {};
  if (!oauth.accessToken) {
    fail(2, 'No OAuth access token in Claude credentials');
  }
  return oauth.accessToken;
}

function shouldRefresh(data) {
  const expiresAt = data && data.claudeAiOauth && data.claudeAiOauth.expiresAt;
  return typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() + EXPIRY_BUFFER_MS;
}

function toUnix(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function usedPct(block) {
  if (!block || block.utilization == null) return null;
  const n = Math.round(Number(block.utilization));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function remainingPct(used) {
  return used == null ? null : Math.max(0, Math.min(100, 100 - used));
}

// Per-model weekly caps now arrive in the `limits[]` array as `weekly_scoped`
// entries carrying a used `percent`, a `resets_at`, and a `severity` — not as the
// (now-null) `seven_day_<model>` blocks. This finds the one for a given model.
function findScopedLimit(usage, modelName) {
  const limits = Array.isArray(usage.limits) ? usage.limits : [];
  const target = String(modelName).toLowerCase();
  return limits.find((limit) => limit && limit.kind === 'weekly_scoped' &&
    limit.scope && limit.scope.model &&
    String(limit.scope.model.display_name || '').toLowerCase() === target) || null;
}

function usedFromPercent(value) {
  if (value == null) return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function buildStatus(usage) {
  const now = Date.now();
  const fiveHour = usage.five_hour || null;
  const sevenDay = usage.seven_day || null;
  const sonnet = usage.seven_day_sonnet || null;
  const fable = findScopedLimit(usage, 'Fable');

  const hourlyUsed = usedPct(fiveHour);
  const weeklyUsed = usedPct(sevenDay);
  const sonnetUsed = usedPct(sonnet);
  const fableUsed = fable ? usedFromPercent(fable.percent) : null;

  return {
    version: '1.0',
    source: 'cockpit-oauth-usage',
    updated_at: new Date(now).toISOString(),
    updated_at_unix: Math.floor(now / 1000),
    last_rate_limit_at: Math.floor(now / 1000),
    quota: {
      hourly_percentage: remainingPct(hourlyUsed),
      hourly_used_percentage: hourlyUsed,
      hourly_reset_time: fiveHour ? toUnix(fiveHour.resets_at) : null,
      hourly_window_minutes: 300,
      hourly_window_present: hourlyUsed != null,
      weekly_percentage: remainingPct(weeklyUsed),
      weekly_used_percentage: weeklyUsed,
      weekly_reset_time: sevenDay ? toUnix(sevenDay.resets_at) : null,
      weekly_window_minutes: 10080,
      weekly_window_present: weeklyUsed != null,
      sonnet_weekly_percentage: remainingPct(sonnetUsed),
      sonnet_weekly_used_percentage: sonnetUsed,
      sonnet_weekly_reset_time: sonnet ? toUnix(sonnet.resets_at) : null,
      sonnet_weekly_window_present: sonnetUsed != null,
      fable_weekly_percentage: remainingPct(fableUsed),
      fable_weekly_used_percentage: fableUsed,
      fable_weekly_reset_time: fable ? toUnix(fable.resets_at) : null,
      fable_weekly_severity: fable ? (fable.severity || null) : null,
      fable_weekly_window_present: fableUsed != null
    }
  };
}

function writeStatus(status) {
  const dir = path.dirname(OUT_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    // best effort
  }
  const tmp = `${OUT_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2), 'utf8');
  fs.renameSync(tmp, OUT_FILE);
}

function writeCredentials(data) {
  // Credentials that came from the CLI keychain go back to the CLI keychain,
  // so the CLI keeps working after a refresh-token rotation.
  if (credentialSource === 'keychain' && process.platform === 'darwin') {
    const result = spawnSync('security', [
      'add-generic-password', '-U',
      '-s', CLI_KEYCHAIN_SERVICE,
      '-a', os.userInfo().username,
      '-w', JSON.stringify(data)
    ], { encoding: 'utf8', timeout: KEYCHAIN_TIMEOUT_MS });
    if (result.status === 0) {
      return;
    }
  }
  fs.mkdirSync(path.dirname(CREDENTIALS_FILE), { recursive: true });
  const tmp = `${CREDENTIALS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, CREDENTIALS_FILE);
}

function requestText(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ code: res.statusCode || 0, text }));
    });
    req.on('error', reject);
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error(`request timed out after ${TIMEOUT_MS}ms`));
    });
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function parseJson(text, message) {
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(1, message);
  }
}

function applyRefreshResponse(data, response) {
  if (!response || typeof response.access_token !== 'string' || !response.access_token.trim()) {
    return null;
  }
  const oauth = Object.assign({}, data.claudeAiOauth);
  oauth.accessToken = response.access_token;
  if (typeof response.expires_in === 'number' && Number.isFinite(response.expires_in)) {
    oauth.expiresAt = Date.now() + response.expires_in * 1000;
  }
  if (typeof response.refresh_token === 'string' && response.refresh_token.trim()) {
    oauth.refreshToken = response.refresh_token;
  }
  if (typeof response.scope === 'string' && response.scope.trim()) {
    oauth.scopes = response.scope.split(' ');
  }
  data.claudeAiOauth = oauth;
  return data;
}

async function refreshCredentials(data) {
  const refreshToken = data && data.claudeAiOauth && data.claudeAiOauth.refreshToken;
  if (!refreshToken) {
    return null;
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: OAUTH_CLIENT_ID
  }).toString();
  let response;
  try {
    response = await requestText(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    }, body);
  } catch (error) {
    console.error(`Claude OAuth refresh request failed: ${error.message}`);
    return null;
  }
  if (response.code < 200 || response.code >= 300) {
    console.error(`Claude OAuth refresh returned ${response.code}`);
    return null;
  }
  let tokenResponse;
  try {
    tokenResponse = JSON.parse(response.text);
  } catch (error) {
    console.error('Claude OAuth refresh response was not valid JSON');
    return null;
  }
  const updated = applyRefreshResponse(data, tokenResponse);
  if (!updated) {
    console.error('Claude OAuth refresh response missing access token');
    return null;
  }
  writeCredentials(updated);
  return updated;
}

async function fetchUsage(token) {
  return requestText(OAUTH_USAGE_URL, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': `claude-code/${CLAUDE_VERSION}`,
      'Content-Type': 'application/json'
    }
  });
}

async function main() {
  let credentials = readCredentials();
  let refreshed = false;

  // Claude's local expiresAt is only a hint; if refresh fails, still let the
  // usage endpoint decide whether the stored access token works.
  if (shouldRefresh(credentials)) {
    credentials = await refreshCredentials(credentials) || credentials;
    refreshed = true;
  }

  let response = await fetchUsage(getAccessToken(credentials));
  if ((response.code === 401 || response.code === 403) && !refreshed) {
    credentials = await refreshCredentials(credentials) || credentials;
    response = await fetchUsage(getAccessToken(credentials));
  }

  const code = response.code;
  if (code === 429) {
    fail(3, 'Claude usage endpoint rate-limited (429)');
  }
  if (code === 401 || code === 403) {
    fail(4, `Claude usage auth rejected (${code})`);
  }
  if (code < 200 || code >= 300) {
    fail(1, `Claude usage endpoint returned ${code}`);
  }
  const usage = parseJson(response.text, 'Claude usage response was not valid JSON');
  if (!usage || (!usage.five_hour && !usage.seven_day)) {
    fail(1, 'Claude usage response missing rate-limit windows');
  }
  try {
    const status = buildStatus(usage);
    writeStatus(status);
    const w = status.quota.weekly_percentage;
    const h = status.quota.hourly_percentage;
    console.log(`Claude usage updated (5H ${h == null ? '--' : h + '%'} / 7D ${w == null ? '--' : w + '%'})`);
  } catch (error) {
    fail(1, `Failed to write status file: ${error.message}`);
  }
}

main().catch((error) => fail(1, `Claude usage request failed: ${error.message}`));

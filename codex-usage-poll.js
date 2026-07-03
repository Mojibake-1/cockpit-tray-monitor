'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const COCKPIT_DIR = path.join(os.homedir(), '.antigravity_cockpit');
const REGISTRY_FILE = process.env.COCKPIT_CODEX_ACCOUNTS_FILE ||
  path.join(COCKPIT_DIR, 'codex_accounts.json');
const ACCOUNTS_DIR = process.env.COCKPIT_CODEX_ACCOUNTS_DIR ||
  path.join(COCKPIT_DIR, 'codex_accounts');
const TIMEOUT_MS = Number(process.env.COCKPIT_CODEX_USAGE_TIMEOUT_MS || 15000);

function fail(code, message) {
  if (message) console.error(message);
  process.exit(code);
}

function readJson(filePath, message) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    fail(2, `${message}: ${error.message}`);
  }
}

function currentAccountFile() {
  const registry = readJson(REGISTRY_FILE, 'Codex account registry unavailable');
  const currentId = registry && registry.current_account_id;
  if (!currentId) {
    fail(2, 'No current Codex account');
  }
  return path.join(ACCOUNTS_DIR, `${currentId}.json`);
}

function remainingPercent(used) {
  const n = Math.round(Number(used));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, 100 - n));
}

function resolveCodexCommand() {
  if (process.env.CODEX_COMMAND) {
    return process.env.CODEX_COMMAND;
  }
  if (process.platform !== 'win32') {
    // Electron launched outside a shell may not have the user's PATH, so probe
    // the usual install locations before falling back to a bare `codex`.
    const candidates = [
      path.join(os.homedir(), '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex'
    ];
    return candidates.find((file) => fs.existsSync(file)) || 'codex';
  }
  try {
    const candidates = execFileSync('where.exe', ['codex'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return candidates.find((file) => /\\ProgramData\\Codex\\bin\\codex\.cmd$/i.test(file)) ||
      candidates.find((file) => /\\npm\\codex\.cmd$/i.test(file)) ||
      candidates.find((file) => /\.(cmd|bat)$/i.test(file)) ||
      candidates.find((file) => /\\resources\\codex\.exe$/i.test(file)) ||
      candidates.find((file) => /\.exe$/i.test(file)) ||
      candidates[0] ||
      'codex';
  } catch (error) {
    return 'codex';
  }
}

function spawnCodexAppServer() {
  const command = resolveCodexCommand();
  const args = ['-s', 'read-only', '-a', 'untrusted', 'app-server'];
  if (process.platform === 'win32') {
    const isShim = /\.(cmd|bat)$/i.test(command);
    return spawn(isShim ? 'cmd.exe' : command, isShim ? ['/c', command, ...args] : args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  }
  return spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
}

function fetchRateLimits() {
  return new Promise((resolve, reject) => {
    const child = spawnCodexAppServer();
    let buffer = '';
    let stderr = '';
    let resolved = false;
    let id = 0;
    let rateLimitsId = null;

    function settle(error, result) {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }

    const timer = setTimeout(() => {
      settle(new Error(`Codex RPC timeout after ${TIMEOUT_MS}ms`));
    }, TIMEOUT_MS);

    function send(method, params) {
      const rpcId = ++id;
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method,
        params: params || {}
      }) + '\n');
      return rpcId;
    }

    const initId = send('initialize', {
      clientInfo: { name: 'cockpit-tray-monitor', version: '1.0.0' }
    });

    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => settle(error));
    child.on('close', (code) => {
      if (!resolved) {
        settle(new Error((stderr || `Codex exited with ${code}`).trim()));
      }
    });

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          continue;
        }
        if (message.id == null) continue;

        if (message.id === initId) {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'initialized',
            params: {}
          }) + '\n');
          rateLimitsId = send('account/rateLimits/read');
          continue;
        }

        if (message.id === rateLimitsId) {
          if (message.error) {
            settle(new Error(message.error.message || 'Codex rate-limit RPC failed'));
            return;
          }
          settle(null, message.result);
        }
      }
    });
  });
}

function updateAccount(account, wrapper) {
  const limits = wrapper && wrapper.rateLimits;
  const primary = limits && limits.primary;
  const secondary = limits && limits.secondary;
  if (!primary && !secondary) {
    fail(1, 'Codex RPC response missing rate-limit windows');
  }

  const quota = Object.assign({}, account.quota);
  if (primary) {
    quota.hourly_percentage = remainingPercent(primary.usedPercent);
    quota.hourly_reset_time = primary.resetsAt || null;
    quota.hourly_window_minutes = 300;
    quota.hourly_window_present = quota.hourly_percentage != null;
  }
  if (secondary) {
    quota.weekly_percentage = remainingPercent(secondary.usedPercent);
    quota.weekly_reset_time = secondary.resetsAt || null;
    quota.weekly_window_minutes = 10080;
    quota.weekly_window_present = quota.weekly_percentage != null;
  }
  if (wrapper.rateLimitResetCredits && typeof wrapper.rateLimitResetCredits.availableCount === 'number') {
    quota.reset_credits_available = wrapper.rateLimitResetCredits.availableCount;
  }

  account.quota = quota;
  account.usage_updated_at = Math.floor(Date.now() / 1000);
  if (limits && limits.planType) {
    account.plan_type = limits.planType;
  }
  return account;
}

async function main() {
  const accountFile = currentAccountFile();
  const account = readJson(accountFile, 'Codex account file unavailable');
  const wrapper = await fetchRateLimits();
  const updated = updateAccount(account, wrapper);
  const tmp = `${accountFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(updated, null, 2), 'utf8');
  fs.renameSync(tmp, accountFile);
  console.log(`Codex usage updated (5H ${updated.quota.hourly_percentage}% / 7D ${updated.quota.weekly_percentage}%)`);
}

main().catch((error) => fail(1, error.message));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const STATUS_FILE = process.env.COCKPIT_CLAUDE_STATUS_FILE ||
  path.join(os.homedir(), '.antigravity_cockpit', 'claude_statusline.json');
const TIMEOUT_MS = Number(process.env.COCKPIT_CLAUDE_REFRESH_TIMEOUT_MS || 45000);

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (error) {
    return 0;
  }
}

function existingPath(...parts) {
  const filePath = path.join(...parts);
  return fs.existsSync(filePath) ? filePath : null;
}

function getClaudeCommand() {
  if (process.env.CLAUDE_CODE_COMMAND) {
    return process.env.CLAUDE_CODE_COMMAND;
  }

  if (process.platform !== 'win32') {
    return existingPath(os.homedir(), '.local', 'bin', 'claude') ||
      existingPath(os.homedir(), '.claude', 'local', 'claude') ||
      existingPath('/opt/homebrew/bin', 'claude') ||
      existingPath('/usr/local/bin', 'claude') ||
      'claude';
  }

  return existingPath(os.homedir(), '.local', 'bin', 'claude.exe') ||
    existingPath(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd') ||
    'claude';
}

function recentlyUpdated() {
  const mtime = statMtimeMs(STATUS_FILE);
  return mtime > 0 && Date.now() - mtime < 30000;
}

function main() {
  if (recentlyUpdated()) {
    console.log('Claude statusline is already fresh');
    return;
  }

  const beforeMtime = statMtimeMs(STATUS_FILE);
  const command = getClaudeCommand();
  const isCmdShim = /\.cmd$/i.test(command);
  const child = spawn(command, ['-p', 'Reply only with OK.'], {
    windowsHide: true,
    shell: process.platform === 'win32' && isCmdShim,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  let finished = false;

  const timeout = setTimeout(() => {
    if (finished) {
      return;
    }
    child.kill();
    console.error(`Claude refresh timed out after ${TIMEOUT_MS}ms`);
    process.exit(124);
  }, TIMEOUT_MS);

  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.on('error', (error) => {
    finished = true;
    clearTimeout(timeout);
    console.error(error.message);
    process.exit(1);
  });

  child.on('close', (code) => {
    finished = true;
    clearTimeout(timeout);

    const afterMtime = statMtimeMs(STATUS_FILE);
    // Only a genuine rewrite (newer mtime) counts as a refresh. The previous
    // `>=` check passed even when the file was untouched, so the UI always
    // reported success even though nothing was refreshed.
    if (code === 0 && afterMtime > beforeMtime) {
      console.log('Claude quota refreshed');
      return;
    }

    if (code === 0) {
      // Claude ran fine but the status line file was not rewritten. Headless
      // (`claude -p`) runs do not render the status line, so they cannot refresh
      // the quota — only an interactive Claude Code session can. Report this
      // honestly instead of the old false "refreshed".
      console.error('Claude ran but the quota was not updated — open an interactive Claude Code session to refresh it');
      process.exit(3);
    }

    const message = (stderr || stdout || `Claude exited with ${code}`).trim();
    console.error(message);
    process.exit(code || 1);
  });
}

main();

# Cockpit Tray Monitor

Small quota and usage monitor: a taskbar widget on Windows, a menu bar extra on macOS.

It shows:

- Claude Code quota from the local Claude credentials and Anthropic usage endpoint.
- Codex quota from the local Codex app-server rate-limit RPC.
- CC Switch daily token and cost totals from the local SQLite database.

## Run

```powershell
npm install
npm start
```

## Platforms

- **Windows** — frameless always-on-top strip docked to the taskbar (the original form).
- **macOS** — text-only menu bar item (`C 82·64 2d5h  X 91·77 3d  0.42亿 $3.10` = Claude / Codex remaining 5H·7D % + weekly reset countdown, today's CC Switch usage; `!` marks stale data). Details and manual refresh live in the tray menu. No Dock icon.

## Local Data

The app reads local runtime data from the current user's machine.

Windows:

- `%USERPROFILE%\.antigravity_cockpit`
- `%USERPROFILE%\.claude`
- `%APPDATA%\Claude`
- `%USERPROFILE%\.cc-switch\cc-switch.db`

macOS:

- `~/.antigravity_cockpit`
- `~/.claude`
- `~/Library/Application Support/Claude` plus the login Keychain item `Claude Safe Storage` (desktop app token cache), or the Keychain item `Claude Code-credentials` (CLI)
- `~/.cc-switch/cc-switch.db`

On first run macOS may show a Keychain permission prompt for the `security` lookups; tokens are only ever sent to `api.anthropic.com`.

No credentials, logs, packaged Electron binaries, backup files, or local quota data are included in this repository.

Environment variables can override several runtime paths:

- `COCKPIT_CLAUDE_CREDENTIALS_FILE`
- `COCKPIT_CLAUDE_APP_DIR`
- `COCKPIT_CLAUDE_STATUS_FILE`
- `COCKPIT_CODEX_ACCOUNTS_FILE`
- `COCKPIT_CODEX_ACCOUNTS_DIR`
- `CODEX_COMMAND`
- `CLAUDE_CODE_COMMAND`
- `PYTHON`

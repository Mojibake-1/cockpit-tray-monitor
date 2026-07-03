# Cockpit Tray Monitor

Small Windows taskbar widget for local quota and usage visibility.

It shows:

- Claude Code quota from the local Claude credentials and Anthropic usage endpoint.
- Codex quota from the local Codex app-server rate-limit RPC.
- CC Switch daily token and cost totals from the local SQLite database.

## Run

```powershell
npm install
npm start
```

## Local Data

The app reads local runtime data from the current user's machine:

- `%USERPROFILE%\.antigravity_cockpit`
- `%USERPROFILE%\.claude`
- `%APPDATA%\Claude`
- `%USERPROFILE%\.cc-switch\cc-switch.db`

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

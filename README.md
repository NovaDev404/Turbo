# Turbo

Discord chat agent. Mention it, DM it, or start a message with `Turbo` / `Hey turbo`.

## Modes

- **Everyone**: agent loop with Discord history tools
- **Owner** (`OWNER_USER_ID`, default `1343335014502498388`): full agent with unlimited tool rounds
  - web search + page reading
  - python / bash sandbox (Docker-isolated by default)
  - sandbox files
  - image analysis + Discord file attach
  - web directory management (`/var/www/sideloading/htdocs/bot/`): list, read, write, delete files/folders

## Security

- File tools (`read_file`, `write_file`, `download_url_file`, etc.) are confined to `sandbox/` directory with path traversal and symlink protection
- Web directory tools (`list_web_files`, `read_web_file`, `write_web_file`, `delete_web_file`, `delete_web_folder`) are confined to `/var/www/sideloading/htdocs/bot/` with path traversal protection and cannot delete the root directory
- `run_bash` and `run_python` execute in Docker containers with:
  - Memory and CPU limits
  - Dropped capabilities (`--cap-drop=ALL`)
  - `no-new-privileges` security option
  - Sandbox directory mounted as the only host filesystem volume
  - Runs as the host user UID/GID for proper file permissions
  - Container filesystem is writable for downloads, temp files, package installs, etc.
  - Network access available for downloads, API calls, etc.

If Docker is unavailable, commands fall back to direct process execution (less isolated). Set `ENABLE_DOCKER_ISOLATION=false` in `.env` to disable Docker isolation.

## Setup

```bash
cd /home/novadev/server/Turbo
npm install
cp .env.example .env
cp preferences.example.json preferences.json
```

Edit `.env` and `preferences.json`, then:

```bash
npm start
```

## Web Publishing Setup

To enable web directory tools (owner only), set up the web directory:

```bash
sudo mkdir -p /var/www/sideloading/htdocs/bot
sudo chown novadev:novadev /var/www/sideloading/htdocs/bot
sudo chmod 755 /var/www/sideloading/htdocs/bot
```

Replace `novadev:novadev` with the user running the bot.

### Web Directory Tools (Owner Only)

- `list_web_files` - Browse files/folders in `/var/www/sideloading/htdocs/bot/`
- `read_web_file` - Read a file from the web directory
- `write_web_file` - Create or edit a file directly in the web directory
- `delete_web_file` - Delete a file from the web directory
- `delete_web_folder` - Delete a folder and all its contents
- `publish_to_web` - Copy a file from sandbox to the web directory

All web directory operations are confined to `/var/www/sideloading/htdocs/bot/` with path traversal protection.

## Running with PM2

To run the bot as a persistent service with PM2:

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

Useful PM2 commands:
- `pm2 logs turbo` — view logs
- `pm2 restart turbo` — restart the bot
- `pm2 stop turbo` — stop the bot
- `pm2 delete turbo` — remove from PM2

## Notes

- Gemini is preferred, OpenRouter is fallback
- Keys live in Turbo's own `preferences.json`
- Sandbox files go in `sandbox/`
- Docker image defaults to `python:3` (Debian-based, includes curl/wget/bash, ~350MB uncompressed); customize via `DOCKER_IMAGE` env var

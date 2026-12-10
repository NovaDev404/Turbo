# Turbo
<img width="100%" alt="turbo_banner" src="https://github.com/user-attachments/assets/1d880675-0d66-403b-a235-5a746b6ca0c1" />

Turbo is a Discord chat agent for NexSideloading. Mention the bot, DM it, or start a message with `Turbo` or `Hey turbo`.

## Features

### Available to everyone

- **Discord history** — search messages, view recent messages, open a message and list accessible text channels.
- **Web** — search the web and read public webpages.
- **Attachments** — list, download, read and analyse Discord attachments, and attach sandbox files to a reply. Image analysis tries Ally first, then Gemini and OpenRouter.
- **NexCerts** — list certificates, retrieve certificate details and check certificate files.
- **App Store** — browse recently added apps, search apps and retrieve app details.

### Owner tools

The configured owner (`OWNER_USER_ID`) also has access to:

- **Shell and Python** — execute commands and Python code inside the Docker-isolated sandbox.
- **Sandbox files** — list, read, write and delete files.
- **Downloads** — download public HTTP/HTTPS files into the sandbox.
- **Website publishing** — publish sandbox files and manage files under `/var/www/sideloading/htdocs/bot/`.
- **API key checks** — check configured Ally, Gemini and OpenRouter keys.

The agent allows up to 100 tool rounds per request by default. Change this with `MAX_TOOL_ROUNDS`.

## Requirements

- Node.js 18 or newer.
- Python 3.
- Docker for the isolated shell and Python tools (recommended and enabled by default).
- A Discord bot token with the required Gateway intents enabled.
- Ally, Gemini and/or OpenRouter API keys.

## Setup

Clone the repository and install its Node.js and Python dependencies:

```bash
git clone https://github.com/NovaDev404/Turbo.git
cd Turbo

npm install

python3 -m venv .venv
. .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements.txt

cp .env.example .env
cp preferences.example.json preferences.json
```

Edit `.env` and `preferences.json`:

- Set `DISCORD_TOKEN` to your Discord bot token.
- Set `OWNER_USER_ID` to the Discord user ID that should receive owner-only tools.
- Set `AI_CHAT_SERVER_ID` if the bot should only respond in one server.
- Add your Gemini and/or OpenRouter API keys to `preferences.json`, or use the supported environment variables.

The web search helper automatically uses `.venv/bin/python` when the project virtual environment exists. Set `TURBO_PYTHON` to override the Python executable.

Start the Discord bot:

```bash
npm start
```

## HTTP API

The optional HTTP API is separate from the Discord bot. It exposes:

- `POST /chat` — streaming chat responses.
- `GET /health` — a basic service health check.

The `/chat` endpoint requires a bearer token. Generate a strong token:

```bash
openssl rand -hex 32
```

Put the generated value in `TURBO_API_TOKEN` in `.env`. The API refuses to start when the token is missing or shorter than 32 characters.

Optional API settings:

- `API_PORT` — listening port (default: `3001`).
- `API_CORS_ORIGINS` — comma-separated browser origins permitted to make cross-origin requests. Leave empty to deny cross-origin browser access.
- `API_RATE_LIMIT_MAX` — maximum `/chat` requests per client IP per window (default: `20`).
- `API_RATE_LIMIT_WINDOW_MS` — rate-limit window in milliseconds (default: `60000`).

Run the API separately:

```bash
npm run api
```

**Keep `TURBO_API_TOKEN` private. Never put it in client-side JavaScript, a public website bundle or a mobile app.** Browser applications should call their own authenticated backend, which can then call Turbo's API.

## Security

- Owner-only tools are checked against `OWNER_USER_ID` in the tool execution layer as well as when tools are offered to the model.
- Sandbox and website file operations enforce root-directory boundaries and symlink-aware path checks.
- Shell and Python execution use Docker by default, with memory, CPU, process-count and temporary-filesystem limits, dropped Linux capabilities, `no-new-privileges`, a read-only container root filesystem and a non-root UID/GID.
- Docker bridge networking allows sandbox processes to access the internet. It is not an egress firewall: depending on the host's Docker/firewall configuration, a container may also reach private-network services or the Docker host. Keep secrets and sensitive files out of the sandbox, and use host firewall rules when private-network access must be blocked.
- Host execution is disabled by default. Keep `ENABLE_DOCKER_ISOLATION=true` and `ALLOW_HOST_EXECUTION=false` in production. If Docker is unavailable, Turbo refuses to execute commands rather than silently running them on the host.
- Outbound URL downloads and webpage reads allow HTTP/HTTPS only, reject private/local IP destinations, pin resolved addresses and validate redirect destinations.
- The HTTP API requires bearer authentication, applies a per-IP rate limit and limits JSON request size. CORS is restricted to `API_CORS_ORIGINS`.

## Website publishing setup

To enable owner-only website file tools, create the target directory and grant access to the user running Turbo:

```bash
sudo mkdir -p /var/www/sideloading/htdocs/bot
sudo chown <bot-user>:<bot-group> /var/www/sideloading/htdocs/bot
sudo chmod 755 /var/www/sideloading/htdocs/bot
```

Replace `<bot-user>:<bot-group>` with the service account that runs Turbo.

## Running with PM2

To run the bot as a persistent service:

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
pm2 startup
```

Useful PM2 commands:

- `pm2 logs turbo` — view logs.
- `pm2 restart turbo` — restart the bot.
- `pm2 stop turbo` — stop the bot.
- `pm2 delete turbo` — remove it from PM2.

## Notes

- Ally is tried first for chat and image analysis, followed by Gemini and OpenRouter. Image analysis uses Ally's OpenAI-compatible Chat Completions endpoint and falls back when a key/model lacks vision access. A tool conversation stays on the provider that started it so provider-specific tool signatures and state are preserved; failed keys rotate within that provider.
- Provider keys and model preferences are stored in `preferences.json` unless supplied through environment variables.
- Sandbox files are stored in `sandbox/`.
- The default Docker image is `python:3`. Override it with `DOCKER_IMAGE` if your workload needs a different runtime.
- Python helper dependencies are listed in `requirements.txt`.

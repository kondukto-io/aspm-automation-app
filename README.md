# ASPM Automation App

A GitHub App that executes configurable shell commands in response to webhook events. Define commands in a YAML file, and the app runs them automatically when installations, repository additions, or other GitHub events occur.

Supports **GitHub.com** and **GitHub Enterprise Server**.

## How It Works

```
GitHub Event ──> Webhook ──> App ──> commands.yaml lookup ──> Shell Execution
                                         │
                                         ├── {{variables}} resolved from payload
                                         ├── WEBHOOK_* env vars injected
                                         └── Commands run sequentially (fail-forward)
```

1. A GitHub webhook event arrives (e.g. `installation.created`)
2. The app matches it to an entry in `commands.yaml`
3. Payload data (repo name, owner, sender, etc.) is injected into commands via `{{variable}}` placeholders
4. Each command runs sequentially via `/bin/sh`; if one fails, the error is logged and the next command runs

For **multi-repo events** (`installation.created`, `installation_repositories.added`), the entire command list runs once **per repository** in the payload.

## Prerequisites

- **Node.js** >= 18
- A registered **GitHub App** with webhook access

## Quick Start

```bash
cp .env.example .env
# Edit .env: set APP_ID, WEBHOOK_SECRET
# Place your private-key.pem in this directory

npm install
npm start
```

## Project Structure

```
.
├── index.js            # App entry point — webhook server & command executor
├── commands.yaml       # Event-to-command mapping (edit this)
├── package.json
├── .env.example        # Environment variable reference
├── Dockerfile          # Multi-stage production build
└── private-key.pem     # GitHub App private key (not committed)
```

## Setup

### 1. Create a GitHub App

1. Go to **Settings > Developer settings > GitHub Apps > New GitHub App**
   - For GitHub Enterprise: `https://<your-ghe-host>/settings/apps/new`
2. Fill in:
   - **App name**: ASPM Automation
   - **Homepage URL**: any URL
   - **Webhook URL**: `https://<your-server>:3000/api/webhook`
   - **Webhook secret**: generate a strong secret
3. Set permissions:
   - **Metadata**: Read-only
4. Subscribe to events:
   - Installation
   - Repository
5. Click **Create GitHub App**
6. Note your **App ID**
7. Generate and download a **Private Key** (`.pem` file)

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env` with your values. See [Environment Variables](#environment-variables) for all options.

For **GitHub Enterprise Server**, set:

```
GITHUB_ENTERPRISE_HOSTNAME=github.yourcompany.com
```

### 3. Define Commands

Edit `commands.yaml` to configure what runs on each event. See [Commands Configuration](#commands-configuration) for full syntax.

### 4. Install the App

Go to your GitHub App's public page and click **Install App**, then select the target organizations or repositories.

## Commands Configuration

### YAML Structure

```yaml
events:
  <event.action>:
    commands:
      - name: "Human-readable name"       # required
        run: "shell command"               # required
        timeout: 30                        # optional (seconds, default: 30)
```

Each event key maps to a list of commands. Commands run in order. The `name` field is used in log output.

### Single-line vs Multi-line Commands

Single-line:

```yaml
- name: "Ping"
  run: "echo 'Hello from {{repo_full_name}}'"
```

Multi-line (use YAML `|` block scalar). Lines run sequentially with `set -e` — if any line fails, the remaining lines in that block are skipped:

```yaml
- name: "Register and notify"
  run: |
    echo 'Registering {{repo_full_name}}'
    curl -X POST https://api.internal/repos -d '{"repo":"{{repo_full_name}}"}'
    echo 'Done'
  timeout: 60
```

### Available Variables

Variables use Mustache-style `{{variable}}` syntax (avoids conflicts with shell `$VAR` and GitHub Actions `${{ }}`).

| Variable | Description | Example |
|---|---|---|
| `{{event}}` | Event name | `installation` |
| `{{action}}` | Event action | `created` |
| `{{sender}}` | User who triggered the event | `octocat` |
| `{{owner}}` | Repository owner / organization | `my-org` |
| `{{repo_name}}` | Repository name | `my-repo` |
| `{{repo_full_name}}` | Full repository path | `my-org/my-repo` |
| `{{repo_id}}` | Numeric repository ID | `123456789` |
| `{{repo_url}}` | Repository URL | `https://github.com/my-org/my-repo` |
| `{{installation_id}}` | GitHub App installation ID | `42` |
| `{{default_branch}}` | Default branch name | `main` |

### WEBHOOK_* Environment Variables

All variables are also passed as environment variables with a `WEBHOOK_` prefix to child processes. Scripts can use either mechanism:

| Template Variable | Environment Variable |
|---|---|
| `{{event}}` | `WEBHOOK_EVENT` |
| `{{action}}` | `WEBHOOK_ACTION` |
| `{{sender}}` | `WEBHOOK_SENDER` |
| `{{owner}}` | `WEBHOOK_OWNER` |
| `{{repo_name}}` | `WEBHOOK_REPO_NAME` |
| `{{repo_full_name}}` | `WEBHOOK_REPO_FULL_NAME` |
| `{{repo_id}}` | `WEBHOOK_REPO_ID` |
| `{{repo_url}}` | `WEBHOOK_REPO_URL` |
| `{{installation_id}}` | `WEBHOOK_INSTALLATION_ID` |
| `{{default_branch}}` | `WEBHOOK_DEFAULT_BRANCH` |

Example script using env vars:

```bash
#!/bin/bash
echo "Event: $WEBHOOK_EVENT.$WEBHOOK_ACTION"
echo "Repo:  $WEBHOOK_REPO_FULL_NAME (ID: $WEBHOOK_REPO_ID)"
echo "URL:   $WEBHOOK_REPO_URL"
```

### Multi-Repo Events

The events `installation.created` and `installation_repositories.added` can contain multiple repositories in a single payload. When this happens, the **entire command list runs once per repository**:

```
Event payload: [repo-a, repo-b, repo-c]

  repo-a → command 1 → command 2
  repo-b → command 1 → command 2
  repo-c → command 1 → command 2
```

All other events (e.g. `repository.created`, `push`) carry a single repository and commands run once.

### Supported Events

Any [GitHub webhook event](https://docs.github.com/en/webhooks/webhook-events-and-payloads) can be used as a key in `commands.yaml`, as long as the GitHub App is subscribed to it. Common examples:

| Event Key | Trigger |
|---|---|
| `installation.created` | App installed on an org/user |
| `installation_repositories.added` | Repos added to an existing installation |
| `repository.created` | New repository created |
| `push` | Code pushed to a branch |
| `pull_request.opened` | PR opened |

To use additional events, subscribe to them in your GitHub App settings and add matching entries in `commands.yaml`.

### Error Handling

| Scenario | Behavior |
|---|---|
| `commands.yaml` not found | Fatal — app exits with code 1 |
| YAML parse error | Fatal — app exits with code 1 |
| Unknown `{{variable}}` | Warning logged, replaced with empty string |
| Command fails (non-zero exit) | Error logged, next command runs |
| Command times out | Error logged, next command runs |

## Docker

### Build

```bash
docker build -t aspm-automation-app .
```

The Dockerfile uses a **two-stage build**: stage 1 installs dependencies, stage 2 copies only the runtime artifacts into a minimal Alpine image with `bash`, `curl`, and `jq` pre-installed.

### Run

```bash
docker run -d \
  --name aspm-automation \
  --env-file .env \
  -v $(pwd)/private-key.pem:/app/private-key.pem:ro \
  -v $(pwd)/commands.yaml:/app/commands.yaml:ro \
  -p 3000:3000 \
  --restart unless-stopped \
  aspm-automation-app
```

- `private-key.pem` is mounted read-only (never baked into the image)
- `commands.yaml` can be mounted to override the default copy inside the image
- Custom scripts can be mounted to `/app/scripts/`

### Health Check

The container includes a built-in `HEALTHCHECK`. You can also probe it manually:

```bash
curl http://localhost:3000/healthz
# {"status":"ok","timestamp":"..."}

curl http://localhost:3000/readyz
# {"status":"ready","timestamp":"..."}
```

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `APP_ID` | Yes | — | GitHub App ID |
| `WEBHOOK_SECRET` | Yes | — | Webhook secret for signature verification |
| `PRIVATE_KEY_PATH` | No | `./private-key.pem` | Path to the private key file |
| `GITHUB_ENTERPRISE_HOSTNAME` | No | — | GHE hostname (e.g. `github.corp.com`) |
| `PORT` | No | `3000` | HTTP server port |
| `WEBHOOK_PATH` | No | `/api/webhook` | Webhook endpoint path |
| `COMMANDS_CONFIG_PATH` | No | `./commands.yaml` | Path to commands configuration file |
| `DEFAULT_COMMAND_TIMEOUT` | No | `30` | Default command timeout in seconds |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, `error` |
| `NODE_EXTRA_CA_CERTS` | No | — | Path to CA certificate bundle (for GHE with custom certs) |

## API Endpoints

| Path | Method | Description |
|---|---|---|
| `/api/webhook` | POST | GitHub webhook receiver |
| `/healthz` | GET | Liveness probe |
| `/readyz` | GET | Readiness probe |

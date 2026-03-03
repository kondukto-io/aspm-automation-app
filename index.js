import dotenv from 'dotenv'
import fs from 'fs'
import http from 'http'
import path from 'path'
import { fileURLToPath } from 'url'
import { execSync } from 'child_process'
import yaml from 'js-yaml'
import { Octokit, App } from 'octokit'
import { createNodeMiddleware } from '@octokit/webhooks'

// Load environment variables
dotenv.config()

// ES module __dirname equivalent
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ── Configuration ──────────────────────────────────────────────────────────────

const appId = process.env.APP_ID
const privateKeyPath = process.env.PRIVATE_KEY_PATH || './private-key.pem'
const secret = process.env.WEBHOOK_SECRET
const enterpriseHostname = process.env.GITHUB_ENTERPRISE_HOSTNAME
const port = parseInt(process.env.PORT, 10) || 3000
const webhookPath = process.env.WEBHOOK_PATH || '/api/webhook'
const logLevel = process.env.LOG_LEVEL || 'info'
const commandsConfigPath = process.env.COMMANDS_CONFIG_PATH || './commands.yaml'
const defaultCommandTimeout = parseInt(process.env.DEFAULT_COMMAND_TIMEOUT, 10) || 30

// ── Validation ─────────────────────────────────────────────────────────────────

function validateConfig() {
  const errors = []
  const warnings = []

  if (!appId) {
    errors.push('APP_ID is required. Set it in .env or as an environment variable.')
  }

  if (!fs.existsSync(privateKeyPath)) {
    errors.push(`Private key file not found at: ${privateKeyPath}`)
  }

  if (!secret) {
    errors.push('WEBHOOK_SECRET is required for secure webhook verification.')
  }

  if (!fs.existsSync(commandsConfigPath)) {
    errors.push(`commands.yaml not found at: ${commandsConfigPath}`)
  }

  if (process.env.NODE_EXTRA_CA_CERTS && !fs.existsSync(process.env.NODE_EXTRA_CA_CERTS)) {
    errors.push(`CA certificate file not found at: ${process.env.NODE_EXTRA_CA_CERTS}`)
  }

  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    warnings.push('NODE_TLS_REJECT_UNAUTHORIZED=0 is set. TLS verification is DISABLED. Do not use in production.')
  }

  if (warnings.length > 0) {
    warnings.forEach((w) => console.warn(`[WARN] ${w}`))
  }

  if (errors.length > 0) {
    console.error('\n[FATAL] Configuration errors:')
    errors.forEach((e) => console.error(`  - ${e}`))
    console.error('\nSee .env.example for required configuration.\n')
    process.exit(1)
  }
}

validateConfig()

// ── Load secrets and commands config ─────────────────────────────────────────

const privateKey = fs.readFileSync(privateKeyPath, 'utf8')

let commandsConfig
try {
  const raw = fs.readFileSync(commandsConfigPath, 'utf8')
  commandsConfig = yaml.load(raw)
} catch (error) {
  console.error(`[FATAL] Failed to parse ${commandsConfigPath}: ${error.message}`)
  process.exit(1)
}

if (!commandsConfig || !commandsConfig.events || typeof commandsConfig.events !== 'object') {
  console.error(`[FATAL] Invalid commands config: missing or invalid 'events' key in ${commandsConfigPath}`)
  process.exit(1)
}

// ── Logger ─────────────────────────────────────────────────────────────────────

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 }
const currentLogLevel = LOG_LEVELS[logLevel] ?? LOG_LEVELS.info

const log = {
  debug: (...args) => currentLogLevel <= LOG_LEVELS.debug && console.log('[DEBUG]', ...args),
  info: (...args) => currentLogLevel <= LOG_LEVELS.info && console.log('[INFO]', ...args),
  warn: (...args) => currentLogLevel <= LOG_LEVELS.warn && console.warn('[WARN]', ...args),
  error: (...args) => currentLogLevel <= LOG_LEVELS.error && console.error('[ERROR]', ...args),
}

// ── GitHub App Instance ────────────────────────────────────────────────────────

const appConfig = {
  appId,
  privateKey,
  webhooks: { secret },
}

if (enterpriseHostname) {
  const baseUrl = enterpriseHostname.startsWith('http')
    ? `${enterpriseHostname.replace(/\/+$/, '')}/api/v3`
    : `https://${enterpriseHostname}/api/v3`

  appConfig.Octokit = Octokit.defaults({ baseUrl })
  log.info(`GitHub Enterprise mode: ${baseUrl}`)
} else {
  log.info('GitHub.com mode (public cloud)')
}

const app = new App(appConfig)

// Verify authentication
try {
  const { data } = await app.octokit.request('/app')
  log.info(`Authenticated as GitHub App: ${data.name} (ID: ${data.id})`)
} catch (error) {
  console.error(`[FATAL] Failed to authenticate with GitHub: ${error.message}`)
  if (error.message.includes('self-signed certificate') || error.message.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE')) {
    console.error('  TLS certificate verification failed. Solutions:')
    console.error('  1. Set NODE_EXTRA_CA_CERTS=/path/to/ca-cert.pem in .env (recommended)')
    console.error('  2. Set NODE_TLS_REJECT_UNAUTHORIZED=0 in .env (not for production)')
  }
  if (enterpriseHostname) {
    console.error(`  Check that GITHUB_ENTERPRISE_HOSTNAME is correct: ${enterpriseHostname}`)
    console.error('  Ensure the GitHub Enterprise instance is reachable from this host.')
  }
  process.exit(1)
}

// ── Variable Extraction ────────────────────────────────────────────────────────

function extractVariables(eventName, action, payload, repoOverride) {
  const repo = repoOverride || payload.repository || {}
  const repoName = repo.name || ''
  const owner = repo.owner?.login || payload.installation?.account?.login || ''

  const fullName = owner && repoName ? `${owner}/${repoName}` : repo.full_name || ''

  return {
    event: eventName,
    action: action || '',
    sender: payload.sender?.login || '',
    owner,
    repo_name: repoName,
    repo_full_name: fullName,
    repo_id: String(repo.id || ''),
    repo_url: repo.html_url || (fullName ? `https://github.com/${fullName}` : ''),
    installation_id: String(payload.installation?.id || ''),
    default_branch: repo.default_branch || '',
  }
}

// ── Template Substitution ──────────────────────────────────────────────────────

function substituteVariables(template, variables) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, varName) => {
    if (varName in variables) {
      return variables[varName]
    }
    log.warn(`Unknown variable: {{${varName}}} — replacing with empty string`)
    return ''
  })
}

// ── Command Execution ──────────────────────────────────────────────────────────

function executeCommand(commandDef, variables, eventKey) {
  const name = commandDef.name || 'unnamed'
  const timeout = (commandDef.timeout || defaultCommandTimeout) * 1000
  const rawCommand = commandDef.run

  if (!rawCommand) {
    log.error(`[${eventKey}] Command "${name}" has no 'run' field — skipping`)
    return
  }

  const resolvedCommand = substituteVariables(rawCommand, variables).trim()
  const isMultiLine = resolvedCommand.includes('\n')

  // Build WEBHOOK_* environment variables
  const webhookEnv = {}
  for (const [key, value] of Object.entries(variables)) {
    webhookEnv[`WEBHOOK_${key.toUpperCase()}`] = value
  }

  log.info(`[${eventKey}] Executing: "${name}"${isMultiLine ? ` (${resolvedCommand.split('\n').length} lines)` : ''}`)
  log.debug(`[${eventKey}] Command:\n${resolvedCommand}`)

  try {
    // Wrap multi-line commands in a shell script with set -e so lines run
    // sequentially and any failure is reported back to the caller.
    const script = isMultiLine ? `set -e\n${resolvedCommand}` : resolvedCommand

    const output = execSync(script, {
      timeout,
      env: { ...process.env, ...webhookEnv },
      encoding: 'utf8',
      shell: '/bin/sh',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    if (output.trim()) {
      log.info(`[${eventKey}] "${name}" output: ${output.trim()}`)
    }
    log.info(`[${eventKey}] "${name}" completed successfully`)
  } catch (error) {
    if (error.killed) {
      log.error(`[${eventKey}] "${name}" timed out after ${commandDef.timeout || defaultCommandTimeout}s`)
    } else {
      log.error(`[${eventKey}] "${name}" failed with exit code ${error.status}: ${error.stderr?.trim() || error.message}`)
    }
  }
}

// ── Multi-Repo Event Detection ─────────────────────────────────────────────────

const MULTI_REPO_EVENTS = {
  'installation.created': (payload) => {
    const repos = payload.repositories || []
    const owner = payload.installation?.account?.login || ''
    return repos.map((r) => {
      const fullName = r.full_name || `${owner}/${r.name}`
      return {
        name: r.name,
        full_name: fullName,
        id: r.id,
        html_url: r.html_url || `https://github.com/${fullName}`,
        owner: { login: owner },
        default_branch: r.default_branch || '',
      }
    })
  },
  'installation_repositories.added': (payload) => {
    const repos = payload.repositories_added || []
    const owner = payload.installation?.account?.login || ''
    return repos.map((r) => {
      const fullName = r.full_name || `${owner}/${r.name}`
      return {
        name: r.name,
        full_name: fullName,
        id: r.id,
        html_url: r.html_url || `https://github.com/${fullName}`,
        owner: { login: owner },
        default_branch: r.default_branch || '',
      }
    })
  },
}

// ── Register Command Handlers ──────────────────────────────────────────────────

function registerCommandHandlers(ghApp, config) {
  const events = config.events

  for (const [eventKey, eventConfig] of Object.entries(events)) {
    const commands = eventConfig?.commands
    if (!Array.isArray(commands) || commands.length === 0) {
      log.warn(`No commands defined for event "${eventKey}" — skipping`)
      continue
    }

    ghApp.webhooks.on(eventKey, async ({ payload }) => {
      log.info(`Event received: ${eventKey}`)

      // Determine event name and action from the key (e.g. "installation.created" -> "installation", "created")
      const [eventName, action] = eventKey.includes('.')
        ? [eventKey.split('.').slice(0, -1).join('.'), eventKey.split('.').pop()]
        : [eventKey, '']

      const repoExtractor = MULTI_REPO_EVENTS[eventKey]

      if (repoExtractor) {
        // Multi-repo event: run commands for each repo
        const repos = repoExtractor(payload)
        log.info(`[${eventKey}] Processing ${repos.length} repositories`)

        for (const repo of repos) {
          const variables = extractVariables(eventName, action, payload, repo)
          log.info(`[${eventKey}] --- Repository: ${variables.repo_full_name} ---`)

          for (const cmd of commands) {
            executeCommand(cmd, variables, eventKey)
          }
        }

        log.info(`[${eventKey}] Finished processing ${repos.length} repositories`)
      } else {
        // Single-repo event: run commands once
        const variables = extractVariables(eventName, action, payload)

        for (const cmd of commands) {
          executeCommand(cmd, variables, eventKey)
        }

        log.info(`[${eventKey}] All commands completed`)
      }
    })

    log.info(`Registered ${commands.length} command(s) for event: ${eventKey}`)
  }
}

registerCommandHandlers(app, commandsConfig)

app.webhooks.onError((error) => {
  if (error.name === 'AggregateError') {
    log.error(`Error processing webhook event: ${error.event}`)
  } else {
    log.error(`Webhook error: ${error.message}`)
  }
})

// ── HTTP Server ────────────────────────────────────────────────────────────────

const webhookMiddleware = createNodeMiddleware(app.webhooks, { path: webhookPath })

const server = http.createServer((req, res) => {
  // Health check endpoint
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }))
    return
  }

  // Readiness check
  if (req.method === 'GET' && req.url === '/readyz') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ready', timestamp: new Date().toISOString() }))
    return
  }

  // Webhook endpoint
  webhookMiddleware(req, res)
})

server.listen(port, () => {
  log.info(`Event-Driven Command Executor v${process.env.npm_package_version || '2.0.0'}`)
  log.info(`Commands config: ${commandsConfigPath}`)
  log.info(`Default command timeout: ${defaultCommandTimeout}s`)
  log.info(`Webhook endpoint: http://0.0.0.0:${port}${webhookPath}`)
  log.info(`Health check:     http://0.0.0.0:${port}/healthz`)
  if (enterpriseHostname) {
    log.info(`GitHub Enterprise: ${enterpriseHostname}`)
  }
})

// ── Graceful Shutdown ──────────────────────────────────────────────────────────

function shutdown(signal) {
  log.info(`${signal} received, shutting down gracefully...`)
  server.close(() => {
    log.info('HTTP server closed')
    process.exit(0)
  })
  // Force exit after 10 seconds
  setTimeout(() => {
    log.warn('Forced shutdown after timeout')
    process.exit(1)
  }, 10_000)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

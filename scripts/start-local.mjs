#!/usr/bin/env node
// Runs FreeLLMAPI on this computer as one built server (dashboard included) and
// opens the agent workbench. No dev tooling, editor or other app is involved:
//
//   node scripts/start-local.mjs            build if the sources changed, start, open the browser
//   node scripts/start-local.mjs --build    rebuild first, whatever the timestamps say
//   node scripts/start-local.mjs --no-open  don't open a browser
//
// PORT (default 3001) picks the port. FREEAPI_DESKTOP=1 is set so a browser on
// this computer is signed in without a password; other devices still get the
// sign-in form. Data, keys and the encryption key stay in server/data, the same
// place `npm run dev` uses, so everything set up there carries over.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const port = Number(process.env.PORT || 3001)
const url = `http://localhost:${port}/agents/workbench`

const serverEntry = path.join(root, 'server', 'dist', 'index.js')
const clientEntry = path.join(root, 'client', 'dist', 'index.html')

/** Newest modification time under a folder, skipping build output and dependencies. */
function newest(dir) {
  let latest = 0
  if (!existsSync(dir)) return latest
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    latest = Math.max(latest, entry.isDirectory() ? newest(full) : statSync(full).mtimeMs)
  }
  return latest
}

const builtAt = file => (existsSync(file) ? statSync(file).mtimeMs : 0)

function needsBuild() {
  if (args.has('--build')) return true
  const server = builtAt(serverEntry)
  const client = builtAt(clientEntry)
  if (!server || !client) return true
  const shared = newest(path.join(root, 'shared'))
  return newest(path.join(root, 'server', 'src')) > server
    || Math.max(newest(path.join(root, 'client', 'src')), shared) > client
}

function run(cmd, cmdArgs) {
  const result = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.status !== 0) {
    console.error(`\n${cmd} ${cmdArgs.join(' ')} failed (exit ${result.status}).`)
    process.exit(result.status ?? 1)
  }
}

async function reachable() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/status`, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

function openBrowser() {
  if (args.has('--no-open')) return
  const [cmd, cmdArgs] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).unref()
}

if (await reachable()) {
  console.log(`FreeLLMAPI is already running on port ${port}. Opening ${url}`)
  openBrowser()
  process.exit(0)
}

// Missing dependencies, or workspace links left pointing at the folder the repo
// used to live in (moving the checkout breaks them): npm install puts them right.
if (!existsSync(path.join(root, 'node_modules', '@freellmapi', 'shared', 'package.json'))) {
  console.log('Installing dependencies…')
  run('npm', ['install', '--no-audit', '--no-fund'])
}
if (needsBuild()) {
  console.log('Building the server and dashboard…')
  run('npm', ['run', 'build', '-w', 'server'])
  run('npm', ['run', 'build', '-w', 'client'])
}

const child = spawn(process.execPath, [serverEntry], {
  cwd: path.join(root, 'server'),
  stdio: 'inherit',
  // NODE_ENV is left unset on purpose: production mode would refuse the
  // auto-generated encryption key file that already holds your keys.
  env: { ...process.env, PORT: String(port), FREEAPI_DESKTOP: '1' },
})
child.on('exit', code => process.exit(code ?? 0))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))

// Open the browser once the server answers.
for (let i = 0; i < 60; i++) {
  await new Promise(r => setTimeout(r, 500))
  if (await reachable()) {
    console.log(`\nFreeLLMAPI is running. Workbench: ${url}\nPress Ctrl+C to stop.\n`)
    openBrowser()
    break
  }
}

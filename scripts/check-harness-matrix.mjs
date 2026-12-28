#!/usr/bin/env node
// Run the owner, builder and simulated MCP hosts in a clean child, outside the checkout.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'linux' || process.argv.length > 3) {
  throw Error('Linux: node scripts/check-harness-matrix.mjs [release-version]')
}

// On isolated Linux CI, keep the private home short so even the longest Unix socket path fits within 107 bytes.
const root = mkdtempSync('/tmp/hb118-')
try {
  const dir = name => {
    const path = join(root, name)
    mkdirSync(path, { mode: 0o700 })
    return path
  }
  const worker = fileURLToPath(new URL('../tests/harness-matrix-118.mjs', import.meta.url))
  execFileSync(process.execPath, ['--experimental-transform-types', worker, ...process.argv.slice(2)], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      HOME: dir('home'), DSH_HOME: dir('DSH #1'), TMPDIR: dir('tmp'), XDG_RUNTIME_DIR: dir('run'),
      PATH: dirname(process.execPath), GOMAXPROCS: '2',
    },
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

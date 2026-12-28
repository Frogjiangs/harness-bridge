import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { JobStore } from '../../../src/store.ts'

const journal = 'live-desktop-jobs.sqlite'
const scope = 'live:held'

// Keep the original on-disk name independent of how JobStore opens it.
function owner(file: string, key: string) {
  return file + '.owner-' + createHash('sha256').update(key).digest('hex')
}

function fixture(length?: number) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  let file = join(root, journal)
  if (length !== undefined) {
    const padding = length - owner(file, scope).length - 1
    file = join(root, 'x'.repeat(padding), journal)
    mkdirSync(dirname(file))
    expect(owner(file, scope)).toHaveLength(length)
  }
  function connect() {
    const store = new JobStore(file)
    onTestFinished(() => store.close())
    return store
  }
  return { file, connect }
}

// On Windows the ordinary SQLite path fails at BEGIN IMMEDIATE at 254 and open at 273.
it.each([254, 273])('keeps a %i-character owner path exclusive across idle cleanup and reopen', async length => {
  const { file, connect } = fixture(length)
  const active = basename(owner(file, scope))
  const stale = basename(owner(file, 'live:released'))
  const files = () => readdirSync(dirname(file))
  const first = connect()
  const release = first.claimScope(scope)
  try {
    first.claimScope('live:released')()
    expect(files()).toEqual(expect.arrayContaining([active, stale]))
    const peer = connect()
    expect(() => peer.claimScope(scope)()).toThrow(/^ALREADY_ENABLED$/)

    // Observe a real sweep before checking the live reservation again.
    await expect.poll(files).not.toContain(stale)
    expect(files()).toContain(active)
    expect(() => peer.claimScope(scope)()).toThrow(/^ALREADY_ENABLED$/)
  } finally {
    release()
    first.close()
  }
  connect().claimScope(scope)()
})

it('shares the original short-path SQLite reservation with legacy writers in both directions', () => {
  const { file, connect } = fixture()
  const store = connect()
  const legacy = new DatabaseSync(owner(file, scope), { timeout: 0 })
  try {
    legacy.exec('BEGIN IMMEDIATE')
    expect(() => store.claimScope(scope)()).toThrow(/^ALREADY_ENABLED$/)
    legacy.exec('ROLLBACK')

    const release = store.claimScope(scope)
    try {
      expect(() => legacy.exec('BEGIN IMMEDIATE')).toThrow(expect.objectContaining({ errcode: 5 }))
    } finally {
      release()
    }
    legacy.exec('BEGIN IMMEDIATE')
  } finally {
    legacy.close()
  }
})

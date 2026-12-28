/**
 * Three rough edges of the peer CLI:
 * - a refused first `peer pair` leaves nothing behind, and an empty `pair.sqlite` reads as unpaired;
 * - `peer check` fills in this side's real ID once the pair is on record;
 * - revoking `in` settles as soon as the sender returns, without waiting for the receiver to exit,
 *   and never settles while a stop is unconfirmed.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { runPeerCli, type PeerCliIO } from '../src/peer-cli.ts'

const test: typeof import('node:test').test = process.env.VITEST ?
  (await import('vitest')).it as unknown as typeof import('node:test').test : (await import('node:test')).test
const windows = process.platform === 'win32'
const cli = join(import.meta.dirname, '..', 'src', 'subscription-cli.ts')
const agent = join(import.meta.dirname, 'fixtures', 'acp-peer.mjs')
const han = /\p{Script=Han}/u

async function call(args: string[], io: PeerCliIO = {}) {
  const lines: string[] = []
  const status = await runPeerCli([...args, '--json'], {
    env: { HB_LANG: 'en' }, privateDirVerified: true, stdout: line => lines.push(line), stderr: line => lines.push(line), ...io,
  })
  assert.equal(lines.length, 1, lines.join('\n'))
  if (!io.env) assert.doesNotMatch(lines[0], han)
  return { status, text: lines[0], value: JSON.parse(lines[0]) }
}
async function until(what: string, check: () => boolean) {
  const end = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for ' + what)
    await delay(20)
  }
}
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'hb-peer-124-'))
  const dir = join(base, 'state'), cwd = join(base, 'work'), db = join(dir, 'pair.sqlite')
  mkdirSync(cwd)
  const alias = 'hb-' + randomBytes(5).toString('hex')
  return {
    base, dir, cwd, db, alias,
    pair: ['pair', '--dir', dir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--workspace', cwd],
    check: ['check', '--dir', dir],
    status: ['status', '--dir', dir],
    send: ['send', '--dir', dir, '--to', 'B', '--peer-alias', alias, '--cwd', cwd, '--text'],
    serve: ['serve', '--dir', dir, '--instance', 'B', '--peer', 'A', '--alias', alias,
      '--peer-alias', alias + '-sender', '--cwd', cwd, '--acp-cmd', process.execPath],
    revokeIn: ['revoke', '--dir', dir, '--peer', 'A', '--direction', 'in'],
  }
}
type Setup = ReturnType<typeof fixture>
async function isolated(run: (setup: Setup) => Promise<void>) {
  const setup = fixture()
  try { await run(setup) } finally { rmSync(setup.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}

test('a refused first pair creates nothing, so the next check, status and pair work normally', () => isolated(async x => {
  const outside = join(x.base, 'missing', 'key.bin')
  const cases: Array<[string, string[], string]> = [
    ['home folder as workspace', [...x.pair.slice(0, -1), homedir()], 'WORKSPACE'],
    ['missing workspace', [...x.pair.slice(0, -1), join(x.base, 'nowhere')], 'WORKSPACE'],
    ['peer uses the default local ID', ['pair', '--dir', x.dir, '--peer', 'local', '--direction', 'out', '--workspace', x.cwd], 'UNPAIRED'],
    ['key export cannot be written', [...x.pair, '--export-key-file', outside], 'EXPORT_FAILED'],
    // A key exported over this tool's own state would leave an empty folder or a damaged database.
    ...[x.dir, x.db, join(x.dir, 'PAIR.sqlite'), x.dir + '/new/../pair.sqlite', ...['-wal', '-shm', '-journal'].map(s => x.db + s),
      ...['forward-in', 'forward-out', 'reverse-in', 'reverse-out'].map(name => join(x.dir, name + '.sqlite')),
      join(x.dir, 'forward-in.sqlite.peer-owner'),
    ].map((path): [string, string[], string] => ['key export over ' + path, [...x.pair, '--export-key-file', path], 'EXPORT_FAILED']),
  ]
  for (const [label, args, code] of cases) {
    const refused = await call(args)
    assert.equal(refused.value.code, code, label)
    assert.equal(refused.status, 2, label)
    assert.equal(existsSync(x.dir), false, label + ' left files behind')
  }
  // The reported case: run from the home folder without --workspace.
  const home = join(x.base, 'home')
  mkdirSync(home)
  const run = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--experimental-transform-types', cli, 'peer', ...x.pair.slice(0, -2), '--json',
    ...(windows ? ['--private-dir-verified'] : []),
  ], { cwd: home, env: { ...process.env, HB_LANG: 'en', HOME: home, USERPROFILE: home }, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  assert.equal(run.status, 2, run.stdout + run.stderr)
  assert.equal(JSON.parse(run.stdout.trim()).code, 'WORKSPACE')
  assert.equal(existsSync(x.dir), false)

  assert.equal((await call(x.check)).value.checkStatus, 'not_paired')
  assert.equal((await call(x.status)).value.code, 'STATUS')
  assert.equal((await call([...x.pair, '--billing', 'local'])).value.code, 'PAIRED')
  assert.equal((await call(x.check)).value.code, 'CHECK_READY')

  // A later refusal keeps the saved pair as it was.
  const saved = readFileSync(x.db)
  assert.equal((await call([...x.pair.slice(0, -1), homedir()])).value.code, 'WORKSPACE')
  for (const path of [x.db + '-wal', join(x.dir, 'forward-out.sqlite')]) {
    assert.equal((await call([...x.pair, '--billing', 'local', '--export-key-file', path])).value.code, 'EXPORT_FAILED')
    assert.equal(existsSync(path), false)
  }
  assert.deepEqual(readFileSync(x.db), saved)
  const key = join(x.dir, 'key.bin')
  assert.equal((await call([...x.pair, '--billing', 'local', '--export-key-file', key])).value.code, 'PAIRED')
  assert.equal(statSync(key).size, 32)
}))

test('an empty pair.sqlite reads as unpaired and can be paired. Unsafe or damaged files stay refused', () => isolated(async x => {
  mkdirSync(x.dir, { mode: 0o700 })
  writeFileSync(x.db, '', { mode: 0o600 })
  const checked = await call(x.check)
  assert.equal(checked.status, 1)
  assert.equal(checked.value.checkStatus, 'not_paired')
  assert.equal(checked.value.checks.pairing, 'unpaired')
  assert.equal(checked.value.summary.dbChecked, false)
  const status = await call(x.status)
  assert.equal(status.status, 0)
  assert.equal(status.value.grants, 0)
  assert.equal(status.value.pending, 0)
  for (const args of [[...x.send, 'hello'], [...x.send, 'hello', '--dry-run'], x.serve, x.revokeIn]) {
    const refused = await call(args)
    assert.equal(refused.value.code, 'UNPAIRED', args[0])
    assert.equal(refused.status, 2, args[0])
  }
  assert.equal(statSync(x.db).size, 0)

  // Being empty never excuses an unsafe file.
  linkSync(x.db, join(x.base, 'second-name'))
  assert.equal((await call(x.status)).value.code, 'STATE_ERROR')
  assert.equal((await call(x.pair)).value.code, 'STATE_ERROR')
  assert.equal((await call(x.check)).value.checks.pairing, 'unsafe')
  rmSync(join(x.base, 'second-name'))
  if (!windows) {
    chmodSync(x.db, 0o644)
    assert.equal((await call(x.status)).value.code, 'STATE_ERROR')
    assert.equal((await call(x.pair)).value.code, 'STATE_ERROR')
    assert.equal(statSync(x.db).size, 0)
    assert.equal((await call(x.check)).value.checks.pairing, 'unsafe')
    chmodSync(x.db, 0o600)
  }

  assert.equal((await call([...x.pair, '--billing', 'local'])).value.code, 'PAIRED')
  assert.equal((await call(x.check)).value.code, 'CHECK_READY')

  // Anything with content that cannot be read is damage, never "unpaired", and is never overwritten.
  const damaged = Buffer.concat([readFileSync(x.db).subarray(0, 100), Buffer.from('damaged')])
  for (const content of [damaged, Buffer.from('x')]) {
    writeFileSync(x.db, content)
    for (const args of [x.status, x.pair, x.serve, [...x.send, 'hello', '--dry-run'], x.revokeIn]) {
      const refused = await call(args)
      assert.equal(refused.value.code, 'STATE_ERROR', args[0])
      assert.equal(refused.status, 1, args[0])
    }
    assert.equal((await call(x.check)).value.checkStatus, 'state_error')
    assert.deepEqual(readFileSync(x.db), content)
  }
}))

test('pair never initializes a nonempty SQLite file that lacks the pairing tables', () => isolated(async x => {
  mkdirSync(x.dir, { mode: 0o700 })
  writeFileSync(x.db, '', { mode: 0o600 })
  const db = new DatabaseSync(x.db)
  try { db.exec('CREATE TABLE unrelated (id INTEGER)') } finally { db.close() }
  const original = readFileSync(x.db)
  const refused = await call(x.pair)
  assert.equal(refused.value.code, 'STATE_ERROR')
  assert.equal(refused.status, 1)
  assert.deepEqual(readFileSync(x.db), original)
}))

test('check fills in the recorded local ID, and keeps the placeholder only while unpaired', () => isolated(async x => {
  for (const lang of ['en', 'zh']) {
    const text = (await call([...x.check, '--peer', 'B'], { env: { HB_LANG: lang } })).text
    assert.match(text, /--instance <INSTANCE_ID> --peer B --direction out --billing local/)
    assert.match((await call([...x.check, '--peer', 'B', '--instance', 'desk'], { env: { HB_LANG: lang } })).text,
      /--instance desk --peer B --direction out --billing local/)
  }
  assert.equal((await call(x.pair)).value.code, 'PAIRED')
  for (const lang of ['en', 'zh']) {
    for (const [filter, expected] of [
      [['--peer', 'B'], '--instance A --peer B --direction out'],
      [['--peer', 'B', '--instance', 'A'], '--instance A --peer B --direction out'],
      [['--peer', 'A', '--direction', 'in'], '--instance B --peer A --direction in'],
    ] as Array<[string[], string]>) {
      const { value, text } = await call([...x.check, ...filter], { env: { HB_LANG: lang } })
      assert.equal(value.checkStatus, 'billing_unverified')
      assert.ok(text.includes(expected + ' --billing local'), text)
      assert.ok(text.includes(expected + ' --billing subscription'), text)
      assert.doesNotMatch(text, /INSTANCE_ID/)
    }
  }
  // The printed command works as it stands, once the example folder is replaced.
  const step = (await call([...x.check, '--peer', 'B'])).value.nextSteps
    .find((s: string) => s.includes('--billing local')).replace(/^.*?node dsh-bridge\.mjs peer /, '').replace(' --private-dir-verified', '').split(' ')
  step[step.indexOf('--dir') + 1] = x.dir
  assert.equal((await call([...step, '--workspace', x.cwd])).value.code, 'PAIRED')
  assert.equal((await call([...x.check, '--peer', 'B'])).value.code, 'CHECK_READY')

  // The payg re-pair advice carries the same real ID.
  const payg = join(x.base, 'payg')
  assert.equal((await call(['pair', '--dir', payg, '--peer', 'B', '--direction', 'out', '--billing', 'payg', '--workspace', x.cwd])).status, 0)
  const advice = await call(['check', '--dir', payg, '--peer', 'B'])
  assert.equal(advice.value.checkStatus, 'payg_blocked')
  assert.match(advice.text, /--instance local --peer B --direction out --billing subscription/)
  assert.doesNotMatch(advice.text, /INSTANCE_ID/)
}))

test('a tampered local ID is refused as damage and never reaches a suggested command', () => isolated(async x => {
  assert.equal((await call(x.pair)).value.code, 'PAIRED')
  for (const id of ["A'; touch owned #", 'A --billing payg', '$(owned)', 'a'.repeat(64)]) {
    const db = new DatabaseSync(x.db)
    try {
      db.prepare('UPDATE pairing SET a=?').run(id)
      db.prepare('UPDATE grants SET sender=?').run(id)
    } finally { db.close() }
    const { value, text } = await call([...x.check, '--peer', 'B'])
    assert.equal(value.checkStatus, 'state_error')
    assert.ok(!text.includes(id), text)
    assert.doesNotMatch(text, /peer pair --dir/)
  }
}))

/** Runs a receiver in this process. The fake agent logs its input, so a test can tell when a job really arrived. */
async function withReceiver(x: Setup, run: (log: string) => Promise<void>) {
  assert.equal((await call([...x.pair, '--billing', 'local'])).value.code, 'PAIRED')
  const log = join(x.base, 'agent.log'), wrapper = join(x.base, 'agent.mjs')
  writeFileSync(log, '')
  writeFileSync(wrapper, `import { appendFileSync } from 'node:fs'
await import(${JSON.stringify(pathToFileURL(agent).href)})
process.stdin.on('data', text => appendFileSync(${JSON.stringify(log)}, text))
`)
  const stop = new AbortController(), codes: string[] = []
  let ended = false
  const done = runPeerCli([...x.serve, '--acp-arg', wrapper, '--json'], {
    env: { HB_LANG: 'en' }, privateDirVerified: true, signal: stop.signal,
    stdout: line => codes.push(JSON.parse(line).code), stderr: line => codes.push(JSON.parse(line).code),
  }).finally(() => { ended = true })
  try {
    await until('the receiver', () => codes.length > 0 || ended)
    assert.deepEqual(codes, ['SERVING'])
    await run(log)
    assert.equal(ended, false, 'the receiver must still be running')
  } finally {
    stop.abort()
    assert.equal(await done, 0)
  }
  assert.deepEqual(codes, ['SERVING', 'CLOSED'])
}
const prompts = (log: string) => readFileSync(log, 'utf8').split('"session/prompt"').length - 1

for (const [title, earlierJob] of [
  ['after an earlier job', true],
  ['before any job', false],
] as const) {
  test(`revoking in settles when the sender returns, while the receiver keeps running (${title})`, () => isolated(async x => {
    await withReceiver(x, async log => {
      if (earlierJob) assert.equal((await call([...x.send, 'hello'])).value.resultText, 'echo: hello')
      const sent = prompts(log)
      const revoked = await call(x.revokeIn)
      assert.equal(revoked.value.code, 'REVOKE_PENDING')
      assert.equal(revoked.value.localRevoked, true)
      assert.equal(revoked.status, 3)
      let status = (await call(x.status)).value
      assert.equal(status.grants, 0)
      assert.equal(status.pending, 1)
      // Asking again with the sender still away confirms nothing.
      assert.equal((await call(x.revokeIn)).status, 3)
      assert.equal((await call(x.status)).value.pending, 1)

      const back = await call([...x.send, 'blocked'])
      assert.equal(back.value.code, 'OUT_DISABLED')
      status = (await call(x.status)).value
      assert.equal(status.pending, 0)
      assert.equal(status.grants, 0)
      assert.deepEqual(status.edges, [])
      assert.equal((await call(x.revokeIn)).value.code, 'REVOKED')
      assert.equal((await call([...x.send, 'blocked'])).value.code, 'OUT_DISABLED')
      assert.equal(prompts(log), sent, 'a revoked direction must not reach the agent')
    })
  }))
}

test('revoking in stops a live job and settles at once', () => isolated(async x => {
  await withReceiver(x, async log => {
    const sender = call([...x.send, 'hang'])
    await until('the job to reach the agent', () => prompts(log) === 1)
    const revoked = await call(x.revokeIn)
    assert.equal(revoked.value.code, 'REVOKED')
    assert.equal(revoked.status, 0)
    assert.equal((await sender).value.code, 'CANCELLED')
    assert.equal((await call(x.status)).value.pending, 0)
  })
}))

for (const [title, senderLeft] of [
  ['revoked during the job', false],
  ['revoked after the sender left', true],
] as const) {
  test(`an unconfirmed stop stays pending even after the sender returns (${title})`, () => isolated(async x => {
    await withReceiver(x, async log => {
      const interrupt = new AbortController()
      const sender = call([...x.send, 'cancel-error'], { env: { HB_LANG: 'en' }, signal: interrupt.signal })
      await until('the job to reach the agent', () => prompts(log) === 1)
      if (senderLeft) {
        interrupt.abort()
        assert.equal((await sender).value.code, 'NEEDS_CHECK')
      }
      assert.equal((await call(x.revokeIn)).value.code, 'REVOKE_PENDING')
      assert.equal((await sender).value.code, 'NEEDS_CHECK')
      for (let i = 0; i < 2; i++) {
        assert.equal((await call([...x.send, 'blocked'])).value.code, 'OUT_DISABLED')
        const status = (await call(x.status)).value
        assert.equal(status.pending, 1)
        assert.ok(status.edges.some((e: { state: string }) => e.state === 'uncertain'))
      }
      assert.equal((await call(x.revokeIn)).status, 3)
      assert.equal(prompts(log), 1)
    })
  }))
}

async function stillPending(x: Setup) {
  const status = (await call(x.status)).value
  assert.equal(status.pending, 1)
  assert.equal(status.grants, 0)
  assert.ok(status.edges.some((e: { direction: string; state: string }) => e.direction === 'in' && e.state === 'uncertain'))
}

test('an unconfirmed stop stays pending when the receiver exits before the sender returns', () => isolated(async x => {
  await withReceiver(x, async log => {
    const sender = call([...x.send, 'cancel-error'])
    await until('the job to reach the agent', () => prompts(log) === 1)
    assert.equal((await call(x.revokeIn)).value.code, 'REVOKE_PENDING')
    assert.equal((await sender).value.code, 'NEEDS_CHECK')
    await stillPending(x)
  })
  // Nobody owns the receiver's ledger now, so the returning sender reopens it and acknowledges.
  for (let i = 0; i < 2; i++) {
    assert.equal((await call([...x.send, 'blocked'])).value.code, 'OUT_DISABLED')
    await stillPending(x)
  }
}))

test('an older unconfirmed stop keeps a live revoke pending, even though the sender acknowledges it', () => isolated(async x => {
  await withReceiver(x, async log => {
    const interrupt = new AbortController()
    const interrupted = call([...x.send, 'cancel-error'], { env: { HB_LANG: 'en' }, signal: interrupt.signal })
    await until('the first job to reach the agent', () => prompts(log) === 1)
    interrupt.abort()
    assert.equal((await interrupted).value.code, 'NEEDS_CHECK')
    // The second job brings the link back, so this revoke reaches a connected sender.
    const sender = call([...x.send, 'hang'])
    await until('the second job to reach the agent', () => prompts(log) === 2)
    const revoked = await call(x.revokeIn)
    assert.equal(revoked.value.code, 'REVOKE_PENDING')
    assert.equal(revoked.value.localRevoked, true)
    assert.equal(revoked.status, 3)
    // The job that could be stopped was stopped, and the direction is closed either way.
    assert.equal((await sender).value.code, 'CANCELLED')
    await stillPending(x)
    assert.equal((await call([...x.send, 'blocked'])).value.code, 'OUT_DISABLED')
    await stillPending(x)
    assert.equal(prompts(log), 2)
  })
}))

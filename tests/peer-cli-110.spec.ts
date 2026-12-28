import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { localizeCliText, peerCliMessages } from '../src/cli-i18n.ts'
import { listenLocal } from '../src/local-link.ts'
import { formatPeerHelp, parsePeerArgs, runPeerCli, type PeerCliIO } from '../src/peer-cli.ts'
import { PeerCoordinator } from '../src/peer-coordinator.ts'
import { canUsePeerDiscovery, DEFAULT_ANNOUNCE_TTL_MS, discoverPeers } from '../src/peer-discovery.ts'

const test: typeof import('node:test').test = process.env.VITEST ?
  (await import('vitest')).it as unknown as typeof import('node:test').test : (await import('node:test')).test
const windows = process.platform === 'win32'
const cli = join(import.meta.dirname, '..', 'src', 'subscription-cli.ts')
const acp = join(import.meta.dirname, 'fixtures', 'acp-peer.mjs')
const han = /\p{Script=Han}/u
const root = process.cwd()
const validServe = ['serve', '--dir', root, '--instance', 'B', '--peer', 'A', '--alias', 'beta',
  '--peer-alias', 'alpha', '--acp-cmd', process.execPath]
const validSend = ['send', '--dir', root, '--to', 'B', '--peer-alias', 'beta', '--cwd', root, '--text', 'hello']

async function call(args: string[], io: PeerCliIO = {}) {
  const lines: string[] = []
  const status = await runPeerCli([...args, '--json'], {
    env: { HB_LANG: 'en' }, privateDirVerified: true, stdout: line => lines.push(line), stderr: line => lines.push(line), ...io,
  })
  assert.equal(lines.length, 1)
  if (!io.env) assert.doesNotMatch(lines[0], han)
  return { status, text: lines[0], value: JSON.parse(lines[0]) }
}
function snapshot(dir: string) {
  return readdirSync(dir).sort().map(name => {
    const file = join(dir, name)
    // SQLite keeps its locks in -shm, so reading alone can move that file's time on a real disk.
    return [name, name.endsWith('-shm') ? 0 : statSync(file).mtimeMs, readFileSync(file).length]
  })
}
function fixture() {
  // An isolated Linux CI checkout may live under /dev/shm. Only its test temp subtree is a valid workspace.
  const base = mkdtempSync(join(tmpdir(), 'hb-peer-cli-'))
  const dir = join(base, 'state'), cwd = join(base, 'work'), log = join(base, 'spawn.log'), promptLog = join(base, 'prompt.log')
  mkdirSync(cwd)
  const alias = 'hb-' + randomBytes(5).toString('hex')
  const pair = ['pair', '--dir', dir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--workspace', cwd]
  const send = ['send', '--dir', dir, '--to', 'B', '--peer-alias', alias, '--cwd', cwd, '--text']
  const serve = ['serve', '--dir', dir, '--instance', 'B', '--peer', 'A', '--alias', alias,
    '--peer-alias', alias + '-sender', '--cwd', cwd, '--acp-cmd', process.execPath,
    '--acp-arg', acp, '--acp-arg', '--spawn-log', '--acp-arg', log, '--acp-arg', '--prompt-log', '--acp-arg', promptLog]
  const revoke = ['revoke', '--dir', dir, '--peer', 'B']
  const status = ['status', '--dir', dir]
  return { base, cwd, dir, log, promptLog, alias, pair, send, serve, revoke, status }
}
type Setup = ReturnType<typeof fixture>
async function isolated(run: (setup: Setup) => Promise<void>) {
  const setup = fixture()
  try { await run(setup) } finally { rmSync(setup.base, { recursive: true, force: true, maxRetries: 3 }) }
}

test('peer parser rejects incomplete, duplicated, malformed and cross-command options', () => {
  for (const args of [[], ['--help'], ['help']]) assert.equal(parsePeerArgs(args).command, 'help')
  assert.deepEqual(parsePeerArgs([...validServe, '--acp-arg', '-x', '--acp-arg=--silent']).acpArgs, ['-x', '--silent'])
  assert.equal(parsePeerArgs(['status']).command, 'status')
  const pair = ['pair', '--dir', root, '--peer', 'B', '--direction', 'both']
  for (const args of [
    ['wrong'], ['help', '--dir', root], ['status', '--dir'], ['status', '--json', '--json'], ['status', '--lang', 'fr'],
    ['pair'], pair.slice(0, -2), [...pair, '--profile', '../x'], [...pair, '--billing', 'unknown'], [...pair, '--instance', 'B'],
    [...pair, '--peer', 'C'], [...pair, '--export-key-file', 'relative'], ['revoke', '--dir', root],
    ['revoke', '--dir', root, '--peer', '../peer'], ['revoke', '--dir', root, '--peer', 'B', '--direction', 'wrong'],
    validSend.slice(0, -1), [...validSend, '--billing', 'local'], [...validSend.slice(0, -1), ' '.repeat(2)],
    [...validSend.slice(0, -1), 'x'.repeat(32001)], [...validSend, '--dry-run=false'], ['serve'],
    validServe.slice(0, -2), [...validServe, '--acp-arg'], [...validServe.slice(0, -1), 'relative'],
    [...validServe, '--dry-run'], ['status', '--dir', '//some-host/private'],
  ]) assert.throws(() => parsePeerArgs(args), /INVALID_ARGS/)
})

test('help and all messages follow locale, with no Han characters in English copy', async () => {
  assert.match(formatPeerHelp('zh'), han)
  assert.doesNotMatch(formatPeerHelp('en'), han)
  for (const [zh, en] of Object.values(peerCliMessages)) {
    assert.equal(localizeCliText(zh, 'en'), en)
    assert.doesNotMatch(en, han)
  }
  assert.match((await call(['--help'], { env: { HB_LANG: 'zh-CN' } })).text, /互桥/)
  assert.doesNotMatch((await call([], { env: { LANG: 'en_US.UTF-8' } })).text, han)
  assert.doesNotMatch((await call(['help', '--lang=en'], { env: { HB_LANG: 'zh' } })).text, han)
  assert.equal((await call(['--lang', 'en'])).value.code, 'HELP')
})

test('no private directory attestation means no scan and no writes', () => isolated(async x => {
  for (const args of [x.status, x.pair]) {
    const denied = await call(args, { privateDirVerified: false })
    assert.equal(denied.value.code, 'UNSAFE_DIR')
    assert.notEqual(denied.status, 0)
    assert.doesNotMatch(denied.text, /state[\\/]|deviceKey/)
  }
  assert.equal(canUsePeerDiscovery(), !windows)
  if (windows) assert.equal((await call(x.status, { privateDirVerified: undefined })).value.code, 'UNSAFE_DIR')
  const empty = await call(x.status)
  assert.deepEqual(empty.value.peers, [])
  assert.equal(existsSync(x.dir), false)
}))

test('pair is private, repeatable and explicit about billing. Previews never write or launch', () => isolated(async x => {
  const key = randomBytes(32)
  const dest = join(x.dir, 'key.bin')
  const paired = await call([...x.pair, '--export-key-file', dest], { deviceKey: key })
  assert.equal(paired.value.code, 'PAIRED')
  assert.match(paired.value.checkCode, /^\d{6}$/)
  assert.equal(paired.value.billingSource, 'unknown')
  assert.deepEqual(readFileSync(dest), key)
  if (!windows) {
    assert.equal(statSync(x.dir).mode & 0o777, 0o700)
    for (const name of readdirSync(x.dir)) assert.equal(statSync(join(x.dir, name)).mode & 0o777, 0o600)
  }
  assert.equal((await call([...x.pair, '--export-key-file', dest])).value.code, 'EXPORT_FAILED')
  assert.deepEqual(readFileSync(dest), key)
  const preview = [...x.send, 'do-not-echo', '--dry-run']
  assert.equal((await call(preview)).value.code, 'BILLING_UNVERIFIED')
  assert.equal((await call([...x.send, 'blocked'])).value.code, 'BILLING_UNVERIFIED')
  assert.equal((await call(x.serve)).value.code, 'BILLING_UNVERIFIED')
  const confirmed = await call([...x.pair, '--billing', 'subscription'])
  assert.equal(confirmed.value.checkCode, paired.value.checkCode)
  const before = snapshot(x.dir)
  const result = await call(preview)
  assert.equal(result.status, 0)
  assert.equal(result.value.target, 'B')
  assert.equal(result.value.direction, 'out')
  assert.equal(result.value.cwd, x.cwd)
  assert.equal(result.value.textLength, 11)
  assert.equal(result.value.billingSource, 'subscription')
  const status = await call(x.status)
  assert.equal(status.value.grants, 1)
  assert.deepEqual(snapshot(x.dir), before)
  assert.equal(existsSync(x.log), false)
  for (const out of [paired, confirmed, status, result]) {
    assert.doesNotMatch(out.text, /do-not-echo|deviceKey|key\.bin|pair\.sqlite/i)
    for (const token of [key.toString('base64'), key.toString('hex'), x.dir]) assert.ok(!out.text.includes(token))
  }
  const wrong = preview.map(v => v === x.cwd ? root : v)
  assert.equal((await call(wrong)).value.code, 'WORKSPACE')
  assert.equal((await call([...x.pair, '--billing', 'payg'])).value.code, 'PROFILE_CONFLICT')
  const revoked = await call(x.revoke)
  assert.equal(revoked.value.localRevoked, true)
  assert.equal(revoked.value.peerNotified, false)
  assert.equal(revoked.status, 3)
  assert.equal((await call(preview)).value.code, 'OUT_DISABLED')
  assert.equal((await call(x.status)).value.pending, 1)
}))

test('inbound permission never authorizes outbound, payg never silently changes billing', () => isolated(async x => {
  const pair = x.pair.map(v => v === 'out' ? 'in' : v)
  assert.equal((await call([...pair, '--billing', 'local'])).status, 0)
  assert.equal((await call([...x.send, 'blocked', '--dry-run'])).value.code, 'OUT_DISABLED')
  assert.equal((await call([...x.pair, '--billing', 'payg'])).status, 0)
  assert.equal((await call([...x.send, 'blocked'])).value.code, 'PAYG')
  assert.equal((await call(x.serve)).value.code, 'PAYG')
  assert.equal((await call([...x.revoke, '--direction', 'in'])).status, 3)
  assert.equal((await call([...x.send, 'preview', '--dry-run'])).value.billingSource, 'payg')
  assert.equal(existsSync(x.log), false)
}))

test('invalid local state never prints paths, key bytes or raw errors', () => isolated(async x => {
  mkdirSync(x.dir, { mode: 0o700 })
  writeFileSync(join(x.dir, 'pair.sqlite'), 'deviceKey=not-a-database-private', { mode: 0o600 })
  const bad = await call(x.status)
  assert.equal(bad.status, 1)
  assert.doesNotMatch(bad.text, /database-private|deviceKey|sqlite|[\\/]/)
}))

// Windows TerminateProcess cannot deliver POSIX signals. Use stdin only to emit the Node signal
// in that OS's child. No task, result or control traffic is carried by the test harness.
function launch(x: Setup, args: string[], step?: string) {
  const command = ['peer', args[0] ?? '?', ...(args.includes('--dry-run') ? ['--dry-run'] : []), ...(step ? [`(${step})`] : [])].join(' ')
  const preload = 'process.stdin.on("data", b => process.emit(b.toString())).unref()'
  const child = spawn(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--experimental-transform-types',
    ...(windows ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []),
    cli, 'peer', ...args, '--json', ...(windows ? ['--private-dir-verified'] : []),
  ], { windowsHide: true, env: { ...process.env, HB_LANG: 'en', HOME: x.base }, stdio: 'pipe' })
  let out = '', err = ''
  let watchdogKilled = false
  child.stdout.setEncoding('utf8').on('data', data => { out += data })
  child.stderr.setEncoding('utf8').on('data', data => { err += data })
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('close', code => resolve(code))
    child.once('error', reject)
  })
  const watchdog = setTimeout(() => {
    watchdogKilled = true
    child.kill('SIGKILL')
  }, 25_000)
  child.once('close', () => clearTimeout(watchdog))
  child.once('error', () => clearTimeout(watchdog))
  return {
    child, done, command,
    stdout: () => out,
    stderr: () => err,
    exited: () => child.exitCode !== null || child.signalCode !== null,
    signal(signal: 'SIGINT' | 'SIGTERM') {
      if (windows) child.stdin.write(signal)
      else child.kill(signal)
    },
    async ready() {
      await until(() => out.includes('\n') || child.exitCode !== null || child.signalCode !== null, `waiting for ${command} to print SERVING`)
      if (watchdogKilled) {
        assert.fail(`Watchdog (25s) killed stuck command: ${command} (stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)})`)
      }
      assert.equal(err, '', `${command} stderr=${JSON.stringify(err)} stdout=${JSON.stringify(out)}`)
      assert.equal(JSON.parse(out.trim().split('\n')[0]).code, 'SERVING', out)
    },
    async finish(expected: number) {
      const code = await done
      if (watchdogKilled) {
        assert.fail(`Watchdog (25s) killed stuck command: ${command} (stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)})`)
      }
      assert.equal(err, '', `${command} stderr=${JSON.stringify(err)} stdout=${JSON.stringify(out)}`)
      assert.equal(code, expected, `${command} exited with ${code} (expected ${expected}): ${out}`)
      assert.doesNotMatch(out, /deviceKey|SECRET-|\.sqlite|spawn\.log|acp-peer\.mjs/i)
      assert.doesNotMatch(out, han)
      return JSON.parse(out.trim().split('\n').at(-1)!)
    },
  }
}
async function until(check: () => boolean | Promise<boolean>, reason = 'waiting for condition') {
  const end = Date.now() + 8000
  while (!await check()) {
    if (Date.now() > end) assert.fail(`Timed out ${reason}`)
    await delay(30)
  }
}
async function withReceiver(x: Setup, run: (server: ReturnType<typeof launch>) => Promise<void>) {
  const pair = await launch(x, [...x.pair, '--billing', 'local', '--export-key-file', join(x.dir, 'key.bin')], 'pair').finish(0)
  assert.match(pair.checkCode, /^\d{6}$/)
  const server = launch(x, x.serve, 'serve')
  try {
    await server.ready()
    await run(server)
  } finally {
    if (server.child.exitCode === null && !server.child.signalCode) {
      server.signal('SIGTERM')
      assert.equal((await server.finish(0)).code, 'CLOSED')
    }
  }
  // SIGKILL cannot run an exit hook. Only the killed receiver's beacon may remain until its TTL.
  const crashed = server.child.signalCode === 'SIGKILL'
  const peers = discoverPeers(x.dir, Date.now(), { privateDirVerified: true })
  assert.deepEqual(peers.map(p => p.alias), crashed ? [x.alias] : [])
  assert.deepEqual(discoverPeers(x.dir, Date.now() + DEFAULT_ANNOUNCE_TTL_MS, { privateDirVerified: true }), [])
  assert.ok(!readdirSync(x.dir).some(n => /\.(?:lock|tmp)$/.test(n) || (!crashed && /\.peer-v1\.json$/.test(n))))
  if (existsSync(x.log)) {
    const pid = Number(readFileSync(x.log, 'utf8').trim())
    await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, 'waiting for receiver ACP process to exit')
  }
}
async function running(x: Setup, sender: ReturnType<typeof launch>) {
  const end = Date.now() + 8000
  while (true) {
    if (sender.exited()) {
      const code = await sender.done
      assert.fail(
        `Sender (${sender.command}) exited early while waiting for sender job to enter running (等待发送方任务进入 running): ` +
        `code=${code}, signal=${sender.child.signalCode}, stdout=${JSON.stringify(sender.stdout())}, stderr=${JSON.stringify(sender.stderr())}`,
      )
    }
    const st = await call(x.status)
    if (st.status === 0 && st.value.edges?.some((e: { state: string }) => e.state === 'running') && existsSync(x.promptLog)) break
    if (Date.now() > end) {
      assert.fail(
        `Timed out waiting for sender job to enter running and reach ACP prompt (等待发送方任务进入 running 并到达助手): ` +
        `status=${st.text}, promptReached=${existsSync(x.promptLog)}, senderExit=${sender.child.exitCode}, senderStdout=${JSON.stringify(sender.stdout())}, senderStderr=${JSON.stringify(sender.stderr())}`,
      )
    }
    await Promise.race([delay(30), sender.done])
  }
}

test('Node 24 CLI processes exchange encrypted ACP results, report status and reject after revoke', { timeout: 60_000 }, () => isolated(async x => {
  await withReceiver(x, async () => {
    const run = (args: string[], code = 0, step?: string) => launch(x, args, step).finish(code)
    const before = snapshot(x.dir)
    assert.equal((await run([...x.send, 'private-preview', '--dry-run'], 0, 'dry-run')).code, 'DRY_RUN')
    assert.deepEqual(snapshot(x.dir), before)
    assert.equal(existsSync(x.log), false)
    const answer = await run([...x.send, 'hello-offline'], 0, 'hello-offline')
    assert.equal(answer.resultText, 'echo: hello-offline')
    const key = readFileSync(join(x.dir, 'key.bin')).toString('hex')
    const redacted = await run([...x.send, key + ' ' + x.dir], 0, 'redacted')
    assert.ok(!redacted.resultText.includes(key))
    assert.ok(!redacted.resultText.includes(x.base))
    const status = await run(x.status, 0, 'status-after-send')
    assert.deepEqual(status.peers, [x.alias])
    assert.equal(status.grants, 1)
    assert.deepEqual(status.edges, [])
    assert.doesNotMatch(JSON.stringify(status), /hello-offline|echo|private-preview/)
    const revoked = await run(x.revoke, 0, 'revoke')
    assert.equal(revoked.peerNotified, true)
    assert.equal(revoked.localRevoked, true)
    assert.equal((await run([...x.send, 'blocked'], 2, 'send-after-revoke')).code, 'OUT_DISABLED')
    assert.equal((await run(x.status, 0, 'status-after-revoke')).grants, 0)
    assert.equal((await call(x.serve)).value.code, 'IN_DISABLED')
  })
  const before = snapshot(x.dir)
  assert.equal((await call(x.status)).value.grants, 0)
  assert.deepEqual(snapshot(x.dir), before)
}))

test('SIGINT uses peer.cancel, confirms a stop and leaves the receiver reusable', () => isolated(async x => {
  await withReceiver(x, async () => {
    const sender = launch(x, [...x.send, 'hang'], 'hang-sigint')
    await running(x, sender)
    const status = await launch(x, x.status, 'status-running').finish(0)
    assert.ok(status.edges.some((e: EdgeSummary) => e.state === 'running' && e.hop === 1))
    assert.doesNotMatch(JSON.stringify(status), /hang|resultText/)
    sender.signal('SIGINT')
    assert.equal((await sender.finish(130)).code, 'CANCELLED')
    assert.equal((await launch(x, [...x.send, 'next'], 'next-after-cancel').finish(0)).resultText, 'echo: next')
  })
}))
type EdgeSummary = { state: string; hop: number }

test('live revocation reaches an active sender and blocks the next job', () => isolated(async x => {
  await withReceiver(x, async () => {
    const sender = launch(x, [...x.send, 'hang'], 'hang-revoke')
    await running(x, sender)
    const result = await launch(x, x.revoke, 'live-revoke').finish(0)
    assert.equal(result.peerNotified, true)
    assert.equal((await sender.finish(130)).code, 'CANCELLED')
    assert.equal((await call([...x.send, 'blocked', '--dry-run'])).value.code, 'OUT_DISABLED')
  })
}))

test('abrupt receiver loss reports Needs check and leaves a body-free uncertain edge', () => isolated(async x => {
  await withReceiver(x, async server => {
    const sender = launch(x, [...x.send, 'hang'], 'hang-loss')
    await running(x, sender)
    server.child.kill('SIGKILL')
    await server.done
    const result = await sender.finish(3)
    assert.match(result.message, /Needs check/)
    const status = await call(x.status)
    assert.ok(status.value.edges.some((e: EdgeSummary) => e.state === 'uncertain'))
    assert.doesNotMatch(status.text, /hang|resultText/)
  })
}))

test('SIGTERM without a confirmed stop never reports cancellation', () => isolated(async x => {
  await withReceiver(x, async () => {
    const sender = launch(x, [...x.send, 'cancel-error'], 'cancel-error-sigterm')
    await running(x, sender)
    sender.signal('SIGTERM')
    const result = await sender.finish(3)
    assert.equal(result.code, 'NEEDS_CHECK')
    assert.match(result.message, /Needs check/)
    assert.doesNotMatch(result.message, /Cancellation confirmed/)
    assert.ok((await call(x.status)).value.edges.some((e: EdgeSummary) => e.state === 'uncertain'))
  })
}))

test('offline revoke reconciles on receiver restart without reopening the grant or launching ACP', () => isolated(async x => {
  await withReceiver(x, async () => {})
  const offline = await launch(x, x.revoke, 'offline-revoke').finish(3)
  assert.equal(offline.localRevoked, true)
  assert.equal(offline.peerNotified, false)
  assert.equal((await call(x.status)).value.pending, 1)
  assert.equal((await launch(x, x.serve, 'serve-reconcile').finish(2)).code, 'IN_DISABLED')
  const status = await call(x.status)
  assert.equal(status.value.pending, 0)
  assert.equal(status.value.grants, 0)
  assert.deepEqual(status.value.peers, [])
  assert.equal((await call(x.revoke)).value.peerNotified, true)
  assert.equal(existsSync(x.log), false)
  assert.equal((await call([...x.send, 'blocked', '--dry-run'])).value.code, 'OUT_DISABLED')
}))

test('0-byte empty ledger is ignored by status and send --dry-run while non-empty corrupt ledger stays rejected', () => isolated(async x => {
  assert.equal((await call([...x.pair, '--billing', 'local'])).value.code, 'PAIRED')
  const ledgerPath = join(x.dir, 'forward-in.sqlite')
  writeFileSync(ledgerPath, '', { mode: 0o600 })
  const st = await call(x.status)
  assert.equal(st.status, 0)
  assert.equal(st.value.code, 'STATUS')
  assert.equal(st.value.grants, 1)
  const dry = await call([...x.send, 'preview-after-empty', '--dry-run'])
  assert.equal(dry.status, 0)
  assert.equal(dry.value.code, 'DRY_RUN')
  const checked = await call(['check', '--dir', x.dir])
  assert.equal(checked.status, 0)
  assert.equal(checked.value.code, 'CHECK_READY')
  // Non-empty corrupt ledger must stay fail-closed.
  writeFileSync(ledgerPath, 'corrupt-non-empty-ledger', { mode: 0o600 })
  const badStatus = await call(x.status)
  assert.equal(badStatus.status, 1)
  assert.equal(badStatus.value.code, 'STATE_ERROR')
  const badDry = await call([...x.send, 'preview-after-corrupt', '--dry-run'])
  assert.equal(badDry.status, 1)
  assert.equal(badDry.value.code, 'STATE_ERROR')
}))

test('serve BUSY on occupied alias leaves no poison ledger and retrying with a new alias reaches SERVING', () => isolated(async x => {
  assert.equal((await call([...x.pair, '--billing', 'local'])).value.code, 'PAIRED')
  const occupied = await listenLocal({
    name: x.alias,
    onPair: async () => false,
    handle: async () => undefined,
  })
  try {
    const busy = await call(x.serve)
    assert.equal(busy.status, 1)
    assert.equal(busy.value.code, 'BUSY')
    assert.equal(statSync(join(x.dir, 'forward-in.sqlite')).size, 0)

    const retryAlias = x.alias + '-2'
    const retryArgs = x.serve.map(v => v === x.alias ? retryAlias : v)
    const ac = new AbortController()
    const safety = setTimeout(() => ac.abort(), 10_000)
    const lines: string[] = []
    try {
      const code = await runPeerCli([...retryArgs, '--json'], {
        env: { HB_LANG: 'en' },
        privateDirVerified: true,
        signal: ac.signal,
        stdout: line => {
          lines.push(line)
          try { if (JSON.parse(line).code === 'SERVING') ac.abort() } catch { /* ignore */ }
        },
        stderr: line => lines.push(line),
      })
      assert.equal(code, 0, lines.join('\n'))
      assert.ok(lines.length >= 1, 'expected SERVING output')
      const first = JSON.parse(lines[0])
      assert.equal(first.code, 'SERVING', lines.join('\n'))
      assert.equal(first.alias, retryAlias)
      assert.equal(JSON.parse(lines.at(-1)!).code, 'CLOSED')
    } finally {
      clearTimeout(safety)
    }
  } finally {
    await occupied.close()
  }
}))

test('first coordinator ledger initialization waits out a ~1000ms read-only lock held by another process', () => isolated(async x => {
  mkdirSync(x.dir, { mode: 0o700, recursive: true })
  const dbPath = join(x.dir, 'forward-out.sqlite')
  writeFileSync(dbPath, '', { mode: 0o600 })
  const holdScript = [
    "import { DatabaseSync } from 'node:sqlite'",
    'const db = new DatabaseSync(process.argv[1], { readOnly: true })',
    "db.exec('BEGIN')",
    "db.prepare('SELECT count(*) FROM sqlite_schema').get()",
    "process.stdout.write('LOCKED\\n')",
    "setTimeout(() => { try { db.exec('COMMIT') } finally { db.close() } }, 1000)",
  ].join(';')
  const holder = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', holdScript, dbPath],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let out = '', err = ''
  holder.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  holder.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
  const holderDone = new Promise<number | null>((resolve, reject) => {
    holder.once('close', code => resolve(code))
    holder.once('error', reject)
  })
  let coordinator: PeerCoordinator | undefined
  try {
    await until(() => out.includes('LOCKED\n') || holder.exitCode !== null || holder.signalCode !== null, 'waiting for read-lock holder to lock ledger')
    assert.equal(holder.exitCode, null, `read-lock holder exited early: stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)}`)
    coordinator = new PeerCoordinator({
      instanceId: 'A',
      dbPath,
      transport: {
        sendDispatch: async () => { throw Error('UNUSED') },
        sendEdgeResult: async () => ({ accepted: false }),
        sendStopEdge: async (_p, req) => ({ edgeId: req.edgeId, confirmed: false, state: 'uncertain' }),
        sendRevokeGrant: async (_p, req) => ({
          grantId: req.grantId, revokedThroughGeneration: req.revokedThroughGeneration, persisted: false, edgeResults: {},
        }),
        sendRemoteRevoked: async () => ({ acknowledged: false, persisted: false }),
      },
      executor: async () => { throw Error('UNUSED') },
    })
    assert.equal(await holderDone, 0, `read-lock holder stderr=${JSON.stringify(err)}`)
    assert.equal(err, '')
    const probe = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(probe.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    } finally {
      probe.close()
    }
  } finally {
    coordinator?.close()
    if (holder.exitCode === null && !holder.signalCode) holder.kill('SIGKILL')
    await holderDone.catch(() => {})
  }
}))

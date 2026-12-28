/**
 * Independent regression tests for PEER-DISCOVERY-UX-118:
 * - `peer check`: read-only, offline readiness inspection and concrete next steps
 *   (no ports opened, no database/directory created, no credentials or raw paths leaked,
 *    no personal home directories accessed, unread DB stats shown as not checked,
 *    discovery announcements never labeled online/live, Windows readable !== executable,
 *    precise --direction on payg revoke advice, never emits `subscription|local` shell).
 * - `peer acp-template`: without `--billing`, prints side-effect-free preview + two explicit
 *   re-run commands (`--billing local` / `--billing subscription`) and never assumes `subscription`;
 *   with explicit `--billing local` or `--billing subscription`, prints the complete usable steps
 *   explaining pre-pair check exit code 1, foreground `serve` + another-terminal `send`, and
 *   that the bridge only records declarations and does not verify upstream billing.
 * - Bilingual ZH/EN help and output symmetry (zero Han characters in English).
 * - Lazy SQLite loading and zero side effects when peer bridge is not enabled, verified in
 *   both unbundled source mode and packaged connector (`build-connector.mjs`) output.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localizeCliText, peerCliMessages } from '../src/cli-i18n.ts'
import { formatPeerHelp, parsePeerArgs, runPeerCli, type PeerCliIO } from '../src/peer-cli.ts'
import { announcePeer } from '../src/peer-discovery.ts'
import {
  buildPeerCheckNextSteps, formatPeerCheckText, type PeerCheckView,
} from '../src/peer-ux.ts'
import { formatSubscriptionHelp } from '../src/subscription-cli.ts'

const vitest = process.env.VITEST ? await import('vitest') : null
const nodeTest = vitest ? null : await import('node:test')
const test: typeof import('node:test').test = vitest
  ? vitest.it as unknown as typeof import('node:test').test
  : nodeTest!.test
const describe: typeof import('node:test').describe = vitest
  ? vitest.describe as unknown as typeof import('node:test').describe
  : nodeTest!.describe
const beforeAll = (fn: () => void | Promise<void>, timeout?: number) => {
  if (vitest) vitest.beforeAll(fn, timeout)
  else nodeTest!.before(fn, timeout === undefined ? undefined : { timeout })
}
const afterAll = (fn: () => void | Promise<void>, timeout?: number) => {
  if (vitest) vitest.afterAll(fn, timeout)
  else nodeTest!.after(fn, timeout === undefined ? undefined : { timeout })
}

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SUB_CLI = join(ROOT, 'src', 'subscription-cli.ts')
const WINDOWS = process.platform === 'win32'
const HAN = /\p{Script=Han}/u
const PIPE_BILLING_SHELL = /subscription\|local|local\|subscription/
const NODE_TS_FLAGS = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning']

async function callPeer(args: string[], io: PeerCliIO = {}) {
  const stdout: string[] = []
  const stderr: string[] = []
  const status = await runPeerCli(args, {
    env: { HB_LANG: 'en' },
    privateDirVerified: true,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
    ...io,
  })
  return { status, stdout, stderr, text: [...stdout, ...stderr].join('\n') }
}

async function callPeerJson(args: string[], io: PeerCliIO = {}) {
  const res = await callPeer([...args, '--json'], io)
  assert.equal(res.stdout.length, 1, `expected 1 stdout JSON line, got stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`)
  assert.equal(res.stderr.length, 0, `unexpected stderr in --json mode: ${res.stderr.join('\n')}`)
  if (!io.env) assert.doesNotMatch(res.stdout[0], HAN)
  return { status: res.status, text: res.stdout[0], value: JSON.parse(res.stdout[0]) }
}

function snapshotDir(dir: string): Array<[string, number, number]> {
  if (!existsSync(dir)) return []
  return readdirSync(dir).sort().map(name => {
    const file = join(dir, name)
    const st = statSync(file)
    return [name, st.mtimeMs, st.isFile() ? st.size : -1]
  })
}

async function withTemp(run: (ctx: {
  base: string
  dir: string
  workspace: string
  otherWorkspace: string
  fakeHome: string
  acpCmd: string
  execMarker: string
}) => Promise<void>) {
  const base = mkdtempSync(join(tmpdir(), 'hb-peer-ux-118-'))
  const dir = join(base, 'peer-state')
  const workspace = join(base, 'project-a')
  const otherWorkspace = join(base, 'project-b')
  const fakeHome = join(base, 'fake-home')
  const execMarker = join(base, 'acp-executed.marker')
  const acpCmd = join(base, WINDOWS ? 'fake-acp.cmd' : 'fake-acp.sh')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(otherWorkspace, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  // If anything ever executes this file, it leaves a marker we explicitly assert does NOT exist.
  writeFileSync(
    acpCmd,
    WINDOWS
      ? `@echo off\r\necho ran>"${execMarker}"\r\n`
      : `#!/bin/sh\necho ran > "${execMarker}"\n`,
    { mode: 0o700 },
  )
  if (!WINDOWS) chmodSync(acpCmd, 0o700)
  try {
    await run({ base, dir, workspace, otherWorkspace, fakeHome, acpCmd, execMarker })
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 4 })
  }
}

test('parser validates check and acp-template options, rejects malformed flags, and routes subcommand --help', () => {
  const abs = join(tmpdir(), 'hb-check-parse')
  assert.equal(parsePeerArgs(['check']).command, 'check')
  assert.equal(parsePeerArgs(['check', '--dir', abs, '--peer', 'B', '--instance', 'A', '--direction', 'out', '--cwd', abs, '--acp-cmd', abs]).command, 'check')
  assert.equal(parsePeerArgs(['acp-template']).command, 'acp-template')
  assert.deepEqual(
    parsePeerArgs(['acp-template', '--platform', 'posix', '--direction', 'both', '--billing', 'local', '--acp-arg', '--read-only', '--acp-arg=--safe']).acpArgs,
    ['--read-only', '--safe'],
  )
  for (const helpArgs of [
    ['check', '--help'],
    ['check', '-h', '--lang', 'en'],
    ['acp-template', '--help'],
    ['acp-template', '-h', '--json'],
    ['--lang', 'en', 'check', '--help'],
    ['--lang=zh', 'acp-template', '--help'],
  ]) {
    assert.equal(parsePeerArgs(helpArgs).command, 'help', JSON.stringify(helpArgs))
  }

  for (const bad of [
    ['check', '--unknown'],
    ['check', '--dir', 'relative/path'],
    ['check', '--dir', '//server/share'],
    ['check', '--cwd', 'relative'],
    ['check', '--acp-cmd', 'relative'],
    ['check', '--peer', 'B', '--instance', 'B'],
    ['check', '--direction', 'sideways'],
    ['check', '--help', '--dir', abs],
    ['check', '--help', '-h'],
    ['check', '--billing', 'local'],
    ['acp-template', '--platform', 'macos'],
    ['acp-template', '--dir', abs],
    ['acp-template', '--peer', 'local'],
    ['acp-template', '--instance', 'acp-peer'],
    ['acp-template', '--alias', 'local-sender'],
    ['acp-template', '--peer-alias', 'acp-receiver'],
    ['acp-template', '--billing', 'unknown'],
    ['acp-template', '--acp-arg', 'line1\nline2'],
    ['acp-template', '--help', '--platform', 'posix'],
  ]) {
    assert.throws(() => parsePeerArgs(bad), /INVALID_ARGS/, JSON.stringify(bad))
  }
})

test('bilingual help for connector and peer includes check & acp-template notes with zero Han in English', async () => {
  const peerZh = formatPeerHelp('zh')
  const peerEn = formatPeerHelp('en')
  const subZh = formatSubscriptionHelp('zh')
  const subEn = formatSubscriptionHelp('en')

  for (const [label, text] of [['peer zh', peerZh], ['peer en', peerEn], ['sub zh', subZh], ['sub en', subEn]] as const) {
    assert.ok(text.includes('check'), `${label} missing check`)
    assert.ok(text.includes('acp-template'), `${label} missing acp-template`)
  }
  assert.match(peerZh, HAN)
  assert.match(peerZh, /退出码/)
  assert.match(peerZh, /不默认声明 subscription/)
  assert.match(peerZh, /不验证上游账单/)
  assert.doesNotMatch(peerEn, HAN)
  assert.match(peerEn, /exit codes/i)
  assert.match(peerEn, /never claims subscription/i)
  assert.match(peerEn, /does not verify upstream billing/i)
  assert.match(subZh, HAN)
  assert.doesNotMatch(subEn, HAN)

  for (const [zh, en] of Object.values(peerCliMessages)) {
    assert.equal(localizeCliText(zh, 'en'), en)
    assert.doesNotMatch(en, HAN)
  }

  const [zhRes, enRes] = await Promise.all([
    callPeer(['check', '--help'], { env: { HB_LANG: 'zh' } }),
    callPeer(['acp-template', '--help', '--lang', 'en'], { env: { HB_LANG: 'zh' } }),
  ])
  assert.equal(zhRes.status, 0)
  assert.equal(zhRes.stderr.length, 0)
  assert.match(zhRes.text, /acp-template/)
  assert.match(zhRes.text, HAN)
  assert.equal(enRes.status, 0)
  assert.equal(enRes.stderr.length, 0)
  assert.match(enRes.text, /acp-template/)
  assert.doesNotMatch(enRes.text, HAN)
})

test('peer check is read-only, offline, leak-free, and reports not checked when DB or dir was not read', () => withTemp(async x => {
  const assertUnreadDbStats = (summary: Record<string, unknown>, expectPeersChecked: boolean) => {
    assert.equal(summary.peersChecked, expectPeersChecked)
    if (!expectPeersChecked) assert.equal(summary.peers, null)
    assert.equal(summary.dbChecked, false)
    assert.equal(summary.activeGrants, null)
    assert.equal(summary.pendingRevocations, null)
    assert.equal(summary.activeEdges, null)
    assert.equal(summary.uncertainEdges, null)
    assert.equal(summary.unverifiedBillingGrants, null)
    assert.equal(summary.paygGrants, null)
  }

  // 1. Without --dir: never inspects personal dirs, never creates files, stats show not checked.
  const noDir = await callPeerJson(['check'], { env: { HB_LANG: 'en', HOME: x.fakeHome, USERPROFILE: x.fakeHome } })
  assert.equal(noDir.status, 1)
  assert.equal(noDir.value.code, 'CHECK_NEEDS_ACTION')
  assert.equal(noDir.value.ready, false)
  assert.equal(noDir.value.offline, true)
  assert.equal(noDir.value.readOnly, true)
  assert.equal(noDir.value.checkStatus, 'dir_not_specified')
  assert.equal(noDir.value.checks.dir, 'not_specified')
  assert.equal(noDir.value.checks.sqlite, 'lazy')
  assertUnreadDbStats(noDir.value.summary, false)
  assert.ok(noDir.value.nextSteps.length >= 2)
  assert.doesNotMatch(noDir.text, PIPE_BILLING_SHELL)
  assert.ok(!noDir.text.includes(x.fakeHome))
  assert.deepEqual(readdirSync(x.fakeHome), [])

  const [noDirZh, noDirEn] = await Promise.all([
    callPeer(['check'], { env: { HB_LANG: 'zh', HOME: x.fakeHome, USERPROFILE: x.fakeHome } }),
    callPeer(['check'], { env: { HB_LANG: 'en', HOME: x.fakeHome, USERPROFILE: x.fakeHome } }),
  ])
  assert.match(noDirZh.text, /发现公告 未检查 · 有效授权 未检查 · 待核销 未检查 · 待核实任务 未检查/)
  assert.doesNotMatch(noDirZh.text, /在线/)
  assert.match(noDirEn.text, /Announcements not checked · Active grants not checked · Pending revocations not checked · Uncertain jobs not checked/)
  assert.doesNotMatch(noDirEn.text, HAN)
  assert.doesNotMatch(noDirEn.text, /Live aliases/i)

  // 2. Unverified private dir (explicit false, and on Windows undefined): refuses disk inspection.
  const unverified = await callPeerJson(['check', '--dir', x.dir], { privateDirVerified: false })
  assert.equal(unverified.status, 1)
  assert.equal(unverified.value.checkStatus, 'private_dir_unverified')
  assert.equal(unverified.value.checks.privateDirPolicy, 'unverified')
  assert.equal(unverified.value.checks.dir, 'skipped')
  assert.equal(unverified.value.checks.sqlite, 'lazy')
  assertUnreadDbStats(unverified.value.summary, false)
  assert.equal(existsSync(x.dir), false)
  assert.ok(!unverified.text.includes(x.dir))

  if (WINDOWS) {
    const winUnverified = await callPeerJson(['check', '--dir', x.dir], { privateDirVerified: undefined })
    assert.equal(winUnverified.status, 1)
    assert.equal(winUnverified.value.checkStatus, 'private_dir_unverified')
    assert.match(winUnverified.text, /--private-dir-verified/)
    assertUnreadDbStats(winUnverified.value.summary, false)
    assert.equal(existsSync(x.dir), false)
  }

  // 3. Node < 24 check does not touch SQLite or create dirs.
  const oldNode = await callPeerJson(['check', '--dir', x.dir], { nodeVersion: '20.18.0' })
  assert.equal(oldNode.status, 1)
  assert.equal(oldNode.value.checkStatus, 'node_unsupported')
  assert.equal(oldNode.value.checks.node, 'unsupported')
  assert.equal(oldNode.value.checks.sqlite, 'lazy')
  assertUnreadDbStats(oldNode.value.summary, false)
  assert.equal(existsSync(x.dir), false)

  // 4. Missing --dir: does NOT mkdir or create pair.sqlite, explains exit code 1, gives separate local & subscription pair cmds.
  const missing = await callPeerJson(['check', '--dir', x.dir])
  assert.equal(missing.status, 1)
  assert.equal(missing.value.checkStatus, 'not_paired')
  assert.equal(missing.value.checks.dir, 'missing')
  assert.equal(missing.value.checks.pairing, 'unpaired')
  assert.equal(missing.value.checks.sqlite, 'lazy')
  assertUnreadDbStats(missing.value.summary, false)
  assert.equal(existsSync(x.dir), false)
  assert.ok(!missing.text.includes(x.dir))
  assert.doesNotMatch(missing.text, PIPE_BILLING_SHELL)
  const [missingZh, missingEn] = await Promise.all([
    callPeer(['check', '--dir', x.dir], { env: { HB_LANG: 'zh' } }),
    callPeer(['check', '--dir', x.dir], { env: { HB_LANG: 'en' } }),
  ])
  for (const out of [missingZh.text, missingEn.text]) {
    assert.match(out, /peer pair --dir .* --instance <INSTANCE_ID> --peer <PEER_ID> --direction out --billing local/)
    assert.match(out, /peer pair --dir .* --instance <INSTANCE_ID> --peer <PEER_ID> --direction out --billing subscription/)
    assert.doesNotMatch(out, /peer status --dir/)
    assert.doesNotMatch(out, PIPE_BILLING_SHELL)
  }
  assert.match(missingZh.text, /退出码 1/)
  assert.match(missingZh.text, /不验证上游账单/)
  assert.match(missingEn.text, /exit code 1/i)
  assert.match(missingEn.text, /does not verify upstream billing/i)
  assert.doesNotMatch(missingEn.text, HAN)

  // 4b. Missing --dir WITH explicit --instance & --peer: echoes exact --instance and round-trips to CHECK_READY.
  const roundTripDir = join(x.base, 'roundtrip-instance-peer')
  const [missingScopedZh, missingScopedEn] = await Promise.all([
    callPeer(['check', '--dir', roundTripDir, '--instance', 'host-a', '--peer', 'bot-b', '--direction', 'out'], { env: { HB_LANG: 'zh' } }),
    callPeer(['check', '--dir', roundTripDir, '--instance', 'host-a', '--peer', 'bot-b', '--direction', 'out'], { env: { HB_LANG: 'en' } }),
  ])
  for (const out of [missingScopedZh.text, missingScopedEn.text]) {
    assert.match(out, /peer pair --dir .* --instance host-a --peer bot-b --direction out --billing local/)
    assert.match(out, /peer pair --dir .* --instance host-a --peer bot-b --direction out --billing subscription/)
    assert.doesNotMatch(out, /peer status --dir/)
  }
  assert.doesNotMatch(missingScopedEn.text, HAN)
  assert.equal(
    (await callPeerJson(['pair', '--dir', roundTripDir, '--instance', 'host-a', '--peer', 'bot-b', '--direction', 'out', '--billing', 'local', '--workspace', x.workspace])).status,
    0,
  )
  const roundTripReady = await callPeerJson(['check', '--dir', roundTripDir, '--instance', 'host-a', '--peer', 'bot-b', '--direction', 'out', '--cwd', x.workspace])
  assert.equal(roundTripReady.status, 0)
  assert.equal(roundTripReady.value.code, 'CHECK_READY')

  // 5. Unsafe --dir (plain file or symlink or 0755 on POSIX).
  const notADir = join(x.base, 'plain-file')
  writeFileSync(notADir, 'nope')
  const badDir = await callPeerJson(['check', '--dir', notADir])
  assert.equal(badDir.status, 1)
  assert.equal(badDir.value.checkStatus, 'unsafe_dir')
  assert.equal(badDir.value.checks.dir, 'unsafe')
  assert.equal(badDir.value.checks.sqlite, 'lazy')
  assertUnreadDbStats(badDir.value.summary, false)
  assert.ok(!badDir.text.includes(notADir))

  if (!WINDOWS) {
    const openDir = join(x.base, 'open-dir')
    mkdirSync(openDir, { mode: 0o755 })
    chmodSync(openDir, 0o755)
    const unsafeMode = await callPeerJson(['check', '--dir', openDir])
    assert.equal(unsafeMode.status, 1)
    assert.equal(unsafeMode.value.checkStatus, 'unsafe_dir')
    assert.match(unsafeMode.text, /chmod 700/)

    const linkDir = join(x.base, 'link-dir')
    symlinkSync(x.workspace, linkDir)
    const symlinkRes = await callPeerJson(['check', '--dir', linkDir])
    assert.equal(symlinkRes.status, 1)
    assert.equal(symlinkRes.value.checkStatus, 'unsafe_dir')
  }

  // 6. Existing safe dir with beacon only (no pair.sqlite): peersChecked=true, dbChecked=false, DB stats show not checked.
  mkdirSync(x.dir, { mode: 0o700 })
  const beaconOnly = announcePeer({ dir: x.dir, alias: 'beacon-only', privateDirVerified: true })
  try {
    const unpairedWithBeacon = await callPeerJson(['check', '--dir', x.dir])
    assert.equal(unpairedWithBeacon.status, 1)
    assert.equal(unpairedWithBeacon.value.checkStatus, 'not_paired')
    assert.deepEqual(unpairedWithBeacon.value.summary.peers, ['beacon-only'])
    assertUnreadDbStats(unpairedWithBeacon.value.summary, true)
    const [zhBeacon, enBeacon] = await Promise.all([
      callPeer(['check', '--dir', x.dir], { env: { HB_LANG: 'zh' } }),
      callPeer(['check', '--dir', x.dir], { env: { HB_LANG: 'en' } }),
    ])
    assert.match(zhBeacon.text, /发现公告 beacon-only · 有效授权 未检查 · 待核销 未检查 · 待核实任务 未检查/)
    assert.doesNotMatch(zhBeacon.text, /在线/)
    assert.match(enBeacon.text, /Announcements beacon-only · Active grants not checked · Pending revocations not checked · Uncertain jobs not checked/)
    assert.doesNotMatch(enBeacon.text, HAN)
    assert.doesNotMatch(enBeacon.text, /Live aliases/i)
  } finally {
    beaconOnly.unannounce()
  }

  // 7. Corrupt pair.sqlite: never leaks raw file contents, keys, or paths; DB stats show not checked.
  writeFileSync(join(x.dir, 'pair.sqlite'), 'deviceKey=super-secret-corrupt-payload', { mode: 0o600 })
  const corruptBefore = snapshotDir(x.dir)
  const corrupt = await callPeerJson(['check', '--dir', x.dir])
  assert.equal(corrupt.status, 1)
  assert.equal(corrupt.value.checkStatus, 'state_error')
  assert.equal(corrupt.value.checks.pairing, 'corrupt')
  assertUnreadDbStats(corrupt.value.summary, true)
  assert.deepEqual(snapshotDir(x.dir), corruptBefore)
  assert.doesNotMatch(corrupt.text, /super-secret-corrupt-payload|deviceKey/i)
  assert.ok(!corrupt.text.includes(x.dir))
}))

test('peer check inspects grants, announcements, Windows acp-cmd semantics, precise payg direction, and revocations read-only', () => withTemp(async x => {
  const secretKey = randomBytes(32)
  const paired = await callPeerJson(
    ['pair', '--dir', x.dir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--workspace', x.workspace],
    { deviceKey: secretKey },
  )
  assert.equal(paired.status, 0)
  const checkCode = paired.value.checkCode as string

  // Billing is still unknown -> billing_unverified; never emits `subscription|local` as executable shell.
  const beforeUnverified = snapshotDir(x.dir)
  const unverifiedWithPeer = await callPeerJson(['check', '--dir', x.dir, '--instance', 'A', '--peer', 'B', '--direction', 'out'])
  assert.equal(unverifiedWithPeer.status, 1)
  assert.equal(unverifiedWithPeer.value.checkStatus, 'billing_unverified')
  assert.equal(unverifiedWithPeer.value.checks.grants, 'billing_unverified')
  assert.equal(unverifiedWithPeer.value.summary.dbChecked, true)
  assert.equal(unverifiedWithPeer.value.summary.unverifiedBillingGrants, 1)
  assert.doesNotMatch(unverifiedWithPeer.text, PIPE_BILLING_SHELL)
  assert.match(unverifiedWithPeer.text, /--instance A --peer B --direction out --billing local/)
  assert.match(unverifiedWithPeer.text, /--instance A --peer B --direction out --billing subscription/)
  assert.deepEqual(snapshotDir(x.dir), beforeUnverified)

  const unverifiedWithPeerNoInstance = await callPeerJson(['check', '--dir', x.dir, '--peer', 'B', '--direction', 'out'])
  assert.equal(unverifiedWithPeerNoInstance.status, 1)
  assert.equal(unverifiedWithPeerNoInstance.value.checkStatus, 'billing_unverified')
  assert.match(unverifiedWithPeerNoInstance.text, /--instance A --peer B --direction out --billing local/)
  assert.match(unverifiedWithPeerNoInstance.text, /--instance A --peer B --direction out --billing subscription/)

  const unverifiedNoPeer = await callPeerJson(['check', '--dir', x.dir])
  assert.equal(unverifiedNoPeer.status, 1)
  assert.equal(unverifiedNoPeer.value.checkStatus, 'billing_unverified')
  assert.doesNotMatch(unverifiedNoPeer.text, PIPE_BILLING_SHELL)
  assert.doesNotMatch(unverifiedNoPeer.text, /peer pair --dir/)

  // Confirm billing = subscription -> ready!
  const confirmed = await callPeerJson(
    ['pair', '--dir', x.dir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--billing', 'subscription', '--workspace', x.workspace],
  )
  assert.equal(confirmed.status, 0)

  // Announce a local read-only beacon (pure file signpost, zero ports opened).
  const beacon = announcePeer({ dir: x.dir, alias: 'acp-worker', privateDirVerified: true })
  try {
    const beforeReady = snapshotDir(x.dir)
    const readyJson = await callPeerJson([
      'check', '--dir', x.dir, '--instance', 'A', '--peer', 'B', '--direction', 'out',
      '--cwd', x.workspace, '--acp-cmd', x.acpCmd,
    ])
    assert.equal(readyJson.status, 0)
    assert.equal(readyJson.value.code, 'CHECK_READY')
    assert.equal(readyJson.value.ready, true)
    assert.equal(readyJson.value.checkStatus, 'ready')
    assert.equal(readyJson.value.checks.node, 'ok')
    assert.equal(readyJson.value.checks.dir, 'ok')
    assert.equal(readyJson.value.checks.sqlite, 'ok')
    assert.equal(readyJson.value.checks.pairing, 'paired')
    assert.equal(readyJson.value.checks.grants, 'ok')
    assert.equal(readyJson.value.checks.workspace, 'ok')
    // Windows readable !== executable: never claim 'ok' on Windows!
    assert.equal(readyJson.value.checks.acpCommand, WINDOWS ? 'readable_unverified' : 'ok')
    assert.equal(readyJson.value.summary.peersChecked, true)
    assert.deepEqual(readyJson.value.summary.peers, ['acp-worker'])
    assert.equal(readyJson.value.summary.dbChecked, true)
    assert.equal(readyJson.value.summary.activeGrants, 1)
    assert.equal(readyJson.value.summary.pendingRevocations, 0)
    assert.equal(readyJson.value.summary.uncertainEdges, 0)

    // Verify human-readable output in both zh and en: no leaks, announcements never labeled online/live, another-terminal guidance included.
    const [zhText, enText] = await Promise.all([
      callPeer(['check', '--dir', x.dir, '--cwd', x.workspace, '--acp-cmd', x.acpCmd], { env: { HB_LANG: 'zh' } }),
      callPeer(['check', '--dir', x.dir, '--cwd', x.workspace, '--acp-cmd', x.acpCmd], { env: { HB_LANG: 'en' } }),
    ])
    assert.equal(zhText.status, 0)
    assert.equal(zhText.stderr.length, 0)
    assert.match(zhText.text, /只读 · 离线/)
    assert.match(zhText.text, /发现公告 acp-worker/)
    assert.doesNotMatch(zhText.text, /在线/)
    assert.match(zhText.text, /另一个终端/)
    assert.doesNotMatch(zhText.text, PIPE_BILLING_SHELL)
    assert.equal(enText.status, 0)
    assert.equal(enText.stderr.length, 0)
    assert.doesNotMatch(enText.text, HAN)
    assert.match(enText.text, /Read-only · offline/)
    assert.match(enText.text, /Announcements acp-worker/)
    assert.doesNotMatch(enText.text, /Live aliases|live receiver/i)
    assert.match(enText.text, /another terminal/i)
    assert.doesNotMatch(enText.text, PIPE_BILLING_SHELL)

    if (WINDOWS) {
      assert.match(zhText.text, /仅确认可读（Windows 未验证可执行）/)
      assert.match(zhText.text, /可读不等于可执行/)
      assert.match(enText.text, /readable only \(executability unverified on Windows\)/)
      assert.match(enText.text, /readable does not mean executable/i)
    } else {
      const nonExec = join(x.base, 'non-exec.sh')
      writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o600 })
      chmodSync(nonExec, 0o600)
      const nonExecRes = await callPeerJson(['check', '--dir', x.dir, '--acp-cmd', nonExec])
      assert.equal(nonExecRes.status, 1)
      assert.equal(nonExecRes.value.checkStatus, 'acp_cmd_invalid')
      assert.equal(nonExecRes.value.checks.acpCommand, 'not_executable')
    }

    // Zero side effects: directory snapshot unchanged, --acp-cmd NEVER executed, zero credentials/paths leaked.
    assert.deepEqual(snapshotDir(x.dir), beforeReady)
    assert.equal(existsSync(x.execMarker), false)
    for (const output of [readyJson.text, zhText.text, enText.text]) {
      assert.ok(!output.includes(secretKey.toString('hex')))
      assert.ok(!output.includes(secretKey.toString('base64')))
      assert.ok(!output.includes(secretKey.toString('base64url')))
      assert.ok(!output.includes(checkCode))
      assert.ok(!output.includes(x.dir))
      assert.ok(!output.includes(x.workspace))
      assert.ok(!output.includes(x.acpCmd))
    }

    // Wrong direction / wrong peer / mismatched workspace / missing acp-cmd all flagged cleanly.
    const wrongDir = await callPeerJson(['check', '--dir', x.dir, '--instance', 'A', '--peer', 'B', '--direction', 'in'])
    assert.equal(wrongDir.status, 1)
    assert.equal(wrongDir.value.checkStatus, 'not_authorized')
    assert.doesNotMatch(wrongDir.text, PIPE_BILLING_SHELL)

    const wrongPeer = await callPeerJson(['check', '--dir', x.dir, '--peer', 'C'])
    assert.equal(wrongPeer.status, 1)
    assert.equal(wrongPeer.value.checkStatus, 'not_authorized')

    const mismatchWs = await callPeerJson(['check', '--dir', x.dir, '--cwd', x.otherWorkspace])
    assert.equal(mismatchWs.status, 1)
    assert.equal(mismatchWs.value.checkStatus, 'workspace_invalid')
    assert.equal(mismatchWs.value.checks.workspace, 'mismatch')

    const forbiddenWs = await callPeerJson(['check', '--dir', x.dir, '--cwd', tmpdir()])
    assert.equal(forbiddenWs.status, 1)
    assert.equal(forbiddenWs.value.checkStatus, 'workspace_invalid')
    assert.equal(forbiddenWs.value.checks.workspace, 'invalid')

    const missingCmd = await callPeerJson(['check', '--dir', x.dir, '--acp-cmd', join(x.base, 'does-not-exist')])
    assert.equal(missingCmd.status, 1)
    assert.equal(missingCmd.value.checkStatus, 'acp_cmd_invalid')
    assert.equal(missingCmd.value.checks.acpCommand, 'missing')

    const dirAsCmd = await callPeerJson(['check', '--dir', x.dir, '--acp-cmd', x.workspace])
    assert.equal(dirAsCmd.status, 1)
    assert.equal(dirAsCmd.value.checkStatus, 'acp_cmd_invalid')
    assert.equal(dirAsCmd.value.checks.acpCommand, 'not_file')
  } finally {
    beacon.unannounce()
  }

  // Cross-platform unit check of Windows vs POSIX acpCommand formatting & next steps in both ZH & EN.
  for (const locale of ['zh', 'en'] as const) {
    const winReadableBase: Omit<PeerCheckView, 'nextSteps'> = {
      ready: true,
      checkStatus: 'ready',
      offline: true,
      readOnly: true,
      transport: 'windows-named-pipe',
      checks: {
        node: 'ok', privateDirPolicy: 'ok', dir: 'ok', sqlite: 'ok', pairing: 'paired', grants: 'ok',
        acpCommand: 'readable_unverified',
      },
      summary: {
        peersChecked: true, peers: [], dbChecked: true,
        activeGrants: 1, pendingRevocations: 0, activeEdges: 0, uncertainEdges: 0, unverifiedBillingGrants: 0, paygGrants: 0,
      },
    }
    const winSteps = buildPeerCheckNextSteps(winReadableBase, { windows: true, hasDirFlag: true, hasPeerFilter: false }, locale)
    const winRendered = formatPeerCheckText('title', { ...winReadableBase, nextSteps: winSteps }, locale)
    if (locale === 'en') {
      assert.doesNotMatch(winRendered, HAN)
      assert.match(winRendered, /readable does not mean executable/i)
      assert.match(winRendered, /another terminal/i)
    } else {
      assert.match(winRendered, /可读不等于可执行/)
      assert.match(winRendered, /另一个终端/)
    }

    const winUnreadableBase: Omit<PeerCheckView, 'nextSteps'> = {
      ...winReadableBase,
      ready: false,
      checkStatus: 'acp_cmd_invalid',
      checks: { ...winReadableBase.checks, acpCommand: 'not_readable' },
    }
    const winUnreadableText = formatPeerCheckText(
      'title',
      { ...winUnreadableBase, nextSteps: buildPeerCheckNextSteps(winUnreadableBase, { windows: true, hasDirFlag: true, hasPeerFilter: false }, locale) },
      locale,
    )
    if (locale === 'en') {
      assert.doesNotMatch(winUnreadableText, HAN)
      assert.match(winUnreadableText, /not readable/i)
    } else {
      assert.match(winUnreadableText, /不可读/)
    }
  }

  // Uncertain edge in WAL ledger: detected read-only without creating -wal/-shm sidecars or leaking body.
  const { PeerCoordinator } = await import('../src/peer-coordinator.ts')
  const ledgerPath = join(x.dir, 'forward-out.sqlite')
  writeFileSync(ledgerPath, '', { mode: 0o600 }) // as the CLI creates it, whatever the umask
  const coord = new PeerCoordinator({
    instanceId: 'A',
    dbPath: ledgerPath,
    transport: {
      sendDispatch: async () => { throw new Error('PEER_DISCONNECTED') },
      sendEdgeResult: async () => ({ accepted: false }),
      sendStopEdge: async (_p, req) => ({ edgeId: req.edgeId, confirmed: false, state: 'uncertain' }),
      sendRevokeGrant: async (_p, req) => ({ grantId: req.grantId, revokedThroughGeneration: req.revokedThroughGeneration, persisted: false, edgeResults: {} }),
      sendRemoteRevoked: async () => ({ acknowledged: false, persisted: false }),
    },
    executor: async () => { throw new Error('unused') },
  })
  try {
    coord.registerGrant({ grantId: 'forward', direction: 'outbound', peerInstanceId: 'B', generation: 1, workspaceRefs: ['w-test'], maxHops: 1 })
    await coord.dispatchToPeer({
      peerInstanceId: 'B', grantId: 'forward', generation: 1, edgeId: 'edge-uncertain-1',
      rootJobId: 'root-1', workspaceRef: 'w-test', text: 'sensitive-task-body-never-print', deadline: Date.now() + 60_000,
    })
    await coord.cancelOutboundEdge('B', 'forward', 'edge-uncertain-1')
  } finally {
    coord.close()
  }
  const beforeUncertain = snapshotDir(x.dir)
  const uncertainCheck = await callPeerJson(['check', '--dir', x.dir])
  assert.equal(uncertainCheck.status, 1)
  assert.equal(uncertainCheck.value.checkStatus, 'needs_attention')
  assert.equal(uncertainCheck.value.summary.dbChecked, true)
  assert.equal(uncertainCheck.value.summary.uncertainEdges, 1)
  assert.ok(!uncertainCheck.text.includes('sensitive-task-body-never-print'))
  assert.deepEqual(snapshotDir(x.dir), beforeUncertain)

  // Offline revoke -> pending revocation flagged as needs_attention.
  const revokeDir = join(x.base, 'revoke-state')
  assert.equal((await callPeerJson(['pair', '--dir', revokeDir, '--peer', 'B', '--direction', 'out', '--billing', 'local', '--workspace', x.workspace])).status, 0)
  assert.equal((await callPeerJson(['revoke', '--dir', revokeDir, '--peer', 'B'])).status, 3)
  const pendingCheck = await callPeerJson(['check', '--dir', revokeDir])
  assert.equal(pendingCheck.status, 1)
  assert.equal(pendingCheck.value.checkStatus, 'needs_attention')
  assert.equal(pendingCheck.value.summary.dbChecked, true)
  assert.equal(pendingCheck.value.summary.pendingRevocations, 1)
  assert.equal(pendingCheck.value.summary.activeGrants, 0)

  // Precise payg direction guidance:
  // A) Mixed pair: out=payg, in=local. Never suggest revoking `in` or omitting `--direction`!
  const mixedPaygDir = join(x.base, 'mixed-payg-state')
  assert.equal((await callPeerJson(['pair', '--dir', mixedPaygDir, '--instance', 'A', '--peer', 'B', '--direction', 'out', '--billing', 'payg', '--workspace', x.workspace])).status, 0)
  assert.equal((await callPeerJson(['pair', '--dir', mixedPaygDir, '--instance', 'A', '--peer', 'B', '--direction', 'in', '--billing', 'local', '--workspace', x.workspace])).status, 0)

  for (const lang of ['zh', 'en'] as const) {
    // Checking --direction out -> exact `--peer B --direction out` and the paired local instance A
    const outOnly = await callPeerJson(['check', '--dir', mixedPaygDir, '--peer', 'B', '--direction', 'out'], { env: { HB_LANG: lang } })
    assert.equal(outOnly.status, 1)
    assert.equal(outOnly.value.checkStatus, 'payg_blocked')
    assert.equal(outOnly.value.checks.grants, 'payg_only')
    assert.match(outOnly.text, /peer revoke --dir .* --peer B --direction out/)
    assert.match(outOnly.text, /peer pair --dir .* --instance A --peer B --direction out --billing local/)
    assert.match(outOnly.text, /peer pair --dir .* --instance A --peer B --direction out --billing subscription/)
    assert.doesNotMatch(outOnly.text, /--direction both/)
    assert.doesNotMatch(outOnly.text, PIPE_BILLING_SHELL)
    if (lang === 'en') assert.doesNotMatch(outOnly.text, HAN)

    const outOnlyWithInstance = await callPeerJson(['check', '--dir', mixedPaygDir, '--instance', 'A', '--peer', 'B', '--direction', 'out'], { env: { HB_LANG: lang } })
    assert.equal(outOnlyWithInstance.status, 1)
    assert.match(outOnlyWithInstance.text, /peer pair --dir .* --instance A --peer B --direction out --billing local/)
    assert.match(outOnlyWithInstance.text, /peer pair --dir .* --instance A --peer B --direction out --billing subscription/)
    if (lang === 'en') assert.doesNotMatch(outOnlyWithInstance.text, HAN)

    // Checking --direction both -> ONLY out is payg, so MUST still recommend ONLY `--direction out` (never `--direction both`)!
    const bothCheck = await callPeerJson(['check', '--dir', mixedPaygDir, '--peer', 'B', '--direction', 'both'], { env: { HB_LANG: lang } })
    assert.equal(bothCheck.status, 1)
    assert.equal(bothCheck.value.checkStatus, 'payg_blocked')
    assert.match(bothCheck.text, /peer revoke --dir .* --peer B --direction out/)
    assert.doesNotMatch(bothCheck.text, /--direction both/)
    assert.doesNotMatch(bothCheck.text, PIPE_BILLING_SHELL)
    if (lang === 'en') assert.doesNotMatch(bothCheck.text, HAN)

    // Checking from B's perspective (--peer A --direction in) -> exact `--peer A --direction in`!
    const reversePerspective = await callPeerJson(['check', '--dir', mixedPaygDir, '--peer', 'A', '--direction', 'in'], { env: { HB_LANG: lang } })
    assert.equal(reversePerspective.status, 1)
    assert.equal(reversePerspective.value.checkStatus, 'payg_blocked')
    assert.match(reversePerspective.text, /peer revoke --dir .* --peer A --direction in/)
    assert.doesNotMatch(reversePerspective.text, /--direction out/)
    if (lang === 'en') assert.doesNotMatch(reversePerspective.text, HAN)

    // Checking with --peer B (no --direction): ready because `in` is active, advisory points strictly at `--peer B --direction out`!
    const readyMixed = await callPeerJson(['check', '--dir', mixedPaygDir, '--peer', 'B'], { env: { HB_LANG: lang } })
    assert.equal(readyMixed.status, 0)
    assert.equal(readyMixed.value.summary.paygGrants, 1)
    assert.match(readyMixed.text, /peer revoke --dir .* --peer B --direction out/)
    if (lang === 'en') assert.doesNotMatch(readyMixed.text, HAN)

    // Checking WITHOUT --peer: ready because `in` is active, advisory must NOT output a direct `peer revoke --dir` command!
    const readyMixedNoPeer = await callPeerJson(['check', '--dir', mixedPaygDir], { env: { HB_LANG: lang } })
    assert.equal(readyMixedNoPeer.status, 0)
    assert.doesNotMatch(readyMixedNoPeer.text, /peer revoke --dir/)
    if (lang === 'en') assert.doesNotMatch(readyMixedNoPeer.text, HAN)
  }

  // B) payg-only dir checked WITHOUT --peer: direction relative to caller is ambiguous -> NO direct revoke command!
  const paygDir = join(x.base, 'payg-state')
  assert.equal((await callPeerJson(['pair', '--dir', paygDir, '--peer', 'B', '--direction', 'out', '--billing', 'payg', '--workspace', x.workspace])).status, 0)
  for (const lang of ['zh', 'en'] as const) {
    const paygNoPeer = await callPeerJson(['check', '--dir', paygDir], { env: { HB_LANG: lang } })
    assert.equal(paygNoPeer.status, 1)
    assert.equal(paygNoPeer.value.checkStatus, 'payg_blocked')
    assert.equal(paygNoPeer.value.checks.grants, 'payg_only')
    assert.equal(paygNoPeer.value.summary.paygGrants, 1)
    assert.doesNotMatch(paygNoPeer.text, /peer revoke --dir/)
    assert.doesNotMatch(paygNoPeer.text, PIPE_BILLING_SHELL)
    if (lang === 'en') assert.doesNotMatch(paygNoPeer.text, HAN)
  }

  // C) Both directions payg, checked WITH --peer B: explicit `--direction both` (never omits `--direction`).
  const bothPaygDir = join(x.base, 'both-payg-state')
  assert.equal((await callPeerJson(['pair', '--dir', bothPaygDir, '--peer', 'B', '--direction', 'both', '--billing', 'payg', '--workspace', x.workspace])).status, 0)
  const bothPayg = await callPeerJson(['check', '--dir', bothPaygDir, '--peer', 'B'])
  assert.equal(bothPayg.status, 1)
  assert.equal(bothPayg.value.checkStatus, 'payg_blocked')
  assert.match(bothPayg.text, /peer revoke --dir .* --peer B --direction both/)
}))

test('peer acp-template without --billing gives side-effect-free preview and never claims subscription; explicit billing emits complete usable guide', () => withTemp(async x => {
  const realHome = homedir()
  const realCwd = process.cwd()

  // 1. Omitting --billing: exit 0 in both text & JSON, binding.billing='unconfirmed', two executable re-run commands, NO pair/serve/send/revoke!
  for (const platform of ['posix', 'win32'] as const) {
    for (const lang of ['zh', 'en'] as const) {
      const previewJson = await callPeerJson(
        ['acp-template', '--platform', platform],
        { env: { HB_LANG: lang, HOME: x.fakeHome, USERPROFILE: x.fakeHome } },
      )
      assert.equal(previewJson.status, 0)
      assert.equal(previewJson.value.code, 'ACP_TEMPLATE')
      assert.equal(previewJson.value.readOnly, true)
      assert.equal(previewJson.value.writesConfig, false)
      assert.equal(previewJson.value.billingConfirmed, false)
      assert.equal(previewJson.value.previewOnly, true)
      assert.equal(previewJson.value.binding.billing, 'unconfirmed')

      const confirmCmds = previewJson.value.confirmBillingCommands as Array<{ billing: string; command: string; args: string[] }>
      assert.equal(confirmCmds.length, 2)
      assert.deepEqual(confirmCmds.map(c => c.billing), ['local', 'subscription'])
      assert.ok(confirmCmds[0].command.includes('--billing local'))
      assert.ok(confirmCmds[1].command.includes('--billing subscription'))
      for (const cmd of confirmCmds) {
        assert.equal(parsePeerArgs(cmd.args).command, 'acp-template')
      }

      const steps = previewJson.value.steps as Array<{ id: string; args?: string[]; command?: string }>
      assert.deepEqual(steps.map(s => s.id), ['confirm-billing-local', 'confirm-billing-subscription', 'check'])
      for (const forbidden of ['prepare', 'pair', 'serve', 'dry-run', 'send', 'status', 'revoke']) {
        assert.ok(!steps.some(s => s.id === forbidden), `unconfirmed preview must not include ${forbidden}`)
      }

      const previewText = await callPeer(
        ['acp-template', '--platform', platform],
        { env: { HB_LANG: lang, HOME: x.fakeHome, USERPROFILE: x.fakeHome } },
      )
      assert.equal(previewText.status, 0)
      assert.equal(previewText.stderr.length, 0)
      assert.doesNotMatch(previewJson.text, PIPE_BILLING_SHELL)
      assert.doesNotMatch(previewText.text, PIPE_BILLING_SHELL)
      for (const step of steps) {
        assert.ok(step.command && !/\bpeer (?:pair|serve|send|status|revoke)\b/.test(step.command), `unexpected pre-check/side-effect command: ${step.command}`)
      }
      assert.ok(!previewText.text.includes('peer pair --dir'))
      assert.ok(!previewText.text.includes('peer serve --dir'))
      assert.ok(!previewText.text.includes('peer send --dir'))
      assert.ok(!previewText.text.includes('peer status --dir'))
      assert.ok(!previewText.text.includes('peer revoke --dir'))
      assert.ok(previewText.text.includes('--billing local'))
      assert.ok(previewText.text.includes('--billing subscription'))
      if (lang === 'en') {
        assert.doesNotMatch(previewJson.text, HAN)
        assert.doesNotMatch(previewText.text, HAN)
        assert.match(previewText.text, /does not verify upstream billing/i)
        assert.match(previewText.text, /exit.*1/i)
        assert.match(previewText.text, /pass peer check.*peer status/i)
        assert.doesNotMatch(previewText.text, /Live aliases|live receiver/i)
      } else {
        assert.match(previewText.text, HAN)
        assert.match(previewText.text, /不验证上游账单/)
        assert.match(previewText.text, /退出码 1/)
        assert.match(previewText.text, /通过 peer check 自检.*peer status/)
        assert.doesNotMatch(previewText.text, /在线/)
      }
      for (const out of [previewJson.text, previewText.text]) {
        assert.ok(!out.includes(realHome), 'must not leak real homedir')
        assert.ok(!out.includes(realCwd), 'must not leak real cwd')
        assert.ok(!out.includes(process.execPath), 'must not leak process.execPath')
        assert.ok(!out.includes(x.fakeHome), 'must not leak fakeHome')
      }
    }
  }

  // 2. Omitting --billing with custom options preserves them in both re-run commands and round-trips to full steps!
  const customPreview = await callPeerJson([
    'acp-template', '--platform', 'posix', '--direction', 'in',
    '--instance', 'recv-id', '--peer', 'send-id', '--alias', 'recv-alias', '--peer-alias', 'send-alias',
    '--acp-arg', '--read-only',
  ])
  assert.equal(customPreview.status, 0)
  assert.equal(customPreview.value.billingConfirmed, false)
  assert.equal(customPreview.value.binding.billing, 'unconfirmed')
  assert.equal(customPreview.value.binding.senderId, 'send-id')
  assert.equal(customPreview.value.binding.receiverId, 'recv-id')
  const customRerun = customPreview.value.confirmBillingCommands as Array<{ billing: string; args: string[] }>
  for (const choice of customRerun) {
    const full = await callPeerJson(choice.args)
    assert.equal(full.status, 0)
    assert.equal(full.value.billingConfirmed, true)
    assert.equal(full.value.previewOnly, false)
    assert.equal(full.value.binding.billing, choice.billing)
    assert.equal(full.value.binding.direction, 'in')
    assert.equal(full.value.binding.senderId, 'send-id')
    assert.equal(full.value.binding.receiverId, 'recv-id')
    assert.deepEqual(full.value.binding.acpArgs, ['--read-only'])
    const serveStep = (full.value.steps as Array<{ id: string; args?: string[] }>).find(s => s.id === 'serve')!
    assert.equal(serveStep.args![serveStep.args!.indexOf('--instance') + 1], 'recv-id')
    assert.equal(serveStep.args![serveStep.args!.indexOf('--peer') + 1], 'send-id')
  }

  // 3. Explicit --billing local and --billing subscription emit complete usable steps in both platforms & languages.
  for (const platform of ['posix', 'win32'] as const) {
    for (const billing of ['local', 'subscription'] as const) {
      for (const lang of ['zh', 'en'] as const) {
        const jsonRes = await callPeerJson(
          ['acp-template', '--platform', platform, '--direction', 'out', '--billing', billing,
            '--instance', 'local-host', '--peer', 'acp-bot', '--alias', 'bot-recv', '--peer-alias', 'host-send',
            '--acp-arg', '--read-only', '--acp-arg', '--workspace mode'],
          { env: { HB_LANG: lang, HOME: x.fakeHome, USERPROFILE: x.fakeHome } },
        )
        assert.equal(jsonRes.status, 0)
        assert.equal(jsonRes.value.code, 'ACP_TEMPLATE')
        assert.equal(jsonRes.value.platform, platform)
        assert.equal(jsonRes.value.readOnly, true)
        assert.equal(jsonRes.value.writesConfig, false)
        assert.equal(jsonRes.value.billingConfirmed, true)
        assert.equal(jsonRes.value.previewOnly, false)
        assert.deepEqual(jsonRes.value.binding, {
          direction: 'out',
          billing,
          senderId: 'local-host',
          receiverId: 'acp-bot',
          receiverAlias: 'bot-recv',
          senderAlias: 'host-send',
          acpArgs: ['--read-only', '--workspace mode'],
        })

        const textRes = await callPeer(
          ['acp-template', '--platform', platform, '--direction', 'out', '--billing', billing,
            '--instance', 'local-host', '--peer', 'acp-bot', '--alias', 'bot-recv', '--peer-alias', 'host-send',
            '--acp-arg', '--read-only', '--acp-arg', '--workspace mode'],
          { env: { HB_LANG: lang, HOME: x.fakeHome, USERPROFILE: x.fakeHome } },
        )
        assert.equal(textRes.status, 0)
        assert.equal(textRes.stderr.length, 0)
        assert.doesNotMatch(jsonRes.text, PIPE_BILLING_SHELL)
        assert.doesNotMatch(textRes.text, PIPE_BILLING_SHELL)
        if (lang === 'en') {
          assert.doesNotMatch(jsonRes.text, HAN)
          assert.doesNotMatch(textRes.text, HAN)
          assert.match(textRes.text, /exit.*1/i)
          assert.match(textRes.text, /another terminal/i)
          assert.match(textRes.text, /does not verify upstream billing/i)
          assert.match(textRes.text, /after pairing and passing peer check/i)
          assert.doesNotMatch(textRes.text, /Live aliases|live receiver/i)
        } else {
          assert.match(textRes.text, HAN)
          assert.match(textRes.text, /退出码 1/)
          assert.match(textRes.text, /另一个终端/)
          assert.match(textRes.text, /不验证上游账单/)
          assert.match(textRes.text, /完成配对并通过 peer check 自检后/)
          assert.doesNotMatch(textRes.text, /在线/)
        }

        // Placeholder paths only: never leak real personal home, cwd, or node executable path.
        const expectedPrefix = platform === 'win32' ? 'C:\\path\\to\\' : '/path/to/'
        for (const value of Object.values(jsonRes.value.placeholders as Record<string, string>)) {
          assert.ok(value.startsWith(expectedPrefix), `placeholder ${value} must use ${expectedPrefix}`)
        }
        for (const out of [jsonRes.text, textRes.text]) {
          assert.ok(!out.includes(realHome), 'must not leak real homedir')
          assert.ok(!out.includes(realCwd), 'must not leak real cwd')
          assert.ok(!out.includes(process.execPath), 'must not leak process.execPath')
          assert.ok(!out.includes(x.fakeHome), 'must not leak fakeHome')
        }

        // Revoke step always specifies explicit --direction.
        const steps = jsonRes.value.steps as Array<{ id: string; args?: string[]; command?: string }>
        const revokeStep = steps.find(s => s.id === 'revoke')!
        assert.ok(revokeStep.args!.includes('--direction'))

        // Every peer step on the matching host OS parses cleanly with the real parsePeerArgs().
        const hostPlatform = WINDOWS ? 'win32' : 'posix'
        if (platform === hostPlatform) {
          const peerSteps = steps.filter(s => Array.isArray(s.args))
          assert.deepEqual(peerSteps.map(s => s.id), ['check', 'pair', 'serve', 'dry-run', 'send', 'status', 'revoke'])
          for (const step of peerSteps) {
            const parsed = parsePeerArgs(step.args!)
            assert.ok(parsed.command)
          }
        }
      }
    }
  }

  // PAYG is explicitly blocked for standalone ACP template.
  const payg = await callPeerJson(['acp-template', '--billing', 'payg'])
  assert.equal(payg.status, 2)
  assert.equal(payg.value.code, 'PAYG')

  // Zero user config or state files created anywhere.
  assert.deepEqual(readdirSync(x.fakeHome), [])
  assert.equal(existsSync(x.dir), false)

  // Real end-to-end contract alignment: swap template placeholders -> check before pair exits 1 -> pair -> check exits 0 -> status -> dry-run!
  const hostPlatform = WINDOWS ? 'win32' : 'posix'
  const tpl = await callPeerJson(['acp-template', '--platform', hostPlatform, '--billing', 'local'])
  const p = tpl.value.placeholders as Record<string, string>
  const materialize = (args: string[]) => args.map(a =>
    a === p.dir ? x.dir : a === p.workspace ? x.workspace : a === p.acpCmd ? x.acpCmd : a,
  )
  const stepById = (id: string) =>
    materialize((tpl.value.steps as Array<{ id: string; args?: string[] }>).find(s => s.id === id)!.args!)

  const prePairCheck = await callPeerJson(stepById('check'))
  assert.equal(prePairCheck.status, 1)
  assert.equal(prePairCheck.value.checkStatus, 'not_paired')
  assert.equal(prePairCheck.value.summary.dbChecked, false)

  assert.equal((await callPeerJson(stepById('pair'))).value.code, 'PAIRED')
  const checkRes = await callPeerJson(stepById('check'))
  assert.equal(checkRes.status, 0)
  assert.equal(checkRes.value.code, 'CHECK_READY')
  assert.equal(checkRes.value.summary.dbChecked, true)
  assert.equal((await callPeerJson(stepById('status'))).value.grants, 1)
  assert.equal((await callPeerJson(stepById('dry-run'))).value.code, 'DRY_RUN')
  assert.equal(existsSync(x.execMarker), false)
}))

describe('SQLite stays lazy across packaged connector without side effects', () => {
  let out = ''
  let built: { findings: { errors: string[]; warnings: string[] } }

  // Bundling five connector entries competes for CPU on busy machines; 20 s is not enough.
  beforeAll(async () => {
    const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
    out = mkdtempSync(join(tmpdir(), 'hb-peer-ux-bundle-'))
    built = await buildConnector({ version: '0.5.6', release: true, out })
  }, 120_000)

  afterAll(() => {
    if (out) rmSync(out, { recursive: true, force: true, maxRetries: 4 })
  })

  test('packaged connector keeps SQLite lazy without side effects', () => {
    assert.deepEqual(built.findings.errors, [])
    assert.deepEqual(built.findings.warnings, [])

    const entry = join(out, 'dsh-bridge.mjs')
    const peerBundle = join(out, 'peer-bridge.mjs')
    assert.doesNotMatch(readFileSync(entry, 'utf8'), /^\s*import\s+[^;\n]*['"]node:sqlite['"]/m)
    assert.doesNotMatch(readFileSync(peerBundle, 'utf8'), /^\s*import\s+[^;\n]*['"]node:sqlite['"]/m)

    const fakeHome = join(out, 'fake-home')
    const missingDir = join(out, 'never-created-dir')
    mkdirSync(fakeHome, { recursive: true })
    const env = { HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: join(out, 'dsh-home'), HB_LANG: 'en' }

    const run = (args: string[], expectedStatus: number) => {
      const res = spawnSync(process.execPath, args, { cwd: out, env, windowsHide: true, timeout: 10_000, encoding: 'utf8' })
      assert.equal(res.status, expectedStatus, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`)
      return res
    }

    // 1. Packaged connector under --no-experimental-sqlite: help, acp-template (preview & explicit), and check without pair.sqlite never load SQLite.
    const bundledHelp = run(['--no-experimental-sqlite', entry, 'peer', 'help'], 0)
    assert.match(bundledHelp.stdout, /check/)
    assert.match(bundledHelp.stdout, /acp-template/)
    assert.doesNotMatch(bundledHelp.stdout, HAN)

    const bundledPreviewTpl = run(['--no-experimental-sqlite', entry, 'peer', 'acp-template', '--json'], 0)
    const parsedPreview = JSON.parse(bundledPreviewTpl.stdout)
    assert.equal(parsedPreview.code, 'ACP_TEMPLATE')
    assert.equal(parsedPreview.billingConfirmed, false)
    assert.equal(parsedPreview.binding.billing, 'unconfirmed')

    const bundledLocalTpl = run(['--no-experimental-sqlite', entry, 'peer', 'acp-template', '--billing', 'local', '--json'], 0)
    const parsedLocal = JSON.parse(bundledLocalTpl.stdout)
    assert.equal(parsedLocal.code, 'ACP_TEMPLATE')
    assert.equal(parsedLocal.billingConfirmed, true)
    assert.equal(parsedLocal.binding.billing, 'local')

    const bundledCheck = run(
      ['--no-experimental-sqlite', entry, 'peer', 'check', '--dir', missingDir, '--private-dir-verified', '--json'],
      1,
    )
    const parsedCheck = JSON.parse(bundledCheck.stdout)
    assert.equal(parsedCheck.checkStatus, 'not_paired')
    assert.equal(parsedCheck.checks.sqlite, 'lazy')
    assert.equal(parsedCheck.summary.dbChecked, false)
    assert.equal(parsedCheck.summary.activeGrants, null)
    assert.equal(existsSync(missingDir), false)

    // 2. Spy on process.getBuiltinModule('node:sqlite') directly on packaged peer-bridge.mjs: MUST be 0 calls!
    const spyScript = `
      import assert from 'node:assert/strict'
      const orig = process.getBuiltinModule
      let sqliteCalls = 0
      process.getBuiltinModule = id => {
        if (id === 'node:sqlite') sqliteCalls++
        return orig(id)
      }
      const { runPeerCli } = await import('./peer-bridge.mjs')
      const sink = () => {}
      assert.equal(await runPeerCli(['help'], { stdout: sink, stderr: sink, env: { HB_LANG: 'en' } }), 0)
      assert.equal(await runPeerCli(['acp-template', '--json'], { stdout: sink, stderr: sink, env: { HB_LANG: 'en' } }), 0)
      assert.equal(await runPeerCli(['acp-template', '--billing', 'local', '--json'], { stdout: sink, stderr: sink, env: { HB_LANG: 'en' } }), 0)
      assert.equal(await runPeerCli(['acp-template', '--billing', 'subscription', '--json'], { stdout: sink, stderr: sink, env: { HB_LANG: 'en' } }), 0)
      assert.equal(await runPeerCli(['check', '--json'], { stdout: sink, stderr: sink, privateDirVerified: true, env: { HB_LANG: 'en' } }), 1)
      assert.equal(await runPeerCli(['check', '--dir', ${JSON.stringify(missingDir)}, '--json'], { stdout: sink, stderr: sink, privateDirVerified: true, env: { HB_LANG: 'en' } }), 1)
      assert.equal(sqliteCalls, 0)
    `
    run(['--no-experimental-sqlite', '--input-type=module', '-e', spyScript], 0)

    // 3. When pair.sqlite DOES exist and SQLite is disabled (--no-experimental-sqlite), peer check reports sqlite_unavailable & dbChecked=false.
    const existingDir = join(out, 'existing-peer')
    mkdirSync(existingDir, { mode: 0o700 })
    writeFileSync(join(existingDir, 'pair.sqlite'), 'placeholder-db', { mode: 0o600 })
    const noSqliteExisting = run(
      ['--no-experimental-sqlite', entry, 'peer', 'check', '--dir', existingDir, '--private-dir-verified', '--json'],
      1,
    )
    const parsedNoSqlite = JSON.parse(noSqliteExisting.stdout)
    assert.equal(parsedNoSqlite.checkStatus, 'sqlite_unavailable')
    assert.equal(parsedNoSqlite.checks.sqlite, 'unavailable')
    assert.equal(parsedNoSqlite.summary.dbChecked, false)
    assert.equal(parsedNoSqlite.summary.activeGrants, null)
    assert.match(noSqliteExisting.stdout, /Node 24/)

    const noSqliteExistingText = run(
      ['--no-experimental-sqlite', entry, 'peer', 'check', '--dir', existingDir, '--private-dir-verified'],
      1,
    )
    assert.match(noSqliteExistingText.stdout, /Active grants not checked/)
    assert.deepEqual(readdirSync(fakeHome), [])
  })
})

test('unbundled source entry keeps SQLite lazy without side effects', () => {
  const out = mkdtempSync(join(tmpdir(), 'hb-peer-ux-src-'))
  try {
    const fakeHome = join(out, 'fake-home')
    const missingDir = join(out, 'never-created-dir')
    mkdirSync(fakeHome, { recursive: true })
    const env = { HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: join(out, 'dsh-home'), HB_LANG: 'en' }

    const run = (args: string[], expectedStatus: number) => {
      const res = spawnSync(process.execPath, args, { cwd: out, env, windowsHide: true, timeout: 10_000, encoding: 'utf8' })
      assert.equal(res.status, expectedStatus, `args=${JSON.stringify(args)} stdout=${res.stdout} stderr=${res.stderr}`)
      return res
    }

    // Unbundled source entry under --no-experimental-sqlite stays lazy for help, acp-template, and check!
    const srcTpl = run(['--no-experimental-sqlite', ...NODE_TS_FLAGS, SUB_CLI, 'peer', 'acp-template', '--json'], 0)
    const parsedSrcTpl = JSON.parse(srcTpl.stdout)
    assert.equal(parsedSrcTpl.code, 'ACP_TEMPLATE')
    assert.equal(parsedSrcTpl.billingConfirmed, false)
    assert.equal(parsedSrcTpl.binding.billing, 'unconfirmed')
    const srcTplExplicit = run(['--no-experimental-sqlite', ...NODE_TS_FLAGS, SUB_CLI, 'peer', 'acp-template', '--billing', 'subscription', '--json'], 0)
    assert.equal(JSON.parse(srcTplExplicit.stdout).binding.billing, 'subscription')
    const srcCheck = run(
      ['--no-experimental-sqlite', ...NODE_TS_FLAGS, SUB_CLI, 'peer', 'check', '--dir', missingDir, '--private-dir-verified', '--json'],
      1,
    )
    assert.equal(JSON.parse(srcCheck.stdout).checks.sqlite, 'lazy')
    assert.equal(JSON.parse(srcCheck.stdout).summary.dbChecked, false)
    assert.equal(existsSync(missingDir), false)
    assert.deepEqual(readdirSync(fakeHome), [])
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 4 })
  }
})

import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { NEXT, UPGRADE_PLUGIN } from '../../../src/health-report.ts'
import { devicePipe, enrollDevice } from '../../../src/remembered-device.ts'
import { listenerIdentity } from '../../../src/identity.ts'
import { listenLocal } from '../../../src/local-link.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const originalHome = process.env.HOME
const secret = 'sk-fixture-DONT-COPY-0019282729'
const answer = 'DOCTOR_RESULT_BODY_ONLY'
const sessionId = 'private-session-fixture'
const jobId = 'doctor-test-original-job'
const requestId = 'doctor-test-original-request'
const unknownId = 'foreign-or-missing'
const tty = [
  '--import',
  'data:text/javascript,' + encodeURIComponent(
    "for(const stream of [process.stdin,process.stdout,process.stderr])Object.defineProperty(stream,'isTTY',{value:true})",
  ),
]
let temp: string, home: string
const cleanup: (() => void | Promise<void>)[] = []
const program = (directory: string, file = 'doctor') => join(temp, directory, file + '.mjs')

// Bundling four entries competes with every other worker for CPU; 20 s is not enough when busy.
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), 'a-'))
  await build({
    absWorkingDir: root, outdir: temp, bundle: true, platform: 'node', format: 'esm', target: 'node24',
    outExtension: { '.js': '.mjs' }, charset: 'utf8',
    banner: { js: "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);" },
    entryPoints: {
      'candidate/dsh-bridge': 'src/subscription-cli.ts',
      'candidate/desktop-session': 'scripts/desktop-session.mjs',
      'candidate/doctor': 'scripts/doctor.mjs',
      'faults/dsh-bridge': 'tests/r6/doctor/fault-connector.ts',
    },
  })
  await mkdir(join(temp, 'missing'))
  for (const target of ['missing', 'faults']) await copyFile(program('candidate'), program(target))
}, 120_000)

afterAll(async () => {
  if (temp && dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('a-')) {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  }
})

beforeEach(async () => {
  home = await mkdtemp(join(temp, 'home-'))
  if (process.platform !== 'win32') process.env.HOME = temp
})

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close()
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  }
})

function env() {
  const base = Object.fromEntries(['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'XDG_RUNTIME_DIR', 'NODE_OPTIONS']
    .filter(key => process.env[key]).map(key => [key, process.env[key]!]))
  return { ...base, DSH_HOME: home, HOME: process.platform === 'win32' ? temp : homedir(), USERPROFILE: home,
    APPDATA: home, LOCALAPPDATA: home, TMPDIR: home, TEMP: home, TMP: home }
}

function start(file: string, args: string[], interactive = false, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, [...(interactive ? tty : []), file, ...args], {
    env: { ...env(), ...extraEnv }, cwd: home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000,
  })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
    child.once('error', rej)
    child.once('close', code => res({ code, stdout, stderr }))
  })
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end()
    await done
  })
  return { done, stderr: () => stderr }
}

async function owner(options: {
  canWrite?: boolean; failAfterSubmit?: boolean; jobState?: string; activity?: string; routeBlocked?: boolean
  jobError?: string; reviewed?: boolean
  lookup?: 'one' | 'ambiguous' | 'invalid-ack' | 'old-host'
  diagnosticId?: string; sessionState?: 'busy' | 'review-required'
} = {}) {
  const identity = listenerIdentity('doctor-test-doctor')
  const entered = Promise.withResolvers<{ id: string; code: string }>()
  const approve = Promise.withResolvers<boolean>()
  const dropped = Promise.withResolvers<void>()
  const calls: Record<string, unknown>[] = []
  let count = 0, observedPeer: { id: string; code: string }
  let submittedTag = ''
  const created = Date.now() - 5000
  const port = await listenLocal({
    name: identity.alias,
    async onPair(peer) {
      count++
      observedPeer = peer
      entered.resolve(peer)
      return approve.promise
    },
    onDisconnect() { dropped.resolve() },
    async handle(_peer, data) {
      const c = data as Record<string, unknown>
      if (c.kind === 'identity') return identity.prove(c.nonce as string, observedPeer.code)
      const correlation = options.diagnosticId ?? requestId
      calls.push(c)
      if (c.kind === 'health') return { simulation: false, target: 'desktop', mode: 'subscription', ready: true,
        ...(options.sessionState ? { canSendNow: false, sessionState: options.sessionState } : {}),
        write: options.canWrite === true, apiKey: secret, prompt: answer }
      if (c.kind === 'route') return { simulation: false, mode: options.routeBlocked ? 'go' : 'auto', active: 'go-1', sessionId, token: secret,
        ...(options.routeBlocked ? { meters: { go: { eligible: false, reason: 'NOT_CONFIGURED' } } } : {}) }
      if (c.kind === 'status') {
        if (Array.isArray(c.ids)) return { items: c.ids.map(id => id === jobId
          ? { id, ok: true, value: { id, requestId: correlation, state: 'completed', result: answer, activity: { kind: 'terminal', message: answer } } }
          : { id, ok: false, error: 'UNKNOWN_JOB' }) }
        if (c.id !== jobId) throw Error('UNKNOWN_JOB')
        const state = options.jobState ?? 'completed'
        const steps = [{ phase: 'queued', at: created },
          ...(state === 'queued' ? [] : [{ phase: 'running', at: created + 100 }]),
          ...(state === 'completed' ? [{ phase: 'first-output', at: created + 250 }, { phase: 'completed', at: created + 500 }] : []),
          ...(state === 'failed' || state === 'uncertain' ? [{ phase: state, at: created + 500 }] : [])]
        return { simulation: false, id: jobId, requestId: correlation, state, sessionId, startedAt: created,
          ...(options.reviewed ? { reviewed: true } : {}),
          ...(options.canWrite ? { result: answer } : {}), activity: { kind: options.activity ?? 'terminal', message: answer },
          ...(options.routeBlocked ? { error: 'TURN_REFUSED' } : {}),
          ...(options.jobError ? { error: options.jobError } : {}),
          trace: { id: jobId, state, steps, reasoning: answer, pairingCode: observedPeer.code, token: secret } }
      }
      if (c.kind === 'submit') {
        submittedTag = c.requestId as string
        if (!options.canWrite || options.failAfterSubmit) throw Error('E_LINK_TIMEOUT')
        if (options.lookup === 'invalid-ack') return { simulation: false, requestId: submittedTag, state: 'queued' }
        return { simulation: false, id: jobId, requestId: submittedTag, state: 'queued' }
      }
      if (c.kind === 'list' && options.lookup) {
        if (options.lookup === 'old-host' && c.requestId !== undefined) throw Error('BAD_COMMAND')
        const item = { id: jobId, requestId: submittedTag, simulation: false, state: 'completed' }
        return [{ ...item, requestId: 'other', id: unknownId }, item,
          ...(options.lookup === 'ambiguous' ? [{ ...item, id: 'other-job' }] : [])]
      }
      if (c.kind === 'list' && options.diagnosticId) return [
        { id: jobId, requestId: correlation, state: 'completed' },
        { id: 'diagnostic-record', requestId, state: 'running' },
      ]
      if (c.kind === 'wait') return { cursor: 3, job: { simulation: false, id: jobId, requestId: correlation,
        state: 'completed', result: `校验码 ${submittedTag}，结果 = 4471` } }
      throw Error('UNEXPECTED_TOOL')
    },
  })
  cleanup.push(() => port.close())
  async function confirm(stderr: () => string) {
    // The fixture acts as the owner, and approves only after the terminal displays the matching code.
    const peer = await entered.promise
    await vi.waitFor(() => expect(stderr().includes('配对码：' + peer.code)).toBe(true), { timeout: 5000 })
    approve.resolve(true)
    return peer
  }
  return { alias: identity.alias, calls, confirm, count: () => count, pairing: entered.promise,
    dropped: dropped.promise, revoke: () => port.disconnect(observedPeer.id) }
}

it('handshakes with the real adjacent connector from a different cwd and exits with stdin still open', async () => {
  const result = await start(program('candidate'), ['--json']).done
  expect(result.code).toBe(0)
  expect(result.stderr).toBe('')
  const report = JSON.parse(result.stdout)
  expect(report.mcp).toMatchObject({ loaded: true, toolCount: 11 })
  expect(report.connection).toEqual({ paired: false, pending: false, write: false })
  expect(report.state).toBe('host_unconfirmed')
  expect(typeof report.next).toBe('string')
})

it('distinguishes a loaded unpaired host from a disabled host using the isolated activation record', async () => {
  const folder = join(home, 'state', 'harness-bridge')
  await mkdir(folder, { recursive: true })
  for (const [phase, state] of [['ready', 'unpaired'], ['closed', 'host_not_loaded']]) {
    await writeFile(join(folder, 'activation.json'), JSON.stringify({
      bridgeVersion: '0.2.1', flashAvailable: phase === 'ready', capabilities: [], pid: process.pid, at: Date.now(), phase,
    }))
    const result = await start(program('candidate'), ['--json']).done
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ state, mcp: { loaded: true }, connection: { paired: false } })
  }
})

it('does not mistake standalone Smart Flash for a loaded Bridge', async () => {
  const folder = join(home, 'state', 'smart-flash-subscriptions')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'activation.json'), JSON.stringify({
    version: '0.2.8', mode: 'subscription', registered: true, pid: process.pid, at: Date.now(), phase: 'panel',
  }))
  for (const args of [['--json'], ['--remembered', '--json']]) {
    const result = await start(program('candidate'), args).done
    const report = JSON.parse(result.stdout)
    expect(report).toMatchObject({ state: 'host_unconfirmed', flashAvailable: true, connection: { paired: false } })
    expect(report.next).toContain('启用 Harness Bridge')
    expect(report.next).not.toContain('bridge_pair')
    expect(report.summary).not.toContain('Bridge 已')
  }
  await writeFile(join(folder, 'activation.json'), JSON.stringify({
    version: '0.2.1', mode: 'subscription', registered: true, pid: process.pid, at: Date.now(), phase: 'panel',
  }))
  const legacy = JSON.parse((await start(program('candidate'), ['--json']).done).stdout)
  expect(legacy.state).toBe('host_unconfirmed')
  expect(legacy.next).toContain('bridge_pair')
  expect(legacy.summary).toContain('旧版 Smart Flash 已载入')
})

it('keeps a sandbox refusal and an actionable next step without exposing unrecognized error text', async () => {
  for (const jobError of ['PERMISSION_BYPASS', 'PERMISSION_UNVERIFIED', secret]) {
    const host = await owner({ jobState: 'failed', jobError })
    const run = start(program('candidate'), [host.alias, '--status', jobId, '--json'], true)
    await host.confirm(run.stderr)
    const result = await run.done
    const report = JSON.parse(result.stdout)
    expect(result.stdout).not.toContain(secret)
    expect(report.state).toBe('failed')
    if (jobError !== secret) {
      expect(report.diagnostics.job.error).toBe(jobError)
      // 0.2.21 wording: the permission is named as the panel names it.
      expect(report.next).toContain('权限')
      expect(report.next).toContain('只能查看')
      expect(report.next).not.toContain('bridge_submit')
    }
  }
})

it('does not tell the owner to pair on an unavailable Flash or through a device-only entry', async () => {
  const folder = join(home, 'state', 'harness-bridge')
  await mkdir(folder, { recursive: true })
  for (const flashAvailable of [false, true]) {
    await writeFile(join(folder, 'activation.json'), JSON.stringify({
      bridgeVersion: '0.2.6', flashAvailable, capabilities: [], pid: process.pid, at: Date.now(), phase: 'ready',
    }))
    const result = await start(program('candidate'), flashAvailable ? ['--json', '--remembered'] : ['--json']).done
    const report = JSON.parse(result.stdout)
    expect(report.connection.paired).toBe(false)
    expect(report.state).toBe(flashAvailable ? 'unpaired' : 'flash_unavailable')
    expect(report.next).toBe(flashAvailable ? NEXT.rememberedRequired : NEXT.loadedWithoutFlash)
    expect(report.next).toContain(flashAvailable ? '记住这台电脑' : 'Smart Flash')
  }
})

it('gives distinct launch, tools, mode and health-field failures without printing raw replies', async () => {
  const missing = await start(program('missing'), ['--json']).done
  expect(missing.code).toBe(1)
  expect(JSON.parse(missing.stdout)).toMatchObject({ state: 'mcp_not_loaded', stage: 'launch', mcp: { loaded: false } })
  for (const [fixture, state, stage] of [
    ['missing-tools', 'mcp_tools_mismatch', 'tools/list'],
    ['simulated', 'wrong_mode', 'bridge_health'],
    ['no-write-field', 'health_fields_invalid', 'bridge_health'],
  ]) {
    await writeFile(join(home, 'scenario'), fixture)
    const result = await start(program('faults'), ['--json']).done
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ state, stage })
    expect(result.stderr).toBe('')
  }
})

it.each(['initialize', 'tools/list'])('MCP startup at %s classifies only SDK request timeouts and never retries', async stage => {
  const { DesktopProbe } = await import(new URL('../../../scripts/desktop-session.mjs', import.meta.url).href)
  const handshake = stage === 'initialize'
  const fallback = handshake ? 'mcp_not_loaded' : 'mcp_tools_mismatch'
  for (const [error, state] of [
    [new SdkError(SdkErrorCode.RequestTimeout, 'private-upstream-message'), 'mcp_no_reply'],
    [new SdkError(SdkErrorCode.ConnectionClosed, 'Request timed out'), fallback],
    [Object.assign(new Error('Request timed out'), { code: SdkErrorCode.RequestTimeout }), fallback],
  ] as const) {
    const probe = new DesktopProbe(program('faults', 'dsh-bridge'))
    const connect = vi.fn().mockResolvedValue(undefined)
    const listTools = vi.fn()
    const failing = handshake ? connect : listTools
    failing.mockRejectedValue(error)
    probe.client = { connect, getServerVersion: () => undefined, listTools }
    await expect(probe.open()).rejects.toMatchObject({ state, stage })
    expect(connect.mock.calls).toEqual([[expect.anything(), { timeout: 6000 }]])
    expect(listTools.mock.calls).toEqual(handshake ? [] : [[undefined, { timeout: 5000 }]])
  }
})

it.each([
  ['silent-initialize', 'initialize'],
  ['silent-tools', 'tools/list'],
])('MCP startup with %s preserves the timeout stage in doctor and its export', async (fixture, stage) => {
  await writeFile(join(home, 'scenario'), fixture)
  const filename = join(home, 'report.json')
  const result = await start(program('faults'), ['--json', '--export', filename]).done
  expect(result.code).toBe(1)
  expect(result.stderr).toBe('')
  const { exported, ...report } = JSON.parse(result.stdout)
  expect(exported).toBe(true)
  expect(report).toMatchObject({ state: 'mcp_no_reply', stage, mcp: { loaded: false },
    summary: expect.stringContaining('连接器没按时回应'), next: expect.stringContaining('稍后重查') })
  expect(report.summary).toContain('还没检查 DSH 和授权')
  expect(report).not.toHaveProperty('connection')
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual(report)
})

it('MCP startup reports an early connector exit as a failed handshake', async () => {
  await writeFile(join(home, 'scenario'), 'exit-initialize')
  const result = await start(program('faults'), ['--json']).done
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ state: 'mcp_not_loaded', stage: 'initialize' })
})

it('passes Electron Node mode through the SDK environment filter without opening the desktop', async () => {
  await writeFile(join(home, 'scenario'), 'node-mode')
  const result = await start(program('faults'), ['--json'], false, { ELECTRON_RUN_AS_NODE: '1' }).done
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ mcp: { loaded: true, toolCount: 11 } })
})

it('preserves the diagnosis on an MCP health error without crediting a ready connection', async () => {
  await writeFile(join(home, 'scenario'), 'probe-timeout')
  const result = await start(program('faults'), ['--json']).done
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    state: 'host_not_ready', stage: 'bridge_health', connection: { paired: true, write: false },
  })
  expect(result.stdout).toContain('未按时回复')
  expect(result.stdout + result.stderr).not.toContain('private-upstream-message')
  await writeFile(join(home, 'scenario'), 'probe-revoked')
  const revoked = await start(program('faults'), ['--json']).done
  expect(revoked.code).toBe(1)
  expect(JSON.parse(revoked.stdout)).toMatchObject({ connection: { paired: false, pending: false, write: false } })
  // G01: an expired or withdrawn grant is reported as such, with re-pairing as the one next step.
  for (const args of [['--json'], ['--json', '--remembered']]) {
    const lost = JSON.parse((await start(program('faults'), args).done).stdout)
    expect(lost, args.join(' ')).toMatchObject({ state: 'pair_expired', stage: 'bridge_health' })
    expect(lost.next, args.join(' ')).toMatch(/配对/)
    expect(lost.next, args.join(' ')).not.toMatch(/已打开/)
  }
})

it('distinguishes a busy journal from a lost device grant during restart', async () => {
  await writeFile(join(home, 'scenario'), 'probe-journal')
  const result = await start(program('faults'), ['--json', '--remembered']).done
  expect(result.code).toBe(1)
  const report = JSON.parse(result.stdout)
  expect(report).toMatchObject({ state: 'journal_busy', stage: 'bridge_health',
    connection: { paired: false, pending: false, write: false } })
  expect(report.next).toContain('原任务号')
  expect(result.stdout).not.toMatch(/重新配对|撤销|private-upstream-message/)
})

it('describes an enrolled device without a listener as unreachable, not expired', async () => {
  const dir = join(home, 'state', 'harness-bridge')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  enrollDevice(dir, sessionId, true)
  const done = await start(program('candidate'), ['--json', '--remembered']).done
  const report = JSON.parse(done.stdout)
  expect(report).toMatchObject({
    state: 'host_unreachable', connection: { paired: false, write: false },
  })
  expect(done.stdout).not.toContain('pair_expired')
  // G01: a grant that is still valid points at DSH itself, never at pairing again.
  expect(report.summary).toContain('授权仍在')
  expect(report.next).toMatch(/打开 DSH Desktop.*原编号/)
  expect(report.next).toContain('不用重新配对')
  expect(report.next).not.toContain('bridge_pair')
})

it('does not initiate owner pairing without a terminal; an unreachable alias gets a distinct diagnosis', async () => {
  const host = await owner()
  const noninteractive = await start(program('candidate'), [host.alias, '--json']).done
  expect(noninteractive.code).toBe(1)
  expect(JSON.parse(noninteractive.stdout)).toMatchObject({ state: 'pair_interactive', stage: 'bridge_pair' })
  expect(noninteractive.stderr).toBe('')
  expect(host.count()).toBe(0)
  const result = await start(program('candidate'), [listenerIdentity('absent').alias, '--json'], true).done
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ state: 'host_unreachable', stage: 'bridge_pair' })
  expect(result.stderr).toBe('')
})

it('uses the original ID after owner comparison and exports only diagnostic metadata', async () => {
  const host = await owner({ canWrite: true })
  const filename = join(home, 'report.json')
  const run = start(program('candidate'), [host.alias, '--status', jobId, '--export', filename, '--json'], true)
  const peer = await host.confirm(run.stderr)
  const result = await run.done
  expect(result.code).toBe(0)
  const report = JSON.parse(result.stdout)
  expect(report).toMatchObject({ state: 'completed', exported: true, connection: { paired: true, write: true } })
  expect(host.calls.filter(c => c.kind !== 'health')).toEqual([{ kind: 'status', id: jobId, trace: true }, { kind: 'route' }])
  const written = await readFile(filename, 'utf8')
  expect(JSON.parse(written)).toEqual(Object.fromEntries(Object.entries(report).filter(([key]) => key !== 'exported')))
  for (const needle of [secret, answer, sessionId, peer.code, host.alias, home]) {
    expect((written + result.stdout).includes(needle)).toBe(false)
  }
  expect(written).toContain(jobId)
  expect(written).toContain('first-output')
  const cannotOverwrite = await start(program('candidate'), ['--json', '--export', filename]).done
  expect(cannotOverwrite.code).toBe(1)
  expect(JSON.parse(cannotOverwrite.stdout)).toMatchObject({ state: 'export_failed' })
  expect(await readFile(filename, 'utf8')).toBe(written)
})

// G01: the export and stdout never carry the submitter's request key, whatever its shape.
it.each(['code-A1B2C3', 'alice.smith'])('keeps the request key %s out of doctor stdout and the export file', async key => {
  const host = await owner({ canWrite: true, diagnosticId: key })
  const filename = join(home, 'report-' + key + '.json')
  const run = start(program('candidate'), [host.alias, '--status', jobId, '--export', filename, '--json'], true)
  await host.confirm(run.stderr)
  const result = await run.done
  expect(result.code).toBe(0)
  const written = await readFile(filename, 'utf8')
  expect(JSON.parse(written).diagnostics.job).toMatchObject({ id: jobId, requestId: null })
  expect(written + result.stdout + result.stderr).not.toContain(key)
})

it('distinguishes queue and stalled execution and never echoes an inaccessible task', async () => {
  for (const [jobState, activity, expected] of [
    ['queued', 'quiet', 'queued'], ['running', 'stalled', 'stalled'], ['missing', 'terminal', 'job_not_found'],
  ]) {
    const host = await owner({ jobState, activity })
    const id = jobState === 'missing' ? unknownId : jobId
    const run = start(program('candidate'), [host.alias, '--status', id, '--json'], true)
    await host.confirm(run.stderr)
    const result = await run.done
    expect(result.code).toBe(jobState === 'missing' ? 1 : 0)
    expect(JSON.parse(result.stdout)).toMatchObject({ state: expected, stage: 'bridge_status' })
    expect(result.stdout.includes(unknownId)).toBe(false)
    expect(host.calls.some(c => c.kind === 'submit')).toBe(false)
  }
})

it.each([true, false])('keeps the uncertain receipt and only requests review before confirmation (reviewed=%s)', async reviewed => {
  const host = await owner({ jobState: 'uncertain', reviewed, jobError: 'CANCEL_NOT_CONFIRMED' })
  const file = join(home, 'uncertain.json')
  const run = start(program('candidate'), [host.alias, '--status', jobId, '--export', file], true)
  await host.confirm(run.stderr)
  const result = await run.done
  expect(result.code).toBe(0)
  const report = JSON.parse(await readFile(file, 'utf8'))
  expect(report).toMatchObject({ state: 'uncertain', stage: 'bridge_status', connection: { write: false },
    diagnostics: { job: { id: jobId, state: 'uncertain', error: 'CANCEL_NOT_CONFIRMED' } } })
  expect(result.stdout).toContain(report.summary)
  expect(result.stdout).toContain('下一步：' + report.next)
  expect(result.stdout).not.toContain(answer)
  expect(report.next).toContain('不要重发')
  if (reviewed) {
    expect(report.summary).toMatch(/已确认停止.*结果仍不明/)
    expect(result.stdout).not.toMatch(/核对|核实|解除暂停/)
  } else {
    expect(report.next).toContain('核对')
    expect(result.stdout).not.toContain('已确认停止')
  }
  expect(host.calls.some(c => c.kind === 'submit')).toBe(false)
})

it('points a refused task to the blocked subscription without labeling the last endpoint as in flight', async () => {
  const host = await owner({ jobState: 'failed', routeBlocked: true })
  const run = start(program('candidate'), [host.alias, '--status', jobId], true)
  await host.confirm(run.stderr)
  const result = await run.done
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('会话上次使用端点：go-1')
  expect(result.stdout).toContain('下一步：在 DSH 核对所选线路的订阅状态。')
  expect(host.calls.some(c => c.kind === 'submit')).toBe(false)
})

it('shows result text only when requested in an authorized interactive session', async () => {
  for (const canWrite of [false, true]) {
    const host = await owner({ canWrite })
    const run = start(program('candidate'), [host.alias, '--status', jobId, '--result'], true)
    const peer = await host.confirm(run.stderr)
    const result = await run.done
    expect(result.code).toBe(canWrite ? 0 : 1)
    expect(result.stdout.includes(answer)).toBe(canWrite)
    expect(result.stdout.includes(peer.code)).toBe(false)
    expect(result.stdout.match(/下一步：/g)).toHaveLength(1)
    expect(result.stdout).toContain('时间线：')
  }
  const piped = await start(program('candidate'), ['--status', jobId, '--result']).done
  expect(piped.code).toBe(2)
  expect(piped.stdout.includes(answer)).toBe(false)
})

it.each([
  ['main-busy', 'session_busy', NEXT.mainBusyParallel],
  ['main-review', 'review_required', NEXT.mainReviewParallel + UPGRADE_PLUGIN],
  ['main-unknown', 'session_busy', NEXT.sessionBusy],
])('uses only the matching health advice for %s without enabling sends on the main session', async (scenario, state, next) => {
  await writeFile(join(home, 'scenario'), scenario)
  const result = await start(program('faults'), ['--remembered', '--json']).done
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ state, next, connection: { paired: true, write: true, canSendNow: false } })
  expect(result.stdout).not.toContain('private-upstream-message')
})

it.each([
  { label: 'busy', write: true, sessionBusy: true },
  { label: 'idle', write: true, sessionBusy: false },
  { label: 'missing', write: true, sessionBusy: undefined },
  { label: 'legacy', write: true, sessionBusy: undefined, bridgeVersion: '0.2.24' },
  { label: 'read-only', write: false, sessionBusy: false },
])('reports main session activity separately from pending review ($label)', async ({ write, sessionBusy, bridgeVersion }) => {
  const dir = join(home, 'state', 'harness-bridge')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const grant = enrollDevice(dir, sessionId, write)
  const port = await listenLocal({
    name: devicePipe(grant), deviceKey: grant.key, onPair: async () => true,
    async handle(_peer, data) {
      if ((data as { kind: string }).kind !== 'health') throw Error('UNEXPECTED_TOOL')
      return { target: 'desktop', mode: 'subscription', simulation: false, ready: true, write,
        sessionState: 'review-required', canSendNow: false, sessionBusy, bridgeVersion,
        flashAvailable: true, parallel: { enabled: true, max: 1, running: 0, queued: 0 } }
    },
  })
  cleanup.push(() => port.close())
  const result = await start(program('candidate'), ['--remembered', '--json']).done
  expect(result.code).toBe(0)
  const report = JSON.parse(result.stdout)
  expect(report).toMatchObject({ state: write ? 'review_required' : 'read_only',
    connection: { paired: true, write, canSendNow: false } })
  if (write && sessionBusy !== undefined) {
    expect(report.connection.sessionBusy).toBe(sessionBusy)
    expect(report.summary).toMatch(sessionBusy ? /主会话.*正忙/ : /主会话.*空闲/)
    expect(report.summary).toContain('待核实')
    expect(report.next).toMatch(/独立.*sessionId:"new".*工作会话/)
  } else {
    expect(report.connection).not.toHaveProperty('sessionBusy')
    expect(report.summary + report.next).not.toMatch(/空闲|已闲/)
  }
})

it('does not offer a new work session when the connection lacks send permission', async () => {
  await writeFile(join(home, 'scenario'), 'main-read-only')
  const result = await start(program('faults'), ['--remembered', '--json']).done
  const report = JSON.parse(result.stdout)
  expect(report).toMatchObject({ state: 'read_only', connection: { paired: true, write: false, canSendNow: false } })
  expect(report.next).not.toContain('sessionId')
})

it.each(['busy', 'review-required'] as const)('distinguishes a valid grant from a %s session, never sending the test', async sessionState => {
  for (const tool of ['doctor','desktop-session']) {
    const host = await owner({ canWrite:true, sessionState })
    const run = start(program('candidate',tool), [host.alias, tool==='doctor'?'--json':'--send-once'], true)
    await host.confirm(run.stderr)
    const result=await run.done
    expect(host.calls.some(c=>c.kind==='submit')).toBe(false)
    if(tool==='doctor') {
      const r=JSON.parse(result.stdout)
      expect(r).toMatchObject({state:sessionState==='busy'?'session_busy':'review_required',connection:{paired:true,write:true,canSendNow:false}})
      expect(r.next).toBe(sessionState === 'busy' ? NEXT.sessionBusy : NEXT.sessionReview)
      expect(r.next).not.toContain('bridge_submit')
    } else {
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(sessionState==='busy'?'会话忙':'会话已暂停')
    }
  }
})

it('keeps the legacy single-send receipt and does not resend after a lost submit response', async () => {
  for (const failAfterSubmit of [false, true]) {
    const host = await owner({ canWrite: true, failAfterSubmit })
    const run = start(program('candidate', 'desktop-session'), [host.alias, '--send-once'], true)
    await host.confirm(run.stderr)
    const result = await run.done
    if (failAfterSubmit) {
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('不要重发')
    } else {
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toMatchObject({
        id: jobId, state: 'completed', result: '4471', active: 'go-1',
      })
    }
    expect(host.calls.filter(c => c.kind === 'submit')).toHaveLength(1)
  }
})

it('recovers a lost acknowledgement by the unique original request ID only, never by submitting again', async () => {
  for (const lookup of ['one', 'invalid-ack', 'ambiguous', 'old-host'] as const) {
    const host = await owner({ canWrite: true, failAfterSubmit: lookup !== 'invalid-ack', lookup })
    const run = start(program('candidate', 'desktop-session'), [host.alias, '--send-once'], true)
    await host.confirm(run.stderr)
    const result = await run.done
    expect(host.calls.filter(c => c.kind === 'submit')).toHaveLength(1)
    const submitted = host.calls.find(c => c.kind === 'submit')!
    expect(host.calls.filter(c => c.kind === 'list')).toEqual([
      { kind: 'list', requestId: submitted.requestId },
      ...(lookup === 'old-host' ? [{kind:'list',limit:100}] : []),
    ])
    if (lookup === 'ambiguous') {
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('不要重发')
      expect(host.calls.some(c => c.kind === 'wait')).toBe(false)
    } else {
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!)).toMatchObject({ id: jobId, result: '4471' })
    }
  }
})

it('keeps the same verified connection usable over standard MCP stdio and releases it on revocation or EOF', async () => {
  for (const file of ['doctor', 'desktop-session']) {
    const diagnosticId = file === 'doctor' ? 'pin-482913' : 'sk-unit-not-a-real-credential'
    const host = await owner({ canWrite: true, diagnosticId })
    const client = new Client({ name: 'doctor-test-stdio-client', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    const transport = new StdioClientTransport({
      command: process.execPath, args: [...tty, program('candidate', file), host.alias, '--hold'], env: env(), cwd: home, stderr: 'pipe',
    })
    let stderr = ''
    const decoder = new StringDecoder('utf8')
    transport.stderr?.on('data', (chunk: Buffer) => { stderr += decoder.write(chunk) })
    cleanup.push(() => client.close())
    const reply = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args }, { timeout: 5000 })
      return result.isError ? result : JSON.parse((result.content[0] as { text: string }).text)
    }
    // The outer MCP can initialize before the owner has decided.
    await client.connect(transport, { timeout: 5000 })
    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).toContain('bridge_status')
    expect(tools.tools.map(t => t.name)).not.toContain('bridge_submit')
    await host.pairing
    for (const kind of ['bridge_connection', 'bridge_health']) {
      const before = await reply(kind)
      expect(before).toMatchObject({ paired: false, pending: true })
      expect(before.code).toBeUndefined()
    }
    await host.confirm(() => stderr)
    await vi.waitFor(async () => expect((await reply('bridge_connection')).paired).toBe(true), { timeout: 5000 })
    const traced = await reply('bridge_status', { id: jobId, trace: true })
    expect(traced).toMatchObject({ id: jobId, state: 'completed', trace: { id: jobId, steps: expect.any(Array) } })
    expect(traced).not.toHaveProperty('result')
    expect(JSON.stringify(traced)).not.toContain(answer)
    expect(JSON.stringify(traced)).not.toContain(secret)
    const batch = await reply('bridge_status', { ids: [jobId, unknownId] })
    expect(batch.items).toMatchObject([{ id: jobId, ok: true, value: { state: 'completed' } },
      { id: unknownId, ok: false, error: 'UNKNOWN_JOB' }])
    expect(JSON.stringify(batch)).not.toContain(answer)
    const waiting = await reply('bridge_wait', { id: jobId, timeoutMs: 0 })
    expect(waiting).toMatchObject({ cursor: 3, job: { id: jobId, state: 'completed' } })
    expect(waiting.job).not.toHaveProperty('result')
    expect(JSON.stringify(waiting)).not.toContain('4471')
    const listed = await reply('bridge_list')
    expect((await reply('bridge_list', {requestId:diagnosticId})).isError).toBe(true)
    expect(host.calls.some(c=>c.kind==='list' && c.requestId===diagnosticId)).toBe(false)
    expect(listed).toMatchObject([{ id: jobId }, { id: 'diagnostic-record', requestId: null }])
    expect(JSON.stringify(listed)).not.toContain(requestId)
    for (const job of [traced, batch.items[0].value, waiting.job, listed[0]]) {
      expect(job.id).toBe(jobId)
      expect(job.requestId).toBeNull()
      expect(JSON.stringify(job)).not.toContain(diagnosticId)
    }
    expect(await reply('bridge_health')).toMatchObject({ write: false, allowSend: false })
    expect(await reply('bridge_status', { id: jobId })).toMatchObject({ id: jobId, state: 'completed' })
    expect((await reply('bridge_submit', { requestId, text: 'not sent' })).isError).toBe(true)
    expect((await reply('bridge_route', { pick: 'go' })).isError).toBe(true)
    expect(host.calls.every(c => ['health', 'status', 'wait', 'list'].includes(String(c.kind)))).toBe(true)
    expect(host.count()).toBe(1)
    if (file === 'doctor') {
      host.revoke()
      await vi.waitFor(() => expect(transport.pid).toBeNull(), { timeout: 6500 })
    } else {
      await client.close()
      await host.dropped
    }
  }
})

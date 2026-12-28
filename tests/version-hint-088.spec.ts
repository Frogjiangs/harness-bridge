/**
 * 0.4.88 · 版本不一致提醒（连接器比插件旧 / 插件比连接器旧 / 开发版与异常版本号静默 / doctor.mjs 剥离与保留）。
 *
 * 经真实 esbuild 打包的连接器（带真实 __HB_VERSION__）与 doctor.mjs，走真实 MCP stdio 和本地命名管道，
 * 验证旧 T3 对话连上新桥时的重开提醒、退回旧版提示、不影响派活与 state、开发版与无效版本不瞎提醒，
 * 以及 doctor.mjs 对两种后缀的剥离、状态判定与保留。不碰日用 DSH、不联网。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  BRIDGE_ACTIVATION,
  NEXT,
  createDesktopHealth,
  defaultProbes,
  diagnose,
  isOlderVersion,
  type Diagnostics,
  type HostEvidence,
  type HostProbes,
} from '../src/health-report.ts'
import { listenLocal } from '../src/local-link.ts'
import { devicePipe, enrollDevice } from '../src/remembered-device.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"
const CONNECTOR_HINT = 'DSH 的桥已经更新，请用户重开这个对话来用上新版。如果仍提示旧版，请用户在 DSH 面板的「连接其他编程工具」里重新添加一次。'
const PLUGIN_HINT_RE = /请用户升级 DSH 里的桥.*特意退回旧版.*可以忽略/

let bundleRoot = ''
const bundles = new Map<string, { connector: string; doctor: string }>()
const cleanups: Array<() => Promise<unknown> | unknown> = []

async function buildVariant(label: string, version?: string) {
  const dir = join(bundleRoot, label)
  mkdirSync(dir, { recursive: true })
  const define = version === undefined ? undefined : { __HB_VERSION__: JSON.stringify(version) }
  await build({
    absWorkingDir: ROOT,
    outdir: dir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outExtension: { '.js': '.mjs' },
    charset: 'utf8',
    legalComments: 'inline',
    logLevel: 'silent',
    banner: { js: BANNER },
    ...(define ? { define } : {}),
    entryPoints: {
      'dsh-bridge': 'src/subscription-cli.ts',
      doctor: 'scripts/doctor.mjs',
    },
  })
  bundles.set(label, {
    connector: join(dir, 'dsh-bridge.mjs'),
    doctor: join(dir, 'doctor.mjs'),
  })
}

beforeAll(async () => {
  bundleRoot = mkdtempSync(join(tmpdir(), 'hb-version-hint-088-'))
  await Promise.all([
    buildVariant('v086', '0.4.86'),
    buildVariant('v088', '0.4.88'),
    buildVariant('dev'),
  ])
}, 90_000)

afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) {
    try { await step() } catch { /* best-effort teardown */ }
  }
})

afterAll(() => {
  if (bundleRoot) rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 4 })
})

function tempDshHome() {
  const home = mkdtempSync(join(tmpdir(), 'hb-vh088-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
  const bridgeDir = join(home, ...BRIDGE_ACTIVATION.slice(0, -1))
  mkdirSync(bridgeDir, { recursive: true })
  return {
    home,
    bridgeDir,
    writeActivation(bridgeVersion: string, phase: 'ready' | 'closed' = 'ready', pid = process.pid) {
      writeFileSync(
        join(home, ...BRIDGE_ACTIVATION),
        JSON.stringify({ bridgeVersion, flashAvailable: true, capabilities: [], pid, at: Date.now(), phase }),
        'utf8',
      )
    },
  }
}

async function openRememberedHost(
  home: ReturnType<typeof tempDshHome>,
  healthReply: () => Record<string, unknown>,
) {
  const grant = enrollDevice(home.bridgeDir, 'vh088-main', true)
  const submitted: Array<Record<string, unknown>> = []
  const port = await listenLocal({
    name: devicePipe(grant),
    deviceKey: grant.key,
    onPair: async () => true,
    async handle(_peer, body) {
      const cmd = body as Record<string, unknown>
      if (cmd.kind === 'health') return healthReply()
      if (cmd.kind === 'submit') {
        submitted.push(cmd)
        return { simulation: false, id: 'vh088-job-1', requestId: cmd.requestId, state: 'queued' }
      }
      throw Error('UNEXPECTED_COMMAND')
    },
  })
  cleanups.push(() => port.close())
  return { grant, submitted, close: () => port.close() }
}

async function spawnConnector(variant: string, dshHome: string, extraArgs: string[] = ['--remembered']) {
  const entry = bundles.get(variant)!.connector
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...extraArgs],
    cwd: ROOT,
    env: { DSH_HOME: dshHome, HB_LANG: 'zh' },
    stderr: 'pipe',
  })
  const client = new Client({ name: `vh088-${variant}`, version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await client.connect(transport, { timeout: 20_000 })
  cleanups.push(() => client.close())
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args }, { timeout: 20_000 }) as {
      isError?: boolean
      content: Array<{ text: string }>
    }
    return { isError: res.isError === true, value: JSON.parse(res.content[0]!.text) as Record<string, unknown> }
  }
  return { call }
}

function runDoctor(variant: string, dshHome: string, args: string[] = ['--remembered', '--json']) {
  const file = bundles.get(variant)!.doctor
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: dshHome,
      env: { ...process.env, DSH_HOME: dshHome },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
}

const liveHealth = (bridgeVersion?: string, extra: Record<string, unknown> = {}) => ({
  simulation: false,
  ready: true,
  target: 'desktop',
  // 旧插件没有 subscriptionOnly，靠 Smart Flash 0.6.13+ 的这句话过关
  officialBalanceServesT3: false,
  mode: 'subscription',
  write: true,
  flashAvailable: true,
  canSendNow: true,
  ...(bridgeVersion === undefined ? {} : { bridgeVersion }),
  ...extra,
})

describe('bridge_health 版本不一致提醒（0.4.88）', () => {
  it('旧连接器连上更新的桥：先说正常能用、末尾提醒重开 T3 对话，不改 state 也不拦派活', async () => {
    const home = tempDshHome()
    home.writeActivation('0.4.88')
    const host = await openRememberedHost(home, () => liveHealth('0.4.88'))
    const t3 = await spawnConnector('v086', home.home)

    const h = await t3.call('bridge_health')
    expect(h.isError).toBe(false)
    expect(h.value).toMatchObject({ paired: true, canSendNow: true, bridgeVersion: '0.4.88' })
    const diag = h.value.diagnostics as Diagnostics
    expect(diag.state).toBe('ready')
    expect(diag.version).toBe('0.4.88')
    expect(diag.next).toBe(`${NEXT.ready}${CONNECTOR_HINT}`)
    expect(diag.next.startsWith(NEXT.ready)).toBe(true)
    expect(diag.next.endsWith(CONNECTOR_HINT)).toBe(true)

    // 只是提醒，同一连接照样能发单。
    const sub = await t3.call('bridge_submit', { requestId: 'vh088-send-1', text: '提醒不影响派活' })
    expect(sub.isError).toBe(false)
    expect(sub.value).toMatchObject({ id: 'vh088-job-1', requestId: 'vh088-send-1' })
    expect(host.submitted).toHaveLength(1)
  }, 45_000)

  it('新连接器连上旧桥：提醒升级 DSH 里的桥，同时说明特意退回旧版可以忽略，也不拦派活', async () => {
    const home = tempDshHome()
    home.writeActivation('0.4.86')
    const host = await openRememberedHost(home, () => liveHealth('0.4.86'))
    const t3 = await spawnConnector('v088', home.home)

    const h = await t3.call('bridge_health')
    expect(h.isError).toBe(false)
    const diag = h.value.diagnostics as Diagnostics
    expect(diag.state).toBe('ready')
    expect(diag.version).toBe('0.4.86')
    expect(diag.next.startsWith(NEXT.ready)).toBe(true)
    const suffix = diag.next.slice(NEXT.ready.length)
    expect(suffix).toMatch(PLUGIN_HINT_RE)
    expect(suffix).not.toBe(CONNECTOR_HINT)

    const sub = await t3.call('bridge_submit', { requestId: 'vh088-send-2', text: '旧桥也照常派活' })
    expect(sub.isError).toBe(false)
    expect(host.submitted).toHaveLength(1)
  }, 45_000)

  it('同版本、开发版、版本号读不到或格式不认识时，不瞎提醒', async () => {
    // 1. 端到端：同版本 0.4.88 ↔ 0.4.88，以及未注入版本的开发版连接器连 0.4.88 插件。
    const home = tempDshHome()
    home.writeActivation('0.4.88')
    await openRememberedHost(home, () => liveHealth('0.4.88'))

    const same = await spawnConnector('v088', home.home)
    const hSame = await same.call('bridge_health')
    expect((hSame.value.diagnostics as Diagnostics)).toMatchObject({ state: 'ready', version: '0.4.88', next: NEXT.ready })

    const devConn = await spawnConnector('dev', home.home)
    const hDevConn = await devConn.call('bridge_health')
    expect((hDevConn.value.diagnostics as Diagnostics)).toMatchObject({ state: 'ready', version: '0.4.88', next: NEXT.ready })

    // 2. 诊断层覆盖：开发版（dev / -dev）、缺失、空串、非 semver 格式，双向都不提醒。
    const silentPairs: Array<[string | undefined, string | undefined]> = [
      ['0.4.88', '0.4.88'],
      ['dev', '0.4.88'],
      ['0.4.88', 'dev'],
      ['dev', 'dev'],
      ['0.4.88-dev', '0.4.88'],
      ['0.4.88', '0.4.88-dev'],
      ['0.4.88-dev.1', '0.4.89'],
      ['0.4.87', '0.4.88-dev.1'],
      [undefined, '0.4.88'],
      ['0.4.88', undefined],
      ['', '0.4.88'],
      ['0.4.88', ''],
      ['unknown', '0.4.88'],
      ['0.4.88', 'unknown'],
      ['0.4', '0.4.88'],
      ['0.4.88', '0.4'],
      ['1.2.3.4', '0.4.88'],
      ['0.4.88', 'not-a-version'],
    ]
    const absent: HostEvidence = { status: 'absent' }
    for (const [plugin, connector] of silentPairs) {
      expect(isOlderVersion(plugin, connector), `isOlderVersion(${String(plugin)}, ${String(connector)})`).toBe(false)
      expect(isOlderVersion(connector, plugin), `isOlderVersion(${String(connector)}, ${String(plugin)})`).toBe(false)
      const d = diagnose({
        host: absent,
        probe: { ok: true, reply: liveHealth(plugin) },
        connectorVersion: connector,
      })
      expect(d.state, `${String(plugin)} vs ${String(connector)}`).toBe('ready')
      expect(d.next, `${String(plugin)} vs ${String(connector)}`).toBe(NEXT.ready)
    }
  }, 45_000)

  it('只读、主会话忙可并行、未配对激活记录、以及实时回复覆盖旧记录时都只加在末尾', async () => {
    const absent: HostEvidence = { status: 'absent' }
    const ro = diagnose({
      host: absent,
      probe: { ok: true, reply: liveHealth('0.4.88', { write: false }) },
      connectorVersion: '0.4.86',
    })
    expect(ro).toMatchObject({ state: 'read-only', version: '0.4.88', next: `${NEXT.readOnly}${CONNECTOR_HINT}` })

    const busy = diagnose({
      host: absent,
      rememberedMode: true,
      probe: {
        ok: true,
        reply: liveHealth('0.4.88', { canSendNow: false, sessionState: 'busy', parallel: { enabled: true, max: 3, running: 0, queued: 0 } }),
      },
      connectorVersion: '0.4.86',
    })
    expect(busy).toMatchObject({ state: 'ready', version: '0.4.88', next: `${NEXT.mainBusyParallel}${CONNECTOR_HINT}` })

    // 激活记录报 0.4.88（未配对）→ 提示重开 T3；若实时回复其实是同版 0.4.86，则覆盖记录不误报。
    const home = tempDshHome()
    home.writeActivation('0.4.88')
    const probes: HostProbes = { alive: pid => pid === process.pid, bootedAt: () => 0, read: defaultProbes.read }
    const unpaired = await createDesktopHealth(
      { handle: async () => ({ target: 'desktop', paired: false, pending: false, simulation: false, mode: 'subscription', allowSend: false }) },
      { home: () => home.home, probes, connectorVersion: '0.4.86' },
    )() as { diagnostics: Diagnostics }
    expect(unpaired.diagnostics).toMatchObject({ state: 'loaded', version: '0.4.88', next: `${NEXT.loaded}${CONNECTOR_HINT}` })

    const peerSame = await createDesktopHealth(
      { handle: async () => liveHealth('0.4.86') },
      { home: () => home.home, probes, connectorVersion: '0.4.86' },
    )() as { diagnostics: Diagnostics }
    expect(peerSame.diagnostics).toMatchObject({ state: 'ready', version: '0.4.86', next: NEXT.ready })
  })

  it('scripts/doctor.mjs 能剥离并保留「重开 T3 对话」和「升级/退回」两种后缀，不误判状态', async () => {
    const home = tempDshHome()
    home.writeActivation('0.4.88')

    // 1. 已记住本机但 DSH 监听未起（grantUnreachable + activation 0.4.88）：
    //    如果 doctor.mjs 没剥离后缀，会匹配不到 NEXT.grantUnreachable 而误判成 pair_expired。
    enrollDevice(home.bridgeDir, 'vh088-doc-offline', true)
    const offline = await runDoctor('v086', home.home)
    expect(offline.code, offline.stderr).toBe(0)
    const offlineReport = JSON.parse(offline.stdout)
    expect(offlineReport.state).toBe('host_unreachable')
    expect(offlineReport.next).toBe(`${NEXT.grantUnreachable}${CONNECTOR_HINT}`)

    // 2. 已连接：主会话忙且开着并行（0.4.86 连接器连 0.4.88 插件）：
    //    必须先剥离后缀识别出 mainBusyParallel，再把后缀保留在末尾。
    const homeBusy = tempDshHome()
    homeBusy.writeActivation('0.4.88')
    let reply = liveHealth('0.4.88', {
      canSendNow: false,
      sessionState: 'busy',
      parallel: { enabled: true, max: 2, running: 0, queued: 0 },
    })
    await openRememberedHost(homeBusy, () => reply)

    const busy = await runDoctor('v086', homeBusy.home)
    expect(busy.code, busy.stderr).toBe(0)
    const busyReport = JSON.parse(busy.stdout)
    expect(busyReport.state).toBe('session_busy')
    expect(busyReport.summary).toBe('已连接 · 主会话忙碌。')
    expect(busyReport.next).toBe(`${NEXT.mainBusyParallel}${CONNECTOR_HINT}`)

    // 3. 已连接且空闲可发单（ready）：仍先说正常怎么查，末尾保留重开 T3 提醒。
    reply = liveHealth('0.4.88')
    const ready = await runDoctor('v086', homeBusy.home)
    expect(ready.code, ready.stderr).toBe(0)
    const readyReport = JSON.parse(ready.stdout)
    expect(readyReport.state).toBe('ready')
    expect(readyReport.next.endsWith(CONNECTOR_HINT)).toBe(true)
    expect(readyReport.next.length).toBeGreaterThan(CONNECTOR_HINT.length)

    // 4. 反向（0.4.88 连接器连 0.4.86 旧桥，主会话待核实开并行）：剥离并保留新版 UPGRADE_PLUGIN 后缀。
    const homeOld = tempDshHome()
    homeOld.writeActivation('0.4.86')
    await openRememberedHost(homeOld, () => liveHealth('0.4.86', {
      canSendNow: false,
      sessionState: 'review-required',
      parallel: { enabled: true, max: 2, running: 0, queued: 0 },
    }))
    const oldBridge = await runDoctor('v088', homeOld.home)
    expect(oldBridge.code, oldBridge.stderr).toBe(0)
    const oldReport = JSON.parse(oldBridge.stdout)
    expect(oldReport.state).toBe('review_required')
    expect(oldReport.next.startsWith(NEXT.mainReviewParallel)).toBe(true)
    expect(oldReport.next.slice(NEXT.mainReviewParallel.length)).toMatch(PLUGIN_HINT_RE)
  }, 60_000)
})

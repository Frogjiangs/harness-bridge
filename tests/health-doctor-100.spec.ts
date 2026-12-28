/**
 * 0.4.100 · 健康诊断与 doctor.mjs 体验增强先红后绿考题。
 *
 * 覆盖：
 *  1. `--remembered` 下冷启动/DSH 未开（无 activation.json、PID 已退出、Bridge 已停用、未记住本机、32 路满位）：
 *     health-report.ts、diagnostics.ts、doctor.mjs 的 state 与 next 准确一致，绝不叫已记住用户重配。
 *  2. doctor.mjs 文本输出与 JSON 输出清楚暴露 dshBusy（升级/关 DSH 前先等结束）、
 *     parallel.review / parallel 运行排队、region-unavailable 与 permission-bypass。
 *  3. diagnostics.ts 补齐 LINK_UNAVAILABLE / REGION_UNAVAILABLE / WAIT_UNCONFIRMED / CWD_* / 常见 meter 错误码与
 *     subscription-exhausted / subscription-not-configured / region-unavailable 会话状态；
 *     doctor.mjs --status 路由失败与 probeFailed/hostNotReady 保留具体提示与版本提醒。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DIAGNOSTIC_CATALOG, DIAGNOSTIC_TEXTS, diagnosticReport } from '../src/diagnostics.ts'
import {
  BRIDGE_ACTIVATION,
  NEXT,
  UPGRADE_CONNECTOR,
  UPGRADE_PLUGIN,
  diagnose,
  type HostEvidence,
} from '../src/health-report.ts'
import { listenLocal } from '../src/local-link.ts'
import { FLASH_OUTDATED } from '../src/protocol.ts'
import { devicePipe, enrollDevice } from '../src/remembered-device.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"
const SESSION_ID = 'hd100-main-session'
const JOB_ID = 'hd100-job-001'
const T0 = Date.UTC(2026, 11, 27, 5, 0, 0)

let bundleDir = ''
let doctorOld = ''
let doctorCur = ''
const cleanups: Array<() => Promise<unknown> | unknown> = []

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), 'hb-hd100-'))
  const mk = async (name: string, version: string) => {
    const dir = join(bundleDir, name)
    mkdirSync(dir, { recursive: true })
    await build({
      absWorkingDir: ROOT,
      outdir: dir,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      outExtension: { '.js': '.mjs' },
      charset: 'utf8',
      logLevel: 'silent',
      banner: { js: BANNER },
      define: { __HB_VERSION__: JSON.stringify(version) },
      entryPoints: {
        'dsh-bridge': 'src/subscription-cli.ts',
        doctor: 'scripts/doctor.mjs',
      },
    })
    return join(dir, 'doctor.mjs')
  }
  ;[doctorOld, doctorCur] = await Promise.all([
    mk('v090', '0.4.90'),
    mk('v100', '0.4.100'),
  ])
}, 120_000)

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
})

afterAll(() => {
  if (bundleDir) rmSync(bundleDir, { recursive: true, force: true, maxRetries: 4 })
})

function childEnv(home: string): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'XDG_RUNTIME_DIR', 'NODE_OPTIONS', 'HB_LANG']
      .filter(key => process.env[key])
      .map(key => [key, process.env[key]!]),
  )
  return {
    ...base,
    DSH_HOME: home,
    HOME: platform() === 'win32' ? bundleDir : homedir(),
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
  }
}

function runDoctor(entry: string, home: string, args: string[] = ['--remembered', '--json']) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: home,
      env: childEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', s => { stdout += s })
    child.stderr.setEncoding('utf8').on('data', s => { stderr += s })
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout, stderr }))
  })
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'hb-hd100-home-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
  const bridgeDir = join(home, ...BRIDGE_ACTIVATION.slice(0, -1))
  mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
  return {
    home,
    bridgeDir,
    writeActivation(opts: { bridgeVersion?: string; phase?: 'ready' | 'closed'; pid?: number; at?: number; flashAvailable?: boolean } = {}) {
      writeFileSync(
        join(home, ...BRIDGE_ACTIVATION),
        JSON.stringify({
          bridgeVersion: opts.bridgeVersion ?? '0.4.100',
          flashAvailable: opts.flashAvailable ?? true,
          capabilities: [],
          pid: opts.pid ?? process.pid,
          at: opts.at ?? Date.now(),
          phase: opts.phase ?? 'ready',
        }),
        'utf8',
      )
    },
  }
}

async function hostWith(
  bridgeDir: string,
  opts: {
    write?: boolean
    health: Record<string, unknown>
    job?: Record<string, unknown>
    route?: Record<string, unknown>
  },
) {
  const write = opts.write ?? true
  const grant = enrollDevice(bridgeDir, SESSION_ID, write)
  const port = await listenLocal({
    name: devicePipe(grant),
    deviceKey: grant.key,
    onPair: async () => true,
    async handle(_peer, body) {
      const cmd = body as Record<string, unknown>
      if (cmd.kind === 'health') return { simulation: false, target: 'desktop', subscriptionOnly: true, mode: 'subscription', ready: true, write, flashAvailable: true, bridgeVersion: '0.4.100', ...opts.health }
      if (cmd.kind === 'status' && opts.job) return opts.job
      if (cmd.kind === 'route') return opts.route ?? { simulation: false, mode: 'auto', protocol: 1, lastUsed: 'go-1', meters: {} }
      throw Error('UNEXPECTED_COMMAND')
    },
  })
  cleanups.push(() => port.close())
  return { grant, port }
}

// ---------------------------------------------------------------------------
// 1. --remembered 离线 / 冷启动诊断一致性
// ---------------------------------------------------------------------------
describe('1. --remembered 冷启动与离线诊断一致性', () => {
  it('已记住本机、无 activation.json 且管道不可达：doctor 与 diagnosticReport 均认得 LINK_UNAVAILABLE 且绝不叫人重配', async () => {
    const { home, bridgeDir } = makeHome()
    enrollDevice(bridgeDir, SESSION_ID, true)

    const jsonRes = await runDoctor(doctorCur, home, ['--remembered', '--json'])
    expect(jsonRes.code, jsonRes.stderr).toBe(0)
    const report = JSON.parse(jsonRes.stdout)
    expect(report).toMatchObject({
      state: 'host_unreachable',
      connection: { paired: false, write: false },
    })
    expect(report.summary).toContain('授权仍在')
    expect(report.next).toContain('打开 DSH Desktop')
    expect(report.next).toContain('自动接上')
    expect(report.next).toContain('不用重新配对')
    expect(report.next).toContain('不要重发')
    expect(report.next).not.toContain('bridge_pair')
    // diagnosticReport 内部也不能把 LINK_UNAVAILABLE 记成未识别错误或给出「重新配对」
    expect(report.diagnostics.unrecognizedErrors).toBe(0)
    expect(report.diagnostics.connection.error).toBe('LINK_UNAVAILABLE')
    expect(report.diagnostics.stage).toBe('unavailable')
    expect(report.diagnostics.breakpoint).toBe('host')

    const direct = diagnosticReport({
      health: {
        target: 'desktop', simulation: false, mode: 'subscription', pending: false,
        remembered: true, paired: false, ready: false, allowSend: false, error: 'LINK_UNAVAILABLE',
        router: { host: 'not-confirmed' },
        diagnostics: { state: 'disconnected', next: NEXT.grantUnreachable },
      },
    })
    expect(direct.unrecognizedErrors).toBe(0)
    expect(direct.connection?.error).toBe('LINK_UNAVAILABLE')
    expect(direct.stage).toBe('unavailable')
    expect(direct.breakpoint).toBe('host')
    expect(direct.next.action).toBe('check-dsh')
    expect(direct.next.code).toBe('LINK_UNAVAILABLE')
    expect(direct.next.text).toContain('打开 DSH Desktop')
    expect(direct.next.text).toContain('自动接上')
    expect(direct.next.text).toContain('不用重新配对')
    expect(direct.next.text).not.toMatch(/请重新配对/)
  })

  it('已记住本机、activation.json PID 已退出且管道不可达：doctor 明确说授权仍在、打开 DSH 自动接上，不退化成裸一句打开 DSH', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    enrollDevice(bridgeDir, SESSION_ID, true)
    // 使用时间戳早于本次开机 24 小时，确保在任意平台均判定为 exited
    writeActivation({ pid: 999_999, at: 1_000 })

    const jsonRes = await runDoctor(doctorCur, home, ['--remembered', '--json'])
    expect(jsonRes.code, jsonRes.stderr).toBe(0)
    const report = JSON.parse(jsonRes.stdout)
    expect(report).toMatchObject({
      state: 'host_unreachable',
      connection: { paired: false, write: false },
    })
    expect(report.summary).toContain('授权仍在')
    expect(report.next).toContain('打开 DSH Desktop')
    expect(report.next).toContain('自动接上')
    expect(report.next).toContain('不用重新配对')
    expect(report.next).toContain('原编号')
    expect(report.next).toContain('不要重发')
    expect(report.next).not.toContain('bridge_pair')
    expect(report.diagnostics.unrecognizedErrors).toBe(0)
    expect(report.diagnostics.connection.error).toBe('LINK_UNAVAILABLE')

    const textRes = await runDoctor(doctorCur, home, ['--remembered'])
    expect(textRes.code).toBe(0)
    expect(textRes.stdout).toContain('授权仍在')
    expect(textRes.stdout).toContain('不用重新配对')
    expect(textRes.stdout.match(/下一步：/g)).toHaveLength(1)
  })

  it('已记住本机、Bridge 在 DSH 停用（phase: closed）时：doctor 明确告知重新启用后会自动接上', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    enrollDevice(bridgeDir, SESSION_ID, true)
    writeActivation({ phase: 'closed', pid: process.pid })

    const res = await runDoctor(doctorCur, home, ['--remembered', '--json'])
    expect(res.code, res.stderr).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('host_not_loaded')
    expect(report.summary).toContain('授权仍在')
    expect(report.next).toContain('启用 Harness Bridge')
    expect(report.next).toContain('自动接上')
    expect(report.next).toContain('不用重新配对')
  })

  it('未记住本机且无 activation.json（冷启动 DSH 未开）：doctor 与 health-report 一致报 host_unconfirmed 而非误报 unpaired', async () => {
    const { home } = makeHome()
    const res = await runDoctor(doctorCur, home, ['--remembered', '--json'])
    expect(res.code, res.stderr).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('host_unconfirmed')
    expect(report.next).toContain('打开 DSH Desktop')
    expect(report.next).toContain('Harness Bridge')
    expect(report.next).not.toContain('记住这台电脑')
  })

  it('rememberedMode 下 diagnose() 遇到各种 ended 原因也不建议手工 bridge_pair；32 路满位下 diagnosticReport 不报重新配对', () => {
    const absent: HostEvidence = { status: 'absent' }
    const loaded: HostEvidence = { status: 'loaded', version: '0.4.100', flashAvailable: true }
    for (const reason of ['unreachable', 'host-closed', 'link-lost'] as const) {
      for (const host of [absent, loaded]) {
        const d = diagnose({ host, client: { paired: false, pending: false, ended: reason }, rememberedMode: true })
        expect(d, `${reason}/${host.status}`).toMatchObject({ state: 'disconnected', next: NEXT.grantUnreachable })
      }
    }
    expect(diagnose({ host: loaded, client: { paired: false, pending: false, ended: 'closed' }, rememberedMode: true }))
      .toMatchObject({ state: 'disconnected', next: NEXT.rememberedDetached })
    for (const reason of ['revoked', 'expired', 'device-key'] as const) {
      expect(diagnose({ host: loaded, client: { paired: false, pending: false, ended: reason }, rememberedMode: true }))
        .toMatchObject({ state: 'disconnected', next: NEXT.rememberedRequired })
    }

    const fullDiag = diagnosticReport({
      health: {
        target: 'desktop', simulation: false, mode: 'subscription', pending: false,
        remembered: true, paired: false, ready: false, allowSend: false, error: 'E_LINK_BUSY',
        diagnostics: { state: 'disconnected', next: NEXT.rememberedHostFull },
      },
    })
    expect(fullDiag.unrecognizedErrors).toBe(0)
    expect(fullDiag.stage).toBe('waiting-slot')
    expect(fullDiag.next.action).toBe('retry-later')
    expect(fullDiag.next.code).toBe('E_LINK_BUSY')
    expect(fullDiag.next.text).toContain('不用重新配对')
    expect(fullDiag.next.text).not.toMatch(/请重新配对/)
  })
})

// ---------------------------------------------------------------------------
// 2. doctor.mjs 暴露 dshBusy、parallel.review、region-unavailable
// ---------------------------------------------------------------------------
describe('2. doctor.mjs 文本与 JSON 清晰呈现 dshBusy、parallel.review 与 region-unavailable', () => {
  it('dshBusy=true/false/缺失：JSON 与文本清晰区分，忙碌时提醒升级或关 DSH 前先等结束且不误改 ready 状态', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation()
    let dshBusy: boolean | undefined = true
    const grant = enrollDevice(bridgeDir, SESSION_ID, true)
    const port = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      async handle(_peer, body) {
        if ((body as { kind: string }).kind !== 'health') throw Error('UNEXPECTED')
        return {
          simulation: false, target: 'desktop', subscriptionOnly: true, mode: 'subscription', ready: true, write: true,
          flashAvailable: true, canSendNow: true, bridgeVersion: '0.4.100',
          ...(dshBusy === undefined ? {} : { dshBusy }),
          parallel: { enabled: true, max: 4, running: 0, queued: 0 },
        }
      },
    })
    cleanups.push(() => port.close())

    // dshBusy = true
    const busyJson = JSON.parse((await runDoctor(doctorCur, home, ['--remembered', '--json'])).stdout)
    expect(busyJson).toMatchObject({
      state: 'ready',
      dshBusy: true,
      connection: { paired: true, write: true, canSendNow: true },
      diagnostics: { connection: { dshBusy: true } },
    })
    const busyText = await runDoctor(doctorCur, home, ['--remembered'])
    expect(busyText.code).toBe(0)
    expect(busyText.stdout).toMatch(/升级或关闭 DSH 前.*等.*结束/)
    expect(busyText.stdout.match(/下一步：/g)).toHaveLength(1)

    // dshBusy = false
    dshBusy = false
    const idleJson = JSON.parse((await runDoctor(doctorCur, home, ['--remembered', '--json'])).stdout)
    expect(idleJson).toMatchObject({
      state: 'ready',
      dshBusy: false,
      diagnostics: { connection: { dshBusy: false } },
    })
    const idleText = await runDoctor(doctorCur, home, ['--remembered'])
    expect(idleText.code).toBe(0)
    expect(idleText.stdout).toMatch(/没有对话或桥接任务在运行\/排队.*后台命令不在统计内/)
    expect(idleText.stdout.match(/下一步：/g)).toHaveLength(1)

    // 旧宿主省略 dshBusy：绝不伪造布尔值
    dshBusy = undefined
    const oldJson = JSON.parse((await runDoctor(doctorCur, home, ['--remembered', '--json'])).stdout)
    expect(oldJson).not.toHaveProperty('dshBusy')
    expect(oldJson.diagnostics.connection).not.toHaveProperty('dshBusy')
  })

  it('DSH 刚重开、授权的会话还没打开：doctor 说会话未打开，但不说不能派单', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation()
    await hostWith(bridgeDir, { health: { canSendNow: true, sessionState: 'session-not-live' } })
    const res = await runDoctor(doctorCur, home, ['--remembered', '--json'])
    expect(res.code, res.stderr).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report).toMatchObject({ state: 'session_inactive', connection: { canSendNow: true }, diagnostics: { stage: 'ok' } })
    expect(report.next).toContain(NEXT.coldSession)
  })

  it('parallel.review + 并行运行/排队：可写与只读下 JSON 和文本均直观呈现且不泄私密字段；旧插件没确认只用订阅额度时，能发单的连接改说先升级', async () => {
    for (const write of [true, false]) {
      const { home, bridgeDir, writeActivation } = makeHome()
      writeActivation()
      await hostWith(bridgeDir, {
        write,
        health: {
          canSendNow: write,
          subscriptionOnly: undefined, officialBalance: true,
          dshBusy: true,
          parallel: {
            enabled: true, max: 4, running: 1, queued: 2, review: 2, folders: true,
            title: 'SECRET_TITLE_DO_NOT_LEAK', sessions: ['SECRET_SESSION'],
          },
        },
      })

      const jsonRes = await runDoctor(doctorCur, home, ['--remembered', '--json'])
      expect(jsonRes.code, jsonRes.stderr).toBe(0)
      expect(jsonRes.stdout).not.toContain('SECRET_')
      const report = JSON.parse(jsonRes.stdout)
      expect(report).toMatchObject({
        state: write ? 'bridge_outdated' : 'read_only',
        connection: { canSendNow: false },
        dshBusy: true,
        parallel: { enabled: true, max: 4, running: 1, queued: 2, review: 2, folders: true },
        diagnostics: { connection: { dshBusy: true } },
      })
      expect(report.next.includes(NEXT.bridgeOutdated)).toBe(write)

      const textRes = await runDoctor(doctorCur, home, ['--remembered'])
      expect(textRes.code).toBe(0)
      expect(textRes.stdout.includes(NEXT.bridgeOutdated)).toBe(write)
      expect(textRes.stdout).toContain('待核实工作会话：2 个')
      expect(textRes.stdout).toContain('并行任务：1 个运行中、2 个排队中')
      expect(textRes.stdout.match(/下一步：/g)).toHaveLength(1)
      if (!write) {
        expect(textRes.stdout).not.toContain('新任务照常可派')
      }
    }
  })

  it('region-unavailable 与 permission-bypass：health-report、diagnostics 与 doctor 均精准识别并保留版本提示', async () => {
    const loaded: HostEvidence = { status: 'loaded', version: '0.4.100', flashAvailable: true }
    const regDiag = diagnose({
      host: loaded,
      rememberedMode: true,
      connectorVersion: '0.4.90',
      probe: {
        ok: true,
        reply: {
          simulation: false, subscriptionOnly: true, mode: 'subscription', target: 'desktop', ready: true, write: true,
          flashAvailable: true, bridgeVersion: '0.4.100', canSendNow: false,
          sessionState: 'region-unavailable',
          parallel: { enabled: true, max: 4, running: 0, queued: 0, review: 1 },
        },
      },
    })
    expect(regDiag.state).toBe('ready')
    expect(regDiag.next).toContain('地区')
    expect(regDiag.next).toContain('1 个工作会话待核实')
    expect(regDiag.next.endsWith(UPGRADE_CONNECTOR)).toBe(true)

    // 真实打包旧连接器 doctor.mjs（region-unavailable + 版本提示）
    const { home: h1, bridgeDir: d1, writeActivation: w1 } = makeHome()
    w1({ bridgeVersion: '0.4.100' })
    await hostWith(d1, {
      health: {
        canSendNow: false,
        sessionState: 'region-unavailable',
        parallel: { enabled: true, max: 4, running: 0, queued: 0, review: 1 },
      },
    })
    const regJson = JSON.parse((await runDoctor(doctorOld, h1, ['--remembered', '--json'])).stdout)
    expect(regJson).toMatchObject({
      state: 'region_unavailable',
      diagnostics: {
        stage: 'unavailable',
        breakpoint: 'route',
        connection: { sessionState: 'region-unavailable' },
      },
    })
    expect(regJson.summary).toContain('地区')
    expect(regJson.next).toContain('地区')
    expect(regJson.next).toContain('1 个工作会话待核实')
    expect(regJson.next.endsWith(UPGRADE_CONNECTOR)).toBe(true)

    const regText = await runDoctor(doctorOld, h1, ['--remembered'])
    expect(regText.stdout).toContain('地区')
    expect(regText.stdout).toContain(UPGRADE_CONNECTOR)
    expect(regText.stdout.match(/下一步：/g)).toHaveLength(1)

    // permission-bypass
    const { home: h2, bridgeDir: d2, writeActivation: w2 } = makeHome()
    w2({ bridgeVersion: '0.4.100' })
    await hostWith(d2, {
      health: {
        canSendNow: false,
        sessionState: 'permission-bypass',
        parallel: { enabled: true, max: 0, running: 0, queued: 0 },
      },
    })
    const bypassJson = JSON.parse((await runDoctor(doctorCur, h2, ['--remembered', '--json'])).stdout)
    expect(bypassJson.state).toBe('permission_bypass')
    expect(bypassJson.summary).toContain('完全权限')
    expect(bypassJson.next).toContain('仅可查看')
    expect(bypassJson.next).toContain('工作区内修改')
  })

  it('smart-flash-outdated：doctor 的 JSON、文字和英文都给同一句升级说明', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation({ bridgeVersion: '0.4.100' })
    await hostWith(bridgeDir, {
      health: { canSendNow: false, sessionState: 'smart-flash-outdated', parallel: { enabled: true, max: 0, running: 0, queued: 0 } },
    })
    const json = JSON.parse((await runDoctor(doctorCur, home, ['--remembered', '--json'])).stdout)
    expect(json).toMatchObject({ state: 'smart_flash_outdated', next: FLASH_OUTDATED, diagnostics: { connection: { sessionState: 'smart-flash-outdated' } } })
    expect((await runDoctor(doctorCur, home, ['--remembered'])).stdout).toContain(FLASH_OUTDATED)
    const en = (await runDoctor(doctorCur, home, ['--remembered', '--lang', 'en'])).stdout
    expect(en).toContain('The bridge is not sending jobs. The user should update Smart Flash to 0.6.13 or later')
    expect(en).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('旧插件没确认只用订阅额度：不管它自己说会话忙不忙，doctor 的 JSON、文字和英文都给同一句升级说明', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation({ bridgeVersion: '0.4.100' })
    await hostWith(bridgeDir, { health: { subscriptionOnly: undefined, canSendNow: false, sessionState: 'busy' } })
    const json = JSON.parse((await runDoctor(doctorCur, home, ['--remembered', '--json'])).stdout)
    expect(json).toMatchObject({ state: 'bridge_outdated', next: NEXT.bridgeOutdated,
      diagnostics: { stage: 'unavailable', breakpoint: 'host', connection: { canSendNow: false, sessionState: 'bridge-outdated' } } })
    const en = (await runDoctor(doctorCur, home, ['--remembered', '--lang', 'en'])).stdout
    expect(en).toContain('The user should update Bridge and Smart Flash in DSH.')
    expect(en).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

// ---------------------------------------------------------------------------
// 3. 错误码翻译补齐、SESSION_STATES 补齐、--status 路由失败与探针异常版本提示保留
// ---------------------------------------------------------------------------
describe('3. 错误码翻译与诊断提示补齐', () => {
  it('diagnostics.ts 识别常见 meter 与 command 错误码（含 REGION_UNAVAILABLE 等）且全部满足文案契约', () => {
    const commandCodes = ['LINK_UNAVAILABLE', 'REGION_UNAVAILABLE', 'WAIT_UNCONFIRMED', 'CWD_NEW_ONLY', 'CWD_INVALID'] as const
    for (const code of commandCodes) {
      const r = diagnosticReport({ job: { id: JOB_ID, state: 'failed', error: code } })
      expect(r.unrecognizedErrors, code).toBe(0)
      expect(r.job?.error, code).toBe(code)
      expect(r.next.code, code).toBe(code)
    }

    const meterCodes = [
      'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED', 'PROTECTION_LINE', 'AT_PROTECTION_LINE',
      'SUBSCRIPTION_EXHAUSTED', 'QUOTA_EXCEEDED',
      'HTTP_401', 'SERVICE_HTTP_401', 'UNAUTHORIZED', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'AUTH_FAILED',
      'HTTP_402', 'SERVICE_HTTP_402',
      'HTTP_403', 'SERVICE_HTTP_403', 'FORBIDDEN', 'PERMISSION_DENIED', 'REGION_UNAVAILABLE',
      'HTTP_404', 'SERVICE_HTTP_404',
      'HTTP_429', 'SERVICE_HTTP_429',
      'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
      'SERVICE_HTTP_500', 'SERVICE_HTTP_502', 'SERVICE_HTTP_503', 'SERVICE_HTTP_504',
      'UPSTREAM_UNAVAILABLE', 'STREAM_CLOSED', 'LINE_FAULT', 'ROUTE_FAULT',
      'EMPTY_RESPONSE', 'CONNECTION_RESET', 'ECONNRESET', 'NETWORK_ERROR', 'UPSTREAM_TIMEOUT',
    ] as const
    for (const reason of meterCodes) {
      const r = diagnosticReport({
        route: { simulation: false, mode: 'go', meters: { go: { eligible: false, reason } } },
      })
      expect(r.unrecognizedErrors, reason).toBe(0)
      expect(r.route?.meters[0]?.reason, reason).toBe(reason)
      expect(r.stage, reason).toBe('unavailable')
      expect(r.breakpoint, reason).toBe('route')
      expect(r.next.code, reason).toBe(reason)
    }

    // 所有新增文案严格遵守 diagnostics.spec.ts 的长度 <= 80 与禁词契约
    for (const text of DIAGNOSTIC_TEXTS) {
      expect(text.length, text).toBeGreaterThan(4)
      expect(text.length, text).toBeLessThanOrEqual(80)
      expect(text, text).not.toMatch(/重新发送|重试|(?<!不要|请勿|切勿|不能)自动重发/)
    }
    expect(DIAGNOSTIC_CATALOG.some(e => e.scope === 'command' && e.code === 'REGION_UNAVAILABLE')).toBe(true)
    expect(DIAGNOSTIC_CATALOG.some(e => e.scope === 'meter' && e.code === 'REGION_UNAVAILABLE')).toBe(true)
  })

  it('diagnostics.ts 保留 subscription-exhausted / subscription-not-configured / region-unavailable 会话状态', () => {
    for (const [sessionState, needle] of [
      ['subscription-exhausted', '订阅额度用完了'],
      ['subscription-not-configured', '还没接入订阅账号'],
      ['region-unavailable', '地区或网络不可用'],
    ] as const) {
      const r = diagnosticReport({
        health: {
          simulation: false, target: 'desktop', subscriptionOnly: true, mode: 'subscription', ready: true, write: true,
          paired: true, canSendNow: false, sessionState,
          diagnostics: { state: 'ready', version: '0.4.100', flashAvailable: true },
        },
      })
      expect(r.connection?.sessionState, sessionState).toBe(sessionState)
      expect(r.stage, sessionState).toBe('unavailable')
      expect(r.breakpoint, sessionState).toBe('route')
      expect(r.next.action, sessionState).toBe('check-subscription')
      expect(r.next.text, sessionState).toContain(needle)
    }
  })

  it('doctor.mjs --status 遇到失败任务的 REGION_UNAVAILABLE 或 HTTP_429 时给出对应恢复建议', async () => {
    for (const [error, expected] of [
      ['REGION_UNAVAILABLE', /地区|代理/],
      ['HTTP_429', /限流|冷却/],
    ] as const) {
      const { home, bridgeDir, writeActivation } = makeHome()
      writeActivation()
      await hostWith(bridgeDir, {
        health: { canSendNow: true },
        job: {
          simulation: false, id: JOB_ID, requestId: 'hd100-req', state: 'failed', error,
          startedAt: T0, updatedAt: T0 + 500, activity: { kind: 'terminal', action: 'none' },
          trace: { id: JOB_ID, state: 'failed', error, steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 100 }, { phase: 'failed', at: T0 + 500 }] },
        },
      })
      const res = await runDoctor(doctorCur, home, ['--remembered', '--status', JOB_ID, '--json'])
      expect(res.code, res.stderr).toBe(0)
      const report = JSON.parse(res.stdout)
      expect(report.state).toBe('failed')
      expect(report.diagnostics.unrecognizedErrors).toBe(0)
      expect(report.diagnostics.job.error).toBe(error)
      expect(report.next).toMatch(expected)
    }
  })

  it('doctor.mjs 遇到 rememberedProbeFailed + 版本提示时，保留探针诊断与版本提醒，不退化成笼统 host_unconfirmed', async () => {
    const { home, bridgeDir, writeActivation } = makeHome()
    writeActivation({ bridgeVersion: '0.4.100' })
    // 本地授权为 write:true，但对端回包 write:false -> RememberedClient 拒为 UNEXPECTED_PEER ->
    // health-report 输出 NEXT.rememberedProbeFailed + UPGRADE_CONNECTOR（connection.paired=false）
    await hostWith(bridgeDir, {
      write: true,
      health: {
        write: false,
        bridgeVersion: '0.4.100',
      },
    })
    const res = await runDoctor(doctorOld, home, ['--remembered', '--json'])
    expect(res.code).toBe(1)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('host_not_ready')
    expect(report.next).toContain(NEXT.rememberedProbeFailed)
    expect(report.next).toContain(UPGRADE_CONNECTOR)
    expect(report.next).not.toContain(UPGRADE_PLUGIN)
  })
})

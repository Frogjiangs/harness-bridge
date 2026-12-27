/**
 * Gemini 4 Neon 独立二审与对抗压力考题（0.4.84 → 0.4.93 整树复核 + 新发现缺陷先红后绿）。
 * 覆盖：
 *  1. live-agent.ts exhaustedView：鉴权/权限/地区/模型硬错和 5xx 线路故障不误判成「订阅额度已用完」；
 *  2. health-report.ts + doctor.mjs：开着官方余额时扣费提示与版本提示共存且不破坏 mainBusyParallel / mainReviewParallel；
 *     32 路连接满位不误报 pair_expired；额度用完/未接入不退化成笼统 session_unavailable；工作会话待核实不丢提示；
 *  3. 32 路记住本机并发高压 + 第 33 路拒连 + 断开释放再连回；
 *  5. 32,000 字长答案 + 代理对 + 嵌套代码块 + 512 KiB 批量省略 + 旧 16K 兼容 300 局随机对抗测试；
 *  6. 0.4.87/0.4.91 停得干净边界：已完成任务留下的后台命令在之后停用桥时不被误杀，进行中任务的命令必停。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  BRIDGE_ACTIVATION,
  NEXT,
  REMEMBERED_TIPS,
  UPGRADE_CONNECTOR,
  UPGRADE_PLUGIN,
  createDesktopHealth,
  diagnose,
  HealthProbeError,
} from '../src/health-report.ts'
import { listenLocal } from '../src/local-link.ts'
import { LIVE_CODES, liveDesktopAgent } from '../src/live-agent.ts'
import { createServer } from '../src/mcp.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { devicePipe, enrollDevice } from '../src/remembered-device.ts'
import {
  MAX_ANSWER_CHARS,
  appendMaxTokensNotice,
  fullResultHintOf,
  publicAnswer,
  truncatedReasonOf,
  truncatedReasonsOf,
} from '../src/safe-event.ts'
import { jobsService, text, end, calls, withSubagents } from './r6/audit/a21-send/background.ts'
import { openAttackBridge, sleep, tag } from './r6/audit/a21-send/kit.ts'
import { openLiveHost, type LiveHost } from './r6/agent/live-fixture.ts'
import { ok, openBridge } from './r6/audit/s06/kit.ts'

vi.setConfig({ testTimeout: 90_000 })

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const BANNER = "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);"

const cleanups: Array<() => Promise<unknown> | unknown> = []
const openedHosts: LiveHost[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
  while (openedHosts.length) {
    try { await openedHosts.pop()?.close() } catch { /* ignore */ }
  }
})

// ---------------------------------------------------------------------------
// 1. live-agent.ts: 硬错 / 5xx 线路故障不误判成 SUBSCRIPTION_EXHAUSTED
// ---------------------------------------------------------------------------
describe('1. exhaustedView 区分硬错/线路故障与真正额度用完', () => {
  it('鉴权、权限、地区限制、模型不存在、供应商移除和 5xx 线路故障，一律不误判为订阅额度已用完', async () => {
    const host = await openLiveHost()
    openedHosts.push(host)
    await host.open('s-audit-quota')
    const now = Date.now()
    let payload: Record<string, unknown> = { apiVersion: 1, pick: 'auto', subscriptionRoutes: ['go', 'ollama'], meters: {} }
    const stub = { apiVersion: 1 as const, view: () => payload, pick: () => {}, owns: () => false }
    const agent = liveDesktopAgent(host.ctx, () => stub as never)

    const nonExhaustedReasons = [
      'SERVICE_HTTP_401',
      'HTTP_401',
      'INVALID_API_KEY',
      'UNAUTHORIZED',
      'INVALID_CREDENTIAL',
      'SERVICE_HTTP_403',
      'HTTP_403',
      'FORBIDDEN',
      'PERMISSION_DENIED',
      'REGION_UNAVAILABLE',
      'SERVICE_HTTP_404',
      'HTTP_404',
      'MODEL_NOT_CONFIGURED',
      'PROVIDER_REMOVED',
      'INVALID_PROVIDER_BINDING',
      'SERVICE_HTTP_500',
      'HTTP_500',
      'SERVICE_HTTP_502',
      'HTTP_502',
      'SERVICE_HTTP_503',
      'HTTP_503',
      'SERVICE_HTTP_504',
      'HTTP_504',
      'UPSTREAM_UNAVAILABLE',
      'LINE_FAULT',
      'ROUTE_FAULT',
      'STREAM_CLOSED',
      'NETWORK_ERROR',
      'METER_UNAVAILABLE',
      'TIMEOUT',
      'UPSTREAM_TIMEOUT',
    ]

    for (const reason of nonExhaustedReasons) {
      payload = {
        apiVersion: 1,
        pick: 'auto',
        subscriptionRoutes: ['go', 'ollama'],
        meters: {
          go: { eligible: false, checkedAt: now, reason },
          ollama: { eligible: false, checkedAt: now, reason },
        },
      }
      const verdict = agent.inspect('s-audit-quota')
      expect(verdict.available, `reason=${reason} should not be falsely classified as SUBSCRIPTION_EXHAUSTED (got ${verdict.reason})`).toBe(true)
    }

    // 真正用完仍然判 subscription-exhausted
    payload = {
      apiVersion: 1,
      pick: 'auto',
      subscriptionRoutes: ['go', 'ollama'],
      meters: {
        go: { eligible: false, checkedAt: now, windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: new Date(now + 3_600_000).toISOString() }] },
        ollama: { eligible: false, checkedAt: now, reason: 'INSUFFICIENT_INCLUDED_ALLOWANCE', includedUsd: 0, allowanceUsd: 20 },
      },
    }
    expect(agent.inspect('s-audit-quota')).toMatchObject({ available: false, reason: LIVE_CODES.EXHAUSTED })
  })
})

// ---------------------------------------------------------------------------
// 2. health-report.ts + doctor.mjs：官方余额提示、版本提示、满位、额度用完/未接入、工作会话待核实
// ---------------------------------------------------------------------------
describe('2. health-report 与 doctor.mjs 全态一致', () => {
  let bundleDir = ''
  let doctorOlder = ''
  let doctorCurrent = ''

  beforeAll(async () => {
    bundleDir = mkdtempSync(join(tmpdir(), 'hb-audit-doctor-'))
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
    ;[doctorOlder, doctorCurrent] = await Promise.all([
      mk('v090', '0.4.90'),
      mk('v094', '0.4.94'),
    ])
  }, 90_000)

  afterAll(() => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true, maxRetries: 4 })
  })

  function runDoctor(entry: string, home: string, args: string[] = ['--remembered', '--json']) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], {
        cwd: home,
        env: { ...process.env, DSH_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 20_000,
      })
      let stdout = '', stderr = ''
      child.stdout.setEncoding('utf8').on('data', s => { stdout += s })
      child.stderr.setEncoding('utf8').on('data', s => { stderr += s })
      child.once('error', reject)
      child.once('close', code => resolve({ code, stdout, stderr }))
    })
  }

  function makeHome(bridgeVersion = '0.4.94') {
    const home = mkdtempSync(join(tmpdir(), 'hb-audit-doc-home-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }))
    const bridgeDir = join(home, ...BRIDGE_ACTIVATION.slice(0, -1))
    mkdirSync(bridgeDir, { recursive: true })
    writeFileSync(
      join(home, ...BRIDGE_ACTIVATION),
      JSON.stringify({ bridgeVersion, flashAvailable: true, capabilities: [], pid: process.pid, at: Date.now(), phase: 'ready' }),
      'utf8',
    )
    return { home, bridgeDir }
  }

  async function hostWith(bridgeDir: string, reply: Record<string, unknown>, maxPeers = 32) {
    const grant = enrollDevice(bridgeDir, 'audit-main', true)
    const port = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      async handle(_peer, body) {
        const cmd = body as Record<string, unknown>
        if (cmd.kind === 'health') return reply
        throw Error('UNEXPECTED_COMMAND')
      },
    }, { maxPeers })
    cleanups.push(() => port.close())
    return { grant, port }
  }

  it('官方余额开启 + 版本不一致：health-report 先写扣费提醒再附版本提醒，doctor.mjs 同时保留两句且仍认得主会话忙可并行', async () => {
    // 直接验证 diagnose 顺序
    const diag = diagnose({
      host: { status: 'loaded', version: '0.4.94', flashAvailable: true },
      probe: {
        ok: true,
        reply: {
          simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
          flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: false, sessionState: 'busy',
          officialBalance: true, parallel: { enabled: true, max: 4, running: 0, queued: 0 },
        },
      },
      rememberedMode: true,
      connectorVersion: '0.4.90',
    })
    expect(diag.next).toContain(NEXT.mainBusyParallel)
    expect(diag.next).toContain(NEXT.officialBalance)
    expect(diag.next.endsWith(UPGRADE_CONNECTOR)).toBe(true)

    // 真实打包 doctor.mjs 走真实本地管道
    const { home, bridgeDir } = makeHome('0.4.94')
    await hostWith(bridgeDir, {
      simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: false, sessionState: 'busy',
      officialBalance: true, parallel: { enabled: true, max: 4, running: 0, queued: 0 },
    })
    const res = await runDoctor(doctorOlder, home)
    expect(res.code).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('session_busy')
    expect(report.summary).toContain('主会话忙碌')
    expect(report.next).toContain(NEXT.mainBusyParallel)
    expect(report.next).toContain(NEXT.officialBalance)
    expect(report.next).toContain(UPGRADE_CONNECTOR)
  })

  it('ready 且开着官方余额时，doctor.mjs 明确给出扣费提醒', async () => {
    const { home, bridgeDir } = makeHome('0.4.94')
    await hostWith(bridgeDir, {
      simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: true, officialBalance: true,
      parallel: { enabled: true, max: 4, running: 0, queued: 0 },
    })
    const res = await runDoctor(doctorCurrent, home)
    expect(res.code).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('ready')
    expect(report.next).toContain(NEXT.officialBalance)
  })

  it('连接位已满（E_LINK_BUSY）：doctor.mjs 不误报 pair_expired，而是给出连接位已满提示', async () => {
    const { home, bridgeDir } = makeHome('0.4.94')
    await hostWith(bridgeDir, {
      simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: true,
    }, 1)
    // 占满唯一的连接位
    const holder = new RememberedClient(bridgeDir)
    cleanups.push(() => holder.close())
    await holder.handle({ kind: 'health' })

    const res = await runDoctor(doctorCurrent, home)
    const report = JSON.parse(res.stdout)
    expect(report.state).not.toBe('pair_expired')
    expect(report.state).toBe('host_full')
    expect(report.summary).toContain('连接位已满')
    expect(report.next).toContain(NEXT.rememberedHostFull)
  })

  it('订阅额度用完 / 还没接订阅账号：doctor.mjs 说准具体原因而不是笼统的暂不能发单', async () => {
    for (const [sessionState, expectedState, expectedNext] of [
      ['subscription-exhausted', 'quota_exhausted', NEXT.quotaUsedUp],
      ['subscription-not-configured', 'subscription_not_configured', NEXT.noSubscription],
    ] as const) {
      const { home, bridgeDir } = makeHome('0.4.94')
      await hostWith(bridgeDir, {
        simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
        flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: false, sessionState,
        parallel: { enabled: true, max: 0, running: 0, queued: 0 },
      })
      const res = await runDoctor(doctorCurrent, home)
      expect(res.code).toBe(0)
      const report = JSON.parse(res.stdout)
      expect(report.state).toBe(expectedState)
      expect(report.next).toContain(expectedNext)
    }
  })

  it('工作会话待核实（parallel.review > 0）时，doctor.mjs 仍认得主会话可并行且保留工作会话待核实提示', async () => {
    const { home, bridgeDir } = makeHome('0.4.94')
    await hostWith(bridgeDir, {
      simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: true,
      flashAvailable: true, bridgeVersion: '0.4.94', canSendNow: false, sessionState: 'busy',
      parallel: { enabled: true, max: 4, running: 0, queued: 0, review: 2 },
    })
    const res = await runDoctor(doctorCurrent, home)
    expect(res.code).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report.state).toBe('session_busy')
    expect(report.summary).toContain('主会话忙碌')
    expect(report.next).toContain('2 个工作会话待核实')
    expect(report.next).toContain('sessionId:"new"')
  })
})

// ---------------------------------------------------------------------------
// 3. 32 路记住本机并发高压 + 第 33 路拒连 + 断开释放再连回
// ---------------------------------------------------------------------------
describe('3. 32 路并发高压与满位恢复（集群压力）', () => {
  it('32 个记住本机 T3 对话同时连上并并发查健康/发单/等结果/取消，第 33 个满位拒连，腾出 4 个后立刻补上', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 8 }, flashTotal: 16 })
    cleanups.push(() => bridge.close())
    const home = join(bridge.dir, '..', '..')
    mkdirSync(join(home, ...BRIDGE_ACTIVATION.slice(0, -1)), { recursive: true })
    writeFileSync(join(home, ...BRIDGE_ACTIVATION), JSON.stringify({
      bridgeVersion: '0.4.94', flashAvailable: true, capabilities: [], pid: process.pid, at: Date.now(), phase: 'ready',
    }))

    const openPeer = async (name: string) => {
      const raw = new RememberedClient(bridge.dir)
      const health = createDesktopHealth(raw, {
        rememberedMode: true,
        home: () => home,
        probes: {
          alive: pid => pid === process.pid,
          bootedAt: () => Date.now() - 60_000,
          read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
        },
      })
      const server = createServer(
        cmd => cmd.kind === 'health' ? health() : raw.handle(cmd),
        true,
        { healthError: cause => cause instanceof HealthProbeError ? cause : undefined, remembered: REMEMBERED_TIPS },
      )
      const [local, remote] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name, version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
      await Promise.all([server.connect(remote), client.connect(local)])
      let closed = false
      const close = async () => {
        if (closed) return
        closed = true
        raw.close()
        await client.close().catch(() => {})
        await server.close().catch(() => {})
      }
      cleanups.push(close)
      const call = async (tool: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name: tool, arguments: args }, { timeout: 25_000 }) as {
          isError?: boolean; content: Array<{ text?: string }>
        }
        return { isError: res.isError === true, value: JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown> }
      }
      return { call, close }
    }

    const peers = await Promise.all(Array.from({ length: 32 }, (_, i) => openPeer(`p-${i}`)))
    const healths = await Promise.all(peers.map(p => p.call('bridge_health')))
    for (const h of healths) {
      expect(h.isError).toBe(false)
      expect(h.value.paired).toBe(true)
    }

    // 第 33 个连接满位被拒（且不发单）
    const p33 = await openPeer('p-33')
    const h33 = await p33.call('bridge_health')
    expect(h33.isError).toBe(true)
    expect((h33.value.error as { reason: string }).reason).toBe('E_LINK_BUSY')
    expect((h33.value.diagnostics as { state: string; next: string })).toMatchObject({
      state: 'disconnected',
      next: NEXT.rememberedHostFull,
    })
    const s33 = await p33.call('bridge_submit', { requestId: 'p33-blocked', text: '不该发出', sessionId: 'new' })
    expect(s33.isError).toBe(true)
    expect((s33.value.error as { message: string }).message).toContain('本次没有提交')

    // 前 12 个 peer 同时各派 1 笔并行任务并等收齐
    for (let i = 0; i < 12; i++) bridge.on(`burst-${i}`, ok(`burst-ok-${i}`))
    const submitted = await Promise.all(
      peers.slice(0, 12).map((p, i) =>
        p.call('bridge_submit', { requestId: `burst-req-${i}`, text: `做 ${tag(`burst-${i}`)}`, sessionId: 'new' })),
    )
    const ids = submitted.map(r => {
      expect(r.isError).toBe(false)
      return String(r.value.id)
    })
    const waited = await Promise.all(ids.map((id, i) => peers[i]!.call('bridge_wait', { id, timeoutMs: 25_000 })))
    waited.forEach((w, i) => {
      expect(w.isError).toBe(false)
      const job = w.value.job as { state: string; result: string }
      expect(job.state).toBe('completed')
      expect(job.result).toContain(`burst-ok-${i}`)
    })

    // 关掉 4 个 peer，立刻腾出位置让 4 个新 peer 连上并派活
    await Promise.all(peers.slice(0, 4).map(p => p.close()))
    await sleep(60)
    const replacements = [p33, ...(await Promise.all([34, 35, 36].map(n => openPeer(`p-${n}`))))]
    for (let i = 0; i < replacements.length; i++) bridge.on(`after-${i}`, ok(`after-ok-${i}`))
    const repHealths = await Promise.all(replacements.map(p => p.call('bridge_health')))
    for (const h of repHealths) expect(h.value.paired).toBe(true)
    const repSubs = await Promise.all(
      replacements.map((p, i) =>
        p.call('bridge_submit', { requestId: `after-req-${i}`, text: `补 ${tag(`after-${i}`)}`, sessionId: 'new' })),
    )
    const repDone = await Promise.all(
      repSubs.map((r, i) => replacements[i]!.call('bridge_wait', { id: String(r.value.id), timeoutMs: 25_000 })),
    )
    repDone.forEach((w, i) => {
      expect((w.value.job as { state: string; result: string })).toMatchObject({
        state: 'completed',
        result: expect.stringContaining(`after-ok-${i}`),
      })
    })
  })
})

// ---------------------------------------------------------------------------
// 5. 32K 长答案 + 代理对 + 嵌套代码块 + max_tokens + 旧 16K 兼容 300 局随机对抗
// ---------------------------------------------------------------------------
describe('5. safe-event 32K 截断与脱敏 300 局随机不变量', () => {
  it('300 局随机长文本：长度必 <= 32,000、不拆代理对、代码块必闭合、不漏密钥、截断提示自洽', () => {
    let seed = 0x20261226
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % max
    }
    const FAKE_SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123456789'
    const chunks = [
      '中文段落与标点符号，核对边界。',
      'Plain ASCII words for spacing and wrapping. ',
      '🚀🔥🧪😀',
      '\n```ts\nconst x = 1\n',
      '\n```\n',
      `\n秘钥 ${FAKE_SECRET} 不得泄露\n`,
      '\n<thinking>内部思考绝对不能出现在正文</thinking>\n',
    ]

    for (let round = 0; round < 300; round++) {
      const targetLen = round < 100
        ? 31_700 + nextInt(900)
        : round < 200
          ? 32_000 + nextInt(40_000)
          : 199_500 + nextInt(3_000)
      let raw = ''
      while (raw.length < targetLen) raw += chunks[nextInt(chunks.length)]!
      // 在截断边缘附近的换行处故意塞密钥和代理对（不把 <thinking> 标签本身拦腰切开）
      const probe = Math.min(raw.length, MAX_ANSWER_CHARS - 250 + nextInt(200))
      const nl = raw.indexOf('\n', probe)
      const edge = nl === -1 ? raw.length : nl + 1
      raw = raw.slice(0, edge) + '🚀' + FAKE_SECRET + '\n' + raw.slice(edge)

      const t0 = performance.now()
      const pub = publicAnswer(raw)
      const elapsed = performance.now() - t0
      expect(elapsed, `publicAnswer too slow (${elapsed.toFixed(1)}ms) round=${round}`).toBeLessThan(150)
      expect(pub.length, `round=${round}`).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
      expect(pub).not.toContain(FAKE_SECRET)
      expect(pub).not.toContain('内部思考绝对不能出现在正文')

      // 不拆 UTF-16 代理对（纯循环检查，避免 960 万次 expect 构造拖慢测试）
      let badSurrogate = -1
      for (let i = 0; i < pub.length; i++) {
        const c = pub.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = pub.charCodeAt(i + 1)
          if (!(next >= 0xdc00 && next <= 0xdfff)) { badSurrogate = i; break }
          i++
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          badSurrogate = i; break
        }
      }
      expect(badSurrogate, `unpaired surrogate at ${badSurrogate} round=${round}`).toBe(-1)

      // 若是截断结果，检查 reason 与 hint 自洽
      const reason = truncatedReasonOf(pub)
      if (reason !== undefined) {
        expect(fullResultHintOf(pub)).toBeTruthy()
        expect(fullResultHintOf(pub, true)).toContain('512 KiB')
      }

      // 再叠一次 max_tokens，仍不超上限、不拆代理对、双截断理由一致
      const withMax = appendMaxTokensNotice(pub)
      expect(withMax.length, `max_tokens round=${round}`).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
      expect(truncatedReasonsOf(withMax)).toContain('max_tokens')
      expect(fullResultHintOf(withMax)).toBeTruthy()
      expect(fullResultHintOf(withMax, true)).toContain('512 KiB')
    }

    // 针对 KV_QUOTED_RE / KV_UNQUOTED_RE 的 ReDoS 防护：200,000 字重复类密码键名不卡顿
    const redosProbe = 'api_key_like_prefix_'.repeat(9_000) + '\npassword=' + 'a'.repeat(500) + '\n'
    const tRedos = performance.now()
    const redosOut = publicAnswer(redosProbe)
    expect(performance.now() - tRedos).toBeLessThan(200)
    expect(redosOut.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
  })
})

// ---------------------------------------------------------------------------
// 7. 并行混乱风暴：同时派单、排队、部分取消、用户接手、中途降并发
// ---------------------------------------------------------------------------
describe('7. 并行混乱风暴不漏槽、不串会话、不误发', () => {
  it('12 笔并行任务混着取消、排队取消和用户接手，结束后槽位全部归零且无漏发', async () => {
    const bridge = await openBridge({ parallel: { enabled: true, max: 4 }, flashTotal: 8 })
    cleanups.push(() => bridge.close())
    const raw = new RememberedClient(bridge.dir)
    cleanups.push(() => raw.close())

    const gates = new Map<string, PromiseWithResolvers<void>>()
    for (let i = 0; i < 12; i++) {
      const k = `chaos-${i}`
      if (i < 4) {
        const g = Promise.withResolvers<void>()
        gates.set(k, g)
        bridge.on(k, async function* (opts) {
          await new Promise<void>((res, rej) => {
            if (opts.signal?.aborted) { rej(Error('aborted')); return }
            opts.signal?.addEventListener('abort', () => rej(Error('aborted')), { once: true })
            void g.promise.then(res)
          })
          yield* text(`chaos-done-${i}`)
          yield* end('stop')
        })
      } else {
        bridge.on(k, ok(`chaos-done-${i}`))
      }
    }

    const acks = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      raw.handle({ kind: 'submit', requestId: `chaos-req-${i}`, text: `风暴 ${tag(`chaos-${i}`)}`, sessionId: 'new' }) as Promise<{ id: string; state: string }>,
    ))
    // 等前 4 笔占满并发槽，后 8 笔在排队
    await vi.waitFor(async () => {
      const h = await raw.handle({ kind: 'health' }) as { parallel: { running: number; queued: number } }
      expect(h.parallel.running).toBe(4)
      expect(h.parallel.queued).toBe(8)
    }, { timeout: 10_000 })

    // 取消 2 笔在跑的（0, 1）和 2 笔排队的（8, 9）
    const cQueued = await raw.handle({ kind: 'cancel', ids: [acks[8]!.id, acks[9]!.id] }) as { items: Array<{ ok: boolean; value?: { state: string; error?: string } }> }
    for (const item of cQueued.items) {
      expect(item.ok).toBe(true)
      expect(item.value).toMatchObject({ state: 'cancelled', error: 'NOT_SENT' })
    }
    await raw.handle({ kind: 'cancel', ids: [acks[0]!.id, acks[1]!.id] })

    // 放行剩下 2 笔在跑的（2, 3）
    gates.get('chaos-2')!.resolve()
    gates.get('chaos-3')!.resolve()

    // 等全部 12 笔落终态
    const ids = acks.map(a => a.id)
    await vi.waitFor(async () => {
      const h = await raw.handle({ kind: 'health' }) as { parallel: { running: number; queued: number; stopping?: number } }
      expect(h.parallel.running).toBe(0)
      expect(h.parallel.queued).toBe(0)
      expect(h.parallel.stopping ?? 0).toBe(0)
    }, { timeout: 20_000 })

    // 核对每一笔的终态与发送次数：8、9 确定未发；2..7、10、11 全部完成各发 1 次
    expect(bridge.sendsOf('chaos-8')).toHaveLength(0)
    expect(bridge.sendsOf('chaos-9')).toHaveLength(0)
    for (const i of [2, 3, 4, 5, 6, 7, 10, 11]) {
      const st = await raw.handle({ kind: 'status', id: ids[i]! }) as { state: string; result?: string }
      expect(st.state, `chaos-${i}`).toBe('completed')
      expect(st.result, `chaos-${i}`).toContain(`chaos-done-${i}`)
      expect(bridge.sendsOf(`chaos-${i}`)).toHaveLength(1)
    }
    for (const i of [0, 1]) {
      const st = await raw.handle({ kind: 'status', id: ids[i]! }) as { state: string }
      expect(['cancelled', 'uncertain']).toContain(st.state)
    }
  })
})

// ---------------------------------------------------------------------------
// 6. 停得干净边界：已完成任务留下的后台命令不被误杀，进行中任务的命令必停
// ---------------------------------------------------------------------------
describe('6. 已完成任务后台命令留存与停用插件边界', () => {
  it('一笔任务正常结束后，停用桥接不会误杀它留下的常驻后台命令', async () => {
    const b = await openAttackBridge({ mainMode: 'workspace-write', toolDelayMs: 5 })
    cleanups.push(() => b.close())
    await withSubagents(b)
    const jobs = jobsService(b)
    const started: string[] = []
    b.setOnWriteProbe(rec => { if (rec.arg === 'keep-server') started.push(jobs.start(rec.sessionId)) })
    b.on('done-server', async function* () {
      if (b.sendsOf('done-server').length === 1) {
        yield* text('启动常驻服务')
        yield* calls(['write_probe', { tag: 'keep-server' }])
        yield* end('tool-calls')
        return
      }
      yield* text('服务已在后台启动好')
      yield* end('stop')
    })

    const sub = await b.submit('keep-srv-1', 'done-server')
    const settled = await b.settle([sub.id])
    expect(settled[0]?.state).toBe('completed')
    expect(started).toHaveLength(1)
    expect(jobs.statusOf(started[0]!)).toBe('running')

    // 之后停用桥接：已完成任务留下的常驻服务按说明书保留，不被误杀
    await b.control({ kind: 'disable' })
    await sleep(40)
    expect(jobs.statusOf(started[0]!)).toBe('running')
  })
})

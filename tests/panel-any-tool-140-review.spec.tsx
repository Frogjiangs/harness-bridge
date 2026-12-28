// @vitest-environment jsdom
/**
 * WORK-140 review counterexamples (P1×3, P2×7):
 * Locks status-chip narrowing, auto-polling for session profiles, online-only link permissions,
 * standalone needsReview chip, non-contradictory disconnect/manual-pair guidance, writable named-tool
 * empty-task note, pending-pair connected warning, and EN cli-i18n owner-confirmation wording.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, bridgeStatusSummary, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { parseView } from '../src/client/remote.ts'
import {
  T0, enabledLiveView, liveView, mountRealDock, press, settleMicrotasks, textOf,
} from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SID = 'review-140'
const HAN = /[\u4e00-\u9fff]/u
/** The model menu shows this name in every language, so the step that says to choose it repeats it. */
const MODEL = '"Flash 1214 · 智能订阅" (Smart Subscription)'
const cleanups: (() => void)[] = []

type ProfileRow = NonNullable<BridgeView['rememberedProfiles']>[number]
const row = (profile = 'cursor', write = true, connected = true, sessionId = SID): ProfileRow => ({
  profile, version: 'v'.repeat(22), sessionId, write, connected,
})

const OFF_LINKS = { manual: 'off', remembered: 'off' } as const
const BASE = enabledLiveView({ sessionId: SID, sessionLinks: OFF_LINKS, connectorCliPath: 'dsh-bridge.mjs' })
const BUSY = { busy: true, available: false, reason: 'busy' } as const
const RUN = { ...BUSY, jobs: [{ id: 'SF-ccf4d5ab', sessionId: SID, state: 'running', updatedAt: T0 }] }
const CURSOR_RUN = { ...BUSY, jobs: [{ ...RUN.jobs[0]!, profile: 'cursor' }] }
const REVIEW = { jobs: [{ id: 'SF-ccf4d5ab', state: 'uncertain', sessionId: SID, mainReview: true as const, needsReview: true, updatedAt: T0 }] }
const CURSOR_WRITE = { rememberedProfiles: [row('cursor', true, true)], profileCount: 1 }

const savedView = (write = true, online = false, manual: 'read' | 'write' | 'off' = write ? 'read' : 'write') => ({
  remembered: true,
  connected: manual !== 'off' || online,
  allowSend: false,
  sessionLinks: { manual, remembered: online ? (write ? 'write' : 'read') : 'off' } as const,
  rememberVersion: 1,
  remember: {
    eligible: true, hasCompletedJob: true, canReRemember: true, needsRememberedArg: true,
    grant: { sessionId: SID, isCurrentSession: true, write, rememberedAt: T0 - 10_000 },
  },
  parallel: { enabled: true, max: 4, available: write, effective: write ? 2 : 0, running: 0, queued: 0 },
  expiresAt: T0 + 200_000,
})

function textWithoutLangToggle(root: ParentNode): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const btn of clone.querySelectorAll('[data-hb="lang-toggle"]')) btn.remove()
  return textOf(clone)
}

function renderPanel(raw: Partial<BridgeView>, locale: 'zh' | 'en') {
  setUiLocale(locale)
  const view = parseView({ ...raw, sessionId: SID }, SID)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const send = vi.fn(async (_a: PanelAction) => view)
  act(() => root.render(<BridgePanel view={view} connectorCliPath={view.connectorCliPath} send={send} close={() => {}} />))
  const dispose = () => { act(() => root.unmount()); host.remove() }
  cleanups.push(dispose)
  const chip = host.querySelector('.hb-header .hb-chip')!
  const tone = chip.className.match(/hb-tone--(\w+)/)?.[1]
  const summary = bridgeStatusSummary(view, T0)
  return { host, view, chipText: textOf(chip), tone, summary, dispose }
}

beforeEach(() => {
  resetUiLocaleForTest()
  localStorage.setItem('harness-bridge:parallel-intro-0219', '1')
  vi.spyOn(Date, 'now').mockReturnValue(T0)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('P1-1 / P1-3 / P2-4~7 · 反例矩阵（顶栏、摘要、配色与正文一致）', () => {
  const matrix: Array<{
    name: string
    view: Partial<BridgeView>
    zh: [string, string]
    en: [string, string]
    check?: (ctx: { host: HTMLElement; locale: 'zh' | 'en' }) => void
  }> = [
    {
      name: 'named-after-lost-running（意外中断 + 在跑任务，命名工具不盖掉黄色告警与未结束提醒）',
      view: { ...BASE, ...CURSOR_WRITE, ...RUN, lastLink: { reason: 'link-lost', endedAt: T0 - 5_000 } },
      zh: ['当前已断开 · 连接意外中断', 'warn'],
      en: ['Disconnected unexpectedly', 'warn'],
      check: ({ host, locale }) => {
        const jobs = textOf(host.querySelector('.hb-jobs-section')!)
        expect(jobs).toContain(locale === 'zh' ? '手动配对已断开，仍有任务在跑' : 'Manual pairing disconnected. Tasks are still running')
      },
    },
    {
      name: 'named-running-no-cause（无 lastLink 仍有在跑任务，命名工具不盖掉灰色断开且显示手动配对断开指引）',
      view: { ...BASE, ...CURSOR_WRITE, ...RUN },
      zh: ['当前已断开', 'muted'],
      en: ['Disconnected', 'muted'],
      check: ({ host, locale }) => {
        const conn = textOf(host.querySelector('.hb-connection-section')!)
        expect(conn).toContain(locale === 'zh' ? '手动配对已断开，仍有任务未结束' : 'Manual pairing disconnected with jobs still running')
        expect(conn).toContain(locale === 'zh' ? '用原任务号查' : 'original job ID')
        expect(textOf(host.querySelector('.hb-jobs-section')!)).toContain(locale === 'zh' ? '仍有任务在跑' : 'Tasks are still running')
      },
    },
    {
      name: 'compare.cjs（已记住本机离线且主会话在跑 + 只读命名工具连着：保留记住本机忙碌告警与 T3 未结束提示）',
      view: {
        ...BASE, ...savedView(), ...RUN,
        connected: false, allowSend: true, sessionLinks: OFF_LINKS, expiresAt: undefined, alias: '',
        parallel: { enabled: false, max: 4, available: true, effective: 0, running: 0, queued: 0 },
        rememberedProfiles: [row('cursor', false, true)], profileCount: 1,
      },
      zh: ['已记住本机 · 忙碌中', 'warn'],
      en: ['Computer remembered · Busy', 'warn'],
      check: ({ host, locale }) => {
        const banner = host.querySelector('.hb-jobs-section .hb-banner')
        expect(banner).not.toBeNull()
        expect(textOf(banner!)).toContain(locale === 'zh' ? '现在没有 T3 连着，仍有任务在跑' : 'No T3 client connected right now, while tasks are still running')
      },
    },
    {
      name: 'named-expired（手动配对到期 + 命名工具连着：保留红色授权失效）',
      view: { ...BASE, ...CURSOR_WRITE, lastLink: { reason: 'expired', endedAt: T0 - 5_000 } },
      zh: ['当前已断开 · 授权失效', 'err'],
      en: ['Disconnected · Access expired', 'err'],
    },
    {
      name: 'named-alone（仅命名工具连着且手动未配对：顶栏绿色显示工具名，连接指引简短且不打架）',
      view: { ...BASE, ...CURSOR_WRITE },
      zh: ['已连接 cursor', 'ok'],
      en: ['Connected · cursor', 'ok'],
      check: ({ host, locale }) => {
        const conn = textOf(host.querySelector('.hb-connection-section')!)
        expect(conn).toContain(locale === 'zh' ? '连接你的工具' : 'Connect your tool')
        expect(conn).toContain(locale === 'zh' ? '要再手动连接一个工具，点「复制连接名」粘给它。' : 'To manually connect another tool, click "Copy name" and paste it into that tool.')
        expect(conn).not.toContain('连上这个 DSH 会话')
        const empty = textOf(host.querySelector('.hb-jobs-section .hb-empty')!)
        expect(empty).toContain(locale === 'zh' ? '外部工具发单后会出现在这里。' : 'Tasks sent by your tool will appear here.')
      },
    },
    {
      name: 'named-while-busy（主会话忙碌无任务 + 命名工具连着：保持绿色已连接）',
      view: { ...BASE, ...CURSOR_WRITE, ...BUSY },
      zh: ['已连接 cursor', 'ok'],
      en: ['Connected · cursor', 'ok'],
    },
    {
      name: 'named-review（命名工具连着 + 待核实：顶栏黄色待核实，断开指引写明手动配对已断开）',
      view: { ...BASE, ...CURSOR_WRITE, ...REVIEW },
      zh: ['等你处理 · 1 笔待核实', 'warn'],
      en: ['Action needed · 1 pending review', 'warn'],
      check: ({ host, locale }) => {
        const conn = textOf(host.querySelector('.hb-connection-section')!)
        expect(conn).toContain(locale === 'zh' ? '手动配对已断开，有待核实任务' : 'Manual pairing disconnected with jobs pending review')
        expect(conn).not.toContain('当前已断开，有待核实任务')
        expect(conn).toContain(locale === 'zh' ? '切勿重发。如需手动连接，请重新配对。' : 'Do not resend. Pair again only if you need a manual connection.')
      },
    },
    {
      name: 'profile-only-after-revoke-review（关闭桥接且已撤销命名工具，仍有待核实任务：单独触发待核实）',
      view: { ...liveView({ sessionId: SID }), ...REVIEW },
      zh: ['等你处理 · 1 笔待核实', 'warn'],
      en: ['Action needed · 1 pending review', 'warn'],
    },
    {
      name: 'named-pending（命名工具已连着时收到手动配对请求：显示本会话已有工具连接警告）',
      view: { ...BASE, ...CURSOR_WRITE, pending: { id: 'r', code: '482913' } },
      zh: ['等你处理 · 待确认配对', 'warn'],
      en: ['Action needed · Confirm pairing', 'warn'],
      check: ({ host, locale }) => {
        const warn = host.querySelector('[data-hb="pair"] .hb-banner.hb-tone--warn')
        expect(warn).not.toBeNull()
        expect(textOf(warn!)).toContain(locale === 'zh' ? '本会话已有工具连接' : 'A tool is already connected to this session')
      },
    },
    {
      name: 'only-manual-read-saved-write（仅手动只读在线，记住的写授权离线：顶栏按在线连接写「已连接 · 只能查看」）',
      view: { ...BASE, ...savedView(true, false, 'read') },
      zh: ['已连接 · 只能查看', 'ok'],
      en: ['Connected · Read-only', 'ok'],
    },
    {
      name: 'only-manual-read-saved-write-running（同上 + 主会话在跑：仍写「已连接 · 只能查看」，不写「已连接 T3 · 可继续派」）',
      view: { ...BASE, ...savedView(true, false, 'read'), ...RUN },
      zh: ['已连接 · 只能查看', 'ok'],
      en: ['Connected · Read-only', 'ok'],
    },
    {
      name: 'only-manual-write-saved-write-running（仅手动可写在线，T3 离线，主会话在跑：写「已连接 · 忙碌中」）',
      view: { ...BASE, ...savedView(true, false, 'write'), ...RUN },
      zh: ['已连接 · 忙碌中', 'warn'],
      en: ['Connected · Busy', 'warn'],
    },
    {
      name: 'manual-write-T3-read（手动可写与 T3 只读双在线：顶栏不写权限，详情分开写）',
      view: { ...BASE, ...savedView(false, true, 'write') },
      zh: ['已连接 · 权限不同', 'ok'],
      en: ['Connected · Mixed permissions', 'ok'],
      check: ({ host, locale }) => {
        const access = textOf(host)
        expect(access).toContain(locale === 'zh' ? '记住本机只能查看' : 'Remembered: read-only')
        expect(access).toContain(locale === 'zh' ? '手动配对可发单' : 'Manual pairing: can send')
      },
    },
    {
      name: 'manual-write-T3-read-running（同上且主会话在跑：仍是忙碌警告）',
      view: { ...BASE, ...savedView(false, true, 'write'), ...RUN },
      zh: ['已连接 · 忙碌中', 'warn'],
      en: ['Connected · Busy', 'warn'],
    },
    {
      name: 'three-online（T3、手动配对、cursor 同时在线且权限不同：不数个数，也不单独点名 T3）',
      view: { ...BASE, ...savedView(false, true, 'write'), ...CURSOR_WRITE },
      zh: ['已连接 · 权限不同', 'ok'],
      en: ['Connected · Mixed permissions', 'ok'],
    },
    {
      name: 'named-completed（手动连接已结束、命名工具仍连着：不再要求重新配对）',
      view: { ...BASE, ...CURSOR_WRITE, lastLink: { reason: 'client-closed', endedAt: T0 - 5_000 }, jobs: [{ id: 'SF-ccf4d5ab', sessionId: SID, state: 'completed', updatedAt: T0 }] },
      zh: ['已连接 cursor', 'ok'],
      en: ['Connected · cursor', 'ok'],
      check: ({ host, locale }) => {
        const conn = textOf(host.querySelector('.hb-connection-section')!)
        expect(conn).toContain(locale === 'zh' ? '要再手动连接一个工具' : 'To manually connect another tool')
        expect(conn).not.toMatch(/已结束|重新配对|pair again|ended/i)
      },
    },
    {
      name: 'manual-read-T3-write-running（T3 可写可并行、手动只读，都在线：顶栏写权限不同，正文说明 T3 还能派）',
      view: { ...BASE, ...savedView(true, true, 'read'), ...RUN },
      zh: ['已连接 · 权限不同', 'ok'],
      en: ['Connected · Mixed permissions', 'ok'],
      check: ({ host, locale }) => {
        expect(textOf(host)).toContain(locale === 'zh' ? 'T3 可另开工作会话派新任务' : 'T3 can start new tasks in separate work sessions')
      },
    },
    {
      name: 'named-own-task-running（cursor 自己的任务在跑：不说会话不可用，也不说手动配对断开）',
      view: { ...BASE, ...CURSOR_WRITE, ...CURSOR_RUN },
      zh: ['已连接 cursor', 'ok'],
      en: ['Connected · cursor', 'ok'],
      check: ({ host, locale }) => {
        expect(host.querySelector('.hb-jobs-section .hb-banner')).toBeNull()
        expect(textOf(host.querySelector('.hb-jobs-section')!)).toContain(locale === 'zh' ? '来自 cursor' : 'From cursor')
      },
    },
    {
      name: 'never-enabled-named-running（没启用 T3，cursor 连着并在跑）',
      view: { ...BASE, enabled: false, alias: '', ...CURSOR_WRITE, ...CURSOR_RUN },
      zh: ['已连接 cursor', 'ok'],
      en: ['Connected · cursor', 'ok'],
    },
    {
      name: 'never-enabled-named-gone-running（没启用 T3，cursor 已离线但任务还在跑）',
      view: { ...BASE, enabled: false, alias: '', rememberedProfiles: [row('cursor', true, false)], profileCount: 1, ...CURSOR_RUN },
      zh: ['等 cursor 连上', 'muted'],
      en: ['Waiting for cursor', 'muted'],
    },
    {
      name: 'named-writable-quota-down（0.6.4 起工具授权是第一入口：能发任务的工具连着时，也先说额度用完）',
      view: {
        ...BASE, ...CURSOR_WRITE,
        route: {
          simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: ['go'],
          meters: { go: { eligible: false, checkedAt: T0, windows: [{ key: 'rolling', percent: 100, status: 'exhausted' }] } },
        },
      },
      zh: ['额度用完', 'warn'],
      en: ['Quota exhausted', 'warn'],
    },
  ]

  it.each(matrix)('$name', ({ view, zh, en, check }) => {
    for (const locale of ['zh', 'en'] as const) {
      const [label, tone] = locale === 'zh' ? zh : en
      const res = renderPanel(view, locale)
      expect(res.chipText, `${locale} header chip`).toBe(label)
      expect(res.tone, `${locale} header tone`).toBe(tone)
      expect(res.summary, `${locale} bridgeStatusSummary`).toEqual({ label, tone })
      if (locale === 'en') expect(textWithoutLangToggle(res.host).replace(MODEL, '')).not.toMatch(HAN)
      check?.({ host: res.host, locale })
      res.dispose()
    }
  })
})

describe('P1-2 · 手动桥接关闭、仅有本会话命名授权时自动刷新，关闭面板后停止读取', () => {
  it('宿主状态从等待 → 已连接 → 撤销后一个周期内面板自动更新；关闭面板后不再轮询', async () => {
    vi.useFakeTimers({ now: T0 })
    try {
      let reply: BridgeView = liveView({
        sessionId: SID, enabled: false, canEnrollProfile: true,
        rememberedProfiles: [row('cursor', false, false)], profileCount: 1,
      })
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SID,
        async respond(_id, action) {
          if (action.kind === 'read') reads++
          return { ok: true, value: reply }
        },
      })
      cleanups.push(() => { void dock.dispose() })

      await dock.openModal()
      expect(reads).toBe(1)
      expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toBe('等 cursor 连上')
      // The waiting line no longer tells user to manually click ↻
      const setup = dock.dialog().querySelector<HTMLDetailsElement>('[data-hb-tool="cursor"] details.hb-tool-setup')!
      act(() => { setup.open = true })
      expect(textOf(setup.querySelector('[data-hb-link]')!)).toBe('未连接。配置好后，让 cursor 调用一次 bridge_health 就会连上。')

      // 1) Tool connects -> updates automatically within one poll interval
      reply = liveView({
        sessionId: SID, enabled: false, canEnrollProfile: true,
        rememberedProfiles: [row('cursor', false, true)], profileCount: 1,
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS); await settleMicrotasks() })
      expect(reads).toBe(2)
      expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toBe('已连接 cursor')
      expect(dock.trigger().className).toContain('hb-open--live')
      expect(dock.trigger().className).toContain('hb-open--connected')

      // 2) Close panel while profile is still active -> zero reads across multiple intervals
      await press(dock.dialog().querySelector<HTMLButtonElement>('[data-hb="footer-close"]')!)
      const readsWhenClosed = reads
      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 5); await settleMicrotasks() })
      expect(reads).toBe(readsWhenClosed)

      // 3) Reopen panel, then host revokes profile -> updates automatically to muted 未连接 within one cycle
      await dock.openModal()
      expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toBe('已连接 cursor')
      reply = liveView({ sessionId: SID, enabled: false, canEnrollProfile: true, rememberedProfiles: [], profileCount: 0 })
      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS); await settleMicrotasks() })
      const chipAfterRevoke = dock.dialog().querySelector('.hb-header .hb-chip')!
      expect(textOf(chipAfterRevoke)).toBe('未连接')
      expect(chipAfterRevoke.className).toContain('hb-tone--muted')
      expect(dock.trigger().className).not.toContain('hb-open--live')
      expect(dock.trigger().className).not.toContain('hb-open--connected')

      // Once no session profile remains and bridge is disabled, polling stops
      const readsAfterRevoke = reads
      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 5); await settleMicrotasks() })
      expect(reads).toBe(readsAfterRevoke)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('外部撤权后，授权成功的绿色提示一并清掉', () => {
  it.each([
    ['记录消失', []],
    ['工具已连上，没有最后一步了', [row('cursor', false, true)]],
  ])('授权仍在、还没连上时提示保留，%s后下一次刷新就没有了', async (_, after) => {
    vi.useFakeTimers({ now: T0 })
    try {
      const idle = (rows: ProfileRow[]) => liveView({ sessionId: SID, enabled: false, available: true, canEnrollProfile: true, rememberedProfiles: rows, profileCount: rows.length })
      let reply: BridgeView = idle([])
      const dock = await mountRealDock({
        sessionId: SID,
        async respond(_id, action) {
          if (action.kind === 'enroll-profile') reply = idle([row('cursor', false, false)])
          return { ok: true, value: reply }
        },
      })
      cleanups.push(() => { void dock.dispose() })
      await dock.openModal()
      for (const selector of ['details.hb-details', 'details.hb-enroll']) {
        const details = dock.dialog().querySelector<HTMLDetailsElement>(selector)!
        act(() => { details.open = true })
      }
      await press(dock.dialog().querySelector<HTMLButtonElement>('.hb-enroll .hb-quick-row button:nth-of-type(3)')!)
      await press(dock.dialog().querySelector<HTMLButtonElement>('.hb-enroll .hb-btn--primary')!)
      const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS); await settleMicrotasks() })
      expect(textOf(dock.dialog())).toContain('已授权 cursor（只能查看）')
      await poll()
      expect(textOf(dock.dialog())).toContain('已授权 cursor（只能查看）')
      reply = idle(after)
      await poll()
      expect(textOf(dock.dialog())).not.toContain('已授权 cursor')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('P2-8 · cli-i18n.ts 英文配对诊断提示让助手请用户本人输码确认', () => {
  it('要求用户本人输入校验码并确认配对，且保留完整勾选框原名', () => {
    const cliI18n = readFileSync(resolve(process.cwd(), 'src/cli-i18n.ts'), 'utf8')
    const anchor = '配对等待本人确认：请用户在 DSH 桥接面板输入这六位码，要让这个工具发任务就同时勾选「允许这个工具发送和取消任务」'
    const idx = cliI18n.indexOf(anchor)
    expect(idx).toBeGreaterThan(-1)
    const entry = cliI18n.slice(idx, idx + 560)
    expect(entry).toMatch(/ask the user to enter/i)
    expect(entry).toMatch(/confirm pairing personally/i)
    expect(entry).toContain('"Allow this tool to send and cancel tasks"')
  })
})

const cursorHeld = { ...REVIEW.jobs[0]!, profile: 'cursor', error: 'PAIR_REVOKED' }
const tickDock = async (d: Awaited<ReturnType<typeof mountRealDock>>, n = 1) => act(async () => {
  await vi.advanceTimersByTimeAsync(n * d.entry.BRIDGE_POLL_MS)
  await settleMicrotasks()
})

it('撤掉最后一份授权时任务还没停完：继续刷新到有结果',async()=>{
  vi.useFakeTimers({now:T0})
  try{
    let reply=liveView({sessionId:SID,...CURSOR_WRITE,...CURSOR_RUN})
    let reads=0
    const dock=await mountRealDock({sessionId:SID,async respond(_id,a){
      if(a.kind==='read')reads++
      return {ok:true,value:reply}
    }})
    cleanups.push(()=>{void dock.dispose()})
    await dock.openModal()
    reply=liveView({sessionId:SID,...CURSOR_RUN})
    await tickDock(dock)
    const state=()=>textOf(dock.dialog().querySelector('.hb-job')!)
    expect(state()).toContain('运行中')
    expect(reads).toBe(2)
    reply=liveView({sessionId:SID,jobs:[cursorHeld]})
    await tickDock(dock)
    expect(state()).toContain('待核实')
    await tickDock(dock)
    expect(reads).toBe(3)
  } finally {vi.useRealTimers()}
})

it('只有 cursor 的任务待核实：不说手动配对断开',()=>{
  const r=renderPanel({...BASE,jobs:[cursorHeld]},'zh')
  expect(textOf(r.host.querySelector('.hb-job')!)).toContain('来自 cursor')
  expect(textOf(r.host.querySelector('.hb-connection-section')!)).not.toMatch(/手动配对已断开|重新配对/)
})

it('授权的回复里工具已经连上：不再提示最后一步',async()=>{
  vi.useFakeTimers({now:T0})
  try{
    const response=(profiles:ProfileRow[])=>liveView({sessionId:SID,canEnrollProfile:true,rememberedProfiles:profiles,profileCount:profiles.length,connectorCliPath:'dsh-bridge.mjs'})
    let reply=response([])
    const dock=await mountRealDock({sessionId:SID,async respond(_id,a){
      if(a.kind==='enroll-profile')reply=response([row('cursor',false,true)])
      return {ok:true,value:reply}
    }})
    cleanups.push(()=>{void dock.dispose()})
    await dock.openModal()
    for(const selector of ['details.hb-details','details.hb-enroll']){
      const d=dock.dialog().querySelector<HTMLDetailsElement>(selector)!
      act(()=>{d.open=true})
    }
    await press(dock.dialog().querySelector<HTMLButtonElement>('.hb-enroll .hb-quick-row button:nth-of-type(3)')!)
    await press(dock.dialog().querySelector<HTMLButtonElement>('.hb-enroll .hb-btn--primary')!)
    await tickDock(dock,2)
    expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toContain('已连接 cursor')
    const connectedNotice=textOf(dock.dialog().querySelector('.hb-feedback')!)
    reply=response([])
    await tickDock(dock)
    expect(textOf(dock.dialog().querySelector('.hb-header .hb-chip')!)).toContain('未连接')
    const revokedNotice=textOf(dock.dialog().querySelector('.hb-feedback')!)
    expect({connectedNotice,revokedNotice}).toEqual({connectedNotice:'',revokedNotice:''})
  } finally {vi.useRealTimers()}
})

it('授权列表不再叫人去别的工具里看任务',()=>{
  const r=renderPanel({...BASE,...CURSOR_WRITE,...CURSOR_RUN,canEnrollProfile:true},'zh')
  expect(textOf(r.host.querySelector('.hb-jobs')!)).toContain('来自 cursor')
  expect(textOf(r.host)).not.toContain('它们发的任务，请到那个工具里查看')
})

it('cursor 干活时，入口按钮的绿点还在',async()=>{
  const reply=liveView({sessionId:SID,...CURSOR_WRITE,...CURSOR_RUN})
  const d=await mountRealDock({sessionId:SID,async respond(){return {ok:true,value:reply}}})
  cleanups.push(()=>{void d.dispose()})
  await d.openModal()
  expect(textOf(d.dialog().querySelector('.hb-header .hb-chip')!)).toContain('已连接 cursor')
  expect(d.trigger().className).toContain('hb-open--live')
})

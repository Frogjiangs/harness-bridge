// @vitest-environment jsdom
/**
 * WORK-140 · v0.5.30: Any-tool panel wording, truthful header status for connected
 * remembered profiles, T3-only preservation, and non-color selected chip styling.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BridgePanel, bridgeStatusSummary, type BridgeView, type PanelAction,
} from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { connectionChip, disconnectGuidanceModel } from '../src/client/panel-jobs.ts'
import { pairActionPlan } from '../src/client/panel/panelActionPlans.ts'
import {
  T0, buttonNamed, enabledLiveView, fieldLabelled, liveView, mountRealDock, press, textOf, typeNative,
} from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SID = 'any-tool-140'
const OTHER_SID = 'other-session-140'
const HAN = /[\u4e00-\u9fff]/u
const cleanups: (() => void)[] = []

type ProfileRow = NonNullable<BridgeView['rememberedProfiles']>[number]

const profileRow = (profile: string, over: Partial<ProfileRow> = {}): ProfileRow => ({
  profile,
  version: 'v'.repeat(22),
  sessionId: SID,
  write: true,
  ...over,
})

function textWithoutLangToggle(root: ParentNode): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const btn of clone.querySelectorAll('[data-hb="lang-toggle"]')) btn.remove()
  return textOf(clone)
}

function mountPanel(initial: BridgeView, impl?: (a: PanelAction) => Promise<BridgeView | void>) {
  let current = initial
  const send = vi.fn(async (a: PanelAction) => (await impl?.(a)) ?? current)
  const close = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (v: BridgeView) => {
    current = v
    act(() => root.render(<BridgePanel view={v} send={send} close={close} />))
  }
  render(initial)
  const dispose = () => {
    act(() => root.unmount())
    host.remove()
  }
  cleanups.push(dispose)
  return { host, send, close, render, dispose }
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

describe('1. 首次使用路径对任何工具成立，中英文同步且保留安全提醒', () => {
  it('面板标题与输入栏按钮提示不带 T3，且加载框架标题同步', async () => {
    const view = liveView({ sessionId: SID, enabled: false })
    const dock = await mountRealDock({
      sessionId: SID,
      async respond() { return { ok: true, value: view } },
    })
    cleanups.push(() => { void dock.dispose() })

    setUiLocale('zh')
    const triggerTipZh = dock.trigger().querySelector('.hb-open-text')?.getAttribute('title') ?? ''
    expect(triggerTipZh).toContain('任务桥接')
    expect(triggerTipZh).not.toContain('T3')

    await dock.openModal()
    expect(textOf(dock.dialog().querySelector('[data-hb="title"]')!)).toBe('任务桥接')

    await press(dock.dialog().querySelector('[data-hb="lang-toggle"]')!)
    const triggerTipEn = dock.trigger().querySelector('.hb-open-text')?.getAttribute('title') ?? ''
    expect(triggerTipEn).toContain('Task Bridge')
    expect(triggerTipEn).not.toContain('T3')
    expect(triggerTipEn).not.toMatch(HAN)
    expect(textOf(dock.dialog().querySelector('[data-hb="title"]')!)).toBe('Task Bridge')
  })

  it('启用表单三步说明与别名提示面向任意工具，举例用 T3、Cursor 等，并保留本人输入 6 位数字', () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const { host, dispose } = mountPanel(liveView({ sessionId: SID, enabled: false }))
      const steps = textOf(host.querySelector('.hb-steps')!)
      const hint = textOf(host.querySelector('.hb-quick-row .hb-hint')!)
      if (locale === 'zh') {
        expect(steps).not.toContain('T3')
        expect(steps).toContain('由你本人输入 6 位数字')
        expect(hint).toBe('给这个会话起个名字（1–32 个字），方便在 T3、Cursor 等工具里认出它。')
      } else {
        expect(steps).not.toContain('T3')
        expect(steps).toMatch(/6-digit code yourself/i)
        expect(hint).toBe('Give this session a name (1–32 characters) so you can recognize it in T3, Cursor, and other tools.')
        // The model menu shows this name in every language.
        const model = '"Flash 1214 · 智能订阅" (Smart Subscription)'
        expect(steps).toContain(model)
        expect(textWithoutLangToggle(host).replace(model, '')).not.toMatch(HAN)
      }
      dispose()
    }
  })

  it('手动配对连接指引、输码区、发送权限勾选框及其解释与配对成功提示均不限定 T3，安全与费用说明不减弱', async () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const enabled = enabledLiveView({ sessionId: SID, connected: false })
      const { host, render, dispose } = mountPanel(enabled, async action => {
        if (action.kind === 'pair' && action.accept) {
          return enabledLiveView({ sessionId: SID, connected: true, allowSend: action.allowSend })
        }
        return enabled
      })

      // 1) Enabled, waiting for manual pairing
      const connSection = textOf(host.querySelector('.hb-connection-section')!)
      if (locale === 'zh') {
        expect(connSection).toContain('连接你的工具')
        expect(connSection).not.toContain('连接到 T3')
        expect(connSection).toContain('说“连上这个 DSH 会话”')
        expect(connSection).toContain('工具会给出 6 位数字，由你本人在这里输入（约 10 分钟有效）')
      } else {
        expect(connSection).toContain('Connect your tool')
        expect(connSection).not.toContain('Connect to T3')
        expect(connSection).toContain('T3, Cursor, etc.')
        expect(connSection).toContain('connect to this DSH session')
        expect(connSection).toMatch(/6-digit code.*yourself/i)
        expect(textWithoutLangToggle(host)).not.toMatch(HAN)
      }

      // 2) Pending pairing prompt (live strict: subscription quota only)
      render(enabledLiveView({
        sessionId: SID,
        connected: false,
        pending: { id: 'pair-140', code: '482913' },
      }))
      const pair = host.querySelector('[data-hb="pair"]')!
      const pairText = textOf(pair)
      expect(pairText).not.toContain('T3')
      if (locale === 'zh') {
        expect(pairText).toContain('工具请求配对')
        expect(pairText).toContain('6 位数字')
        expect(pairText).toContain('不是你发起的请拒绝')
        expect(pairText).toContain('允许这个工具发送和取消任务')
        expect(pairText).toContain('任务只用订阅额度，不扣官方余额')
        expect(pairText).toContain('DSH 里的操作仍由你审批')
      } else {
        expect(pairText).toContain('Tool pairing request')
        expect(pairText).toMatch(/6-digit code.*yourself/i)
        expect(pairText).toMatch(/decline|reject/i)
        expect(pairText).toContain('Allow this tool to send and cancel tasks')
        expect(pairText).toContain('Tasks use subscription quota only; official balance is not billed.')
        expect(pairText).toContain('You still approve actions in DSH')
        expect(textWithoutLangToggle(host)).not.toMatch(HAN)
      }

      // Untrusted scripted input in live mode shows cleared warning without mentioning T3
      const codeInput = host.querySelector<HTMLInputElement>('[data-hb="pair-code-input"]')!
      await typeNative(codeInput, '000000')
      const scriptedStatus = textOf(pair.querySelector('.hb-code-status')!)
      expect(scriptedStatus).not.toContain('T3')
      if (locale === 'en') expect(scriptedStatus).not.toMatch(HAN)

      // 3) Simulation pairing exercises read-only hint, mismatch warning & confirmation end-to-end without forging isTrusted
      const simPending = enabledLiveView({
        sessionId: SID,
        simulation: true,
        provider: 'smart-flash',
        connected: false,
        pending: { id: 'pair-140-sim', code: '482913' },
      })
      render(simPending)
      const simPairText = textOf(host.querySelector('[data-hb="pair"]')!)
      expect(simPairText).toContain(locale === 'zh' ? '这个工具只能查看状态' : 'this tool can only read status')
      const simInput = host.querySelector<HTMLInputElement>('[data-hb="pair-code-input"]')!
      await typeNative(simInput, '000000')
      const mismatchStatus = textOf(host.querySelector('[data-hb="pair"] .hb-code-status')!)
      expect(mismatchStatus).not.toContain('T3')
      expect(mismatchStatus).toMatch(locale === 'zh' ? /拒绝/ : /reject|decline/i)

      await typeNative(simInput, '482913')
      await press(host.querySelector<HTMLInputElement>('[data-hb="pair-allow-send"]')!)
      await press(host.querySelector<HTMLButtonElement>('[data-hb="pair-confirm"]')!)
      const notice = textOf(host.querySelector('.hb-feedback')!)
      expect(notice).not.toContain('T3')
      expect(notice).toContain(locale === 'zh' ? '这个工具可以查看和取消任务' : 'this tool can view and cancel tasks')
      if (locale === 'en') expect(notice).not.toMatch(HAN)

      // 4) Live pairing success notices keep explicit subject & billing words without T3
      const plan = pairActionPlan('pair-140', true, true, true, false)
      const liveBillView = enabledLiveView({ sessionId: SID, connected: true, allowSend: true })
      const doneText = locale === 'zh'
        ? (typeof plan.done === 'function' ? plan.done(liveBillView) : plan.done)
        : (typeof plan.doneEn === 'function' ? plan.doneEn(liveBillView) : (plan.doneEn ?? ''))
      expect(doneText).not.toContain('T3')
      if (locale === 'zh') {
        expect(doneText).toContain('这个工具可以查看、发送和取消任务')
        expect(doneText).toContain('任务只用订阅额度，不扣官方余额')
      } else {
        expect(doneText).toContain('This tool can view, send, and cancel tasks')
        expect(doneText).toContain('Tasks use subscription quota only; official balance is not billed.')
        expect(doneText).not.toMatch(HAN)
      }
      dispose()
    }
  })

  it('无任务、只读连接、手动连接断开仍有任务在跑与断开重连指引不限定 T3', () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      // Empty tasks (paired writable)
      const empty = mountPanel(enabledLiveView({ sessionId: SID, connected: true, allowSend: true, jobs: [] }))
      expect(textOf(empty.host.querySelector('.hb-jobs-section')!)).not.toContain('T3')
      expect(textOf(empty.host.querySelector('.hb-header .hb-chip')!)).not.toContain('T3')
      empty.dispose()

      // Read-only connected
      const ro = mountPanel(enabledLiveView({ sessionId: SID, connected: true, allowSend: false, jobs: [] }))
      const roJobs = textOf(ro.host.querySelector('.hb-jobs-section')!)
      expect(roJobs).not.toContain('T3')
      expect(roJobs).toContain(locale === 'zh' ? '这个工具不能发单' : 'this tool cannot send tasks')
      expect(textOf(ro.host.querySelector('.hb-header .hb-chip')!)).not.toContain('T3')
      ro.dispose()

      // Older tasks hint (>20 jobs) directs user to the tool that sent them
      const manyJobs = Array.from({ length: 22 }, (_, i) => ({
        id: `job-140-${i}`, state: 'completed' as const, updatedAt: T0 - i * 1000,
      }))
      const older = mountPanel(enabledLiveView({ sessionId: SID, connected: true, allowSend: true, jobs: manyJobs }))
      const olderText = textOf(older.host.querySelector('.hb-jobs-section')!)
      expect(olderText).toContain(locale === 'zh' ? '到发出任务的工具里，用任务号查' : 'in the tool that sent them')
      expect(olderText).not.toContain('T3')
      if (locale === 'en') expect(textWithoutLangToggle(older.host)).not.toMatch(HAN)
      older.dispose()

      // Disconnected (manual) with running job
      const running = mountPanel(enabledLiveView({
        sessionId: SID, connected: false, allowSend: true,
        lastLink: { reason: 'client-closed', endedAt: T0 - 5_000 },
        jobs: [{ id: 'job-140', state: 'running', updatedAt: T0 }],
      }))
      const runText = textWithoutLangToggle(running.host)
      expect(textOf(running.host.querySelector('.hb-jobs-section')!)).not.toContain('T3')
      expect(textOf(running.host.querySelector('.hb-header .hb-chip')!)).not.toContain('T3')
      if (locale === 'en') expect(runText).not.toMatch(HAN)
      running.dispose()

      // Disconnect guidance for all manual disconnect causes never hardcodes T3
      for (const cause of ['expired', 'manual', 'revoked', 'link-lost', 'dropped', 'client-closed'] as const) {
        const model = disconnectGuidanceModel({
          live: true, cause, endedAt: T0 - 10_000, now: T0, unfinished: false, needsReview: false,
        })
        expect(model.text).not.toContain('T3')
        if (locale === 'en') expect(model.text).not.toMatch(HAN)
      }
    }
  })
})

describe('2. 只有 T3 能用的功能保留 T3', () => {
  it('并行派活、自己选文件夹、工作会话与「记住 T3」保留 T3', async () => {
    const remembered = enabledLiveView({
      sessionId: SID,
      connected: true,
      allowSend: true,
      remembered: true,
      remember: {
        grant: { sessionId: SID, sessionLabel: 'main-chat', isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
        hasCompletedJob: true,
        eligible: true,
        needsRememberedArg: true,
        t3ConfigSnippet: '{"mcpServers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs","--remembered"]}}}',
      },
      parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: true },
      workers: [{ sessionId: 't3-w1', title: 'worker-1', state: 'idle' }],
      jobs: [],
    })
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const { host, dispose } = mountPanel(remembered)
      const details = host.querySelector<HTMLDetailsElement>('details.hb-details')!
      act(() => { details.open = true })
      await press(host.querySelector<HTMLButtonElement>('[data-hb="manage-toggle"]')!)
      const text = textWithoutLangToggle(host)
      expect(text).toContain(locale === 'zh' ? 'T3 可以同时派多笔' : 'Allow T3 to run parallel tasks')
      expect(text).toContain(locale === 'zh' ? 'T3 可以自己选文件夹' : 'Allow T3 to pick folders')
      expect(text).toContain(locale === 'zh' ? '当前 T3 连接器尚未使用' : 'Your T3 connector is not started with')
      if (locale === 'en') expect(text).not.toMatch(HAN)
      dispose()
    }

    // Worker session panel keeps T3
    setUiLocale('zh')
    const worker = mountPanel(liveView({
      sessionId: 't3-worker-140',
      enabled: false,
      workerOf: { mainSessionId: SID, mainTitle: '主活', state: 'active' },
    }))
    expect(textOf(worker.host)).toContain('T3 工作会话')
  })
})

describe('3. 顶部状态说真话（rememberedProfiles[].connected）', () => {
  it('手动未连接但当前会话有 1 个已授权工具连着时，显示工具名且为绿色 ok；不新增请求', () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const v = enabledLiveView({
        sessionId: SID,
        connected: false,
        allowSend: false,
        rememberedProfiles: [
          profileRow('cursor', { connected: true }),
          profileRow('hermes', { sessionId: OTHER_SID, connected: true }),
          profileRow('codex', { connected: false }),
          profileRow('broken', { sessionId: '', unreadable: true, connected: true }),
        ],
      })
      const { host, send, dispose } = mountPanel(v)
      const chip = host.querySelector('.hb-header .hb-chip')!
      expect(chip.className).toContain('hb-tone--ok')
      expect(textOf(chip)).toBe(locale === 'zh' ? '已连接 cursor' : 'Connected · cursor')
      expect(textOf(chip)).not.toContain('未配对')
      expect(textOf(chip)).not.toContain('Not paired')
      expect(bridgeStatusSummary(v, T0)).toEqual({
        label: locale === 'zh' ? '已连接 cursor' : 'Connected · cursor',
        tone: 'ok',
      })
      expect(send).not.toHaveBeenCalled()
      if (locale === 'en') expect(textWithoutLangToggle(host)).not.toMatch(HAN)
      dispose()
    }
  })

  it('当前会话有多个工具连着时显示数量；手动未启用（enabled:false）时也说真话', () => {
    for (const enabled of [true, false]) {
      for (const locale of ['zh', 'en'] as const) {
        setUiLocale(locale)
        const v = enabledLiveView({
          sessionId: SID,
          enabled,
          alias: enabled ? 'dsh-demo' : '',
          connected: false,
          allowSend: false,
          rememberedProfiles: [
            profileRow('cursor', { connected: true }),
            profileRow('claude-code', { write: false, connected: true }),
            profileRow('pi', { sessionId: OTHER_SID, connected: true }),
          ],
        })
        const summary = bridgeStatusSummary(v, T0)
        expect(summary).toEqual({
          label: locale === 'zh' ? '已连接 2 个工具' : 'Connected · 2 tools',
          tone: 'ok',
        })
      }
    }
  })

  it('当前会话授权了还没连上时说在等谁；断开、待核实等说明不被它盖住', () => {
    const waiting = [profileRow('cursor', { connected: false }), profileRow('hermes', { sessionId: OTHER_SID, connected: false })]
    const two = [...waiting, profileRow('codex', { connected: false })]
    for (const [locale, one, both] of [['zh', '等 cursor 连上', '等 2 个工具连上'], ['en', 'Waiting for cursor', 'Waiting for 2 tools']] as const) {
      setUiLocale(locale)
      for (const enabled of [true, false]) {
        const at = (rows: ProfileRow[], over: Partial<BridgeView> = {}) =>
          bridgeStatusSummary(enabledLiveView({ sessionId: SID, enabled, alias: enabled ? 'dsh-demo' : '', connected: false, allowSend: false, rememberedProfiles: rows, ...over }), T0)
        expect(at(waiting)).toEqual({ label: one, tone: 'muted' })
        expect(at(two)).toEqual({ label: both, tone: 'muted' })
        // One that is connected says more than one that is not.
        expect(at([...waiting, profileRow('codex', { connected: true })]).tone).toBe('ok')
      }
    }
    setUiLocale('zh')
    const lost = enabledLiveView({ sessionId: SID, connected: false, allowSend: false, rememberedProfiles: waiting, lastLink: { reason: 'link-lost', endedAt: T0 - 1000 } } as Partial<BridgeView>)
    const without = { ...lost, rememberedProfiles: [] }
    expect(bridgeStatusSummary(lost, T0)).toEqual(bridgeStatusSummary(without, T0))
  })

  it('订阅线路用不了时，能发任务的工具和 T3 一样先说线路的问题；只能查看的、别的会话的不受影响', () => {
    setUiLocale('zh')
    const meters = {
      密钥无效: { go: { eligible: false, available: false, checkedAt: T0, reason: 'HTTP_401' } },
      限流: { go: { eligible: false, available: false, checkedAt: T0, windows: [{ key: '5h', percent: 50, status: 'rate-limited', resetsAt: new Date(T0 + 600_000).toISOString() }] } },
    }
    for (const [word, lines] of Object.entries(meters)) {
      const at = (over: Partial<BridgeView>) => bridgeStatusSummary(enabledLiveView({
        sessionId: SID, enabled: false, alias: '', connected: false, allowSend: false, route: { availableLines: 0, meters: lines }, ...over } as Partial<BridgeView>), T0)
      const t3 = at({ enabled: true, alias: 'dsh-demo', remembered: true, allowSend: true })
      expect(t3.label).toContain(word)
      for (const connected of [true, false]) expect(at({ rememberedProfiles: [profileRow('cursor', { connected })] })).toEqual(t3)
      expect(at({ rememberedProfiles: [profileRow('cursor', { write: false, connected: true })] })).toEqual({ label: '已连接 cursor', tone: 'ok' })
      expect(at({ rememberedProfiles: [profileRow('cursor', { sessionId: OTHER_SID, connected: true })] })).toEqual({ label: '未连接', tone: 'muted' })
    }
  })

  it('额度用完时，手动配对里不能点的「启用桥接」旁边写着原因', () => {
    setUiLocale('zh')
    const { host, dispose } = mountPanel(enabledLiveView({
      sessionId: SID, enabled: false, alias: '', available: false, reason: 'subscription-exhausted', canEnrollProfile: true,
      route: { availableLines: 0, subscriptionExhausted: true, meters: { go: { eligible: false, available: false, checkedAt: T0, windows: [{ key: '5h', percent: 100, status: 'exhausted', resetsAt: new Date(T0 + 600_000).toISOString() }] } } },
    } as unknown as Partial<BridgeView>))
    const button = host.querySelector<HTMLButtonElement>('[data-hb="enable-submit"]')!
    expect(button.disabled).toBe(true)
    expect(textOf(button.parentElement!)).toContain('额度用完')
    dispose()
  })

  it('仅其他会话已连接、损坏记录或旧宿主无 connected 字段时，回退原状态', () => {
    setUiLocale('zh')
    const cases: Array<{ label: string; rows: ProfileRow[] }> = [
      { label: '只有其他会话连着', rows: [profileRow('hermes', { sessionId: OTHER_SID, connected: true })] },
      { label: '只授权给其他会话，也没连着', rows: [profileRow('hermes', { sessionId: OTHER_SID, connected: false })] },
      { label: '旧宿主没有 connected 字段', rows: [profileRow('cursor')] },
      { label: '当前会话记录已损坏', rows: [profileRow('broken', { sessionId: SID, unreadable: true, connected: true })] },
    ]
    for (const { label, rows } of cases) {
      const v = enabledLiveView({ sessionId: SID, connected: false, allowSend: false, rememberedProfiles: rows })
      expect(bridgeStatusSummary(v, T0), label).toEqual({ label: '未配对', tone: 'muted' })
      const off = enabledLiveView({ sessionId: SID, enabled: false, alias: '', connected: false, allowSend: false, rememberedProfiles: rows })
      expect(bridgeStatusSummary(off, T0), `${label} (disabled)`).toEqual({ label: '未连接', tone: 'muted' })
    }
  })

  it('待确认配对和待核实任务优先于已连接工具提示', () => {
    setUiLocale('zh')
    const rows = [profileRow('cursor', { connected: true })]
    const pending = enabledLiveView({
      sessionId: SID, connected: false, pending: { id: 'p-1', code: '123456' }, rememberedProfiles: rows,
    })
    expect(bridgeStatusSummary(pending, T0)).toEqual({ label: '等你处理 · 待确认配对', tone: 'warn' })

    const review = enabledLiveView({
      sessionId: SID, connected: false, rememberedProfiles: rows,
      jobs: [{ id: 'j-rev', state: 'uncertain', needsReview: true, updatedAt: T0 }],
    })
    expect(bridgeStatusSummary(review, T0)).toEqual({ label: '等你处理 · 1 笔待核实', tone: 'warn' })

    const chip = connectionChip({
      view: enabledLiveView({ sessionId: SID, connected: false, rememberedProfiles: rows }),
      expiredNow: false, cause: 'manual', jobCount: 1, needsReview: false, reviewCount: 0,
      down: undefined, canParallelDispatch: false, flashMissing: false, reconnectWhileBusy: false,
      liveModel: true, live: true, hasLoad: false, unfinished: false,
    })
    expect(chip).toEqual({ label: '已连接 cursor', tone: 'ok' })
  })

  it('已授权工具连着但手动未启用时，入口按钮反映已连接，打开期间按正常周期自动刷新并在关闭后停止', async () => {
    vi.useFakeTimers({ now: T0 })
    try {
      let reads = 0
      const v = enabledLiveView({
        sessionId: SID,
        enabled: false,
        alias: '',
        connected: false,
        allowSend: false,
        rememberedProfiles: [profileRow('cursor', { connected: true })],
      })
      const dock = await mountRealDock({
        sessionId: SID,
        async respond(_id, action) {
          if (action.kind === 'read') reads++
          return { ok: true, value: v }
        },
      })
      cleanups.push(() => { void dock.dispose() })
      await dock.openModal()
      expect(reads).toBe(1)
      expect(textOf(dock.trigger())).toContain('已连接')
      expect(dock.trigger().className).toContain('hb-open--live')
      expect(dock.trigger().className).toContain('hb-open--connected')

      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS) })
      expect(reads).toBe(2)

      await press(dock.dialog().querySelector<HTMLButtonElement>('[data-hb="footer-close"]')!)
      const closedReads = reads
      await act(async () => { await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS * 5) })
      expect(reads).toBe(closedReads)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('4. 常用名按钮选中态在深浅色都清楚且不只靠颜色', () => {
  it('bridge.css 为 .hb-btn--chip[aria-pressed="true"] 定义边框/字重/勾选标记与高对比回退，且遵守 hb- 规范', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
      .map(m => [m[1]!.trim(), m[2]!] as const)
      .filter(([s]) => s.includes('hb-btn--chip') && s.includes('aria-pressed'))

    expect(rules.length).toBeGreaterThanOrEqual(2)
    const base = rules.find(([s]) => /\.hb-btn--chip\[aria-pressed="true"\]$/.test(s))
    expect(base).toBeDefined()
    expect(base![1]).toMatch(/font-weight:\s*600/)
    expect(base![1]).toMatch(/box-shadow:|border/)
    expect(base![1]).toMatch(/background:/)
    expect(base![1]).toMatch(/color:\s*var\(--hb-fg\)/)
    expect(base![1]).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|!important|url\(/i)

    const marker = rules.find(([s]) => s.includes('::before'))
    expect(marker).toBeDefined()
    expect(marker![1]).toMatch(/content:\s*""/)
    expect(marker![1]).toMatch(/border/)

    // Forced-colors high-contrast fallback exists
    const forcedBlock = css.match(/@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\n\}/g)?.join('\n') ?? ''
    expect(forcedBlock).toContain('.hb-btn--chip[aria-pressed="true"]')
  })

  it('点击常用名按钮正确切换 aria-pressed，选中项唯一且与输入框同步', async () => {
    setUiLocale('zh')
    const { host } = mountPanel(enabledLiveView({ sessionId: SID, canEnrollProfile: true }))
    const enroll = host.querySelector<HTMLDetailsElement>('.hb-enroll')!
    act(() => { enroll.open = true })
    const chips = () => [...enroll.querySelectorAll<HTMLButtonElement>('.hb-quick-row .hb-btn--chip')]
    expect(chips().map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'false', 'false'])

    await press(buttonNamed(enroll, 'cursor'))
    expect(chips().map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
      ['claude-code', 'false'],
      ['codex', 'false'],
      ['cursor', 'true'],
      ['hermes', 'false'],
      ['pi', 'false'],
    ])

    await press(buttonNamed(enroll, 'codex'))
    expect(chips().filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent)).toEqual(['codex'])
    expect(fieldLabelled(enroll, '工具名称').value).toBe('codex')
  })
})

describe('5. 面板按钮与标题文案在 MCP 提示、CLI 与文档中逐字一致', () => {
  it('src/mcp.ts、src/health-report.ts、src/cli-i18n.ts、docs/LIVE-BRIDGE.md 与 README.md 引用的面板文案与实际渲染逐字相同', () => {
    const readRendered = (locale: 'zh' | 'en') => {
      setUiLocale(locale)
      const { host, dispose } = mountPanel(enabledLiveView({
        sessionId: SID,
        connected: false,
        pending: { id: 'pair-sync-140', code: '482913' },
      }))
      const title = textOf(host.querySelector('[data-hb="title"]')!)
      const pairTitle = textOf(host.querySelector('[data-hb="pair"] .hb-section-title')!)
      const allowSend = textOf(host.querySelector('[data-hb="pair-allow-send"]')!.closest('label')!)
      dispose()
      return { title, pairTitle, allowSend }
    }

    const zh = readRendered('zh')
    const en = readRendered('en')

    const readSrc = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8')
    const mcp = readSrc('src/mcp.ts')
    const health = readSrc('src/health-report.ts')
    const cliI18n = readSrc('src/cli-i18n.ts')
    // The public repository keeps English in LIVE-BRIDGE.md and Chinese in LIVE-BRIDGE.zh-CN.md.
    const bilingual = existsSync(resolve(process.cwd(), 'docs/LIVE-BRIDGE.zh-CN.md'))
    const docs = (bilingual ? ['docs/LIVE-BRIDGE.zh-CN.md'] : ['docs/LIVE-BRIDGE.md', 'README.md']).map(name => [name, readSrc(name)] as const)

    // Backend & CLI prompts must quote the exact rendered allow-send checkbox label (ZH & EN)
    const [, readOnlyZh = '', readOnlyEn = ''] = mcp.match(/READ_ONLY:\s*\['([^']+)',\s*'([^']+)'/) ?? []
    expect(readOnlyZh).toContain(`「${zh.allowSend}」`)
    expect(readOnlyEn).toContain(`"${en.allowSend}"`)

    const confirmCodeLine = health.match(/confirmCode:\s*'([^']+)'/)?.[1] ?? ''
    expect(confirmCodeLine).toContain(`「${zh.allowSend}」`)
    expect(cliI18n).toContain(`'${confirmCodeLine}'`)

    const confirmEntry = cliI18n.slice(cliI18n.indexOf(`'${confirmCodeLine}'`), cliI18n.indexOf(`'${confirmCodeLine}'`) + 520)
    expect(confirmEntry).toContain(`"${en.allowSend}"`)

    // Shipped docs must quote the exact rendered pairing heading & allow-send checkbox label
    for (const [name, doc] of docs) {
      expect(doc, name).toContain(`「${zh.pairTitle}」`)
      expect(doc, name).toContain(`「${zh.allowSend}」`)
    }

    // No stale old T3 panel button/title labels left in any of the 5 files
    const stale = [
      `T3 ${zh.title}`, 'T3 请求配对', '允许 T3 发送和取消任务',
      `T3 ${en.title}`, 'T3 pairing request', 'Allow T3 to send and cancel',
    ]
    for (const [name, text] of [
      ['src/mcp.ts', mcp], ['src/health-report.ts', health], ['src/cli-i18n.ts', cliI18n], ...docs,
    ] as const) {
      for (const old of stale) expect(text, `${name} still contains ${old}`).not.toContain(old)
    }
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getUiLocale, LOCALE_STORAGE_KEY, localize, resetUiLocaleForTest, setUiLocale,
  subscribeUiLocale, t, toggleUiLocale,
} from '../src/client/i18n.ts'
import {
  METER_REASONS, PANEL_ERRORS, SESSION_REASONS, describeError, jobError, meterReason,
  notSaved, redact, sessionReason, UNCONFIRMED,
} from '../src/client/panel-errors.ts'
import {
  batchOutcomeNotice, cleanupText, disconnectGuidanceModel, jobMeta, parallelNow,
  type BridgeJob,
} from '../src/client/panel-jobs.ts'
import { formatRecovery, meterModel, summarizeFolded, summarizeMoreAccounts, waitText } from '../src/client/panel-meters.ts'
import { buildTraceModel, classifyError, ERROR_CATALOG, formatDuration, traceErrorLabel } from '../src/client/trace-model.ts'

const now = Date.UTC(2026, 11, 27, 12)
/** DSH 的模型菜单在英文界面也写「智能订阅」，叫人去选时要照它的真名写。 */
const english = (value: unknown) => expect(JSON.stringify(value).replaceAll('Flash 1214 · 智能订阅', '')).not.toMatch(/[\u4e00-\u9fff]/u)

afterEach(() => {
  resetUiLocaleForTest()
  vi.unstubAllGlobals()
})

describe('UI locale', () => {
  it('prefers an explicit choice, storage, the bridge attribute and then the page language', () => {
    const root = { lang: '', getAttribute: vi.fn().mockReturnValue(null) }
    const storage = { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() }
    vi.stubGlobal('document', { documentElement: root })
    vi.stubGlobal('localStorage', storage)
    expect(getUiLocale()).toBe('zh')
    root.lang = 'EN-US'
    expect(getUiLocale()).toBe('en')
    root.getAttribute.mockReturnValue('zh')
    expect(getUiLocale()).toBe('zh')
    expect(root.getAttribute).toHaveBeenCalledWith('data-hb-lang')
    storage.getItem.mockReturnValue('en')
    expect(getUiLocale()).toBe('en')
    const changed = vi.fn()
    const unsubscribe = subscribeUiLocale(changed)
    expect(toggleUiLocale()).toBe('zh')
    expect(storage.setItem).toHaveBeenCalledWith(LOCALE_STORAGE_KEY, 'zh')
    expect(getUiLocale()).toBe('zh')
    unsubscribe()
    setUiLocale('en')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(t('甲', 'A')).toBe('A')
    expect(localize('已完成', 'zh')).toBe('已完成')
  })

  it('keeps working without browser globals and when storage throws', () => {
    vi.stubGlobal('document', undefined)
    vi.stubGlobal('localStorage', undefined)
    expect(getUiLocale()).toBe('zh')
    const fail = () => { throw new Error('disabled') }
    vi.stubGlobal('localStorage', { getItem: fail, setItem: fail })
    expect(localize('  已完成。 ')).toBe('  已完成。 ')
    setUiLocale('en')
    expect(localize('  $42.00 ')).toBe('  $42.00 ')
    expect(localize('已完成')).toBe('Completed')
    expect(toggleUiLocale()).toBe('zh')
    expect(formatDuration(61_000)).toBe('1 分 1 秒')
  })
})

describe('English panel models', () => {
  it('translates all public labels and guidance while preserving error flags and codes', () => {
    setUiLocale('en')
    for (const [code, spec] of ERROR_CATALOG) {
      const fact = classifyError(code)
      expect(fact?.code).toBe(code)
      expect(fact?.timeout).toBe(spec.timeout === true)
      expect(fact?.preExec).toBe(spec.preExec === true)
      expect(traceErrorLabel(code)).toBe(fact?.label)
      english(fact)
    }
    for (const code of SESSION_REASONS.keys()) english(sessionReason(code, true, false))
    for (const code of PANEL_ERRORS.keys()) english(jobError(code))
    for (const code of METER_REASONS.keys()) english(meterReason(code))
    for (const code of ['not-simulation-route', 'simulation-unverified']) {
      for (const live of [true, false]) for (const missing of [true, false]) english(sessionReason(code, live, missing))
    }
    expect(describeError('STale_REVIEW')).toContain('connection changed')
    expect(notSaved(UNCONFIRMED)).toBe('Result unconfirmed. Refresh to verify.')
    expect(redact('https://example.test bearer dummy /home/example/path')).toBe('[link redacted] [secret redacted] [user dir]/path')
  })

  it.each([
    ['剩余 13%', 'Remaining 13%'],
    ['剩不到 $1', '< $1 left'],
    ['本周 · 12:23 重置', 'Weekly · Resets 12:23'],
    ['本月 · 约 7 分钟后恢复', 'Monthly · resets in ~7m'],
    ['自动选路 · 上次 Go · 主号', 'Auto route · Last Go · Primary'],
    ['固定线路 · 备用号', 'Pinned · Backup'],
    ['Go · 3 个账号', 'Go · 3 accounts'],
    ['另 2 个账号', '2 more accounts'],
    ['都可用 · 最少剩 7%', 'All available · min 7% left'],
    ['1/3 已用完 · 2 个待更新', '1/3 exhausted · 2 stale'],
    ['暂不可用 · 待更新', 'Unavailable · Stale'],
    ['1/5 额度用完 · 1 个额度用完、1 个没读到用量、2 个暂不可用、1 个未更新、1 个找不到模型、1 个密钥无效',
      '1/5 exhausted · 1 exhausted, 1 unread, 2 unavailable, 1 stale, 1 with missing models, 1 with invalid keys'],
    ['任务里不能带 DSH 会话引用，本次未提交。请删除引用，保留原会话设置再提交。',
      'Jobs can’t include DSH session references, so nothing was submitted. Remove the reference, keep the original session settings, and submit again.'],
    ['排队 1 分 2 秒 · 执行 2.5 秒', 'Queued 1m 2s · Ran 2.5s'],
    ['12/25 12:34:56 提交。已完成', 'Submitted 12/25 12:34:56. Completed'],
    ['确认 12/25 12:34:56 提交的这笔（x-2）已停止？只解除暂停，不会重发原任务。', 'Confirm job (x-2) submitted 12/25 12:34:56 has stopped? Only lifts the pause — never resends.'],
    ['没改成：密钥失效。', 'Could not save: Invalid key.'],
    ['任务 demo-1 时间线详情', 'Timeline details for job demo-1'],
    ['展开排队中的 12 笔任务', 'Show 12 queued jobs'],
    ['在最近 20 条里查找（Ctrl+F）', 'Search the latest 20 jobs (Ctrl+F)'],
    ['已输入 3/6 位。', '3/6 digits entered.'],
    ['已授权 · 可用 ¥4.23', 'Authorized · Available ¥4.23'],
  ])('%s', (zh, en) => {
    expect(localize(zh, 'zh')).toBe(zh)
    expect(localize(zh, 'en')).toBe(en)
  })

  it('keeps reading and warning counts after translation', () => {
    setUiLocale('en')
    const meter = meterModel('go', {
      eligible: true, checkedAt: now, windows: [{ key: 'week', percent: 21, resetsAt: new Date(now + 300_000).toISOString() }],
      purchasedUsd: 2, balanceCny: 10,
    }, true, now)
    english(meter)
    expect(meter.rows[0]).toMatchObject({ label: 'Weekly', value: '79%', srPrefix: 'Remaining ' })
    expect(formatRecovery(now + 60_000, now)).toMatch(/^resets ~/)
    const unread = meterModel('go', { readFailed: true }, true, now)
    expect(summarizeFolded([unread, unread])?.text).toBe('2 unread')
    expect(summarizeMoreAccounts([meter])?.text).toBe('All available · min 79% left')
    expect(summarizeMoreAccounts([
      { ...meter, usable: false },
      { ...meter, stale: true, usable: true },
      { ...meter, usable: false, status: { text: 'Quota exhausted', tone: 'warn' } },
      { ...unread, usable: false },
    ])).toEqual({ text: '1 exhausted, 1 unavailable, 1 unread, 1 stale', tone: 'warn' })
    for (const reason of ['capacity', 'quota_check', 'session_busy', 'worker_slot', 'quota_reset', 'rate_limited']) {
      english(waitText({ reason, since: now - 1500, route: 'go' }, now, 2))
    }
  })

  it('translates notices and disconnect guidance with or without times', () => {
    setUiLocale('en')
    expect(jobMeta({ state: 'completed' } as BridgeJob)?.label).toBe('Completed')
    english(parallelNow(8, 3))
    english(cleanupText({ archived: 2, skipped: { running: 1, review: 2 } }))
    for (const hasBinding of [true, false]) {
      english(batchOutcomeNotice({ ok: 1, held: 1, more: 0, lastError: '密钥无效' }, 4, hasBinding))
    }
    for (const cause of ['expired', 'manual', 'revoked', 'link-lost', 'dropped', 'client-closed', 'ended-after-complete', null] as const) {
      for (const live of [true, false]) for (const endedAt of [now - 1000, undefined]) {
        english(disconnectGuidanceModel({ live, cause, endedAt, now, unfinished: false, needsReview: false }))
      }
    }
  })

  it('translates the timeline and switches back without reloading the module', () => {
    setUiLocale('en')
    expect(formatDuration(3_661_000)).toBe('1h 1m 1s')
    for (const state of ['queued', 'running', 'completed', 'failed', 'cancelled', 'cancelling', 'uncertain', 'timeout', 'unknown']) {
      for (const phases of [[], ['queued', 'running', 'first-output', 'cancelling', state], ['queued', 'running', state]]) {
        const steps = phases.map((phase, index) => ({ phase, at: now + index * 1100 }))
        const trace = buildTraceModel({ id: 'example', state, steps }, now + 10_000)
        expect(trace).not.toBeNull()
        english(trace)
      }
    }
    setUiLocale('zh')
    expect(traceErrorLabel('HTTP_401')).toBe('密钥无效')
    expect(jobMeta({ state: 'completed' } as BridgeJob)?.label).toBe('已完成')
  })
})

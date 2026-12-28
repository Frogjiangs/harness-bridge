// @vitest-environment jsdom
/** WORK-168 · v0.5.48 UI tests for item 1 (ClientConnectCard locations) and item 8 (batch review session count & tool name). */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { ClientConnectCard } from '../src/client/panel/ClientConnectCard.tsx'
import { batchOutcome, batchOutcomeNotice } from '../src/client/panel-jobs.ts'
import type { BridgeView } from '../src/client/remote.ts'
import { T0, buttonNamed, enabledLiveView, mountRealDock, press, textOf } from './suites/first-run/harness.tsx'

const han = /\p{Script=Han}/u
const binding = 'binding-168'
type Job = BridgeView['jobs'][number]

afterEach(() => { resetUiLocaleForTest() })

function mainJob(id: string, profile?: string, extra: Partial<Job> = {}): Job {
  return {
    id, state: 'uncertain', needsReview: true, startedAt: T0, updatedAt: T0,
    ...(profile ? { profile } : {}),
    ...extra,
  }
}

function workerJob(id: string, sessionId: string, extra: Partial<Job> = {}): Job {
  return {
    id, state: 'uncertain', needsReview: true, startedAt: T0, updatedAt: T0,
    worker: true, sessionId,
    ...extra,
  }
}

function makeView(jobs: Job[], workers: NonNullable<BridgeView['workers']> = []): BridgeView {
  return enabledLiveView({
    simulation: true, provider: 'smart-flash', connected: true, allowSend: true,
    reviewBatch: binding, jobs, workers,
  })
}

describe('1. 面板连接卡显示更新后的配置位置', () => {
  it('Void 显示 ~/.void-editor/mcp.json，Windows 版 Claude Desktop 显示新版数据目录', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    onTestFinished(() => { act(() => root.unmount()); host.remove() })

    act(() => root.render(createElement(ClientConnectCard, {
      locale: 'zh',
      connectorCliPath: 'C:\\Users\\demo\\.dsh\\connector\\current\\dsh-bridge.mjs',
      connectorNodePath: 'C:\\Users\\demo\\node.exe',
    })))

    const select = host.querySelector<HTMLSelectElement>('select')!
    const pick = (id: string) => act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(select, id)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const shown = () => [...host.querySelectorAll('[data-hb-client="target"] .hb-id')].map(el => el.textContent)

    pick('void')
    expect(shown()).toContain('~/.void-editor/mcp.json')
    expect(shown()).toContain('%APPDATA%\\void\\mcp_servers.json')

    pick('claude-desktop')
    expect(shown()).toEqual([
      '%LOCALAPPDATA%\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude_desktop_config.json',
      '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
      '%APPDATA%\\Claude\\claude_desktop_config.json',
    ])

    pick('amp')
    expect(shown()).toContain('~/.config/amp/settings.jsonc')
  })
})

describe('8. 面板批量核实：数对会话数，写出工具名（T3 自己的不写）', () => {
  it.each(['zh', 'en'] as const)('同一会话两笔任务（T3 与 cursor）算 1 个会话，只给 cursor 写工具名（%s）', async locale => {
    setUiLocale(locale)
    const t3 = mainJob('own-168-0001')
    const cur = mainJob('cur-168-0002', 'cursor')
    let current = makeView([t3, cur])
    const dock = await mountRealDock({
      sessionId: current.sessionId,
      async respond(_, action) {
        if (action.kind === 'read') return { ok: true, value: current }
        if (action.kind !== 'reconcile-batch') throw Error(`unexpected ${action.kind}`)
        const { ids } = action
        current = makeView(current.jobs.map(j => ids.includes(j.id) ? { ...j, needsReview: false, reviewed: true } : j))
        return { ok: true, value: { ...current, reviewResults: ids.map(id => ({ id, state: 'released' as const })) } }
      },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dialog = dock.dialog()

    await press(buttonNamed(dialog, locale === 'zh' ? '批量核实…' : 'Review all…'))
    const box = dialog.querySelector('[role="group"].hb-batch-confirm')!
    expect(box).not.toBeNull()

    // Check list rows: T3 has no tool name; cursor shows tool name
    const items = [...box.querySelectorAll('li')].map(li => textOf(li))
    expect(items).toHaveLength(2)
    expect(items[0]).not.toMatch(/来自|From|T3|cursor/i)
    expect(items[1]).toContain(locale === 'zh' ? '来自 cursor' : 'From cursor')

    // Check button counts 1 session (NOT 2!)
    const confirmLabel = locale === 'zh' ? '解除 1 个会话的暂停' : 'Resume 1 session'
    const btn = buttonNamed(box, confirmLabel)
    expect(btn.disabled).toBe(false)
    expect(textOf(box)).not.toMatch(/2 个会话|2 sessions/)
    if (locale === 'en') expect(box.textContent).not.toMatch(han)

    // Submit and verify outcome notice counts 1 session
    await press(btn)
    const notice = textOf(dialog.querySelector('.hb-feedback .hb-notice')!)
    if (locale === 'zh') {
      expect(notice).toContain('已放开 1 个会话')
      expect(notice).not.toContain('2 个会话')
    } else {
      expect(notice).toContain('Resumed 1 session')
      expect(notice).not.toContain('2 sessions')
      expect(notice).not.toMatch(han)
    }
  })

  it('同会话 2 笔 + 1 个工作会话 = 2 个会话；其余暂停会话也按去重会话计数；同会话部分跳过按 1 个会话报结果', async () => {
    setUiLocale('zh')
    const t3 = mainJob('t3-main-1')
    const cur = mainJob('cur-main-2', 'cursor')
    const w1 = workerJob('w1-job-1', 'worker-1')
    const w2a = workerJob('w2-job-1', 'worker-2', { backgroundActive: true })
    const w2b = workerJob('w2-job-2', 'worker-2', { backgroundActive: true })
    const workers = [
      { sessionId: 'worker-1', title: '工作一', state: 'review' as const },
      { sessionId: 'worker-2', title: '工作二', state: 'review' as const },
    ]
    let current = makeView([t3, cur, w1, w2a, w2b], workers)
    const dock = await mountRealDock({
      sessionId: current.sessionId,
      async respond(_, action) {
        if (action.kind === 'read') return { ok: true, value: current }
        if (action.kind !== 'reconcile-batch') throw Error(`unexpected ${action.kind}`)
        // t3 released, cur held (same main session), w1 released -> 1/2 sessions resumed, 1 skipped
        return {
          ok: true,
          value: {
            ...makeView([
              { ...t3, needsReview: false, reviewed: true },
              cur,
              { ...w1, needsReview: false, reviewed: true },
              w2a,
              w2b,
            ], workers),
            reviewResults: [
              { id: t3.id, state: 'released' as const },
              { id: cur.id, state: 'held' as const },
              { id: w1.id, state: 'released' as const },
            ],
          },
        }
      },
    })
    onTestFinished(() => dock.dispose())
    await dock.openModal()
    const dialog = dock.dialog()

    await press(buttonNamed(dialog, '批量核实…'))
    const box = dialog.querySelector('[role="group"].hb-batch-confirm')!
    // 3 ready tasks across 2 distinct sessions (main + worker-1)
    const btn = buttonNamed(box, '解除 2 个会话的暂停')
    // 2 remaining paused tasks in 1 distinct session (worker-2) -> "1 个会话仍会暂停。" (NOT 2!)
    expect(textOf(box)).toContain('1 个会话仍会暂停。')

    await press(btn)
    const notice = textOf(dialog.querySelector('.hb-feedback .hb-notice')!)
    expect(notice).toContain('已放开 1/2 个会话')
    expect(notice).toContain('1 个仍暂停')
    expect(notice).toContain('状态有变，跳过 1 个')
  })
})

it('名单打开后同一会话又来一笔待核实：说清会话仍会暂停，不说能解除', async () => {
  setUiLocale('zh')
  let current = makeView([mainJob('main-0001'), mainJob('main-0002', 'cursor')])
  const dock = await mountRealDock({ sessionId: current.sessionId, async respond() { return { ok: true, value: current } } })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await press(buttonNamed(dialog, '批量核实…'))
  current = makeView([mainJob('main-0001'), mainJob('main-0002', 'cursor'), mainJob('main-0003', 'codex')])
  await press([...dialog.querySelectorAll('button')].find(b => /刷新/.test(b.textContent + (b.getAttribute('aria-label') ?? '')))!)
  const box = dialog.querySelector('[role="group"].hb-batch-confirm')!
  expect(textOf(box)).toContain('1 个会话仍会暂停。')
  expect(textOf(box)).not.toContain('解除 1 个会话的暂停')
  expect(buttonNamed(box, '核实名单里的任务').disabled).toBe(false)
})

it('同一会话一笔放开、另一笔已在别处核实：算放开；没核实完的照旧报暂停', () => {
  const before = makeView([mainJob('a'), mainJob('b', 'cursor')])
  const targets = ['a', 'b'].map(id => ({ id, sessionId: before.sessionId, place: '', started: '' }))
  const say = (second: Partial<Job>) => batchOutcomeNotice(batchOutcome({
    ...makeView([mainJob('a', undefined, { needsReview: false, reviewed: true }), mainJob('b', 'cursor', second)]),
    reviewResults: [{ id: 'a', state: 'released' }, { id: 'b', state: 'held' }],
  }, before, targets)!, 1, true).text
  expect(say({ needsReview: false, reviewed: true })).toContain('已放开 1 个会话')
  expect(say({})).toContain('1 个仍暂停')
})

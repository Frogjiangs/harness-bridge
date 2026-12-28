// How the panel shows tasks sent by separately remembered tools (`--profile`): whose they are, and how to stop them.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { BridgePanel, bridgeStatusSummary, type BridgeJob, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { projectJobs } from '../src/client/panel-jobs.ts'
import { parseView } from '../src/client/remote.ts'

const sid = 'main-146', han = /\p{Script=Han}/u, T0 = Date.UTC(2026, 11, 28, 4)
const cleanup: (() => unknown)[] = []
afterEach(async () => { resetUiLocaleForTest(); while (cleanup.length) await cleanup.pop()!() })

const base: BridgeView = {
  sessionId: sid, simulation: false, available: true, enabled: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
  alias: 'demo', connected: false, allowSend: false, jobs: [],
}
let n = 0
const job = (over: Partial<BridgeJob>): BridgeJob => ({ id: `task-${++n}-0123456789`, state: 'running', updatedAt: T0, startedAt: T0, needsReview: false, sessionId: sid, ...over })
function html(over: Partial<BridgeView>, locale: 'zh' | 'en' = 'zh') {
  const view = { ...base, ...over }
  setUiLocale(locale)
  return renderToStaticMarkup(createElement(BridgePanel, { view, close() {}, send: async () => view }))
}
const plain = (text: string) => text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const rows = (text: string) => [...(text.match(/<ul class="hb-jobs">.*?<\/ul>/s)?.[0] ?? '').matchAll(/<li class="hb-job".*?<\/li>/gs)].map(m => m[0])

test('146: the parsed view keeps the tool’s name, drops one that is none, and invents none', () => {
  const parse = (profile: unknown) => parseView({ ...base, jobs: [{ ...job({}), profile }] }, sid).jobs[0]!
  assert.equal(parse('cursor').profile, 'cursor')
  for (const bad of ['', 'Cursor', 'a b', '../x', 'x'.repeat(33), 7, null, {}, ['cursor'], '来自']) {
    const got = parse(bad)
    assert.ok(!('profile' in got), JSON.stringify(bad))
    assert.equal(got.state, 'running', 'the task itself stays')
  }
  // An older host never says.
  assert.ok(!('profile' in parseView({ ...base, jobs: [job({})] }, sid).jobs[0]!))
})

test('146: a tool’s task names it and T3’s row is unchanged', () => {
  const own = job({}), tool = { ...job({}), profile: 'cursor' }
  for (const [locale, label] of [['zh', '来自 cursor'], ['en', 'From cursor']] as const) {
    const alone = rows(html({ jobs: [own] }, locale)), both = rows(html({ jobs: [own, tool] }, locale))
    assert.equal(both.length, 2)
    assert.equal(both[0]!.replace(/_R_\w+?_|«\w+»|:r\w+:/gi, ''), alone[0]!.replace(/_R_\w+?_|«\w+»|:r\w+:/gi, ''))
    assert.ok(plain(both[1]!).includes(label), plain(both[1]!))
    assert.ok(!plain(both[0]!).includes('cursor'))
    if (locale === 'en') assert.doesNotMatch(both.join(), han)
  }
  // Where T3's work sessions are listed too, it still says which session this one runs in.
  const worker = job({ worker: true, sessionId: 'w1', title: 'Fix login' })
  assert.ok(plain(rows(html({ jobs: [worker, tool] }))[1]!).includes('来自 cursor · 本会话'))
  assert.ok(plain(rows(html({ jobs: [worker, tool] }, 'en'))[1]!).includes('From cursor · This session'))
})

test('146: another tool’s task does not change what the panel says of T3’s own connection', () => {
  // T3 enabled here but never paired. Cursor sent one, and is no longer connected.
  for (const state of ['completed', 'failed', 'running'] as const) {
    const jobs = [{ ...job({ state, ...(state === 'failed' ? { error: 'TURN_FAILED' } : {}) }), profile: 'cursor' }]
    const [none, some] = [html({}), html({ jobs })].map(text => text.match(/<section class="[^"]*hb-connection-section[^"]*".*?<\/section>/s)![0])
    assert.equal(plain(some!), plain(none!), state)
    assert.equal(bridgeStatusSummary({ ...base, jobs }).label, bridgeStatusSummary(base).label, state)
  }
})

test('146: the tool’s name can be searched for', () => {
  const view = { ...base, jobs: [job({}), { ...job({}), profile: 'cursor' }, { ...job({}), profile: 'codex' }] }
  const found = projectJobs({ view, parallel: undefined, find: 'curs', showQueue: false, showAll: false, focusedJob: undefined, confirmingId: undefined, openTraces: [] })
  assert.deepEqual([...found.matches!], [view.jobs[1]!.id])
})

test('146: a task to check looks as before, once, with the tool’s name added', () => {
  const held = job({ state: 'uncertain', error: 'PAIR_REVOKED', needsReview: true, mainReview: true })
  const strip = (text: string) => text.replace(/_R_\w+?_|«\w+»|:r\w+:/gi, '')
  const before = rows(html({ enabled: false, alias: '', jobs: [held] })), after = rows(html({ enabled: false, alias: '', jobs: [{ ...held, profile: 'cursor' }] }))
  assert.equal(after.length, 1)
  assert.ok(plain(after[0]!).includes('来自 cursor'))
  assert.equal(strip(after[0]!).replace(/<span class="hb-job-place" data-hb="job-tool">.*?<\/span><\/span>/s, ''), strip(before[0]!))
  assert.match(after[0]!, /已停止，继续会话…/)
})

// The real panel in a DOM.
async function open(first: BridgeView, send: (a: PanelAction) => Promise<BridgeView>) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true }
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')
  const page = dom.window.document, root = createRoot(page.getElementById('root')!)
  cleanup.push(() => {
    act(() => root.unmount())
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  })
  const show = (view: BridgeView) => act(() => root.render(createElement(BridgePanel, {
    view, close() {}, send: async action => { const next = await send(action); show(next); return next },
  })))
  show(first)
  return { page, press: (el: HTMLElement) => act(async () => { el.click(); await delay(0) }) }
}

test('146: Cancel on a tool’s row sends that task’s number, and the row then says what the host confirmed', async () => {
  setUiLocale('zh')
  const mine = { ...job({}), profile: 'cursor' }, theirs = { ...job({}), profile: 'codex' }, own = job({})
  const sent: PanelAction[] = [], view = { ...base, jobs: [own, mine, theirs] }
  const p = await open(view, async action => {
    sent.push(action)
    return { ...view, jobs: [own, { ...mine, state: 'cancelled' }, theirs] }
  })
  const line = () => [...p.page.querySelectorAll<HTMLElement>('.hb-job')].find(li => li.textContent!.includes('来自 cursor'))!
  await p.press([...line().querySelectorAll('button')].find(b => b.textContent === '取消')!)
  assert.match(line().textContent!, /确定取消这个任务？/)
  assert.deepEqual(sent, [], 'asked first')
  await p.press(line().querySelector<HTMLElement>('.hb-btn--danger')!)
  assert.deepEqual(sent, [{ kind: 'cancel', id: mine.id }])
  assert.match(line().textContent!, /已取消（运行时已确认）。/)
  assert.equal(p.page.querySelectorAll('.hb-job-act').length, 2, 'the others can still be cancelled')
})

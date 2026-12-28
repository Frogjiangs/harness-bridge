// @vitest-environment jsdom
/** v0.5.46, panel side: the tools this computer has come first, without the owner's choice, text, focus or clicks ever being disturbed. */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIENT_CONNECT_CATALOG } from '../src/client-catalog.ts'
import { COMMON_NAMES, installedOrder, quickNames, type InstalledClient } from '../src/client-installed.ts'
import { COMMON_CLIENTS } from '../src/client-search.ts'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { disableLabel, disableNames, disableReach } from '../src/client/panel-jobs.ts'
import { disableActionPlan } from '../src/client/panel/panelActionPlans.ts'
import { buttonNamed, liveView, loadClientEntry, mountRealDock, openManage, press, textOf, typeNative, type MountedDock } from './suites/first-run/harness.tsx'

const SID = 'r6-first-run-session', han = /\p{Script=Han}/u
const CLI = '/opt/Bridge Tools/dsh-bridge.mjs', NODE = '/opt/node/bin/node'
type Row = NonNullable<BridgeView['rememberedProfiles']>[number]
const row = (profile: string, over: Partial<Row> = {}): Row =>
  ({ profile, sessionId: SID, write: true, unreadable: false, version: 'v'.repeat(22), ...over }) as Row

let dock: MountedDock | undefined
beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 28) }) })
afterEach(async () => {
  await dock?.dispose()
  dock = undefined
  vi.useRealTimers()
  document.body.replaceChildren()
  localStorage.clear()
  resetUiLocaleForTest()
})
/** What a browser reports when something slides under a resting mouse, and when the mouse itself moves there. */
const slideUnder = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
const pointAt = (el: Element) => { slideUnder(el); act(() => { el.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })) }) }
/** Lets the browser say that a card opened, and everything that follows from it. */
const settle = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

type Answer = readonly InstalledClient[] | undefined
/** What is put into or taken out of the card from here on, other than the word beside a name. */
function movesOf(card: Element) {
  const seen: string[] = []
  const other = (node: Node) => !(node instanceof Element && node.classList.contains('hb-client-state'))
  const watch = new MutationObserver(list => record(list))
  const record = (list: MutationRecord[]) => {
    for (const { target, addedNodes, removedNodes } of list) {
      if ([...addedNodes, ...removedNodes].some(other)) seen.push((target as Element).className || target.nodeName)
    }
  }
  watch.observe(card, { childList: true, subtree: true })
  return () => { record(watch.takeRecords()); return seen }
}
/** The real panel, its host answering a look with `scan`. Without one, it is a host from before 0.5.46. */
async function panel(scan?: () => Answer | Promise<Answer>, over: Partial<BridgeView> = {}, config?: (action: PanelAction) => unknown) {
  const view = liveView({
    enabled: true, alias: 'here-0123456789abcdef', canEnrollProfile: true, canWriteConfig: true, connectorCliPath: CLI, connectorNodePath: NODE,
    ...(scan ? { canScanClients: true } : {}), ...over,
  } as Partial<BridgeView>)
  const d = dock = await mountRealDock({
    sessionId: SID,
    respond: async (_id, action) => {
      if (action.kind === 'client-config') return { ok: true, value: { ...view, clientConfig: config!(action) } }
      if (action.kind !== 'client-scan') return { ok: true, value: view }
      if (!scan) return { ok: false, error: 'INVALID_PAYLOAD' }
      return { ok: true, value: { ...view, installedClients: await scan() } }
    },
  })
  await d.openModal()
  await settle()
  const all = <T extends Element>(selector: string) => [...d.container.querySelectorAll<T>(selector)]
  const one = <T extends Element>(selector: string) => {
    const hit = d.container.querySelector<T>(selector)
    if (!hit) throw Error('missing ' + selector)
    return hit
  }
  const connect = '[data-hb="client-connect"]', enroll = '.hb-enroll'
  const toggle = async (selector: string, open: boolean) => { one<HTMLDetailsElement>(selector).open = open; await settle() }
  return {
    d, one, toggle, connect, enroll,
    search: () => one<HTMLInputElement>('[data-hb-client="search"]'),
    picks: () => all<HTMLInputElement>('[data-hb-client="picks"] input'),
    labels: () => all('[data-hb-client="picks"] label').map(textOf),
    groups: () => all('[data-hb-client="picks"] [role="radiogroup"]').map(g => [d.container.ownerDocument.getElementById(g.getAttribute('aria-labelledby')!)!.textContent, values([...g.querySelectorAll('input')])]),
    status: () => textOf(one('.hb-client-status')),
    select: () => one<HTMLSelectElement>(connect + ' select'),
    chips: () => all<HTMLButtonElement>(enroll + ' .hb-btn--chip'),
    name: () => one<HTMLInputElement>(enroll + ' input.hb-input'),
    hint: () => d.container.querySelector('[data-hb-client="state"]')?.textContent,
    asked: (kind = 'client-scan') => d.calls.filter(c => c.action.kind === kind).length,
  }
}
const values = (list: { value: string }[]) => list.map(x => x.value)
const three: InstalledClient[] = [{ id: 'kiro', state: 'installed' }, { id: 'codex', state: 'configured' }, { id: 'hermes', state: 'outdated' }]

describe('the card for connecting a tool', () => {
  it('stays exactly as it was when nothing is found, the look fails or the host cannot tell', async () => {
    const shown: string[] = []
    for (const scan of [undefined, () => [], () => undefined, () => { throw Error('EACCES: /home/someone') }, () => 'broken' as never]) {
      const p = await panel(scan)
      await p.toggle(p.connect, true)
      await p.toggle(p.enroll, true)
      expect(p.asked()).toBe(scan ? 2 : 0)
      expect([p.status(), values(p.picks())]).toEqual(['常用工具', [...COMMON_CLIENTS]])
      expect(p.chips().map(c => c.textContent)).toEqual([...COMMON_NAMES])
      expect(p.d.container.querySelector('[role="alert"]')).toBeNull()
      expect(textOf(p.d.container)).not.toMatch(/本机已装|EACCES/)
      // React numbers its ids per mount, and the host's name for the radio group with them.
      shown.push(p.one(p.connect).outerHTML.replace(/[_«]r_?\w+[_»]/g, 'ID') + p.one(p.enroll).outerHTML.replace(/[_«]r_?\w+[_»]/g, 'ID'))
      await p.d.dispose()
    }
    expect(new Set(shown).size).toBe(1)
  })

  it('puts one found tool first and says it is installed here', async () => {
    const p = await panel(() => [{ id: 'cursor', state: 'installed' }])
    await p.toggle(p.connect, true)
    expect(p.status()).toBe('本机已装（找到 1 款）')
    expect(values(p.picks())).toEqual(['cursor', ...COMMON_CLIENTS.filter(id => id !== 'cursor')])
    expect(p.labels()[0]).toBe('Cursor')
    // Each list goes by its own name: what is not installed is not announced as installed.
    expect(p.groups()).toEqual([['本机已装（找到 1 款）', ['cursor']], ['其他常用工具', COMMON_CLIENTS.filter(id => id !== 'cursor')]])
    expect(new Set(p.picks().map(x => x.name)).size).toBe(1)
    expect(p.select().querySelector('optgroup')!.label).toBe('本机已装')
    expect(new Set(values([...p.select().options])).size).toBe(CLIENT_CONNECT_CATALOG.length)
    expect(p.select().options).toHaveLength(CLIENT_CONNECT_CATALOG.length)
  })

  it('names what is already set up or points to an old place, in the list, under it and in a search', async () => {
    const p = await panel(() => three)
    await p.toggle(p.connect, true)
    expect(p.labels().slice(0, 3)).toEqual(['Codex CLI，已配置', 'NousResearch Hermes Agent，要更新', 'Kiro'])
    expect([...p.select().querySelector('optgroup')!.children].map(o => o.textContent)).toEqual(['Codex CLI · 已配置', 'NousResearch Hermes Agent · 要更新', 'Kiro'])
    const pick = (id: string) => press(p.picks().find(x => x.value === id)!)
    expect(p.hint()).toBeUndefined()
    await pick('codex')
    expect(p.hint()).toBe('Codex CLI 已配置好桥接，不用再加一次。')
    await pick('hermes')
    expect(p.hint()).toContain('还指向旧位置')
    await pick('kiro')
    expect(p.hint()).toBeUndefined()
    await typeNative(p.search(), 'kiro')
    expect(p.labels()).toEqual(['Kiro，已装'])
  })

  it('breaks no line of the command inside an option or a short name, only in a path', async () => {
    const p = await panel(() => [{ id: 'claude-code', state: 'installed' }], { connectorCliPath: '/opt/a-folder-with-a-name-that-is-much-too-long/dsh-bridge.mjs' })
    await p.toggle(p.connect, true)
    await press(p.picks()[0]!)
    const pre = p.one(p.connect + ' pre'), whole = [...pre.querySelectorAll('span')]
    expect(whole.every(s => s.style.whiteSpace === 'nowrap')).toBe(true)
    expect(whole.map(textOf).slice(0, 3)).toEqual(['dsh-bridge.mjs', '--client', 'claude-code'])
    expect(pre.textContent).toMatch(/a-folder-with-a-name-that-is-much-too-long\/dsh-bridge\.mjs' init --client claude-code/)
  })

  it('takes every tool there is, without repeating one', async () => {
    const p = await panel(() => CLIENT_CONNECT_CATALOG.map(c => ({ id: c.id, state: 'installed' as const })))
    await p.toggle(p.connect, true)
    expect(values(p.picks())).toEqual(installedOrder(CLIENT_CONNECT_CATALOG.map(c => ({ id: c.id, state: 'installed' }))))
    expect(new Set(values(p.picks())).size).toBe(CLIENT_CONNECT_CATALOG.length)
    expect(p.d.container.querySelector('.hb-client-rest')).toBeNull()
    expect(p.select().querySelectorAll('optgroup')).toHaveLength(1)
  })

  it('leaves the choice, the text, the focus and every place alone when the answer comes late', async () => {
    const late = Promise.withResolvers<Answer>()
    const p = await panel(() => late.promise)
    await p.toggle(p.connect, true)
    expect(values(p.picks())).toEqual([...COMMON_CLIENTS])
    const chosen = p.picks().find(x => x.value === 'cursor')!
    await press(chosen)
    chosen.focus()
    const command = p.one(p.connect + ' pre').textContent
    expect(command).toContain('--client cursor')
    const text = () => p.one(p.connect).cloneNode(true) as Element
    const without = (card: Element) => { card.querySelectorAll('.hb-client-state').forEach(e => e.remove()); return textOf(card).replace(/ · (?:已配置|要更新|已装)/g, '') }
    const before = without(text()), moved = movesOf(p.one(p.connect))
    late.resolve([...three, { id: 'cursor', state: 'configured' }])
    await settle()
    // Chromium drops the focus from a control that is moved; jsdom does not, so what counts is that none was.
    expect(moved()).toEqual([])
    expect(without(text())).toBe(before)
    expect(values(p.picks())).toEqual([...COMMON_CLIENTS])
    expect(p.labels()).toEqual(expect.arrayContaining(['Codex CLI，已配置', 'Cursor，已配置']))
    expect([...p.select().options].find(o => o.value === 'kiro')!.textContent).toBe('Kiro · 已装')
    expect(p.hint()).toBeUndefined()
    expect([p.select().value, p.one(p.connect + ' pre').textContent, chosen.checked, chosen.isConnected]).toEqual(['cursor', command, true, true])
    expect(document.activeElement).toBe(chosen)
    // The line about a tool belongs to the choice, and the new order to the next opening.
    await press(p.picks().find(x => x.value === 'codex')!)
    expect(p.hint()).toBe('Codex CLI 已配置好桥接，不用再加一次。')
    await p.toggle(p.connect, false)
    await p.toggle(p.connect, true)
    expect(values(p.picks()).slice(0, 4)).toEqual(['codex', 'cursor', 'hermes', 'kiro'])
  })

  it('moves no name from under a mouse that is about to click it, unless the mouse only rests there or is at the title', async () => {
    for (const how of ['moves', 'rests', 'title'] as const) {
      const late = Promise.withResolvers<Answer>()
      const p = await panel(() => late.promise)
      await p.toggle(p.connect, true)
      const first = p.picks()[0]!.closest('label')!
      if (how === 'rests') slideUnder(first)
      else pointAt(how === 'moves' ? first : p.one(p.connect + ' > summary'))
      late.resolve(three)
      await settle()
      expect(values(p.picks()).slice(0, 3), how).toEqual(how === 'moves' ? COMMON_CLIENTS.slice(0, 3) : ['codex', 'hermes', 'kiro'])
      expect(p.labels()).toContain('Codex CLI，已配置')
      await p.toggle(p.connect, false)
      await p.toggle(p.connect, true)
      expect(values(p.picks()).slice(0, 3)).toEqual(['codex', 'hermes', 'kiro'])
      await p.d.dispose()
    }
  })

  it('does not change what a search shows, or the text being typed', async () => {
    const late = Promise.withResolvers<Answer>()
    const p = await panel(() => late.promise)
    await p.toggle(p.connect, true)
    p.search().focus()
    await typeNative(p.search(), 'claw')
    const found = values(p.picks())
    late.resolve(three)
    await settle()
    expect([p.search().value, values(p.picks()), document.activeElement === p.search()]).toEqual(['claw', found, true])
    await typeNative(p.search(), '')
    expect([p.status(), values(p.picks())]).toEqual(['常用工具', [...COMMON_CLIENTS]])
  })
})

describe('when it looks', () => {
  it('once per opening, never with the refresh, and never twice at a time', async () => {
    const { BRIDGE_POLL_MS } = await loadClientEntry()
    const slow = [Promise.withResolvers<Answer>()]
    const p = await panel(() => slow.at(-1)!.promise)
    await settle(BRIDGE_POLL_MS * 3)
    expect(p.asked()).toBe(0)
    await p.toggle(p.connect, true)
    const reads = p.asked('read')
    await settle(BRIDGE_POLL_MS * 5)
    expect(p.asked()).toBe(1)
    expect(p.asked('read')).toBeGreaterThanOrEqual(reads + 4)
    // Still looking: the other card gets the same answer.
    await p.toggle(p.enroll, true)
    expect(p.asked()).toBe(1)
    slow[0]!.resolve(three)
    await settle(BRIDGE_POLL_MS * 3)
    expect(p.asked()).toBe(1)
    expect(p.chips()[0]!.textContent).toBe('codex，已配置')
    await p.toggle(p.connect, false)
    expect(p.asked()).toBe(1)
    slow.push(Promise.withResolvers<Answer>())
    await p.toggle(p.connect, true)
    expect(p.asked()).toBe(2)
    // What was known stays while it looks again, and when that fails.
    expect(p.status()).toBe('本机已装（找到 3 款）')
    slow[1]!.reject(Error('gone'))
    await settle()
    expect(p.status()).toBe('本机已装（找到 3 款）')
  })

  it('as soon as a tool has access, for its row says whether it is set up, and still not with the refresh', async () => {
    const { BRIDGE_POLL_MS } = await loadClientEntry()
    const p = await panel(() => [{ id: 'cursor', state: 'configured' }], { rememberedProfiles: [row('cursor')] })
    expect(p.asked()).toBe(1)
    expect(textOf(p.one('[data-hb-tool="cursor"] .hb-tool-setup > summary'))).toMatch(/^设置 cursor.*已配置$/)
    await settle(BRIDGE_POLL_MS * 5)
    expect(p.asked()).toBe(1)
    await p.d.dispose()
    // Nothing listed or nothing to ask: the panel opens without a look.
    expect((await panel(() => three)).asked()).toBe(0)
    await dock!.dispose()
    expect((await panel(undefined, { rememberedProfiles: [row('cursor')] })).asked()).toBe(0)
  })

  it('other buttons work while it looks', async () => {
    const p = await panel(() => new Promise(() => {}), { rememberedProfiles: [row('cursor')] })
    await p.toggle(p.connect, true)
    expect(p.asked()).toBe(1)
    await openManage(p.d.dialog())
    await press(buttonNamed(p.d.dialog(), '停用并撤销全部授权'))
    await press(buttonNamed(p.d.dialog(), '确认停用'))
    expect(p.asked('disable')).toBe(1)
  })

  it('a tool set up right here says so at once, and undoing it takes that back', async () => {
    const p = await panel(() => [{ id: 'cursor', state: 'installed' }], {}, action => {
      const { op } = action as Extract<PanelAction, { kind: 'client-config' }>
      const base = { client: 'cursor', path: '~/.cursor/mcp.json' }
      return op === 'preview' ? { ...base, status: 'preview', mode: 'add', fileExists: false, snippet: '{}', token: 'a'.repeat(22) }
        : op === 'write' ? { ...base, status: 'written', mode: 'add', undoToken: 'b'.repeat(22) }
        : { ...base, status: 'undone', mode: 'add' }
    })
    await p.toggle(p.connect, true)
    await press(p.picks()[0]!)
    for (const [op, label] of [['preview', 'Cursor'], ['confirm', 'Cursor，已配置'], ['undo', 'Cursor']] as const) {
      await press(p.one<HTMLButtonElement>(`${p.connect} [data-hb-config="${op}"]`))
      await settle()
      expect(p.labels()[0], op).toBe(label)
    }
    expect(p.asked()).toBe(1)
  })

  it('an answer that set out before something was written or undone here does not take that back', async () => {
    const slow: PromiseWithResolvers<Answer>[] = []
    const p = await panel(() => { slow.push(Promise.withResolvers<Answer>()); return slow.at(-1)!.promise }, {}, action => {
      const { op } = action as Extract<PanelAction, { kind: 'client-config' }>
      const base = { client: 'cursor', path: '~/.cursor/mcp.json', mode: 'update' }
      return op === 'preview' ? { ...base, status: 'preview', fileExists: true, snippet: '{}', token: 'a'.repeat(22) }
        : op === 'write' ? { ...base, status: 'written', undoToken: 'b'.repeat(22) } : { ...base, status: 'undone' }
    })
    const look = async (state: InstalledClient['state']) => { slow.at(-1)!.resolve([{ id: 'cursor', state }]); await settle() }
    const click = async (op: string) => { await press(p.one<HTMLButtonElement>(`${p.connect} [data-hb-config="${op}"]`)); await settle() }
    await p.toggle(p.connect, true)
    await look('outdated')
    await press(p.picks()[0]!)
    await click('preview')
    await p.toggle(p.enroll, true)
    await click('confirm')
    await look('outdated')
    expect(p.labels()[0]).toBe('Cursor，已配置')
    await p.toggle(p.enroll, false)
    await p.toggle(p.enroll, true)
    await click('undo')
    await look('configured')
    expect(p.labels()[0]).toBe('Cursor，要更新')
    // The next look knows better.
    await p.toggle(p.enroll, false)
    await p.toggle(p.enroll, true)
    await look('check')
    expect([p.asked(), p.labels()[0]]).toEqual([4, 'Cursor，需检查'])
  })
})

describe('the five names offered in the form for a new tool', () => {
  it('installed first, filled up from the usual ones, always five', () => {
    const of = (ids: string[], saved: string[] = [], keep?: string) => quickNames(ids.map(id => ({ id, state: 'installed' }) as InstalledClient), saved, keep)
    expect(of([])).toEqual(COMMON_NAMES)
    expect(of(['pi'])).toEqual(['pi', 'claude-code', 'codex', 'cursor', 'hermes'])
    expect(of(['kiro', 'cursor'])).toEqual(['cursor', 'kiro', 'claude-code', 'codex', 'hermes'])
    expect(of(['t3'])).toEqual(COMMON_NAMES)
    // The access is called "claude", the tool "claude-code": one button, by the name in use.
    expect(of(['claude-code'], ['claude'])).toEqual(['claude', 'codex', 'cursor', 'hermes', 'pi'])
    const many = of(CLIENT_CONNECT_CATALOG.map(c => c.id))
    expect([many.length, new Set(many).size, many.includes('t3')]).toEqual([5, 5, false])
    expect(of(['kiro', 'zed', 'crush', 'goose', 'qoder'], [], 'pi')).toContain('pi')
  })

  it('keeps the names, the text and the focused button where they are when the answer comes late', async () => {
    const found: InstalledClient[] = (['kiro', 'zed', 'crush', 'goose', 'qoder'] as const).map(id => ({ id, state: 'installed' }))
    for (const use of ['point', 'press', 'focus', 'type'] as const) {
      const late = Promise.withResolvers<Answer>()
      const p = await panel(() => late.promise)
      await p.toggle(p.enroll, true)
      const pi = p.chips().find(c => c.textContent === 'pi')!
      if (use === 'type') { p.name().focus(); await typeNative(p.name(), 'my-tool') } else if (use === 'point') pointAt(pi)
      else {
        act(() => pi.focus())
        if (use === 'press') await press(pi)
      }
      const before = document.activeElement, moved = movesOf(p.one(p.enroll))
      late.resolve([...found, { id: 'pi', state: 'configured' }])
      await settle()
      expect(moved(), use).toEqual([])
      expect(p.chips().map(c => c.textContent), use).toEqual(COMMON_NAMES.map(name => name === 'pi' ? 'pi，已配置' : name))
      expect(document.activeElement, use).toBe(before)
      expect(p.name().value).toBe(use === 'type' ? 'my-tool' : use === 'press' ? 'pi' : '')
      if (use === 'press') expect(pi.getAttribute('aria-pressed')).toBe('true')
      await p.toggle(p.enroll, false)
      await p.toggle(p.enroll, true)
      const names = p.chips().map(c => c.textContent!.split('，')[0])
      expect([names.length, names.includes('pi'), names.includes('cursor')]).toEqual([5, true, false])
      await p.d.dispose()
    }
  })
})

describe('switching off says what it takes', () => {
  const view = (over: Partial<BridgeView>) => liveView({ enabled: true, alias: 'here', ...over })
  const grant = (isCurrentSession: boolean, more = {}) => ({ remember: { grant: { isCurrentSession }, ...more } }) as Partial<BridgeView>
  it.each([
    ['nothing saved', {}, '停用桥接', 'Disable bridge', ''],
    ['T3, here', { remembered: true }, '停用并撤销全部授权', 'Disable and revoke all access', 'T3'],
    ['T3, elsewhere', grant(false), '停用桥接', 'Disable bridge', ''],
    ['T3, here but not in use', grant(true), '停用桥接', 'Disable bridge', ''],
    ['tools, while T3 is here but not in use', { ...grant(true), rememberedProfiles: [row('codex')] }, '停用并撤销其他工具的授权', 'Disable and revoke other tools', 'codex'],
    ['tools, and what is left of T3 when it was already revoked', { ...grant(true, { cleanupPending: true }), rememberedProfiles: [row('codex')] }, '停用并撤销全部授权', 'Disable and revoke all access', 'codex'],
    ['tools of any chat', { rememberedProfiles: [row('codex'), row('cursor', { sessionId: 'other' })] }, '停用并撤销全部授权', 'Disable and revoke all access', 'codex、cursor（其他会话）'],
    ['tools, while T3 belongs elsewhere', { ...grant(false), rememberedProfiles: [row('codex')] }, '停用并撤销其他工具的授权', 'Disable and revoke other tools', 'codex'],
    ['tools an older host only counts', { otherProfiles: true }, '停用并撤销全部授权', 'Disable and revoke all access', '本机所有单独授权的工具'],
  ] as const)('%s', (_, over, zh, en, names) => {
    const v = view(over as Partial<BridgeView>), reach = disableReach(v)
    expect([disableLabel(v, 'zh'), disableLabel(v, 'en')]).toEqual([zh, en])
    expect(disableNames(reach, v.sessionId, 'zh')).toBe(names)
    expect(disableNames(reach, v.sessionId, 'en')).not.toMatch(han)
  })

  const full = (isCurrentSession: boolean) => ({ sessionId: isCurrentSession ? SID : 'other', isCurrentSession, write: true, rememberedAt: Date.UTC(2026, 11, 27) })
  const remember = (over = {}) => ({ hasCompletedJob: true, eligible: true, needsRememberedArg: false, ...over })
  const here = { remembered: true, remember: remember({ grant: full(true) }) }, away = { remember: remember({ grant: full(false) }) }
  const codex = { profileCount: 1, rememberedProfiles: [row('codex')] }
  const T3_HERE = 'T3 的授权保留，要去掉请用「撤销记住本机」。', T3_AWAY = 'T3 在另一会话的授权保留。'
  const DAMAGED = 'T3 的授权记录已损坏，可能没有撤销。请重新启用桥接，在「管理连接」里核对后点「清除旧记录」。'
  const LEFT = '本机授权记录未清除。请在重启 DSH 前重试撤销，并核对任务状态。'
  const tools = (names: string, t3 = '') => `已停用本会话的桥接，并撤销了这些工具的授权：${names}。${t3}请核对在途任务的结果。`
  // What the owner saw, what the host then answered, and what the panel says of it.
  it.each([
    ['T3 and a tool, all gone', { ...here, ...codex }, remember(), tools('T3、codex')],
    ['T3 moved to another chat meanwhile', { ...here, ...codex }, away.remember, tools('codex', T3_AWAY)],
    ['T3 elsewhere, revoked there meanwhile', { ...away, ...codex }, remember(), tools('codex')],
    ['T3 elsewhere, still so', { ...away, ...codex }, away.remember, tools('codex', T3_AWAY)],
    ['a damaged record of T3', { ...here, ...codex }, remember({ unreadableRecord: true }), tools('codex', DAMAGED)],
    ['T3 stopped, its record left', { ...here, ...codex }, remember({ grant: full(true), cleanupPending: true }), tools('codex', LEFT)],
    ['T3 here but not in use', { remember: remember({ grant: full(true) }) }, remember({ grant: full(true) }), '已停用本会话的桥接。' + T3_HERE],
    ['only T3, moved meanwhile', here, away.remember, '已停用本会话的桥接。' + T3_AWAY],
    ['only T3, damaged', here, remember({ unreadableRecord: true }), '已停用本会话的桥接。' + DAMAGED],
    ['only T3, gone', here, remember(), '已停用桥接并撤销本机授权。请先核对已有输出；重新启用后请在 T3 重新手动配对。'],
  ] as const)('the result goes by the host\'s answer: %s', async (_, seen, left, text) => {
    const v = view(seen as unknown as Partial<BridgeView>), plan = disableActionPlan(disableReach(v), SID)
    const after = view({ enabled: false, alias: '', remember: left } as Partial<BridgeView>)
    expect(plan.check!(after)).toBe(true)
    expect((plan.done as (v: BridgeView) => string)(after)).toBe(text)
    const en = (plan.doneEn as (v: BridgeView) => string)(after)
    expect(en).not.toMatch(han)
    expect(/revoked for: T3|revoked device grant/.test(en)).toBe(/授权：T3|并撤销本机授权/.test(text))
    expect(/T3 keeps/.test(en)).toBe(/T3 .*保留/.test(text))
  })

  it.each([['with a tool', codex, '停用并撤销其他工具的授权'], ['alone', {}, '停用桥接']] as const)('asks first, and says that T3 stays and how to remove it: %s', async (_, more, label) => {
    const p = await panel(() => [], { remember: remember({ grant: full(true) }), ...more } as Partial<BridgeView>)
    await openManage(p.d.dialog())
    await press(buttonNamed(p.d.dialog(), label))
    expect(textOf(p.one('.hb-manage-confirm'))).toContain(T3_HERE)
    expect(buttonNamed(p.d.dialog(), '撤销记住本机').disabled).toBe(false)
    await press(buttonNamed(p.d.dialog(), '确认停用'))
    expect(p.asked('disable')).toBe(1)
  })

  it('lists the names before the owner confirms, and Cancel sends nothing', async () => {
    const p = await panel(() => [], { remembered: true, rememberedProfiles: [row('codex'), row('cursor', { sessionId: 'other' })] })
    await openManage(p.d.dialog())
    await press(buttonNamed(p.d.dialog(), '停用并撤销全部授权'))
    expect(textOf(p.one('[data-hb="disable-names"]'))).toBe('T3、codex、cursor（其他会话）')
    await press(buttonNamed(p.d.dialog(), '取消'))
    expect(p.asked('disable')).toBe(0)
  })
})

it('English has no Chinese left in either card', async () => {
  setUiLocale('en')
  const p = await panel(() => [...three, { id: 'cursor', state: 'check' }])
  await p.toggle(p.connect, true)
  await p.toggle(p.enroll, true)
  expect(p.status()).toBe('Installed on this computer (4 found)')
  expect(p.labels()[0]).toBe('Codex CLI, Set up')
  expect(p.chips()[0]!.textContent).toBe('codex, Set up')
  for (const id of ['codex', 'hermes', 'cursor', 'kiro']) {
    await press(p.picks().find(x => x.value === id)!)
    expect(textOf(p.one(p.connect)), id).not.toMatch(han)
  }
  expect(textOf(p.one(p.enroll))).not.toMatch(han)
})

// After a tool is given access, the owner can see whether it is connected: on its row, and under the command.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { parseAction, parseView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { grantScope } from '../src/grant-scope.ts'
import { connectLocal } from '../src/local-link.ts'
import { devicePipe, deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'

const sid = 'main-136', other = 'side-136'
const han = /\p{Script=Han}/u
type Row = NonNullable<BridgeView['rememberedProfiles']>[number]
const read: PanelAction = { kind: 'read' }
const ask = (profile: string, allowSend = false): PanelAction => ({ kind: 'enroll-profile', profile, allowSend })
const rowOf = (view: BridgeView, profile: string) => view.rememberedProfiles?.find(r => r.profile === profile)
function revoke(view: BridgeView, profile: string): PanelAction {
  const row = rowOf(view, profile)
  assert.ok(row, profile)
  return { kind: 'revoke-profile', profile, mode: row.unreadable ? 'cleanup' : 'revoke', version: row.version }
}
/** Every readable row must say it outright: true or false, never left out. */
const states = (view: BridgeView) => Object.fromEntries((view.rememberedProfiles ?? []).map(r => [r.profile, 'connected' in r ? r.connected : 'absent']))

const cleanup: (() => unknown)[] = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

function folder() {
  const home = mkdtempSync(join(tmpdir(), 'hb136-')), dir = join(home, 'state', 'harness-bridge')
  mkdirSync(dir, { recursive: true })
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return { home, dir }
}

// Real host, journal, records and encrypted local pipes. No task may run here.
async function desktop(dir: string, store: { busyTimeoutMs?: number } = {}) {
  const ctx = new Context(), services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const port: DesktopPort = {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    agent: {
      inspect: id => ({ available: id === sid || id === other, busy: false, provider: 'fixture', model: 'fixture' }),
      async run() { throw Error('A connection check must never start a task') },
    },
  }
  const db = new JobStore(join(dir, LIVE_JOBS_SQLITE), store)
  const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir })
  let open = true
  const close = async () => {
    if (!open) return
    open = false
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  cleanup.push(close)
  await host.restored
  const control = async (action: unknown, id = sid) =>
    parseView(JSON.parse(JSON.stringify(await host.control(id, parseAction(action)))), id)
  function client(profile: string) {
    const c = createSubscriptionClient(parseSubscriptionArgs(['--remembered', '--profile', profile]), dir)
    cleanup.push(() => c.close())
    return c
  }
  /** The state once the host has seen the pipe change: only a closed pipe takes a moment to arrive. */
  async function becomes(profile: string, want: boolean) {
    const end = Date.now() + 4000
    let view = await control(read)
    while (rowOf(view, profile)?.connected !== want && Date.now() < end) { await delay(20); view = await control(read) }
    assert.equal(rowOf(view, profile)?.connected, want, profile)
    return view
  }
  return { control, client, becomes, close }
}
const paired = async (c: ReturnType<Awaited<ReturnType<typeof desktop>>['client']>) =>
  (await c.handle({ kind: 'connection' }) as { paired: boolean }).paired

test('136: a row says whether its own tool is connected right now, and nothing about any other', async () => {
  const { dir } = folder()
  saveDevice(dir, other, true, { profile: 'hermes' })
  saveDevice(dir, sid, true, { profile: 'broken' })
  writeFileSync(deviceRecordPath(dir, 'broken'), '{')
  const h = await desktop(dir)
  const saved = await h.control(ask('cursor'))
  assert.deepEqual(states(saved), { broken: 'absent', cursor: false, hermes: false })

  const cursor = h.client('cursor'), hermes = h.client('hermes')
  assert.equal(await paired(cursor), true)
  const view = await h.control(read)
  assert.deepEqual(states(view), { broken: 'absent', cursor: true, hermes: false })
  // Only the flag is new. What the connection is known by stays with the host.
  assert.deepEqual(Object.keys(rowOf(view, 'cursor')!).sort(), ['connected', 'profile', 'sessionId', 'version', 'write'])
  for (const name of ['cursor', 'hermes']) {
    const device = loadDevice(dir, name)!
    for (const secret of [device.id, device.key.toString('base64url'), device.key.toString('hex')]) assert.ok(!JSON.stringify(view).includes(secret))
  }

  // Two processes of one tool: it is connected until the last one goes.
  const second = h.client('cursor')
  assert.deepEqual([await paired(second), await paired(hermes)], [true, true])
  cursor.close()
  await delay(100)
  assert.deepEqual(states(await h.control(read)), { broken: 'absent', cursor: true, hermes: true })
  second.close()
  assert.deepEqual(states(await h.becomes('cursor', false)), { broken: 'absent', cursor: false, hermes: true })
  // The list is the computer's, so another session's panel says the same.
  assert.deepEqual(states(await h.control(read, other)), { broken: 'absent', cursor: false, hermes: true })
  // After a restart nobody is connected until the tool calls again.
  await h.close()
  const again = await desktop(dir)
  assert.deepEqual(states(await again.control(read)), { broken: 'absent', cursor: false, hermes: false })
})

test('136: revoked, replaced, damaged or switched off, it is never still shown as connected', async () => {
  const { dir } = folder(), h = await desktop(dir)
  const link = async (profile: string) => {
    const view = await h.control(ask(profile, true)), c = h.client(profile)
    assert.equal(await paired(c), true)
    assert.equal(rowOf(await h.control(read), profile)!.connected, true)
    return { view, c }
  }
  const cursor = await link('cursor'), codex = await link('codex')
  assert.deepEqual(states(await h.control(revoke(cursor.view, 'cursor'))), { codex: true })
  assert.deepEqual(states(await h.control(ask('cursor'))), { codex: true, cursor: false }, 'a new grant does not inherit the old connection')
  assert.equal(await paired(codex.c), true)

  // The very next read, before any watcher or timer has looked at the disk.
  saveDevice(dir, sid, true, { profile: 'codex', replace: true })
  assert.deepEqual(states(await h.control(read)), { codex: false, cursor: false })
  const pi = await link('pi')
  writeFileSync(deviceRecordPath(dir, 'pi'), '{')
  assert.deepEqual(states(await h.control(read)), { codex: false, cursor: false, pi: 'absent' })
  assert.equal(await paired(pi.c), false)
  assert.deepEqual(states(await h.control(revoke(await h.control(read), 'pi'))), { codex: false, cursor: false })

  await link('hermes')
  assert.deepEqual(states(await h.control({ kind: 'disable' })), {})
  assert.deepEqual(states(await h.control(read)), {})
})

test('136: a pipe opened while the journal is locked is not called connected until the tool can really use it', async () => {
  const { dir } = folder(), file = join(dir, LIVE_JOBS_SQLITE)
  const device = saveDevice(dir, sid, true, { profile: 'cursor' })
  // A job left running makes recovery write, and so wait for the lock.
  const scope = grantScope({ hostId: 'local', direction: 'in', grantId: device.id, bindingId: sid }), seed = new JobStore(file)
  seed.transition(scope, seed.create(scope, 'left', 'left').job.id, ['queued'], 'running', { sessionId: sid })
  seed.close()
  const lock = new DatabaseSync(file)
  cleanup.push(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const h = await desktop(dir, { busyTimeoutMs: 120 })
  const pipe = await connectLocal({ name: devicePipe(device), deviceKey: device.key, onCode() {}, timeoutMs: 3000 })
  cleanup.push(() => pipe.close())
  assert.deepEqual(states(await h.control(read)), { cursor: false })
  await assert.rejects(pipe.request({ kind: 'health' }, 2000), /JOURNAL_BUSY/)
  pipe.close()
  lock.exec('ROLLBACK')
  assert.equal(await paired(h.client('cursor')), true)
  assert.deepEqual(states(await h.control(read)), { cursor: true })
})

const view: BridgeView = {
  sessionId: sid, simulation: false, available: true, enabled: true, busy: false, model: 'flash-1214', provider: 'smart-flash-live',
  alias: 'demo', connected: false, allowSend: false, jobs: [], canEnrollProfile: true,
}
const good: Row = { profile: 'cursor', version: 'c'.repeat(22), sessionId: sid, write: true }

test('136: the parsed view keeps the flag as it was sent, refuses anything else and invents none', () => {
  const parse = (row: unknown) => parseView({ ...view, rememberedProfiles: [row] }, sid).rememberedProfiles!
  for (const connected of [true, false]) assert.deepEqual(parse({ ...good, connected, peers: ['p'], path: 'C:\\x' }), [{ ...good, connected }])
  assert.equal('connected' in parse(good)[0]!, false, 'an older host never says')
  for (const connected of ['true', 1, 0, null, {}, []]) {
    assert.throws(() => parse({ ...good, connected }), { code: 'harness-bridge/invalid-view' }, JSON.stringify(connected))
  }
})

function render(rows: Row[], locale: 'zh' | 'en', over: Partial<BridgeView> = {}) {
  const next = { ...view, ...over, rememberedProfiles: rows }
  setUiLocale(locale)
  try { return renderToStaticMarkup(createElement(BridgePanel, { view: next, close() {}, send: async () => next })) }
  finally { resetUiLocaleForTest() }
}
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const listed = (html: string) => [...(html.match(/<ul class="[^"]*hb-profiles[^"]*">.*?<\/ul>/s)?.[0] ?? '').matchAll(/<li .*?<\/li>/gs)]
  .map(m => plain(m[0].replace(/<details .*<\/details>/s, '')))

test('136: each row shows the state in words, calmly, and an older host shows none', () => {
  const rows: Row[] = [{ ...good, connected: true }, { ...good, profile: 'hermes', write: false, connected: false },
    { ...good, profile: 'pi', sessionId: '', write: false, unreadable: true, connected: true }, { ...good, profile: 'old' }]
  assert.deepEqual(listed(render(rows, 'zh')), ['cursor 可发单 已连接 当前会话 撤销', 'hermes 只能查看 等它连上 当前会话 撤销', 'pi 记录已损坏 清理', 'old 可发单 当前会话 撤销'])
  const en = render(rows, 'en')
  assert.deepEqual(listed(en), ['cursor Can send Connected Current session Revoke', 'hermes Read-only Waiting to connect Current session Revoke',
    'pi Record damaged Clean up', 'old Can send Current session Revoke'])
  assert.doesNotMatch(listed(en).join(), han)
  // Not connected is the usual state: no warning colour and no alert.
  const off = en.match(/<[^>]+data-hb-link="off"[^>]*>/g)!
  assert.equal(off.length, 2, 'on the row, and in what is said about its setup')
  for (const tag of off) assert.doesNotMatch(tag, /hb-tone--(?:err|warn)|alert/)
  assert.doesNotMatch(render([good], 'zh'), /data-hb-link|未连接|已连接|等它连上/)
  // A tool of another chat is not something this one waits for.
  assert.deepEqual(listed(render([{ ...good, sessionId: 'elsewhere', connected: false }], 'zh')), ['cursor 可发单 未连接 elsewhere 撤销'])
})

test('136: the state’s styles use the panel’s own colours and more than colour alone', () => {
  const css = readFileSync(new URL('../src/client/bridge.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(m => [m[1]!.trim(), m[2]!] as const).filter(([s]) => s.includes('hb-link-state'))
  assert.ok(rules.some(([s, body]) => s.includes('data-hb-link="on"') && body.includes('var(--hb-ok-text)')))
  for (const [selector, body] of rules) {
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgb|hsl|!important|url\(|--hb-(?:err|warn)/i, selector)
  }
})

test('136: 可发单 can be read on its own badge in the light theme as well as the dark one', () => {
  const css = readFileSync(new URL('../src/client/bridge.css', import.meta.url), 'utf8')
  const share = Number(css.match(/--hb-warn-text: color-mix\(in srgb, var\(--hb-warn\) (\d+)%, var\(--hb-fg\)\)/)![1]) / 100
  type Color = readonly [number, number, number]
  const mix = (a: Color, b: Color, part: number): Color => [0, 1, 2].map(i => a[i]! * part + b[i]! * (1 - part)) as unknown as Color
  const light = (c: Color) => {
    const [r, g, b] = c.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  // DSH's own orange, text and ground, as read off the window. The badge is a tenth of the orange over the ground.
  const orange: Color = [245, 158, 11]
  for (const [text, ground] of [[[15, 17, 21], [255, 255, 255]], [[248, 250, 255], [36, 36, 37]]] as const) {
    const [low, high] = [light(mix(orange, text, share)), light(mix(orange, ground, 0.1))].sort((x, y) => x - y) as [number, number]
    assert.ok((high + 0.05) / (low + 0.05) >= 4.5, `${ground}: ${(high + 0.05) / (low + 0.05)}`)
  }
})

// The real panel in a DOM, showing every reply as DSH's dock does.
async function open() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true }
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  const { createRoot } = await import('react-dom/client')
  const page = dom.window.document, root = createRoot(page.getElementById('root')!)
  cleanup.push(() => {
    act(() => root.unmount())
    resetUiLocaleForTest()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  })
  const press = (el: HTMLElement) => act(async () => { el.click(); await delay(0) })
  return {
    page, press,
    show: (next: BridgeView, send: (a: PanelAction) => Promise<BridgeView>) =>
      act(() => root.render(createElement(BridgePanel, { view: next, send, close() {}, connectorCliPath: 'C:\\Kit\\dsh-bridge.mjs' }))),
    // The owner opens the card first. Nothing in a closed one can take the focus.
    pick: (name: string) => (page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open = true, press([...page.querySelectorAll<HTMLElement>('.hb-enroll .hb-btn--chip')].find(b => b.textContent === name)!)),
    line: () => page.querySelector<HTMLElement>('.hb-tool-setup [data-hb-link]'),
    row: () => page.querySelector('.hb-profile > .hb-cap-main [data-hb-link]')?.textContent,
    async until(check: () => boolean) {
      const end = Date.now() + 4000
      while (!check() && Date.now() < end) await act(() => delay(20))
      assert.ok(check(), page.body.textContent!)
    },
  }
}

test('136: under the command, the line says what to do next and then that the tool is connected', async () => {
  const { dir } = folder(), h = await desktop(dir), p = await open(), sent: PanelAction[] = []
  let current = await h.control({ kind: 'enable', alias: 'demo' })
  const send = async (action: PanelAction) => {
    sent.push(action)
    current = await h.control(action)
    p.show(current, send)
    return current
  }
  setUiLocale('zh')
  p.show(current, send)
  await p.pick('cursor')
  assert.equal(p.line(), null, 'nothing to say before there is a grant')
  await p.press(p.page.querySelector<HTMLElement>('.hb-enroll .hb-btn--primary')!)
  await p.until(() => p.line() !== null)
  const waiting = '未连接。配置好后，让 cursor 调用一次 bridge_health 就会连上。'
  assert.deepEqual([p.line()!.textContent, p.line()!.getAttribute('role'), p.row()], [waiting, 'status', '等它连上'])
  const setup = p.page.querySelector<HTMLDetailsElement>('[data-hb-tool="cursor"] .hb-tool-setup')!
  assert.deepEqual([setup.open, p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open], [true, false], 'the next step is on the tool’s own row')
  assert.ok(setup.querySelector('.hb-details-body')!.contains(p.page.activeElement), 'focus goes on to the next step')

  // What the panel's own next refresh brings, without another node taking the line's place: it is announced as a change.
  const node = p.line(), cursor = h.client('cursor')
  assert.equal(await paired(cursor), true)
  await act(async () => { await send(read) })
  assert.deepEqual([p.line()!.textContent, p.row()], ['cursor 已连上当前会话。', '已连接'])
  assert.ok(p.line() === node)
  act(() => setUiLocale('en'))
  assert.deepEqual([p.line()!.textContent, p.row()], ['cursor is connected to this chat.', 'Connected'])
  cursor.close()
  await h.becomes('cursor', false)
  await act(async () => { await send(read) })
  assert.deepEqual([p.line()!.textContent, p.row()], ['Not connected. Once set up, have cursor call bridge_health once to connect.', 'Waiting to connect'])
  await p.press(p.page.querySelector<HTMLElement>('.hb-profile button')!)
  await p.until(() => p.row() === undefined)
  assert.equal(p.line(), null)
  // The panel asked for nothing by itself.
  assert.deepEqual(sent.map(a => a.kind), ['enroll-profile', 'read', 'read', 'revoke-profile'])
})

test('136: where the panel does not refresh by itself the line says to refresh, and elsewhere it keeps quiet', async () => {
  const p = await open(), send = async () => { throw Error('nothing to send') }
  const at = (row: Partial<Row>, over: Partial<BridgeView> = {}) => p.show({ ...view, ...over, rememberedProfiles: [{ ...good, ...row }] }, send)
  setUiLocale('zh')
  // With T3's connection off, the dock still polls while this session has a readable profile.
  at({ connected: false }, { enabled: false, alias: '', profileCount: 1 })
  assert.equal(p.line()!.textContent, '未连接。配置好后，让 cursor 调用一次 bridge_health 就会连上。')
  act(() => setUiLocale('en'))
  assert.equal(p.line()!.textContent, 'Not connected. Once set up, have cursor call bridge_health once to connect.')
  at({ connected: true }, { enabled: false, alias: '', profileCount: 1 })
  assert.equal(p.line()!.textContent, 'cursor is connected to this chat.')
  // Choosing its name again only shows the way there.
  await p.pick('cursor')
  assert.match(p.page.querySelector('.hb-enroll')!.textContent!, /cursor already has access\. Find its setup above, under "Configure cursor"\./)
  // An older host, a grant for another session and a damaged record have no line of their own.
  for (const row of [{}, { sessionId: 'elsewhere', connected: true }, { unreadable: true, sessionId: '' }] as Partial<Row>[]) {
    at(row)
    assert.equal(p.line(), null, JSON.stringify(row))
  }
})

test('136: after saving, the focus is on the next step even though the dock had caught it; not saved, it is back in the form', async () => {
  const p = await open(), saved = { ...view, rememberedProfiles: [{ ...good, write: false, connected: false }] }
  // Pressed, the button is disabled and then gone. In a browser that drops the focus, and DSH's dock puts it on the panel at once.
  const click = async (reply: () => Promise<BridgeView>, at = () => p.page.querySelector<HTMLElement>('.hb-panel')!) => {
    p.show(view, async action => {
      if (action.kind === 'read') return view
      at().focus()
      const next = await reply()
      p.show(next, async () => next)
      return next
    })
    await p.pick('cursor')
    const button = p.page.querySelector<HTMLElement>('.hb-enroll .hb-btn--primary')!
    button.focus()
    await p.press(button)
    await act(() => delay(30))
    return p.page.activeElement
  }
  setUiLocale('zh')
  assert.ok(await click(async () => { throw Object.assign(Error('PROFILE_NOT_SAVED'), { code: 'PROFILE_NOT_SAVED' }) })
    === p.page.querySelector('.hb-enroll .hb-btn--primary'), 'not saved: the same button, to try again')
  assert.ok(await click(async () => saved) === p.page.querySelector('[data-hb-tool="cursor"] .hb-tool-setup .hb-details-body button'), 'saved: the tool’s own setup')
  // Whoever has moved on is left alone.
  const elsewhere = () => p.page.querySelector<HTMLElement>('.hb-refresh')!
  assert.ok(await click(async () => saved, elsewhere) === elsewhere())
  // The session can no longer be granted, so the button stays disabled: the name, not a button that cannot take the focus.
  const refused = { ...view, available: false, reason: 'full-access' }
  assert.ok(await click(async () => refused) === p.page.querySelector('.hb-enroll .hb-input'), 'disabled button')
  // Folded while saving: nothing hidden is focused. The new tool's setup is open and on screen.
  const panel = () => p.page.querySelector<HTMLElement>('.hb-panel')!
  const fold = () => { p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open = false; return panel() }
  assert.ok((await click(async () => saved, fold))!.closest<HTMLDetailsElement>('.hb-tool-setup')!.open, 'folded card')
  assert.equal(p.page.querySelector<HTMLDetailsElement>('.hb-enroll')!.open, false)
})

test('136: the shipped connector connects at its first tool call, not when it starts, as the line says', async () => {
  const { home, dir } = folder(), h = await desktop(dir)
  const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  await buildConnector({ out: join(home, 'connector') })
  async function start(profile: string) {
    const transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
      args: [join(home, 'connector', 'dsh-bridge.mjs'), '--remembered', '--profile', profile], env: { ...process.env, DSH_HOME: home } as Record<string, string> })
    const client = new Client({ name: 'tool-136', version: '1.0.0' })
    cleanup.push(() => client.close())
    await client.connect(transport, { timeout: 15_000 })
    const health = async () => {
      const reply = await client.callTool({ name: 'bridge_health', arguments: {} })
      return JSON.parse((reply.content as { text: string }[])[0]!.text) as { paired?: boolean; allowSend?: boolean }
    }
    return { client, transport, health }
  }
  for (const [profile, write] of [['cursor', false], ['codex', true]] as const) {
    await h.control(ask(profile, write))
    const tool = await start(profile)
    assert.ok((await tool.client.listTools()).tools.some(t => t.name === 'bridge_health'))
    await delay(300)
    assert.equal(rowOf(await h.control(read), profile)!.connected, false, 'started, but not connected yet')
    const { paired: linked, allowSend } = await tool.health()
    assert.deepEqual([linked, allowSend], [true, write])
    assert.equal(rowOf(await h.control(read), profile)!.connected, true)
    // Closed without a goodbye, as when the tool is killed.
    process.kill(tool.transport.pid!)
    const view = await h.becomes(profile, false)
    // Revoked, a new process of the same tool is not let in.
    await h.control(revoke(view, profile))
    assert.equal((await (await start(profile)).health()).paired, false)
    assert.equal(rowOf(await h.control(read), profile), undefined)
  }
}, 60_000)

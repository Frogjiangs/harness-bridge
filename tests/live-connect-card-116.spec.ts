import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MCP_CLIENTS, buildClientQuickCommand } from '../src/client-catalog.ts'
import type { BridgePanelProps, BridgeView } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import { parseView, request } from '../src/client/remote.ts'
import { isSafeConnectorCliPath } from '../src/connector-path.ts'
import type { DesktopHostOptions } from '../src/desktop.ts'
import { installLiveDesktop } from '../src/live-desktop.ts'
import * as live from '../src/live-index.ts'
import { CWD_MAX } from '../src/protocol.ts'
import { JobStore } from '../src/store.ts'
import { createDesktopFixture } from './desktop-fixture.ts'

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

// Vitest compiles TSX. For node --experimental-transform-types --test, handle just the panel's TSX.
async function loadPanel() {
  if (process.env.VITEST) return import('../src/client/BridgePanel.tsx')
  const { registerHooks } = await import('node:module')
  const { transformSync } = await import('esbuild')
  const root = new URL('../src/client/', import.meta.url).href
  const hooks = registerHooks({ load(url, context, next) {
    if (!url.startsWith(root) || !url.endsWith('.tsx')) return next(url, context)
    const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic' })
    return { format: 'module', shortCircuit: true, source: code }
  } })
  try { return await import('../src/client/BridgePanel.tsx') } finally { hooks.deregister() }
}
const { BridgePanel } = await loadPanel()
const view: BridgeView = {
  sessionId: 'main', simulation: false, available: true, enabled: false, busy: false,
  model: 'flash-1214', provider: 'smart-flash-live', alias: '', connected: false, allowSend: false, jobs: [],
}
const path = '/opt/Bridge Tools/dsh-bridge.mjs'
function render(props: Partial<BridgePanelProps>, locale: 'zh' | 'en' = 'zh') {
  const now = Date.now
  Date.now = () => Date.UTC(2026, 11, 16, 2)
  setUiLocale(locale)
  try {
    return renderToStaticMarkup(createElement(BridgePanel, { view, close() {}, send: async () => view, ...props }))
  } finally { Date.now = now; resetUiLocaleForTest() }
}

test('a connector alone offers 55 manual commands, collapsed in both locales', () => {
  for (const lang of ['zh', 'en'] as const) {
    const html = render({ connectorCliPath: path }, lang)
    const card = html.match(/<details [^>]*data-hb="client-connect"[^>]*>.*?<\/details>/s)?.[0]
    assert.ok(card)
    assert.doesNotMatch(card, /^<details [^>]*\bopen\b/)
    const clients = [...card.matchAll(/<option [^>]*value="([^"]+)"/g)].map(m => m[1])
    assert.equal(clients.length, 55)
    assert.deepEqual(clients, Object.keys(MCP_CLIENTS))
    for (const [id, date] of [['iflow', '2026-04-17'], ['roo-code', '2026-05-15']]) {
      const option = card.split('value="' + id + '">')[1].split('</option>')[0]
      assert.ok(option.includes(date) && option.includes(lang === 'en' ? 'discontinued' : '已停运'))
    }
    const shown = card.replace(/<\/?span[^>]*>/g, '')
    assert.ok(shown.includes('node &#x27;' + path + '&#x27; init --client t3' + (lang === 'en' ? ' --lang en' : '')))
    if (lang === 'en') assert.doesNotMatch(card, /\p{Script=Han}/u)
    else assert.ok(card.includes('连接其他编程工具（55 款）'))
  }
})

test('missing and invalid paths leave the panel without the card', () => {
  const plain = render({})
  assert.doesNotMatch(plain, /data-hb="client-connect"/)
  for (const connectorCliPath of ['', './dsh-bridge.mjs', '/opt/test.mjs', '//remote/dsh-bridge.mjs',
    '/a\nb/dsh-bridge.mjs', '/tmp/\ud800/dsh-bridge.mjs', '/opt/../dsh-bridge.mjs']) {
    assert.equal(render({ connectorCliPath }), plain)
  }
})

test('the view and the copyable command agree on local script paths', () => {
  for (const connectorCliPath of ['/\\share\\tools\\dsh-bridge.mjs', '/opt\\dsh-bridge.mjs',
    '/opt/../dsh-bridge.mjs', 'D:\\bridge\\.\\dsh-bridge.mjs', 'C:folder\\dsh-bridge.mjs']) {
    assert.equal(isSafeConnectorCliPath(connectorCliPath), false, connectorCliPath)
    assert.equal(buildClientQuickCommand('t3', { connectorCliPath }), '', connectorCliPath)
  }
  for (const connectorCliPath of ['/opt/My Tools/dsh-bridge.mjs', 'C:/My Tools/dsh-bridge.mjs',
    'D:\\My Tools\\dsh-bridge.mjs', 'dsh-bridge.mjs']) {
    assert.ok(isSafeConnectorCliPath(connectorCliPath))
    assert.ok(buildClientQuickCommand('t3', { connectorCliPath }).endsWith(' init --client t3'))
  }
})

test('the live entry uses this installation’s connector only, through the local-owner RPC', async () => {
  const f = await createDesktopFixture({ async installBundle(host) { await host.plugin(live) } })
  const saved = process.env.DSH_BRIDGE_CONNECTOR_DIR
  const savedLocal = process.env.LOCALAPPDATA
  try {
    const device = dirname(live.activationPath())
    const home = dirname(dirname(device))
    const root = dirname(home)
    // The lookup includes older install locations. Keep this PC's own connector out of it.
    process.env.LOCALAPPDATA = join(root, 'local')
    const record = join(device, 'connector-dir.json')
    const install = (dir: string) => {
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'dsh-bridge.mjs')
      writeFileSync(file, 'throw Error("never execute the connector")')
      return file
    }
    const read = async () => {
      const raw = await request(f.client, f.sessionId, { kind: 'read' })
      assert.doesNotMatch(JSON.stringify(raw), /private-env-116|ignored-field-116/)
      const response = parseView(raw, f.sessionId)
      assert.equal(response.enabled, false)
      return response.connectorCliPath
    }
    const outside = join(root, 'private-env-116')
    install(outside)
    process.env.DSH_BRIDGE_CONNECTOR_DIR = outside + '/../private-env-116'
    assert.equal(await read(), undefined)
    const configured = join(root, 'configured')
    process.env.DSH_BRIDGE_CONNECTOR_DIR = configured
    const configuredCli = install(configured)
    assert.equal(await read(), configuredCli)
    const fixed = join(root, 'fixed connector')
    const entry = install(fixed)
    writeFileSync(record, JSON.stringify({ connectorDir: fixed, other: 'ignored-field-116' }))
    assert.equal(await read(), entry)
    rmSync(entry)
    assert.equal(await read(), configuredCli)
    delete process.env.DSH_BRIDGE_CONNECTOR_DIR
    assert.equal(await read(), undefined)
    writeFileSync(record, JSON.stringify({ connectorDir: fixed + '/../private-env-116' }))
    assert.equal(await read(), undefined)
    writeFileSync(record, '{')
    assert.equal(await read(), undefined)
    rmSync(record)
    const local = join(home, 'connector')
    symlinkSync(outside, local, 'junction')
    assert.equal(await read(), undefined)
    rmSync(local)
    const direct = install(local)
    assert.equal(await read(), direct)
    const current = install(join(local, 'current'))
    assert.equal(await read(), current)
    rmSync(current)
    rmSync(direct)

    // DSH plugin add records the local release archive as a file dependency.
    const profile = join(home, 'profiles', 'desktop')
    const release = join(root, 'release')
    const tgz = join(release, 'personal-harness-bridge-0.5.6.tgz')
    const bundled = install(join(release, 'connector'))
    mkdirSync(profile, { recursive: true })
    writeFileSync(tgz, '')
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      dependencies: { '@personal/harness-bridge': 'file:' + relative(profile, tgz) },
    }))
    assert.equal(await read(), bundled)
    const linked = join(root, 'linked release')
    symlinkSync(release, linked, 'junction')
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      dependencies: { '@personal/harness-bridge': 'file:' + relative(profile, join(linked, 'personal-harness-bridge-0.5.6.tgz')) },
    }))
    assert.equal(await read(), undefined)
  } finally {
    if (saved === undefined) delete process.env.DSH_BRIDGE_CONNECTOR_DIR
    else process.env.DSH_BRIDGE_CONNECTOR_DIR = saved
    if (savedLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = savedLocal
    await f.close()
  }
})

test('DesktopHost accepts a path or synchronous resolver and drops invalid results', async () => {
  const options: DesktopHostOptions = { connectorCliPath: path, connectorNodePath: '/dsh/bin/node' }
  let desktop!: ReturnType<typeof installLiveDesktop>
  const db = new JobStore(':memory:')
  try {
    const f = await createDesktopFixture({ async installBundle(host) {
      await host.plugin({ inject: live.inject, apply(ctx) { desktop = installLiveDesktop(ctx, db, Date.now, undefined, options) } })
    } })
    try {
      const read = async () => {
        const raw = await request(f.client, f.sessionId, { kind: 'read' })
        assert.doesNotMatch(JSON.stringify(raw), /secret-116|wrong\.mjs/)
        const response = parseView(raw, f.sessionId)
        assert.equal(response.connectorNodePath, response.connectorCliPath ? '/dsh/bin/node' : undefined)
        return response.connectorCliPath
      }
      assert.equal(await read(), path)
      const connection = f.host.get('connection') as import('@deepseek-ai/dsh-client-connection').HostConnectionHandle
      const peer = connection.createPeer({ principal: { kind: 'owner' } })
      await peer.dispose()
      assert.ok(peer.signal.aborted)
      let lookups = 0
      options.connectorCliPath = () => { lookups++; return path }
      const detached = await desktop.control(f.sessionId, { kind: 'read' }, peer)
      assert.equal(detached.connectorCliPath, undefined)
      assert.equal(detached.connectorNodePath, undefined)
      assert.equal(lookups, 0)
      options.connectorCliPath = () => '/alt/dsh-bridge.mjs'
      assert.equal(await read(), '/alt/dsh-bridge.mjs')
      options.connectorCliPath = () => '/opt/wrong.mjs'
      assert.equal(await read(), undefined)
      options.connectorCliPath = () => { throw Error('secret-116') }
      assert.equal(await read(), undefined)
      delete options.connectorCliPath
      assert.equal(await read(), undefined)
    } finally { await f.close() }
  } finally { db.close() }
})

test('the host and client both drop unsafe connector paths before the command card reads them', async () => {
  const options: DesktopHostOptions = {}
  const db = new JobStore(':memory:')
  try {
    const f = await createDesktopFixture({ async installBundle(host) {
      await host.plugin({ inject: live.inject, apply(ctx) { installLiveDesktop(ctx, db, Date.now, undefined, options) } })
    } })
    try {
      const read = async () => await request(f.client, f.sessionId, { kind: 'read' }) as BridgeView
      const base = await read()
      function checkDropped(view: BridgeView) {
        assert.equal('connectorCliPath' in view, false)
        assert.equal(buildClientQuickCommand('t3', view), 'node dsh-bridge.mjs init --client t3')
      }
      checkDropped(base)
      for (const value of [0, null, {}, false, [], 'a/dsh-bridge.mjs', '/opt/wrong.mjs', '/opt/\nx/dsh-bridge.mjs',
        '/a\u2028b/dsh-bridge.mjs', 'https://user:pass@host/dsh-bridge.mjs', '//host/dsh-bridge.mjs',
        'C:\\a|b\\dsh-bridge.mjs', '/a<b/dsh-bridge.mjs', '/' + 'x'.repeat(CWD_MAX) + '/dsh-bridge.mjs']) {
        assert.equal(isSafeConnectorCliPath(value), false)
        Object.defineProperty(options, 'connectorCliPath', { value, configurable: true })
        checkDropped(await read())
        checkDropped(parseView({ ...base, connectorCliPath: value }, f.sessionId))
      }
      const inherited = { connectorCliPath: '/private/dsh-bridge.mjs' }
      Reflect.deleteProperty(options, 'connectorCliPath')
      Object.setPrototypeOf(options, inherited)
      checkDropped(await read())
      checkDropped(parseView(Object.assign(Object.create(inherited), base), f.sessionId))
      const accessor = { configurable: true, enumerable: true, get() { throw Error('getter ran') } }
      Object.defineProperty(options, 'connectorCliPath', accessor)
      checkDropped(await read())
      checkDropped(parseView(Object.defineProperty({ ...base }, 'connectorCliPath', accessor), f.sessionId))
      for (const value of ['dsh-bridge.mjs', '/opt/tools/dsh-bridge.mjs', 'C:\\Bridge Tools\\dsh-bridge.mjs',
        '/' + 'x'.repeat(CWD_MAX - '//dsh-bridge.mjs'.length) + '/dsh-bridge.mjs']) {
        Object.defineProperty(options, 'connectorCliPath', { value, configurable: true })
        assert.equal(parseView(await read(), f.sessionId).connectorCliPath, value)
      }
    } finally { await f.close() }
  } finally { db.close() }
})

// @vitest-environment jsdom
/** 0.6.6 review: names in errors, WorkBuddy Code's two files, ZeroClaw next to other servers, old and moved locations, the file both Copilots share. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MCP_CLIENTS, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { callLimits, planClientInit, type ClientFilePlan, type InitDefaults } from '../src/client-config-gen.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { ClientConfigWriter } from '../src/client/panel/ClientConfigWriter.tsx'
import { ClientConnectCard } from '../src/client/panel/ClientConnectCard.tsx'
import { parseAction, parseView } from '../src/client/remote.ts'
import { USER_WRITABLE_CLIENTS, type ClientConfigAction, type ClientConfigChange, type ClientConfigOp, type ClientConfigResult } from '../src/client-write-support.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { clientReport, scanInstalledClients } from '../src/doctor-clients.ts'
import { doctorReport } from '../src/doctor-report.ts'
import { JobStore } from '../src/store.ts'
import { enabledLiveView, mountRealDock, press } from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const WIN = process.platform === 'win32', HAN = /\p{Script=Han}/u
let root: string, home: string, project: string, cwd: string, saved: NodeJS.ProcessEnv
let runtime: { connectorCliPath: string; connectorNodePath: string; dshHome: string; customHome: boolean }

beforeEach(() => {
  saved = { ...process.env }
  cwd = process.cwd()
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb222-'))
  home = join(root, 'home')
  project = join(root, 'project')
  // Nothing of this computer can move a tool's settings.
  for (const name of Object.keys(process.env)) if (!/^(?:PATH|PATHEXT|SYSTEMROOT|TEMP|TMP|TMPDIR|VITEST.*|NODE_ENV)$/i.test(name)) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  for (const dir of [process.env.APPDATA!, process.env.LOCALAPPDATA!, project]) mkdirSync(dir, { recursive: true })
  runtime = { connectorCliPath: join(root, 'now', 'dsh-bridge.mjs'), connectorNodePath: join(root, 'now', WIN ? 'node.exe' : 'node'), dshHome: join(root, 'dsh'), customHome: true }
  put(runtime.connectorCliPath, '')
  process.chdir(project)
})
afterEach(() => {
  process.chdir(cwd)
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, data: string | object) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n')
  return path
}
const read = (path: string) => readFileSync(path, 'utf8')
const defaults = (): InitDefaults => ({ runtime: { command: runtime.connectorNodePath, runAsNode: false }, entryPath: runtime.connectorCliPath,
  dshHome: runtime.dshHome, customHome: runtime.customHome, windows: WIN })
function init(client: string, ...args: string[]) {
  const plan = planClientInit(['--client', client, '--lang', 'en', ...args], defaults())
  return typeof plan === 'string' ? plan : applyClientFile(plan as ClientFilePlan)
}
const block = (client: string, ...args: string[]) => init(client, ...args).split('\n\n', 1)[0]! + '\n'
/** The same entry as an earlier connector wrote it. */
const older = (text: string) => text.replaceAll(JSON.stringify(runtime.connectorCliPath), JSON.stringify(join(root, 'old', 'dsh-bridge.mjs')))
const row = (client: McpClient, lang: 'zh' | 'en' = 'en') => clientReport(lang, [client]).clients[0]!

/** `grants` says which conversation each tool's saved access belongs to. */
function panel(grants: Record<string, string> = {}) {
  const { handle, canUpdate } = createClientConfigController({ markKey: Buffer.alloc(32, 7), resolveRuntime: () => runtime,
    holder: profile => grants[profile] })
  const run = (op: ClientConfigOp, client: McpClient, token?: string, profile?: string) =>
    handle('s1', { kind: 'client-config', op, client, ...(profile ? { profile } : {}), ...(token ? { token } : {}) }) as any
  const state = async (client: McpClient) => (await scanInstalledClients({ connector: runtime.connectorCliPath, canUpdate })).find(c => c.id === client)?.state
  return { run, state, handle, canUpdate }
}

/** The real panel part on the real controller, reached the way the panel reaches it. */
async function mounted(client: McpClient, handle: (sessionId: string, action: ClientConfigAction) => ClientConfigResult, locale: 'zh' | 'en' = 'en', profile?: string) {
  const host = document.createElement('div'), app = createRoot(host)
  await act(async () => app.render(<ClientConfigWriter client={client} profile={profile} locale={locale} locked={false} fallbackCommand={null}
    onClientConfig={async action => parseView({ ...enabledLiveView({ sessionId: 's1' }), clientConfig: handle('s1', action) }, 's1').clientConfig ?? 'dropped'} />))
  const find = (name: string) => host.querySelector<HTMLElement>(`[data-hb-config="${name}"]`)
  const click = async (name: string) => { await act(async () => find(name)!.click()); return find('written-box') ?? find('preview-box') ?? find('undone-box') ?? find('blocked-box') }
  return { host, find, click, close: () => act(() => app.unmount()) }
}

/** The whole panel, with the real controller and the real look at this computer behind it. Revoking takes a tool out of `grants`. */
async function wholePanel(grants: Record<string, string> = {}) {
  const { handle, canUpdate } = panel(grants)
  const view = () => enabledLiveView({ sessionId: 's1', canEnrollProfile: true, canWriteConfig: true, canScanClients: true,
    connectorCliPath: runtime.connectorCliPath, connectorNodePath: runtime.connectorNodePath,
    rememberedProfiles: Object.entries(grants).map(([profile, sessionId]) => ({ profile, sessionId, write: false, unreadable: false, version: 'v'.repeat(22) })) } as object)
  process.chdir(cwd) // The panel's own files are read from the project.
  const dock = await mountRealDock({ sessionId: 's1', respond: async (_, action) => {
    if (action.kind === 'revoke-profile') delete grants[action.profile]
    return { ok: true, value: { ...view(), ...(action.kind === 'client-config' ? { clientConfig: handle('s1', action) }
      : action.kind === 'client-scan' ? { installedClients: await scanInstalledClients({ connector: runtime.connectorCliPath, canUpdate }) } : {}) } }
  } })
  const find = <T extends HTMLElement>(selector: string) => dock.container.querySelector<T>(selector)
  const card = '[data-hb="client-connect"]'
  // The check stays outside: React drops what waits in an `act` that throws.
  const until = (check: () => void) => vi.waitFor(async () => { await act(() => new Promise<void>(done => { setTimeout(done, 5) })); check() }, 10_000)
  await dock.openModal()
  await until(() => expect(find(card)).not.toBeNull())
  return {
    find, card, dispose: () => dock.dispose(),
    click: (selector: string) => press(find(selector)!),
    choose: (client: McpClient) => act(async () => { const select = find<HTMLSelectElement>(card + ' select')!; select.value = client; select.dispatchEvent(new Event('change', { bubbles: true })) }),
    /** Opens the card anew and waits for what the look finds. */
    look: async () => {
      const details = find<HTMLDetailsElement>(card)!
      for (const open of [false, true]) await act(async () => { details.open = open; await new Promise(done => setTimeout(done, 20)) })
      await until(() => expect(find(card + ' .hb-client-status')!.textContent).toContain('本机已装'))
    },
  }
}

async function shown(result: ClientConfigResult, locale: 'zh' | 'en', profile?: string) {
  const host = document.createElement('div'), app = createRoot(host), asked: string[] = []
  await act(async () => app.render(<ClientConfigWriter client={result.client} profile={profile} locale={locale} locked={false} fallbackCommand={null}
    onClientConfig={async action => { asked.push(action.op); return result }} />))
  await act(async () => host.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!.click())
  return { host, text: host.textContent!, asked, close: () => act(() => app.unmount()) }
}

it('an error about --name never repeats the name, whatever the tool', () => {
  const say = (...args: string[]) => { try { planClientInit(args, defaults()) } catch (err) { return (err as Error).message } throw Error('accepted') }
  for (const [client, name, ...more] of [
    ['t3', 'MyPrivateProject42'], ['t3', '9private'], ['t3', 'x'.repeat(60)], ['cursor', 'CONSTRUCTOR'], ['hermes', 'true'],
    ['claude-code', 'Prototype', '--project'],
  ] as const) {
    const zh = say('--client', client, '--name', name, ...more, '--lang', 'zh'), en = say('--client', client, '--name', name, ...more, '--lang', 'en')
    expect(zh + en).not.toContain(name)
    if (client !== 't3') expect(zh).toContain('--name 不能用这个名称')
    expect(zh).toContain(`${more.join(' ')} --name "<原名称>" --config`)
    expect(en).toContain(`${more.join(' ')} --name "<original-name>" --config`)
    expect(en).not.toMatch(HAN)
  }
})

describe('WorkBuddy Code: the editor reads mcp.json, the CLI .mcp.json first', () => {
  const files = () => ({ shared: join(home, '.codebuddy', 'mcp.json'), cli: join(home, '.codebuddy', '.mcp.json') })

  it('an entry only for the CLI is fine, and the panel says who reads which file', async () => {
    const { run, state } = panel(), { cli, shared } = files()
    put(cli, '{}\n')
    const { path, token } = run('preview', 'codebuddy')
    expect(path).toBe(cli)
    expect(run('write', 'codebuddy', token)).toMatchObject({ status: 'written', notices: ['codebuddy-files'] })
    expect(await state('codebuddy')).toBe('configured')
    expect(panel().run('preview', 'codebuddy')).toMatchObject({ status: 'already-configured', path: cli, notices: ['codebuddy-files', 'location-variable'] })
    expect(row('codebuddy').advice).toEqual([expect.stringContaining('Only the CLI reads this file')])
    // The CLI does not see an entry only for the editor, so one file is left to do.
    rmSync(cli)
    put(shared, block('codebuddy'))
    expect(await state('codebuddy')).toBe('configured')
    put(cli, '{}\n')
    expect(await state('codebuddy')).toBe('outdated')
  })

  it('two entries are updated one after the other, and each can be undone byte for byte', async () => {
    const { run, state } = panel(), { shared, cli } = files(), old = older(block('codebuddy'))
    for (const path of [shared, cli]) put(path, old)
    const done: [path: string, undoToken: string][] = []
    for (const [path, more] of [[shared, true], [cli, false]] as const) {
      expect(await state('codebuddy')).toBe('outdated')
      const preview = run('preview', 'codebuddy')
      expect(preview).toMatchObject({ status: 'preview', mode: 'update', path })
      const written = run('write', 'codebuddy', preview.token)
      expect([written.status, written.path, written.notices.includes('codebuddy-next')]).toEqual(['written', path, more])
      expect(read(path)).toBe(block('codebuddy'))
      done.push([path, written.undoToken])
    }
    expect(await state('codebuddy')).toBe('configured')
    expect(run('preview', 'codebuddy')).toMatchObject({ status: 'written', path: cli, undoToken: done[1]![1], notices: ['codebuddy-files'] })
    expect(panel().run('preview', 'codebuddy')).toMatchObject({ status: 'already-configured' })
    for (const [path, token] of done) {
      expect(run('undo', 'codebuddy', token).status).toBe('undone')
      expect(read(path)).toBe(old)
    }
  })

  it('an entry that starts an old connector goes before a file without one', () => {
    const { run } = panel(), { shared, cli } = files()
    put(shared, '{}\n'); put(cli, older(block('codebuddy')))
    const first = run('preview', 'codebuddy')
    expect(first).toMatchObject({ mode: 'update', path: cli, notices: expect.arrayContaining(['codebuddy-next']) })
    run('write', 'codebuddy', first.token)
    expect(run('preview', 'codebuddy')).toMatchObject({ mode: 'add', path: shared })
  })

  it('a file that cannot be edited does not hold up the other one, and is not passed off as done', async () => {
    const { run, state } = panel(), { shared, cli } = files()
    const own = put(shared, '{ // mine\n' + older(block('codebuddy')).slice(1)), before = read(own)
    put(cli, older(block('codebuddy')))
    const preview = run('preview', 'codebuddy')
    expect(preview).toMatchObject({ mode: 'update', path: cli, notices: expect.arrayContaining(['codebuddy-next']) })
    run('write', 'codebuddy', preview.token)
    expect(run('preview', 'codebuddy')).toMatchObject({ status: 'refused', code: 'jsonc' })
    expect(await state('codebuddy')).toBe('check')
    expect(read(own)).toBe(before)
  })

  it('the undo of the first file stays in reach, whatever happens to the second', () => {
    const { run } = panel(), { shared, cli } = files(), old = older(block('codebuddy'))
    for (const path of [shared, cli]) put(path, old)
    const step = (op: ClientConfigOp, token?: string) => run(op, 'codebuddy', token)
    const first = step('write', step('preview').token), kept = { mode: 'update', path: shared, backup: first.backup, undoToken: first.undoToken }
    expect(first).not.toHaveProperty('alsoWritten')
    expect(read(join(dirname(shared), first.backup))).toBe(old)

    const next = step('preview')
    expect(next).toMatchObject({ status: 'preview', path: cli, alsoWritten: [kept] })
    const second = step('write', next.token)
    expect(second).toMatchObject({ status: 'written', path: cli, alsoWritten: [kept] })
    expect(step('undo', second.undoToken)).toMatchObject({ status: 'undone', path: cli, alsoWritten: [kept] })
    // Opened again, and with the second file beyond what the panel can edit.
    expect(step('preview')).toMatchObject({ status: 'preview', path: cli, alsoWritten: [kept] })
    put(cli, '{ // mine\n' + old.slice(1))
    expect(step('preview')).toMatchObject({ status: 'refused', code: 'jsonc', alsoWritten: [kept] })
    expect(step('write', 'x'.repeat(22))).toMatchObject({ status: 'refused', code: 'stale-preview', alsoWritten: [kept] })

    const done = step('undo', kept.undoToken)
    expect([done.status, done.path, 'alsoWritten' in done]).toEqual(['undone', shared, false])
    expect(read(shared)).toBe(old)
    expect(read(cli)).toBe('{ // mine\n' + old.slice(1))
  })

  it('undoing the first keeps the second, and a file changed since is no longer offered', () => {
    const { run } = panel(), { shared, cli } = files()
    for (const path of [shared, cli]) put(path, '{}\n')
    const [a, b] = [0, 1].map(() => run('write', 'codebuddy', run('preview', 'codebuddy').token))
    expect(run('undo', 'codebuddy', a.undoToken)).toMatchObject({ status: 'undone', path: shared, alsoWritten: [{ path: cli, undoToken: b.undoToken }] })
    expect([read(shared), read(cli)]).toEqual(['{}\n', block('codebuddy')])
    // Put back by hand and written once more, it is listed once, with the latest undo.
    run('write', 'codebuddy', run('preview', 'codebuddy').token)
    put(shared, '{}\n')
    const again = run('write', 'codebuddy', run('preview', 'codebuddy').token)
    expect(run('undo', 'codebuddy', b.undoToken).alsoWritten).toEqual([{ mode: 'add', path: shared, backup: again.backup, undoToken: again.undoToken }])
    // Another conversation, and the entry under a saved name, have their own.
    expect(run('preview', 'codebuddy', undefined, 'codebuddy')).not.toHaveProperty('alsoWritten')
    put(shared, block('codebuddy') + '\n')
    expect(run('preview', 'codebuddy')).not.toHaveProperty('alsoWritten')
  })

  it('a tool with one file has no other one to list', () => {
    const { run } = panel(), path = put(join(home, '.cursor', 'mcp.json'), '{}\n')
    const steps = [run('write', 'cursor', run('preview', 'cursor').token), run('preview', 'cursor'), run('write', 'cursor', 'x'.repeat(22))]
    expect(steps.map(s => [s.status, 'alsoWritten' in s])).toEqual([['written', false], ['written', false], ['refused', false]])
    expect(read(path)).toBe(block('cursor'))
  })

  it.each([['zh', '另一份已经写好', '撤回这一份'], ['en', 'The other file is already written', 'Undo this file']] as const)(
    'the panel lists the first file under the second, each with its own undo (%s)', async (locale, heading, undo) => {
      const { handle } = panel(), { shared, cli } = files(), old = older(block('codebuddy'))
      for (const path of [shared, cli]) put(path, old)
      const { host, find, click, close } = await mounted('codebuddy', handle, locale)
      await click('preview')
      expect(find('also-written')).toBeNull()
      const backup = [...(await click('confirm'))!.querySelectorAll('dd')].at(-1)!.textContent!
      for (const button of ['preview', 'confirm']) {
        await click(button)
        const also = find('also-written')!.textContent!
        expect([also.includes(heading), also.includes(shared), also.includes(backup), find('undo-other')!.textContent]).toEqual([true, true, true, undo])
      }
      if (locale === 'en') expect(host.textContent).not.toMatch(HAN)

      // It cannot be undone once the file has changed. The panel says so beside that file, and the second keeps its own undo.
      const now = read(shared)
      put(shared, now + '\n')
      await click('undo-other')
      expect(find('also-written')!.querySelector('[role="alert"]')).not.toBeNull()
      expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
      put(shared, now)
      expect((await click('undo-other'))!.dataset.hbConfig).toBe('undone-box')
      expect([read(shared), read(cli)]).toEqual([old, block('codebuddy')])
      expect(find('also-written')!.textContent).toContain(cli)
      await click('undo-other')
      expect(read(cli)).toBe(old)
      expect(find('also-written')).toBeNull()
      close()
    })

  it('a line sets the file written earlier apart', () => {
    const css = readFileSync(join(cwd, 'src/client/bridge.css'), 'utf8')
    expect(css).toMatch(/\n\.hb-config-box > \.hb-config-box \{[^}]*border-block-start: 1px solid var\(--hb-line\);/)
  })

  it.each([['without an entry', () => '{}\n'], ['with an old one', () => older(block('codebuddy'))]])(
    'is not called set up while the second file is still to do (both %s)', async (_, before) => {
      const { shared, cli } = files()
      for (const path of [shared, cli]) put(path, before())
      const p = await wholePanel(), at = (name: string) => `${p.card} [data-hb-config="${name}"]`
      const says = () => [p.find(p.card + ' [data-hb-client="state"]')?.textContent ?? '', p.find<HTMLSelectElement>(p.card + ' select')!.selectedOptions[0]!.textContent!,
        p.find(p.card + ' .hb-client-pick:has(input:checked)')!.textContent!].map(text => /已配置|不用再加/.test(text))
      await p.look()
      await p.choose('codebuddy')
      await p.click(at('preview'))
      await p.click(at('confirm'))
      expect(p.find(at('written-box'))!.textContent).toContain('继续写另一份')
      expect(says()).toEqual([false, false, false])
      await p.click(at('preview'))
      expect(p.find(at('preview-box'))!.textContent).toContain(cli)
      expect(says()).toEqual([false, false, false])
      // A new look at this computer comes to the same.
      await p.look()
      await p.choose('codebuddy')
      expect(says()).toEqual([false, false, false])
      await p.click(at('confirm'))
      expect(says().slice(1)).toEqual([true, true])
      await p.look()
      expect(says().slice(1)).toEqual([true, true])
      await p.dispose()
    }, 40_000)

  it('only the undo that was clicked says it is at work', async () => {
    const { run } = panel(), { shared, cli } = files()
    for (const path of [shared, cli]) put(path, '{}\n')
    run('write', 'codebuddy', run('preview', 'codebuddy').token)
    const second = run('write', 'codebuddy', run('preview', 'codebuddy').token)
    const host = document.createElement('div'), app = createRoot(host)
    await act(async () => app.render(<ClientConfigWriter client="codebuddy" locale="en" locked={false} fallbackCommand={null}
      onClientConfig={action => action.op === 'undo' ? new Promise(() => {}) : Promise.resolve(second)} />))
    for (const name of ['preview', 'undo-other']) await act(async () => host.querySelector<HTMLElement>(`[data-hb-config="${name}"]`)!.click())
    expect(['undo', 'undo-other'].map(name => host.querySelector(`[data-hb-config="${name}"]`)!.textContent)).toEqual(['Undo', 'Undoing…'])
    act(() => app.unmount())
  })

  it('setting it up by hand no longer says that one place is enough', async () => {
    for (const [locale, one, both] of [['zh', '选一处即可', '两份都在时，两份都要加'], ['en', 'use one', 'If you have both files, add the entry to both']] as const) {
      const host = document.createElement('div'), app = createRoot(host)
      await act(async () => app.render(<ClientConnectCard locale={locale} connectorCliPath={runtime.connectorCliPath} connectorNodePath={runtime.connectorNodePath} />))
      const hint = async (client: McpClient) => {
        const select = host.querySelector('select')!
        await act(async () => { select.value = client; select.dispatchEvent(new Event('change', { bubbles: true })) })
        return host.querySelector('[data-hb-client="target"]')!.nextElementSibling!.textContent!
      }
      const codebuddy = await hint('codebuddy')
      expect([codebuddy.includes(one), codebuddy.includes(both)]).toEqual([false, true])
      expect(await hint('gemini-cli')).toContain(one)
      act(() => app.unmount())
    }
  })

  it.each([['zh', '继续写另一份', '编辑器只读 mcp.json'], ['en', 'Continue with the other file', 'editor reads only mcp.json']] as const)(
    'the panel leads on to the other file (%s)', async (locale, next, files) => {
      const written: ClientConfigResult = { status: 'written', client: 'codebuddy', mode: 'update', path: '/h/.codebuddy/mcp.json', undoToken: 'u'.repeat(22), notices: ['codebuddy-files', 'codebuddy-next'] }
      const more = await shown(written, locale), button = more.host.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!
      expect([button.textContent, more.text.includes(files)]).toEqual([next, true])
      await act(async () => button.click())
      expect(more.asked).toEqual(['preview', 'preview'])
      if (locale === 'en') expect(more.text).not.toMatch(HAN)
      more.close()
      const last = await shown({ ...written, notices: ['codebuddy-files'] }, locale)
      expect(last.host.querySelector('[data-hb-config="preview"]')).toBeNull()
      last.close()
    })
})

describe('an entry is read up to the next table, not into another server', () => {
  const others = {
    'an HTTP server': '\n[[mcp.servers]]\nname = "web"\ntransport = "http"\nurl = "https://example.com/mcp"\ntool_timeout_secs = 600\n',
    'a server that names its limit first': '\n[[mcp.servers]]\nname = "own"\ntool_timeout_secs = 600\ncommand = "x"\nargs = ["y"]\n',
    'other settings': '\n[shell]\nDSH_HOME = "/somewhere/else"\ntool_timeout_secs = 600\n',
    'a header after a tab': '\n\t[[mcp.servers]]\nname = "web"\ntransport = "http"\ntool_timeout_secs = 600\n',
    'a header with a comment': '\n[[mcp.servers]] # [other.env]\nname = "web"\ntransport = "http"\ntool_timeout_secs = 600\n',
    'a table that ends in env': '\n[other.env]\nDSH_HOME = "/somewhere/else"\ntool_timeout_secs = 600\n',
  }
  it.each(Object.entries(others))('ZeroClaw, before %s', async (_, other) => {
    const { run, state } = panel(), path = join(home, '.zeroclaw', 'config.toml')
    const whole = block('zeroclaw') + other, old = whole.replace('tool_timeout_secs = 600\n', '')
    put(path, old)
    expect(await state('zeroclaw')).toBe('outdated')
    const preview = run('preview', 'zeroclaw')
    expect(preview.change).toEqual({ previousEntry: runtime.connectorCliPath, nextEntry: runtime.connectorCliPath, limit: 'tool_timeout_secs = 600' })
    const { undoToken } = run('write', 'zeroclaw', preview.token), now = read(path)
    expect(now.split(other.trim())).toHaveLength(2)
    expect(now.match(/tool_timeout_secs = 600/g)).toHaveLength(2)
    expect(await state('zeroclaw')).toBe('configured')
    expect(run('undo', 'zeroclaw', undoToken).status).toBe('undone')
    expect(read(path)).toBe(old)
  })

  it('Codex keeps its environment in a table of its own, and other tables do not count', () => {
    const { run } = panel(), path = join(home, '.codex', 'config.toml')
    put(path, block('codex').replace(JSON.stringify(runtime.dshHome), '"/old/dsh"') + '\n[shell_environment_policy.set]\nDSH_HOME = "/somewhere/else"\n')
    expect(run('preview', 'codex').change).toMatchObject({ previousDshHome: '/old/dsh', nextDshHome: runtime.dshHome })
  })

  const env = '[mcp_servers.other.env]\nDSH_HOME = "/somewhere/else"\nELECTRON_RUN_AS_NODE = "1"\n'
  it.each([
    ['codex', '.codex/config.toml', '\n' + env], ['grok-build', '.grok/config.toml', '\n' + env],
    ['hermes', WIN ? 'AppData/Local/hermes/config.yaml' : '.hermes/config.yaml', '  other:\n    url: "https://example.com/mcp"\n    env:\n      DSH_HOME: "/somewhere/else"\n      ELECTRON_RUN_AS_NODE: "1"\n'],
  ] as const)('%s, before the environment of another server', async (client, file, other) => {
    for (const customHome of [false, true]) {
      runtime.customHome = customHome
      const { run, state } = panel(), path = join(home, file)
      const old = older(block(client)) + other
      put(path, old)
      expect(await state(client)).toBe('outdated')
      const preview = run('preview', client)
      expect([preview.mode, preview.change]).toEqual(['update', { previousEntry: join(root, 'old', 'dsh-bridge.mjs'), nextEntry: runtime.connectorCliPath }])
      const { undoToken } = run('write', client, preview.token)
      expect(read(path).split(other.trim())).toHaveLength(2)
      expect(run('undo', client, undoToken).status).toBe('undone')
      expect(read(path)).toBe(old)
    }
  })
})

it('Windsurf: an entry left only in the old file shows in the panel and the report, and no longer counts once the new file has one', async () => {
  const { run, state } = panel(), old = put(join(home, '.codeium', 'windsurf', 'mcp_config.json'), block('windsurf')), before = read(old)
  const listed = () => doctorReport({ home: runtime.dshHome, locale: 'en', detected: [], view: () => ({ state: '', next: '' }) }).clients.listed.find(c => c.id === 'windsurf')
  expect(await state('windsurf')).toBe('check')
  expect(listed()).toMatchObject({ status: 'not_found', reasons: ['legacy_location'] })

  mkdirSync(WIN ? join(process.env.APPDATA!, 'devin') : join(home, '.config', 'devin'), { recursive: true })
  run('write', 'windsurf', run('preview', 'windsurf').token)
  expect(await state('windsurf')).toBe('configured')
  expect([listed()!.status, listed()!.reasons, read(old)]).toEqual(['config_visible', [], before])
})

it('a report leaves out a tool that is not there', () => {
  const { listed } = doctorReport({ home: runtime.dshHome, locale: 'en', detected: [], view: () => ({ state: '', next: '' }) }).clients
  expect(listed.filter(c => c.status === 'not_found')).toEqual([])
})

describe('a relative path in a variable', () => {
  const variables = [['pi', 'PI_CODING_AGENT_DIR'], ['claude-code', 'CLAUDE_CONFIG_DIR'], ['goose', 'GOOSE_PATH_ROOT'], ['mistral-vibe', 'VIBE_HOME'],
    ['copilot-cli', 'COPILOT_HOME'], ['picoclaw', 'PICOCLAW_HOME'], ['picoclaw', 'PICOCLAW_CONFIG'], ['mimo-code', 'MIMOCODE_HOME']] as const
  it.each(variables)('%s: %s moves the settings elsewhere, and nothing is said about the format', (client, variable) => {
    process.env[variable] = 'my-private-folder'
    for (const [lang, moved] of [['en', 'Check which settings file it really uses.'], ['zh', '请核对它实际用的是哪份配置。']] as const) {
      const { advice } = row(client, lang)
      expect(advice.filter(text => text.startsWith(variable + ' · ') && text.endsWith(moved))).toHaveLength(1)
      expect(advice.join()).not.toMatch(/file format|文件格式|my-private-folder/)
    }
    const { listed } = doctorReport({ home: runtime.dshHome, ids: [client], locale: 'en', detected: [], view: () => ({ state: '', next: '' }) }).clients
    expect(listed[0]!.reasons).toEqual(['moved_location'])
    if (USER_WRITABLE_CLIENTS.includes(client)) expect(panel().run('preview', client)).toMatchObject({ status: 'refused', code: 'moved', by: variable })
  })

  it('a file that really cannot be read is still named', () => {
    process.env.PI_CODING_AGENT_DIR = 'elsewhere'
    put(join(home, '.config', 'mcp', 'mcp.json'), '{ broken')
    expect(row('pi').advice).toEqual([expect.stringMatching(/^PI_CODING_AGENT_DIR · /), expect.stringMatching(/^~\/\.config\/mcp\/mcp\.json · Check the file format/)])
  })
})

it.runIf(WIN)('a folder without its drive is not looked for on the current one', async () => {
  const { state } = panel()
  for (const [client, variable, file] of [['copilot-cli', 'COPILOT_HOME', 'mcp-config.json'], ['codex', 'CODEX_HOME', 'config.toml']] as const) {
    const folder = join(root, client)
    mkdirSync(folder)
    for (const entry of [false, true]) {
      if (entry) put(join(folder, file), block(client))
      process.env[variable] = folder
      expect(await state(client)).toBe(entry ? 'configured' : 'installed')
      process.env[variable] = folder.slice(2)
      expect(await state(client)).toBeUndefined()
    }
  }
})

describe('VS Code Copilot files', () => {
  const vscode = (path: string, mode = '--write') => init('vscode-copilot', '--config', path, mode)

  it('a new or empty .vscode/mcp.json gets the old key, without what VS Code does not take there', () => {
    const fresh = join(project, '.vscode', 'mcp.json')
    mkdirSync(dirname(fresh))
    vscode(fresh)
    const empty = put(join(project, 'other', 'mcp.json'), '{}\n')
    vscode(empty)
    for (const path of [fresh, empty]) expect(JSON.parse(read(path))).toEqual({ servers: { 'dsh-bridge': { type: 'stdio', command: runtime.connectorNodePath,
      args: [runtime.connectorCliPath], env: { DSH_HOME: runtime.dshHome } } } })
  })

  it('the new files get mcpServers even when a stray servers key is there', () => {
    for (const path of [join(project, '.mcp.json'), join(home, '.copilot', 'mcp-config.json')]) {
      const before = '{\n  "servers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n'
      put(path, before)
      vscode(path)
      const { servers, mcpServers } = JSON.parse(read(path))
      expect(servers).toEqual({ other: { command: 'x' } })
      expect(mcpServers['dsh-bridge']).toMatchObject({ tools: ['*'], timeout: 620_000 })
      vscode(path, '--remove')
      expect(JSON.parse(read(path)).servers).toEqual(servers)
      expect(read(path)).not.toContain('dsh-bridge')
      // An earlier version could have written here under the old key. That entry can still go.
      const { tools: _, timeout: __, ...entry } = mcpServers['dsh-bridge']
      put(path, { servers: { 'dsh-bridge': entry } })
      vscode(path, '--remove')
      expect(read(path)).not.toContain('dsh-bridge')
    }
  })

  it('moving an old entry names the folder COPILOT_HOME sets', () => {
    put(join(project, '.vscode', 'mcp.json'), { servers: { 'dsh-bridge': { command: 'node', args: [runtime.connectorCliPath] } } })
    expect(row('vscode-copilot').advice).toEqual([expect.stringContaining('then add it to ~/.copilot/mcp-config.json or .mcp.json')])
    process.env.COPILOT_HOME = join(root, 'copilot')
    for (const [lang, text] of [['en', 'then add it to $COPILOT_HOME/mcp-config.json or .mcp.json'], ['zh', '再加到 $COPILOT_HOME/mcp-config.json 或']] as const) {
      expect(row('vscode-copilot', lang).advice).toEqual([expect.stringContaining(text)])
    }
  })
})

describe('the file VS Code Copilot and Copilot CLI share', () => {
  const pairs = [['vscode-copilot', 'copilot-cli'], ['copilot-cli', 'vscode-copilot']] as const

  it.each(pairs)('%s has nothing to add once %s has written it', async (client, other) => {
    const { run, state } = panel({ [client]: 's1', [other]: 's1' })
    mkdirSync(join(home, '.copilot'), { recursive: true })
    const { path } = run('write', other, run('preview', other, undefined, other).token, other), before = read(path)
    for (const profile of [client, undefined]) expect(run('preview', client, undefined, profile)).toMatchObject({ status: 'already-configured', client, path, by: other })
    expect([await state(client), await state(other)]).toEqual(['configured', 'configured'])
    // Its own entry is just that.
    expect(panel({ [other]: 's1' }).run('preview', other, undefined, other)).not.toHaveProperty('by')
    expect(read(path)).toBe(before)

    // Any other difference is still somebody's own setting.
    put(path, before.replace('"--remembered"', '"--mine",\n        "--remembered"'))
    expect(run('preview', client, undefined, client)).toMatchObject({ status: 'refused', code: 'conflict' })
  })

  it.each(pairs)('%s updates an earlier entry of %s and leaves it that tool’s', async (client, other) => {
    const { run, state } = panel({ [client]: 's1', [other]: 's1' }), path = join(home, '.copilot', 'mcp-config.json')
    const now = block(other, '--remembered', '--profile', other), old = older(now)
    put(path, old)
    expect([await state(client), await state(other)]).toEqual(['outdated', 'outdated'])
    const { undoToken } = run('write', client, run('preview', client, undefined, client).token, client)
    expect(read(path)).toBe(now)
    expect([await state(client), await state(other)]).toEqual(['configured', 'configured'])
    expect(run('undo', client, undoToken, client).status).toBe('undone')
    expect(read(path)).toBe(old)
  })

  describe.each(pairs)('%s, when this conversation does not have the access of %s', (client, other) => {
    const path = () => join(home, '.copilot', 'mcp-config.json')
    const theirs = () => '{\r\n  "theme": "dark",' + block(other, '--remembered', '--profile', other).slice(1).replaceAll('\n', '\r\n')

    it.each([['revoked', undefined], ['another conversation’s', 's2']])('takes the entry over (%s)', async (_, holder) => {
      for (const [profile, before] of [[client, theirs()], [undefined, theirs()], [client, older(theirs())]] as const) {
        const { run, state } = panel({ [client]: 's1', ...(holder ? { [other]: holder } : {}) })
        put(path(), before)
        const preview = run('preview', client, undefined, profile), own = profile ? ['--remembered', '--profile', profile] : []
        const previousEntry = before === theirs() ? runtime.connectorCliPath : join(root, 'old', 'dsh-bridge.mjs')
        expect(preview).toMatchObject({ status: 'preview', mode: 'update', change: { previousEntry, nextEntry: runtime.connectorCliPath, previousProfile: other } })
        expect(preview.snippet + '\n').toBe(block(client, ...own))
        expect(read(path())).toBe(before)
        const written = run('write', client, preview.token, profile)
        expect([written.status, written.mode]).toEqual(['written', 'update'])
        expect(JSON.parse(read(path()))).toEqual({ theme: 'dark', ...JSON.parse(block(client, ...own)) })
        expect(await state(client)).toBe('configured')
        expect(run('undo', client, written.undoToken, profile).status).toBe('undone')
        expect(read(path())).toBe(before)
      }
    })

    it('a preview made before that changes is refused, and nothing is written', () => {
      const grants: Record<string, string> = { [client]: 's1', [other]: 's1' }, { run } = panel(grants), before = older(theirs())
      put(path(), before)
      const answers = ([undefined, 's2'] as const).map(holder => {
        grants[other] = 's1'
        const { token, snippet } = run('preview', client, undefined, client)
        expect(snippet).toContain(`"${other}"`)
        if (holder) grants[other] = holder; else delete grants[other]
        return run('write', client, token, client)
      })
      // The other way round too: the access is back, so there is no reason to take the entry over.
      const { token, change } = run('preview', client, undefined, client)
      expect(change.previousProfile).toBe(other)
      grants[other] = 's1'
      for (const answer of [...answers, run('write', client, token, client)]) expect(answer).toMatchObject({ status: 'refused', op: 'write', code: 'changed' })
      expect(read(path())).toBe(before)
    })

    it.each([['s2', 's3'], [undefined, 's2'], ['s2', undefined]])('a preview is refused once that access went from %s to %s', (from, to) => {
      const grants: Record<string, string> = { [client]: 's1' }, { run } = panel(grants)
      const give = (holder?: string) => { if (holder) grants[other] = holder; else delete grants[other] }
      put(path(), theirs())
      const before = read(path())
      for (const profile of [client, undefined]) {
        give(from)
        const { token, change } = run('preview', client, undefined, profile)
        expect(change.previousProfile).toBe(other)
        give(to)
        expect(run('write', client, token, profile)).toMatchObject({ status: 'refused', op: 'write', code: 'changed' })
        expect(read(path())).toBe(before)
        expect(run('write', client, run('preview', client, undefined, profile).token, profile).status).toBe('written')
        put(path(), before)
      }
      // Where the other tool has no entry, its access makes no difference.
      put(path(), '{}\n')
      give(from)
      const { token } = run('preview', client, undefined, client)
      give(to)
      expect(run('write', client, token, client).status).toBe('written')
    })

    it('an entry that somebody edited is still left alone', () => {
      const { run } = panel({ [client]: 's1' })
      put(path(), theirs().replace('"--remembered"', '"--mine", "--remembered"'))
      expect(run('preview', client, undefined, client)).toMatchObject({ status: 'refused', code: 'conflict' })
    })

    it('the panel says whose access goes and whose comes', async () => {
      const { handle } = panel({ [client]: 's1' })
      for (const [locale, why, now, paired] of [['zh', '这个对话没有这条授权', `两款都改用 ${client} 的授权（`, '六位数字配对'],
        ['en', 'was revoked or belongs to another conversation', `both use the access for ${client} (`, 'six-digit code']] as const) {
        for (const profile of [client, undefined]) {
          put(path(), theirs())
          const { host, click, close } = await mounted(client, handle, locale, profile), box = await click('preview')
          expect([...box!.querySelectorAll('dd')].slice(1).map(dd => dd.textContent)).toEqual([`--profile ${other}`, profile ? `--profile ${client}` : '—'])
          const text = host.textContent!
          expect([why, now, paired].map(part => text.includes(part))).toEqual([true, !!profile, !profile])
          expect(text).not.toMatch(/旧路径|old bridge path|任务都发到|send their tasks/)
          expect(box!.querySelector('p')!.textContent!.length).toBeLessThan(locale === 'en' ? 290 : 150)
          if (locale === 'en') expect(text).not.toMatch(HAN)
          close()
        }
      }
    })
  })

  it('the host asks for the access itself: kept, revoked, and given to another conversation', async () => {
    const dir = join(runtime.dshHome, 'state', 'harness-bridge'), file = join(home, '.copilot', 'mcp-config.json'), sessions = ['s1', 's2']
    mkdirSync(dir, { recursive: true }); mkdirSync(dirname(file)); put(runtime.connectorNodePath, '')
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(Buffer)) // jsdom brings its own, and a real key is not one of those.
    const ctx = new Context(), peer = { principal: { kind: 'owner' as const }, signal: new AbortController().signal }
    const services = ctx as unknown as { provide(name: string, value: unknown): void }
    services.provide('connection', { allowsRemoteAuthorities: false, browserPeer: peer })
    services.provide('typert', { register() {} })
    services.provide('typertGateway', { registerService() {}, register() {} })
    services.provide('sessions', { get: (id: string) => sessions.includes(id) ? { id, header: { title: id } } : undefined })
    services.provide('agents', { get: (id: string) => sessions.includes(id) ? { id } : undefined, list: () => [] })
    const port: DesktopPort = { live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
      workerHost: () => ({ modeOf: () => 'workspace-write', cwdOf: () => root, setMode() {}, async create() { throw Error('no jobs') } }),
      agent: { inspect: () => ({ available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }), async run() { throw Error('no jobs') } } }
    const db = new JobStore(join(dir, LIVE_JOBS_SQLITE))
    const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dirname(runtime.connectorCliPath), connectorCliPath: runtime.connectorCliPath, connectorNodePath: runtime.connectorNodePath })
    try {
      await host.restored
      const ask = async (action: object, id = 's1') => parseView(JSON.parse(JSON.stringify(await host.control(id, parseAction(action), peer as never))), id)
      const enroll = (profile: string, id?: string) => ask({ kind: 'enroll-profile', profile, allowSend: false }, id)
      const revoke = async (profile: string) => ask({ kind: 'revoke-profile', profile, mode: 'revoke',
        version: (await ask({ kind: 'read' })).rememberedProfiles!.find(row => row.profile === profile)!.version })
      const config = async (op: ClientConfigOp, client: McpClient, token?: string) =>
        (await ask({ kind: 'client-config', op, client, profile: client, ...(token ? { token } : {}) })).clientConfig as any
      await enroll('copilot-cli'); await enroll('vscode-copilot')
      await config('write', 'copilot-cli', (await config('preview', 'copilot-cli')).token)
      const before = read(file)
      expect(await config('preview', 'vscode-copilot')).toMatchObject({ status: 'already-configured', by: 'copilot-cli' })

      put(file, older(before))
      const early = await config('preview', 'vscode-copilot')
      await revoke('copilot-cli')
      expect(await config('write', 'vscode-copilot', early.token)).toMatchObject({ status: 'refused', code: 'changed' })
      expect(read(file)).toBe(older(before))
      for (const again of [false, true]) {
        if (again) await enroll('copilot-cli', 's2')
        put(file, before)
        const preview = await config('preview', 'vscode-copilot')
        expect(preview).toMatchObject({ mode: 'update', change: { previousProfile: 'copilot-cli' } })
        const written = await config('write', 'vscode-copilot', preview.token)
        expect(JSON.parse(read(file)).mcpServers['dsh-bridge'].args.at(-1)).toBe('vscode-copilot')
        await config('undo', 'vscode-copilot', written.undoToken)
        expect(read(file)).toBe(before)
      }
      const late = await config('preview', 'vscode-copilot')
      await revoke('copilot-cli')
      expect(await config('write', 'vscode-copilot', late.token)).toMatchObject({ status: 'refused', code: 'changed' })
      expect(read(file)).toBe(before)
    } finally { await host.close(); await ctx.fiber.dispose(); db.close(); vi.unstubAllGlobals() }
  })

  it('what the panel said about the other tool’s access goes away with that access, by hand and for a tool with its own', async () => {
    const path = join(home, '.copilot', 'mcp-config.json'), theirs = block('copilot-cli', '--remembered', '--profile', 'copilot-cli')
    for (const gone of ['revoked', 'given away']) {
      put(path, theirs)
      const grants: Record<string, string> = { 'copilot-cli': 's1', 'vscode-copilot': 's1', cursor: 's1' }, p = await wholePanel(grants)
      const revoke = (tool: string) => p.click(`[data-hb-tool="${tool}"] > .hb-btn--danger`)
      const refresh = () => p.click('[data-hb="refresh"]')
      const places = [p.card, '[data-hb-tool="vscode-copilot"] .hb-tool-setup']
      await p.choose('vscode-copilot')
      for (const place of places) await p.click(place + ' [data-hb-config="preview"]')
      await revoke('cursor') // Nothing to do with it.
      for (const place of places) expect(p.find(place + ' [data-hb-config="already-box"]')!.textContent).toContain('两款都能用')
      if (gone === 'given away') { grants['copilot-cli'] = 's2'; await refresh() } else await revoke('copilot-cli')
      for (const place of places) {
        expect(p.find(place + ' .hb-config-box')).toBeNull()
        expect(p.find(place + ' [data-hb-config="preview"]')!.textContent).toBe('写入配置')
      }
      // It does not come back by itself either.
      grants['copilot-cli'] = 's1'
      await refresh()
      expect(p.find('[data-hb-tool="copilot-cli"]')).not.toBeNull()
      for (const place of places) expect(p.find(place + ' .hb-config-box')).toBeNull()
      delete grants['copilot-cli']
      for (const place of places) {
        await p.click(place + ' [data-hb-config="preview"]')
        expect(p.find(place + ' [data-hb-config="preview-box"]')!.textContent).toContain('这个对话没有这条授权')
      }
      await p.dispose()
    }
  })

  it.each([
    ['zh', `不用再写。${MCP_CLIENTS['vscode-copilot']} 和 ${MCP_CLIENTS['copilot-cli']} 共用这份配置文件`, '派出的任务都会显示「来自 copilot-cli」', 'vscode-copilot 这条授权用不上'],
    ['en', `${MCP_CLIENTS['vscode-copilot']} and ${MCP_CLIENTS['copilot-cli']} share this config file`, 'tasks from either one show “From copilot-cli”', 'The access for vscode-copilot is not used'],
  ] as const)('the panel says so, and whose name the tasks go under (%s)', async (locale, shares, tasks, spare) => {
    const result: ClientConfigResult = { status: 'already-configured', client: 'vscode-copilot', path: '/h/.copilot/mcp-config.json', by: 'copilot-cli' }
    for (const profile of ['vscode-copilot', undefined]) {
      const { text, close } = await shown(result, locale, profile)
      expect([text.includes(shares), text.includes(tasks), text.includes(spare)]).toEqual([true, true, !!profile])
      if (locale === 'en') expect(text).not.toMatch(HAN)
      close()
    }
    const { text, close } = await shown({ ...result, by: undefined }, locale)
    expect([text.includes(shares), text.includes(tasks)]).toEqual([false, false])
    close()
  })
})

describe('what reaches the panel', () => {
  const project = (clientConfig: object) => parseView({ ...enabledLiveView({ sessionId: 's1' }), clientConfig }, 's1').clientConfig
  const preview = (change: object) => ({ status: 'preview', client: 'cline', mode: 'update', path: '/h/x.json', fileExists: true, snippet: '{}', token: 'x'.repeat(22), change })
  const paths = { previousEntry: '/a/dsh-bridge.mjs', nextEntry: '/a/dsh-bridge.mjs' }

  it('every limit an update can add gets through, and nothing else in its place', () => {
    const clients = USER_WRITABLE_CLIENTS.filter(id => callLimits[id])
    expect(clients.length).toBeGreaterThan(7)
    for (const client of clients) {
      const { run } = panel(), text = block(client), { field, value } = callLimits[client]!
      let path = run('preview', client).path as string
      if (run('preview', client).code === 'missing-dir') { mkdirSync(path, { recursive: true }); path = run('preview', client).path }
      put(path, text.replace(new RegExp(`,?\\n *"?${field}"?(?: =|:) ${value}(?=,?\\n)`), ''))
      const { change } = run('preview', client)
      expect(change?.limit, client).toMatch(new RegExp(`^${field}(?: =|:) ${value}$`))
      expect(project(preview(change)), client).toEqual(preview(change))
      rmSync(path)
    }
    for (const limit of [620, '', 'timeout', 'timeout: 6', 'timeout: 620000 <b>', 'two words: 620000', null]) expect(project(preview({ ...paths, limit }))).toBeUndefined()
  })

  it('the tool that wrote a shared file is one we know', () => {
    const already = { status: 'already-configured', client: 'vscode-copilot', path: '/h/x.json' }
    expect(project({ ...already, by: 'copilot-cli' })).toEqual({ ...already, by: 'copilot-cli' })
    for (const by of ['toString', 'nobody', 1, '']) expect(project({ ...already, by })).toBeUndefined()
  })

  it('the other file and the access that goes are passed on whole or not at all', () => {
    const file = { mode: 'update', path: '/h/.codebuddy/mcp.json', backup: 'mcp.json.bak', undoToken: 'u'.repeat(22) }
    const refused = { status: 'refused', client: 'codebuddy', op: 'preview', code: 'jsonc' }
    expect(project({ ...refused, alsoWritten: [{ ...file, extra: 1 }] })).toEqual({ ...refused, alsoWritten: [file] })
    for (const bad of [{}, 'x', [null], [file, { ...file, undoToken: 'short' }], [{ ...file, path: '' }], [{ ...file, mode: 'all' }], [{ ...file, backup: 1 }]]) {
      expect(project({ ...refused, alsoWritten: bad })).toBeUndefined()
    }
    expect(project(preview({ ...paths, previousProfile: 'copilot-cli' }))).toEqual(preview({ ...paths, previousProfile: 'copilot-cli' }))
    for (const previousProfile of ['nobody', 'toString', '', 1]) expect(project(preview({ ...paths, previousProfile }))).toBeUndefined()
  })

  it('paths stay on screen when anything but the limit changes', async () => {
    const look = async (more: Partial<ClientConfigChange>) => {
      const { text, close } = await shown(preview({ ...paths, limit: 'timeout: 620', ...more }) as ClientConfigResult, 'en')
      close()
      return text.includes('Previous path')
    }
    expect(await look({})).toBe(false)
    expect(await look({ previousNode: '/old/node', nextNode: '/now/node' })).toBe(true)
    expect(await look({ previousDshHome: '', nextDshHome: '/now/dsh' })).toBe(true)
    expect(await look({ limit: undefined })).toBe(true)
    const { text, close } = await shown(preview({ ...paths, limit: 'timeout: 620', previousProfile: 'copilot-cli' }) as ClientConfigResult, 'en')
    expect(text).toContain('--profile copilot-cli')
    close()
  })

  it('an entry that also starts Node differently is not called one that lacks only the limit', () => {
    const { run } = panel(), entry = JSON.parse(block('cline')), server = entry.mcpServers['dsh-bridge']
    delete server.timeout
    server.env.ELECTRON_RUN_AS_NODE = '1'
    put(join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), entry)
    const { mode, change, snippet } = run('preview', 'cline')
    expect([mode, change]).toEqual(['update', { previousEntry: runtime.connectorCliPath, nextEntry: runtime.connectorCliPath }])
    expect(snippet).toContain('"timeout": 620')
    expect(snippet).not.toContain('ELECTRON_RUN_AS_NODE')
  })
})

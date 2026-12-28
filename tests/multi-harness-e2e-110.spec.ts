import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateClientConfig } from '../src/client-config-gen.ts'
import { DesktopClient } from '../src/desktop-client.ts'
import { grantScope } from '../src/grant-scope.ts'
import type { Command } from '../src/protocol.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { deviceRecordPath, loadDevice, saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'
import { openDesktop } from './fixtures/desktop-profiles.ts'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

describe('multi-harness contract', () => {
  it.each(['t3', 'claude-code', 'codex', 'cursor', 'windsurf', 'opencode', 'antigravity', 'generic'])(
    'round-trips %s manual, remembered and named launches through the real parser', client => {
      const root = process.cwd()
      const entryPath = join(root, 'bridge.mjs')
      const launch = (...flags: string[]) => {
        const output = generateClientConfig(['--client', client, ...(client === 'claude-code' ? ['--project'] : []), ...flags],
          { runtime: { command: process.execPath, runAsNode: false }, entryPath, dshHome: root, customHome: true, windows: false })
        const snippet = output.split('\n\n')[0]
        const server = client === 'codex' ? { args: JSON.parse(/^args = (.+)$/m.exec(snippet)![1]) } : JSON.parse(snippet)
        const argv: string[] = client === 'opencode' ? server.mcp['dsh-bridge'].command.slice(1)
          : (server.mcpServers?.['dsh-bridge'] ?? server).args
        expect(argv[0]).toBe(entryPath)
        return parseSubscriptionArgs(argv.slice(1))
      }
      const manual = launch()
      expect(manual).toEqual({ remembered: false })
      expect(createSubscriptionClient(manual, root)).toBeInstanceOf(DesktopClient)
      expect(() => launch('--profile', 'work')).toThrow('--remembered')
      expect(() => parseSubscriptionArgs(['--profile=work'])).toThrow('--remembered')
      expect(launch('--remembered')).toEqual(client === 't3' ? { remembered: true } : { remembered: true, profile: client })
      const profile = 'a'.repeat(32)
      const named = launch('--profile=' + profile, '--remembered', '--workspace', process.cwd())
      expect(named).toEqual({ remembered: true, profile, workspace: process.cwd() })
      expect(parseSubscriptionArgs(['--remembered', '--profile=' + profile])).toEqual({ remembered: true, profile })
      expect(() => launch('--remembered', '--profile', profile + 'a')).toThrow('--profile')
      expect(() => parseSubscriptionArgs(['--remembered', '--profile', profile + 'a'])).toThrow('INVALID_PROFILE')
    })

  it('passes the base and optional profile separately for legacy T3 and named desktop clients', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-init-clients-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const profile = 'a'.repeat(32)
    saveDevice(root, 'legacy', true)
    saveDevice(root, 'project', false, { profile })
    const legacy = createSubscriptionClient({ remembered: true }, root)
    const selected = createSubscriptionClient({ remembered: true, profile }, root)
    expect(legacy).toBeInstanceOf(RememberedClient)
    expect(legacy).toMatchObject({ dir: root })
    expect(selected).toBeInstanceOf(RememberedClient)
    expect(selected).toMatchObject({ dir: join(root, 'profiles', profile), profile })
    legacy.close()
    selected.close()
  })

  it('connects two generated profiles, hides foreign jobs and revokes only one of them mid-task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-multi-110-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
    const home = join(root, 'home'), dir = join(home, 'state', 'harness-bridge')
    saveDevice(dir, 'legacy', true)
    const old = readFileSync(deviceRecordPath(dir))
    const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
    await buildConnector({ version: '0.5.2', out: join(root, 'connector') })
    const entry = join(root, 'connector', 'dsh-bridge.mjs')

    async function enroll(name: 'codex' | 'claude-code') {
      const snippet = execFileSync(process.execPath, [
        entry, 'init', '--client', name, '--remembered', '--profile', name,
        ...(name === 'claude-code' ? ['--project'] : []),
      ], { encoding: 'utf8', windowsHide: true, env: { DSH_HOME: home, HOME: home, USERPROFILE: home } }).split('\n\n')[0]
      const argv: string[] = name === 'codex' ? JSON.parse(/^args = (.+)$/m.exec(snippet)![1])
        : JSON.parse(snippet).mcpServers['dsh-bridge'].args
      expect(argv).toEqual([entry, '--remembered', '--profile', name])
      const opts = parseSubscriptionArgs(argv.slice(1))
      expect(opts).toEqual({ remembered: true, profile: name })
      expect(deviceRecordPath(dir, name)).toBe(join(dir, 'profiles', name, 'paired-device.v1.json'))
      const missing = createSubscriptionClient(opts, dir)
      expect(missing).not.toBeInstanceOf(RememberedClient)
      expect(await missing.handle({ kind: 'connection' })).toMatchObject({ paired: false })
      missing.close()
      const session = 'main-' + name, device = saveDevice(dir, session, true, { profile: name })
      const scope = grantScope({ hostId: 'local', direction: 'in', grantId: device.id, bindingId: session })
      return { opts, session, device, scope }
    }
    const grants = [await enroll('codex'), await enroll('claude-code')]
    const db = new JobStore(':memory:')
    cleanup.push(() => db.close())
    // Each turn waits until it is stopped or the test lets it finish.
    const turns: string[] = [], stopped: string[] = [], finish = Promise.withResolvers<void>()
    const { host, close } = await openDesktop(dir, db, async (session, text, signal, emit) => {
      turns.push(session)
      emit('text', { attempt: 1, delta: text })
      const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => { stopped.push(session); resolve() }, { once: true }))
      await Promise.race([aborted, finish.promise])
      return { stopReason: 'end_turn', text: session + '/' + text }
    })
    cleanup.push(close)
    const [a, b] = grants.map(grant => {
      const client = createSubscriptionClient(grant.opts, dir)
      cleanup.push(() => client.close())
      return { ...grant, client }
    })
    for (const { client } of [a, b]) {
      expect(await client.handle({ kind: 'health' })).toMatchObject({ target: 'desktop', simulation: false, ready: true })
    }
    const submit = { kind: 'submit', requestId: 'identical', text: 'answer' } as const
    const [left, right] = await Promise.all([a.client.handle(submit), b.client.handle(submit)]) as { id: string }[]
    expect(left.id).not.toBe(right.id)
    for (const [{ client, scope }, own, foreign] of [[a, left.id, right.id], [b, right.id, left.id]] as const) {
      await vi.waitFor(() => expect(db.events(scope, own).some(e => e.type === 'text')).toBe(true), { timeout: 8000 })
      expect(await client.handle(submit)).toMatchObject({ id: own, state: 'running' })
      expect(await client.handle({ kind: 'list', requestId: submit.requestId })).toEqual([expect.objectContaining({ id: own })])
      const denied: Command[] = [
        { kind: 'status', id: foreign, trace: true }, { kind: 'events', id: foreign }, { kind: 'cancel', id: foreign },
        { kind: 'wait', id: foreign, timeoutMs: 0 }, { kind: 'list', beforeId: foreign }, { kind: 'list', open: true, afterId: foreign },
      ]
      for (const command of denied) await expect(client.handle(command)).rejects.toThrow('UNKNOWN_JOB')
      for (const kind of ['status', 'cancel'] as const) {
        expect(await client.handle({ kind, ids: [foreign] })).toEqual({ items: [{ id: foreign, ok: false, error: 'UNKNOWN_JOB' }] })
      }
      expect(await client.handle({ kind: 'wait', ids: [foreign] })).toEqual({ done: [], running: [], errors: [{ id: foreign, error: 'UNKNOWN_JOB' }] })
    }
    expect(turns.toSorted()).toEqual(['main-claude-code', 'main-codex'])
    const { rememberedProfiles } = await host.control(a.session, { kind: 'read' })
    const { version } = rememberedProfiles!.find(row => row.profile === 'codex')!
    await host.control(a.session, { kind: 'revoke-profile', profile: 'codex', mode: 'revoke', version })
    expect(stopped).toEqual(['main-codex'])
    expect(db.get(a.scope, left.id)).toMatchObject({ state: 'uncertain', error: 'PAIR_REVOKED' })
    expect(loadDevice(dir, 'codex')).toBeUndefined()
    await expect(a.client.handle({ kind: 'status', id: left.id })).rejects.toThrow('PAIR_REQUIRED')
    expect(loadDevice(dir, 'claude-code')).toEqual(b.device)
    expect(await b.client.handle({ kind: 'status', id: right.id })).toMatchObject({ state: 'running' })
    finish.resolve()
    expect(await b.client.handle({ kind: 'wait', id: right.id, until: 'terminal', timeoutMs: 5000 }))
      .toMatchObject({ job: { id: right.id, state: 'completed', result: 'main-claude-code/answer' } })
    expect(stopped).toEqual(['main-codex'])
    expect(readFileSync(deviceRecordPath(dir))).toEqual(old)
  }, 60_000)

  it('bundles the core modules without any DSH runtime import', async () => {
    const modules = ['client-config-gen', 'grant-scope', 'runtime-adapter', 'standalone-acp-adapter',
      'dsh-home', 'remembered-device', 'remembered-client', 'subscription-cli']
    const { metafile } = await build({
      absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: modules.map(name => 'src/' + name + '.ts'),
      bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24', outdir: 'dist', metafile: true,
    })
    expect(JSON.stringify(metafile.inputs)).not.toContain('@deepseek-ai/')
  })
})

#!/usr/bin/env node
// H09 copy of scripts/check-upgrade-data.mjs: the upgrade phase may pair the new plugin with another
// release's connector. node upgrade-mixed.mjs <old-release> <new-plugin-release> <upgrade-connector-release>
// Three fresh rc.2 Hosts, one private profile. Each release runs its own two
// Host entries and stdio connector. The local owner, balance and physical
// model reply are fixtures; no inference transport or desktop is installed.
import { execFile, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'

const self = fileURLToPath(import.meta.url)
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const endpoint = 'rollback-local'
const model = 'deepseek-v4.1-flash:1214'
const liveModel = { provider: 'smart-flash-live', model: 'flash-1214' }
const samples = ['old', 'upgrade'].map(tag => ({
  requestId: 'r6-rollback-' + tag, text: 'local fixture input ' + tag, answer: 'local fixture answer ' + tag,
}))
let step = 'arguments'
function check(value, label) { if (!value) throw Object.assign(Error(label), { check: label }) }
const same = (a, b, label) => check(isDeepStrictEqual(a, b), label)
function failure(error) {
  // No messages, job/session IDs, paths, pairing material or user text in the report.
  return { check: error.check ?? step,
    ...(typeof error.code === 'string' && /^[A-Z_]{2,36}$/.test(error.code) ? { code: error.code } : {}) }
}
async function until(probe, label) {
  const end = Date.now() + 6000
  do { const value = await probe(); if (value) return value; await delay(25) } while (Date.now() < end)
  check(false, label)
}

// Only this in-process adapter can finish a physical request. Run the same
// pre-send header gate as pi-ai; count every invocation, including bad retries.
async function offlineHost(host, answer) {
  const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const count = { calls: 0, unexpectedFetch: 0 }
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === 'https://ollama.com/api/balance')
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    count.unexpectedFetch++
    throw Error('offline fixture: no other fetch')
  }
  const provider = 'ollama-cloud', baseURL = 'https://ollama.com/v1'
  const profile = { apiKeyEnv: 'R6_FIXTURE_REF', api: 'openai-completions', baseURL, models: [{ id: model }] }
  host.provide('settings', { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { [provider]: profile } } }],
    configure: () => () => {} })
  host.provide('credentials', { resolve(ref) {
    check(ref === profile.apiKeyEnv, 'unexpected-fixture-reference')
    return { value: 'offline-placeholder' }
  } })
  class FixtureAdapter extends LlmAdapter {
    providerInfo(id) { return { id, name: 'Offline receipt fixture' } }
    async resolveModel(id, requested) {
      check(requested === model, 'unexpected-physical-model')
      return { provider: id, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 131072 } }
    }
    async *stream(options) {
      count.calls++
      const headers = new Headers()
      host.waterfall('llm-pi-ai/request-headers', { provider, model, baseURL, sessionId: options.sessionId }, headers, () => headers)
      const text = typeof answer === 'function' ? await answer(options) : answer
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  host.llm.registerAdapter([provider], new FixtureAdapter())
  return count
}

export async function withReleaseHost({ release, version, electron, answer }, use) {
  const root = process.cwd(), home = process.env.DSH_HOME
  check(process.send && home === join(root, 'dsh-home'), 'isolated-child-required')
  check(Boolean(process.versions.electron) === electron, 'host-runtime-mismatch')
  step = 'mount-rc2'
  // Resolve the four external rc.2 peer packages exactly where check-device
  // resolves them, without copying or writing into either release.
  const entries = ['smart-flash', 'bridge'].map(part => pathToFileURL(join(release, part, 'lib', 'index.js')).href)
  const hook = registerHooks({ resolve(id, context, next) {
    return next(id, entries.includes(context.parentURL) && id.startsWith('@deepseek-ai/')
      ? { ...context, parentURL: import.meta.url } : context)
  } })
  const { Context } = await import('@deepseek-ai/cordis')
  const kit = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const host = new Context()
  try {
    globalThis.fetch = () => { throw Error('offline fixture') }
    await host.plugin(await import('@deepseek-ai/dsh-session-persistence-jsonl'), { root: join(home, 'sessions'), compression: 'none' })
    await kit.mountAgentLoopTestDependencies(host, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' } })
    kit.provideWorkingDirectoryFixture(host, root)
    const { SandboxPolicyService } = await import('../../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js')
    await host.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: root })
    await host.plugin((await import('@deepseek-ai/dsh-typert-registry')).default)
    await host.plugin(await import('@deepseek-ai/dsh-client-connection'), { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 })
    await host.plugin((await import('@deepseek-ai/dsh-api-remote-access')).default)
    await host.plugin((await import('@deepseek-ai/dsh-api-gateway')).default)
    const count = await offlineHost(host, answer)
    step = 'load-release-entries'
    for (const entry of entries) check((await host.plugin(await import(entry))).state === 2, 'plugin-inactive')
    await kit.mountAgentLoopTestHarness(host)
    const flash = await json(join(home, 'state', 'smart-flash-subscriptions', 'activation.json'))
    check(flash.pid === process.pid && flash.version === version && flash.registered, 'flash-release-mismatch')
    return await use({ host, count, root, home, liveModel })
  } finally { try { await host.fiber.dispose() } finally { hook.deregister() } }
}

async function runHost({ phase, release, version, sid, receipts, savedPlan, electron, connector, connectorVersion, oldVersion }) {
  // 0.2.1 predates health.bridgeVersion, status trace and the dispatch endpoint column.
  const v021 = version === '0.2.1', old021 = oldVersion === '0.2.1'
  const { Client } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  const answer = samples[receipts.length]?.answer ?? 'unexpected replay'
  return withReleaseHost({ release, version, electron, answer }, async ({ host, count, root }) => {
    const client = new Client({ name: 'rollback-fixture', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    let handle
    try {

      step = 'open-original-session'
      handle = phase === 'old'
        ? await host.agents.create({ sessionId: sid, agentOptions: liveModel, meta: { cwd: root } })
        : await host.agents.resume({ resumeSessionId: sid, agentOptions: liveModel })
      const session = handle.agent.session
      check(session.id === sid, 'wrong-session')
      function history() {
        const expected = samples.slice(0, receipts.length).flatMap(s => [['user', s.text], ['assistant', s.answer]])
        const actual = session.deriveMessages().filter(m => m.role === 'user' || m.role === 'assistant')
          .map(m => [m.role, m.content.filter(c => c.type === 'text').map(c => c.text).join('')])
        same(actual, expected, 'persisted-conversation')
      }
      history()
      const panel = (namespace, command) => host.typertGateway.invoke({ peer: host.connection.browserPeer,
        namespace, method: 'request', args: { sessionId: sid, command } })
      const flashPanel = command => panel('smartFlashSimulation', command)
      step = 'read-endpoint-settings'
      let plan = (await flashPanel({ kind: 'read' })).endpointPlan
      if (savedPlan) same(plan, savedPlan, 'persisted-endpoint-plan')
      if (phase !== 'rollback') {
        step = 'save-nondefault-endpoint'
        const ep = plan.endpoints.find(e => e.route === 'ollama')
        check(ep && (phase !== 'old' || ep.id !== endpoint), 'initial-endpoint')
        for (const row of plan.endpoints) row.enabled = row === ep
        Object.assign(ep, { id: endpoint, label: 'Local ' + phase, limit: phase === 'old' ? 1 : 2 })
        const updated = (await flashPanel({ kind: 'saveEndpoints', plan })).endpointPlan
        same(updated, { ...plan, revision: plan.revision + 1 }, 'nondefault-plan-not-saved')
        plan = updated
      }

      step = 'connect-release-mcp'
      const program = join(connector, 'connector', 'dsh-bridge.mjs')
      const { ELECTRON_RUN_AS_NODE: _hostMode, ...connectorEnv } = process.env
      await client.connect(new StdioClientTransport({ command: process.env.R6_CONNECTOR_NODE,
        args: [program, ...(phase === 'old' || v021 ? [] : ['--remembered'])], cwd: root, stderr: 'ignore',
        env: connectorEnv }), { timeout: 7000 })
      check(client.getServerVersion()?.version === connectorVersion, 'connector-release-mismatch')
      const call = async (name, args = {}, conflict = false) => {
        const response = await client.callTool({ name: 'bridge_' + name, arguments: args }, { timeout: 12000 })
        const value = JSON.parse(response.content[0].text)
        if (conflict) check(response.isError === true && value.error?.reason === 'conflict', 'changed-input-not-conflict')
        else check(!response.isError, 'mcp-' + name + '-failed')
        return value
      }
      if (phase === 'old' || v021) {
        step = 'pair-private-owner'
        const bridge = command => panel('harnessBridge', command)
        const { alias } = await bridge({ kind: 'enable', alias: 'rollback-fixture' })
        await call('pair', { alias })
        const pending = await until(async () => {
          const { pending } = await bridge({ kind: 'read' })
          return pending && /^\d{6}$/.test(pending.code) && pending.code === (await call('connection')).code && pending
        }, 'fixture-pair-code')
        await bridge({ kind: 'pair', id: pending.id, accept: true, allowSend: true })
      }
      step = 'verify-connector-peer'
      const connection = await until(async () => { const c = await call('connection'); return c.paired && c }, 'unpaired')
      check(connection.allowSend && (phase === 'old' || v021 || connection.remembered === true), 'remembered-send-permission')
      const health = await call('health')
      check(health.mode === 'subscription' && health.target === 'desktop' && health.simulation === false &&
        (health.bridgeVersion === version || v021 && health.bridgeVersion == null) && (health.flashAvailable === true || v021 && health.diagnostics?.flashAvailable === true), 'bridge-release-mismatch')

      const stable = job => ({ id: job.id, requestId: job.requestId, sessionId: job.sessionId, state: job.state,
        result: job.result, startedAt: job.startedAt, lastSeq: job.lastSeq, simulation: job.simulation })
      if (phase !== 'rollback') {
        step = 'submit-distinct-fixture-turn'
        const { requestId, text, answer } = samples[receipts.length]
        const { id } = await call('submit', { requestId, text })
        check(typeof id === 'string' && id.length && !receipts.some(r => r.id === id), 'new-job-id')
        const { job } = await call('wait', { id, until: 'terminal', timeoutMs: 7000 })
        check(job.id === id && job.requestId === requestId && job.sessionId === sid && job.state === 'completed' &&
          job.result === answer && job.simulation === false && count.calls === 1, 'fixture-turn-not-completed-once')
        receipts.push(stable(job))
      }
      step = 'read-original-receipts-and-replay'
      for (let i = 0; i < receipts.length; i++) {
        const receipt = receipts[i], { requestId, text } = samples[i]
        const status = await call('status', { id: receipt.id, ...(v021 ? {} : { trace: true }) })
        same(stable(status), receipt, 'original-receipt-changed')
        check(v021 || old021 && i === 0 || status.trace?.endpoint === endpoint, 'original-task-endpoint')
        same(stable(await call('submit', { requestId, text })), receipt, 'same-input-not-original-receipt')
        await call('submit', { requestId, text: text + ' changed' }, true)
      }
      await handle.agent.whenIdle()
      history()
      const admitted = phase === 'rollback' ? 0 : 1
      check(count.calls === admitted && !count.unexpectedFetch, 'unexpected-model-call')
      same((await call('list')).map(j => j.id).sort(), receipts.map(r => r.id).sort(), 'extra-or-missing-job')
      await host.parallel('session/flush', session)
      return { receipts, plan, report: { phase, version, session: phase === 'old' ? 'created' : 'resumed',
        turns: receipts.length, planRevision: plan.revision, receipts: receipts.length, sameInput: receipts.length,
        conflicts: receipts.length, fixtureCalls: count.calls, extraCalls: count.calls - admitted,
        remembered: connection.remembered === true, hostNode: process.versions.node, electron: process.versions.electron ?? null } }
    } finally { try { await client.close() } finally { await handle?.dispose() } }
  })
}

export function fixtureEnv(root) {
  const home = join(root, 'dsh-home')
  const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, TMPDIR: root,
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), R6_CONNECTOR_NODE: process.execPath }
  for (const k of ['SystemRoot', 'windir', 'PATH', 'PATHEXT', 'SystemDrive', 'ComSpec']) if (process.env[k]) env[k] = process.env[k]
  return env
}

async function main([old, newer, conn, ...rest]) {
  const exe = undefined
  check(old && newer && conn && !rest.length, 'usage: <old-release> <new-plugin-release> <upgrade-connector-release>')
  const connDir = resolve(conn), connVersion = (await json(join(connDir, 'release-manifest.json'))).version
  const releases = [resolve(old), resolve(newer)]
  const versions = await Promise.all(releases.map(async dir => (await json(join(dir, 'release-manifest.json'))).version))
  check(versions.every(v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)) &&
    versions[0].localeCompare(versions[1], 'en', { numeric: true }) < 0, 'expected-old-then-new-release')
  const rc = (await json(new URL('../../../../node_modules/@deepseek-ai/dsh-agent-loop/package.json', import.meta.url))).version
  check(rc === '0.3.0-rc.2', 'rc2-required')
  const temp = resolve(tmpdir()), root = await mkdtemp(join(temp, 'h09-upmix-')), env = fixtureEnv(root)
  const sid = 'rollback-' + randomUUID()
  const report = { ok: false, rc, connectorNode: process.versions.node,
    fixture: 'isolated JSONL + owner RPC; in-memory balance and model; no network or CLI install', stages: [] }
  try {
    let receipts = [], savedPlan
    for (const phase of ['old', 'upgrade', 'rollback']) {
      const idx = Number(phase === 'upgrade'), release = releases[idx], version = versions[idx]
      report.phase = phase
      step = 'start-isolated-host'
      const p = fork(self, ['--host'], { cwd: root, execPath: exe ? resolve(exe) : process.execPath, execArgv: [],
        env: exe ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, timeout: 40000 })
      const closed = once(p, 'exit')
      let reply
      p.once('message', m => { reply = m })
      p.send({ phase, oldVersion: versions[0], release, version, sid, receipts, savedPlan, electron: !!exe,
        connector: phase === 'upgrade' ? connDir : release,
        connectorVersion: phase === 'upgrade' ? connVersion : (await json(join(release, 'release-manifest.json'))).connectorVersion ?? version })
      const [code, signal] = await closed
      if (reply?.failure) return Object.assign(report, { failure: reply.failure })
      check(code === 0 && reply?.report, signal ? 'host-terminated' : 'host-exited-without-report')
      report.stages.push(reply.report)
      receipts = reply.receipts; savedPlan = reply.plan
      if (phase === 'old') {
        step = 'remember-original-job-offline'
        const { stdout } = await promisify(execFile)(process.execPath, [join(release, 'connector', 'owner-device.mjs'),
          'remember', receipts[0].id, '--allow-send'], { env, cwd: root, windowsHide: true, timeout: 10000 })
        const grant = JSON.parse(stdout)
        check(grant.remembered && grant.allowSend && grant.changed, 'fresh-grant-not-enrolled')
      }
    }
    delete report.phase
    report.ok = true
    return report
  } catch (error) { return Object.assign(report, { failure: failure(error) }) }
  finally {
    check(dirname(resolve(root)) === temp && basename(root).startsWith('h09-upmix-'), 'unsafe-cleanup-target')
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main && process.argv[2] === '--host' && process.send) {
  const [input] = await once(process, 'message')
  let output
  try { output = await runHost(input) } catch (error) { output = { failure: failure(error) } }
  process.send(output, () => process.disconnect())
} else if (import.meta.main) {
  let result
  try { result = await main(process.argv.slice(2)) } catch (error) { result = { ok: false, failure: failure(error) } }
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}

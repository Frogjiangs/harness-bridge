#!/usr/bin/env node
// H09 · mixed versions: node mixed.mjs <plugin-release-dir> <connector-release-dir> <out.json>
// One isolated rc.2 Host (check-upgrade-data's withReleaseHost) loads the plugin pair of the first
// directory; the MCP connector of the second directory talks to it over the private pipe.
// Pair with send permission, run one fixture turn, then re-pair read-only. Records only shapes:
// keys, isError/reason, and whether requestId came back as the original, null or absent.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { fixtureEnv, withReleaseHost } from '../../../../scripts/check-upgrade-data.mjs'

const self = fileURLToPath(import.meta.url)
const REQ = 'h09-mixed-request-1', TEXT = 'local fixture input h09', ANSWER = 'local fixture answer h09'
const keys = v => v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort() : Array.isArray(v) ? ['<array>'] : [typeof v]
function rid(v) { return v === undefined ? 'absent' : v === null ? 'null' : v === REQ ? 'original' : 'other' }

async function hostRun({ plugin, connector, version }) {
  const { Client } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  return withReleaseHost({ release: plugin, version, electron: false, answer: ANSWER }, async ({ host, count, root, liveModel }) => {
    const out = { calls: {} }
    const sid = 'h09-' + Date.now()
    const handle = await host.agents.create({ sessionId: sid, agentOptions: liveModel, meta: { cwd: root } })
    const panel = (namespace, command) => host.typertGateway.invoke({ peer: host.connection.browserPeer,
      namespace, method: 'request', args: { sessionId: sid, command } })
    const bridge = command => panel('harnessBridge', command)
    const until = async (probe) => { const end = Date.now() + 6000; do { const v = await probe(); if (v) return v; await delay(25) } while (Date.now() < end); return undefined }
    const clients = []
    async function connect() {
      const client = new Client({ name: 'h09-mixed', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
      const { ELECTRON_RUN_AS_NODE: _x, ...env } = process.env
      await client.connect(new StdioClientTransport({ command: process.env.R6_CONNECTOR_NODE,
        args: [join(connector, 'connector', 'dsh-bridge.mjs')], cwd: root, stderr: 'ignore', env }), { timeout: 7000 })
      clients.push(client)
      return client
    }
    const callOn = client => async (tag, name, args = {}) => {
      let r
      try { r = await client.callTool({ name: 'bridge_' + name, arguments: args }, { timeout: 12000 }) }
      catch (e) { out.calls[tag] = { threw: String(e?.code ?? 'error') }; return undefined }
      let value; try { value = JSON.parse(r.content[0].text) } catch { value = r.content[0]?.text }
      const rec = { isError: r.isError === true, keys: keys(value) }
      if (r.isError) { rec.reason = value?.error?.reason ?? null; rec.message = value?.error?.message ?? null }
      const job = value?.job ?? (Array.isArray(value) ? value[0] : value?.items?.[0]?.value ?? value)
      if (job && typeof job === 'object' && 'id' in job) { rec.jobKeys = keys(job); rec.requestId = rid(job.requestId) }
      if (Array.isArray(value)) rec.length = value.length
      out.calls[tag] = rec
      return value
    }
    try {
      const { alias } = await bridge({ kind: 'enable', alias: 'h09-mixed' })
      async function pairAs(client, allowSend) {
        const call = callOn(client)
        await call((allowSend ? 'w' : 'r') + ':pair', 'pair', { alias })
        const pending = await until(async () => {
          const { pending } = await bridge({ kind: 'read' })
          const c = await client.callTool({ name: 'bridge_connection', arguments: {} }, { timeout: 12000 })
          const code = JSON.parse(c.content[0].text).code
          return pending && /^\d{6}$/.test(pending.code) && pending.code === code && pending
        })
        if (!pending) { out.calls[(allowSend ? 'w' : 'r') + ':pair-code'] = { failed: true }; return false }
        await bridge({ kind: 'pair', id: pending.id, accept: true, allowSend })
        return !!await until(async () => { const c = JSON.parse((await client.callTool({ name: 'bridge_connection', arguments: {} })).content[0].text); return c.paired && c })
      }
      const w = await connect(); const cw = callOn(w)
      out.server = w.getServerVersion()?.version
      if (!await pairAs(w, true)) return out
      await cw('w:connection', 'connection'); const health = await cw('w:health', 'health')
      out.health = { bridgeVersion: health?.bridgeVersion ?? null, target: health?.target, mode: health?.mode, simulation: health?.simulation, write: health?.write, canSendNow: health?.canSendNow, diagnostics: health?.diagnostics ?? null }
      const sub = await cw('w:submit', 'submit', { requestId: REQ, text: TEXT })
      const id = sub?.id
      if (typeof id !== 'string') return out
      await cw('w:wait', 'wait', { id, until: 'terminal', timeoutMs: 7000 })
      await cw('w:status', 'status', { id })
      await cw('w:status-trace', 'status', { id, trace: true })
      await cw('w:status-ids', 'status', { ids: [id] })
      await cw('w:list', 'list', {})
      await cw('w:list-req', 'list', { requestId: REQ })
      await cw('w:events', 'events', { id })
      await cw('w:route', 'route', {})
      await cw('w:submit-same', 'submit', { requestId: REQ, text: TEXT })
      await cw('w:submit-changed', 'submit', { requestId: REQ, text: TEXT + ' changed' })
      await cw('w:submit-new', 'submit', { requestId: REQ + '-new', text: TEXT, sessionId: 'new' })
      await cw('w:submit-new-slash', 'submit', { requestId: REQ + '-new-slash', text: '/help', sessionId: 'new' })
      await cw('w:cancel-done', 'cancel', { id })
      await cw('w:disconnect', 'disconnect')
      await w.close()
      const r = await connect(); const cr = callOn(r)
      if (!await pairAs(r, false)) return out
      await cr('r:connection', 'connection')
      await cr('r:list', 'list', {})
      await cr('r:list-req', 'list', { requestId: REQ })
      await cr('r:status', 'status', { id })
      await cr('r:status-ids', 'status', { ids: [id] })
      await cr('r:wait', 'wait', { id, until: 'terminal', timeoutMs: 1000 })
      await cr('r:events', 'events', { id })
      await cr('r:submit', 'submit', { requestId: 'h09-ro-2', text: TEXT })
      await cr('r:cancel', 'cancel', { id })
      out.modelCalls = count.calls
      await handle.agent.whenIdle()
      return out
    } finally {
      for (const c of clients) { try { await c.close() } catch {} }
      await handle.dispose()
    }
  })
}

async function main([plugin, connector, outFile]) {
  plugin = resolve(plugin); connector = resolve(connector)
  const version = JSON.parse(await readFile(join(plugin, 'release-manifest.json'), 'utf8')).version
  const cversion = JSON.parse(await readFile(join(connector, 'release-manifest.json'), 'utf8')).version
  const temp = resolve(tmpdir()), root = await mkdtemp(join(temp, 'h09-mixed-'))
  try {
    const p = fork(self, ['--host'], { cwd: root, execArgv: [], env: fixtureEnv(root), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, timeout: 60000 })
    const closed = once(p, 'exit'); let reply
    p.once('message', m => { reply = m })
    p.send({ plugin, connector, version })
    const [code, signal] = await closed
    const lt0219 = v => typeof v === 'string' && v.localeCompare('0.2.19', 'en', { numeric: true }) < 0
    const checks = {}
    if (reply && !reply.failure && lt0219(version) && !lt0219(cversion)) {
      const subNew = reply.calls?.['w:submit-new']
      const subSlash = reply.calls?.['w:submit-new-slash']
      const newOk = Boolean(subNew?.isError && (subNew.reason === 'ACTION_NOT_ALLOWED' || subNew.reason === 'BOUND_SESSION_ONLY')
        && typeof subNew.message === 'string' && /插件版本旧.*升级/.test(subNew.message))
      const slashOk = Boolean(subSlash?.isError && subSlash.reason === 'ACTION_NOT_ALLOWED'
        && typeof subSlash.message === 'string' && !/插件版本旧/.test(subSlash.message))
      checks.oldPluginParallelHint = { ok: newOk, reason: subNew?.reason ?? null, message: subNew?.message ?? null }
      checks.oldPluginSlashExcluded = { ok: slashOk, reason: subSlash?.reason ?? null, message: subSlash?.message ?? null }
      if (!newOk || !slashOk) {
        reply.failure = { check: !newOk ? 'old-plugin-parallel-hint' : 'old-plugin-slash-excluded' }
      }
    }
    const result = { plugin: version, connector: cversion, exit: code, signal, ...(reply ?? { failure: 'no-report' }), ...(Object.keys(checks).length ? { checks } : {}) }
    await writeFile(outFile, JSON.stringify(result, null, 2))
    console.log(JSON.stringify({ plugin: version, connector: cversion, ok: !!reply && !reply.failure, failure: reply?.failure, ...(Object.keys(checks).length ? { checks } : {}) }))
    if (!reply || reply.failure) process.exitCode = 1
  } finally {
    if (dirname(root) === temp && basename(root).startsWith('h09-mixed-')) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (import.meta.main && process.argv[2] === '--host' && process.send) {
  const [input] = await once(process, 'message')
  let output
  try { output = await hostRun(input) } catch (error) { output = { failure: { check: error?.check ?? 'host', code: typeof error?.code === 'string' ? error.code : undefined, message: String(error?.message ?? error).slice(0, 200) } } }
  process.send(output, () => process.disconnect())
} else if (import.meta.main) await main(process.argv.slice(2))

#!/usr/bin/env node
// H09 · pending review (uncertain) across versions:
// node uncertain.mjs <crash-release> <open-release> <rollback-release> <out.json>
// 1 crash: a fixture turn hangs, the Host process exits while it runs (journal says running).
// 2 open: the job must be uncertain, the session paused; the owner reconciles in the panel; one new turn.
// 3 rollback: still uncertain, still reviewed (no pause), the new turn's receipt is intact; no model call.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { fixtureEnv, withReleaseHost } from '../../../../scripts/check-upgrade-data.mjs'

const self = fileURLToPath(import.meta.url)
const until = async probe => { const end = Date.now() + 7000; do { const v = await probe(); if (v) return v; await delay(25) } while (Date.now() < end); return undefined }

async function hostRun({ phase, release, version, sid, state }) {
  const { Client } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  const hang = phase === 'crash'
  return withReleaseHost({ release, version, electron: false,
    answer: hang ? () => new Promise(() => {}) : 'local fixture answer h09 after review' }, async ({ host, count, root, liveModel }) => {
    const out = { phase, version, steps: {} }
    const handle = phase === 'crash'
      ? await host.agents.create({ sessionId: sid, agentOptions: liveModel, meta: { cwd: root } })
      : await host.agents.resume({ resumeSessionId: sid, agentOptions: liveModel })
    const panel = command => host.typertGateway.invoke({ peer: host.connection.browserPeer,
      namespace: 'harnessBridge', method: 'request', args: { sessionId: sid, command } })
    const client = new Client({ name: 'h09-uncertain', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    const { ELECTRON_RUN_AS_NODE: _x, ...env } = process.env
    await client.connect(new StdioClientTransport({ command: process.env.R6_CONNECTOR_NODE,
      args: [join(release, 'connector', 'dsh-bridge.mjs')], cwd: root, stderr: 'ignore', env }), { timeout: 7000 })
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name: 'bridge_' + name, arguments: args }, { timeout: 12000 })
      let v; try { v = JSON.parse(r.content[0].text) } catch { v = null }
      return { isError: r.isError === true, value: v }
    }
    const { alias } = await panel({ kind: 'enable', alias: 'h09-uncertain' })
    await call('pair', { alias })
    const pending = await until(async () => {
      const { pending } = await panel({ kind: 'read' })
      return pending && pending.code === (await call('connection')).value?.code && pending
    })
    await panel({ kind: 'pair', id: pending.id, accept: true, allowSend: true })
    await until(async () => (await call('connection')).value?.paired)
    if (phase === 'crash') {
      const s = await call('submit', { requestId: 'h09-hang', text: 'local fixture input h09 hang' })
      const id = s.value?.id
      out.steps.submit = { isError: s.isError, state: s.value?.state }
      const running = await until(async () => (await call('status', { id })).value?.state === 'running')
      out.steps.running = !!running
      // Keep the session file (as a crash after the last write would), not the turn's end.
      await Promise.race([host.parallel('session/flush', handle.agent.session), delay(3000)])
      // Exit here, before withReleaseHost disposes the Host (which would wait on the hung turn).
      process.send({ out, state: { hung: id }, crash: true }, () => process.exit(0))
      await new Promise(() => {})
    }
    const st = await call('status', { id: state.hung })
    out.steps.hungStatus = { isError: st.isError, state: st.value?.state ?? st.value?.error?.reason }
    const view = await panel({ kind: 'read' })
    const row = (view.jobs ?? view.recent ?? []).find?.(j => j.id === state.hung)
    out.steps.panelNeedsReview = row?.needsReview ?? null
    if (phase === 'open') {
      const blocked = await call('submit', { requestId: 'h09-blocked', text: 'local fixture input h09 blocked' })
      out.steps.blockedSubmit = { isError: blocked.isError, reason: blocked.value?.error?.reason ?? null, state: blocked.value?.state }
      try { await panel({ kind: 'reconcile', id: state.hung }); out.steps.reconcile = 'ok' } catch (e) { out.steps.reconcile = String(e?.message ?? e).slice(0, 80) }
      const next = await call('submit', { requestId: 'h09-after', text: 'local fixture input h09 after' })
      out.steps.afterSubmit = { isError: next.isError, reason: next.value?.error?.reason ?? null }
      if (!next.isError) {
        const w = await call('wait', { id: next.value.id, until: 'terminal', timeoutMs: 7000 })
        out.steps.afterState = w.value?.job?.state
        state.after = next.value.id
      }
    } else {
      const again = await call('submit', { requestId: 'h09-after', text: 'local fixture input h09 after' })
      out.steps.afterReplay = { isError: again.isError, sameId: again.value?.id === state.after, state: again.value?.state, reason: again.value?.error?.reason ?? null }
      const fresh = await call('submit', { requestId: 'h09-rollback-new', text: 'local fixture input h09 rollback new' })
      out.steps.rollbackSubmit = { isError: fresh.isError, reason: fresh.value?.error?.reason ?? null }
      if (!fresh.isError) out.steps.rollbackState = (await call('wait', { id: fresh.value.id, until: 'terminal', timeoutMs: 7000 })).value?.job?.state
    }
    out.modelCalls = count.calls
    try { await client.close() } catch {}
    await handle.agent.whenIdle()
    await host.parallel('session/flush', handle.agent.session)
    await handle.dispose()
    return { out, state }
  })
}

async function main([a, b, c, outFile]) {
  const dirs = [a, b, c].map(d => resolve(d))
  const versions = await Promise.all(dirs.map(async d => JSON.parse(await readFile(join(d, 'release-manifest.json'), 'utf8')).version))
  const temp = resolve(tmpdir()), root = await mkdtemp(join(temp, 'h09-unc-'))
  const report = { versions, phases: [] }
  try {
    let state = {}
    const sid = 'h09-unc-' + Date.now()
    for (const [i, phase] of ['crash', 'open', 'rollback'].entries()) {
      const p = fork(self, ['--host'], { cwd: root, execArgv: [], env: fixtureEnv(root), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, timeout: 60000 })
      const closed = once(p, 'exit'); let reply
      p.on('message', m => { reply = m })
      p.send({ phase, release: dirs[i], version: versions[i], sid, state })
      const [code] = await closed
      if (!reply || reply.failure) { report.phases.push({ phase, exit: code, failure: reply?.failure ?? 'no-report' }); break }
      report.phases.push({ ...reply.out, exit: code }); state = reply.state
    }
  } finally {
    await writeFile(outFile, JSON.stringify(report, null, 2))
    if (dirname(root) === temp && basename(root).startsWith('h09-unc-')) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
  console.log(JSON.stringify(report))
}

if (import.meta.main && process.argv[2] === '--host' && process.send) {
  const [input] = await once(process, 'message')
  let output
  try { output = await hostRun(input) } catch (error) { output = { failure: { message: String(error?.message ?? error).slice(0, 200) } } }
  // The crash phase leaves its running turn behind on purpose: no dispose, no flush of the job.
  process.send(output, () => output?.crash ? process.exit(0) : process.disconnect())
} else if (import.meta.main) await main(process.argv.slice(2))

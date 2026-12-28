// @vitest-environment node
/**
 * Bounded fast retry regression suite for `PeerCoordinator` result delivery (`peer.result`).
 *
 * Covers:
 * 1. Transient `sendEdgeResult` failure recovers automatically within ~1s (default backoff)
 *    instead of stalling until the 60s `peer.query` deadline fallback.
 * 2. Real encrypted `local-link` (`createPeerNode`) short reachability blip recovers in ~1s.
 * 3. Exhausting all bounded retries (1 initial + 3 retries, < 2s) cleanly preserves the
 *    original 60s `peer.query` fallback with zero result loss.
 * 4. Duplicate delivery after a lost ack stays strictly idempotent on the sender state machine
 *    and immediately stops further retries on `EDGE_ALREADY_ENDED`.
 * 5. Non-transient errors (`PAIR_REVOKED`, `E_LINK_REVOKED`, `GRANT_REVOKED`, invalid message,
 *    protocol error, explicit `{ accepted: false }` ack) stop immediately with 0 retries.
 * 6. Mid-backoff revocation (`revokeGrant`, `handleIncomingRevokeGrant`, grant
 *    rotation), external `AbortSignal`, and `close()` immediately cancel pending timers with
 *    0 extra sends, 0 leaked abort listeners, and verified `clearTimeout` cancellation (not relying
 *    on `unref()` alone).
 * 7. Revocation while dialing over real encrypted `local-link` (initial push or retry, local or
 *    remote revoke) delivers 0 result packets to the peer.
 * 8. Same-tick revocation/close interleaved with task completion sends 0 packets after
 *    stop, and synchronous `sendEdgeResult` throws are handled without unhandled rejections.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  PeerCoordinator,
  type InboundExecutor,
  type PeerCoordinatorOptions,
  type PeerDispatchRequest,
  type PeerEdgeResultAck,
  type PeerEdgeResultNotice,
  type PeerQueryEdgeRequest,
  type PeerRemoteRevokedNotice,
  type PeerRevokeNotice,
  type PeerStopEdgeRequest,
  type PeerTransport,
} from '../src/peer-coordinator.ts'
import { createPeerNode, type PeerNode } from '../src/peer-link-transport.ts'

const runner = process.env.VITEST ? await import('vitest') : await import('node:test')
const describe: (name: string, body: () => void) => void = runner.describe
const it: (name: string, body: () => void | Promise<void>) => void = runner.it
const afterEach: (body: () => void) => void = runner.afterEach

const openCoordinators: PeerCoordinator[] = []
const openNodes: PeerNode[] = []
const tempDirs: string[] = []

function trackCoord(coord: PeerCoordinator): PeerCoordinator {
  openCoordinators.push(coord)
  return coord
}

function trackNode(node: PeerNode): PeerNode {
  openNodes.push(node)
  return node
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const coord of openCoordinators.splice(0)) {
    coord.close()
  }
  for (const node of openNodes.splice(0)) {
    await node.close().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* best-effort cleanup */
    }
  }
})

type ResultHandler = (
  attempt: number,
  toId: string,
  notice: PeerEdgeResultNotice,
  deliver: () => Promise<PeerEdgeResultAck>,
) => Promise<PeerEdgeResultAck>

interface PairHarness {
  readonly a: PeerCoordinator
  readonly b: PeerCoordinator
  readonly resultAttempts: () => number
  readonly resultTimestamps: () => readonly number[]
  readonly queryCalls: () => number
}

function createPairHarness(opts?: {
  readonly onSendEdgeResult?: ResultHandler
  readonly executor?: InboundExecutor
  readonly bOptions?: Partial<PeerCoordinatorOptions> & Record<string, unknown>
  readonly aOptions?: Partial<PeerCoordinatorOptions>
}): PairHarness {
  const peers = new Map<string, PeerCoordinator>()
  let attempts = 0
  const timestamps: number[] = []
  let queries = 0

  const makeTransport = (fromId: string): PeerTransport => {
    const target = (toId: string): PeerCoordinator => {
      const dest = peers.get(toId)
      if (!dest) throw new Error(`UNKNOWN_PEER:${toId}`)
      return dest
    }
    return {
      sendDispatch: async (toId: string, req: PeerDispatchRequest) =>
        target(toId).handleIncomingDispatch(fromId, req),
      sendStopEdge: async (toId: string, req: PeerStopEdgeRequest) =>
        target(toId).handleIncomingStopEdge(fromId, req),
      sendRevokeGrant: async (toId: string, req: PeerRevokeNotice) =>
        target(toId).handleIncomingRevokeGrant(fromId, req),
      sendEdgeResult: async (toId: string, notice: PeerEdgeResultNotice) => {
        attempts += 1
        timestamps.push(Date.now())
        const deliver = () => target(toId).handleIncomingEdgeResult(fromId, notice)
        if (opts?.onSendEdgeResult) {
          return opts.onSendEdgeResult(attempts, toId, notice, deliver)
        }
        return deliver()
      },
      sendRemoteRevoked: async (toId: string, notice: PeerRemoteRevokedNotice) =>
        target(toId).handleIncomingRemoteRevoked(fromId, notice),
      sendQueryEdge: async (toId: string, req: PeerQueryEdgeRequest) => {
        queries += 1
        return target(toId).handleIncomingQueryEdge(fromId, req)
      },
    }
  }

  const a = trackCoord(
    new PeerCoordinator({
      instanceId: 'inst-A',
      transport: makeTransport('inst-A'),
      executor: async () => ({ text: 'unused-A' }),
      defaultDeadlineMs: 60_000,
      ...(opts?.aOptions ?? {}),
    }),
  )
  const b = trackCoord(
    new PeerCoordinator({
      instanceId: 'inst-B',
      transport: makeTransport('inst-B'),
      executor: opts?.executor ?? (async (ctx) => ({ text: `done:${ctx.text}` })),
      ...(opts?.bOptions ?? {}),
    } as PeerCoordinatorOptions),
  )
  peers.set('inst-A', a)
  peers.set('inst-B', b)

  a.registerGrant({
    grantId: 'grant-ab',
    direction: 'outbound',
    peerInstanceId: 'inst-B',
    generation: 1,
    workspaceRefs: ['ws-1'],
  })
  b.registerGrant({
    grantId: 'grant-ab',
    direction: 'inbound',
    peerInstanceId: 'inst-A',
    generation: 1,
    workspaceRefs: ['ws-1'],
  })

  return {
    a,
    b,
    resultAttempts: () => attempts,
    resultTimestamps: () => timestamps,
    queryCalls: () => queries,
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await delay(stepMs)
  }
  assert.ok(check(), `condition did not become true within ${timeoutMs}ms`)
}

function runChildProcess(script: string, timeoutMs = 8_000): Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child process hung past ${timeoutMs}ms; stdout=${stdout} stderr=${stderr}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - started })
    })
  })
}

const COORDINATOR_MODULE_URL = pathToFileURL(
  fileURLToPath(new URL('../src/peer-coordinator.ts', import.meta.url)),
).href

describe('peer-coordinator result delivery bounded fast retry (A3)', () => {
  it('1. recovers transient sendEdgeResult failure automatically within ~1s instead of waiting 60s', async () => {
    const h = createPairHarness({
      onSendEdgeResult: async (attempt, _to, _notice, deliver) => {
        if (attempt === 1) {
          throw Object.assign(new Error('the listener closed the link'), {
            code: 'E_LINK_CLOSED',
            reason: 'link-lost',
          })
        }
        return deliver()
      },
    })

    const started = Date.now()
    const dispatched = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-fast-1',
      edgeId: 'edge-fast-1',
      workspaceRef: 'ws-1',
      text: 'transient-once',
      deadline: Date.now() + 60_000,
    })
    assert.equal(dispatched.ok, true)

    const resolved = await h.a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-fast-1', 1_500)
    const elapsed = Date.now() - started

    assert.equal(resolved.state, 'completed')
    assert.equal(resolved.resultText, 'done:transient-once')
    assert.equal(h.resultAttempts(), 2)
    assert.equal(h.queryCalls(), 0)
    assert.ok(elapsed < 1_500, `expected fast retry recovery < 1500ms, got ${elapsed}ms`)
  })

  it('1b. recovers over real encrypted local-link (createPeerNode) after a brief reachability blip', async () => {
    const base = makeTempDir('hb-peer-retry-e2e-')
    const discoveryDir = join(base, 'discovery')
    mkdirSync(discoveryDir, { recursive: true })
    const key = randomBytes(32)
    const tag = randomBytes(4).toString('hex')
    const aliasA = `hb-ra-${tag}`
    const aliasB = `hb-rb-${tag}`

    let releaseExec!: () => void
    const execGate = new Promise<void>((resolve) => {
      releaseExec = resolve
    })
    let execStarted!: () => void
    const execRunning = new Promise<void>((resolve) => {
      execStarted = resolve
    })

    const nodeA = trackNode(
      await createPeerNode({
        instanceId: 'inst-A',
        peerInstanceId: 'inst-B',
        alias: aliasA,
        peerAlias: aliasB,
        deviceKey: key,
        discoveryDir,
        privateDirVerified: true,
        dbPath: join(base, 'a.sqlite'),
        executor: async () => ({ text: 'unused-A' }),
      }),
    )
    const nodeB = trackNode(
      await createPeerNode({
        instanceId: 'inst-B',
        peerInstanceId: 'inst-A',
        alias: aliasB,
        peerAlias: aliasA,
        deviceKey: key,
        discoveryDir,
        privateDirVerified: true,
        dbPath: join(base, 'b.sqlite'),
        executor: async (ctx) => {
          execStarted()
          await execGate
          return { text: `e2e:${ctx.text}` }
        },
      }),
    )

    nodeA.coordinator.registerGrant({
      grantId: 'grant-ab',
      direction: 'outbound',
      peerInstanceId: 'inst-B',
      generation: 1,
      workspaceRefs: ['ws-1'],
    })
    nodeB.coordinator.registerGrant({
      grantId: 'grant-ab',
      direction: 'inbound',
      peerInstanceId: 'inst-A',
      generation: 1,
      workspaceRefs: ['ws-1'],
    })

    const dispatched = await nodeA.coordinator.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-e2e',
      edgeId: 'edge-e2e',
      workspaceRef: 'ws-1',
      text: 'blip-recovery',
      deadline: Date.now() + 60_000,
    })
    assert.equal(dispatched.ok, true)
    await execRunning

    // Temporarily hide A's discovery beacon so B's first peer.result fails with PEER_NOT_DISCOVERED.
    const targetFile = readdirSync(discoveryDir).find((name) => {
      if (!name.endsWith('.json')) return false
      try {
        return JSON.parse(readFileSync(join(discoveryDir, name), 'utf8')).alias === aliasA
      } catch {
        return false
      }
    })
    assert.ok(targetFile, 'expected announcement file for aliasA')
    const livePath = join(discoveryDir, targetFile)
    const hiddenPath = join(base, 'hidden-a-beacon.tmp')
    renameSync(livePath, hiddenPath)

    const started = Date.now()
    releaseExec()

    // Restore A's announcement after 220ms (after attempt 0 & retry 1, before retry 2 at 150+400ms).
    await delay(220)
    renameSync(hiddenPath, livePath)

    const resolved = await nodeA.coordinator.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-e2e', 2_500)
    const elapsed = Date.now() - started

    assert.equal(resolved.state, 'completed')
    assert.equal(resolved.resultText, 'e2e:blip-recovery')
    assert.ok(elapsed < 2_500, `expected real local-link retry recovery < 2500ms, got ${elapsed}ms`)
  })

  it('2. bounds retries to 3 attempts (< 2s) and preserves peer.query fallback without losing results', async () => {
    const h = createPairHarness({
      bOptions: { resultRetryDelaysMs: [20, 40, 80] },
      onSendEdgeResult: async () => {
        throw Object.assign(new Error('no harness is listening'), { code: 'E_LINK_UNAVAILABLE' })
      },
    })

    const dispatched = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-fallback',
      edgeId: 'edge-fallback',
      workspaceRef: 'ws-1',
      text: 'recover-via-query',
      deadline: Date.now() + 350,
    })
    assert.equal(dispatched.ok, true)

    // Wait for all 4 attempts (1 initial + 3 retries) to complete well before the deadline.
    await waitUntil(() => h.resultAttempts() === 4, 1_000)
    await delay(100)
    assert.equal(h.resultAttempts(), 4, 'must stop after 1 initial attempt + 3 bounded retries')
    assert.equal(h.b.getInboundEdge('inst-A', 'grant-ab', 'edge-fallback')?.state, 'completed')
    assert.equal(h.a.getOutboundEdge('inst-B', 'grant-ab', 'edge-fallback')?.state, 'accepted')

    // Original deadline watchdog still reconciles via peer.query and delivers the exact result.
    const recovered = await h.a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-fallback', 2_000)
    assert.equal(recovered.state, 'completed')
    assert.equal(recovered.resultText, 'done:recover-via-query')
    assert.ok(h.queryCalls() >= 1, 'expected peer.query fallback to recover result')
    assert.equal(h.resultAttempts(), 4, 'no extra result push after retry budget exhausted')
  })

  it('2b. default retry schedule performs 3 retries within < 2s total window', async () => {
    const h = createPairHarness({
      onSendEdgeResult: async () => {
        throw new Error('EDGE_RESULT_LOST')
      },
    })

    const started = Date.now()
    const dispatched = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-default-budget',
      edgeId: 'edge-default-budget',
      workspaceRef: 'ws-1',
      text: 'default-budget',
      deadline: Date.now() + 60_000,
    })
    assert.equal(dispatched.ok, true)

    await waitUntil(() => h.resultAttempts() === 4, 2_500)
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 1_200 && elapsed < 2_400, `expected default 150+400+900ms window, got ${elapsed}ms`)
    await delay(200)
    assert.equal(h.resultAttempts(), 4, 'default retry count must be strictly bounded to 3 retries (4 total)')
  })

  it('3. keeps sender state machine strictly idempotent when a lost ack triggers duplicate result delivery', async () => {
    const acks: PeerEdgeResultAck[] = []
    const h = createPairHarness({
      bOptions: { resultRetryDelaysMs: [25, 50, 100] },
      onSendEdgeResult: async (attempt, _to, _notice, deliver) => {
        const ack = await deliver()
        acks.push(ack)
        if (attempt === 1) {
          // Simulate ack lost after sender already accepted and persisted completed state.
          throw Object.assign(new Error('no response within 5000 ms'), { code: 'E_LINK_TIMEOUT' })
        }
        return ack
      },
    })

    const dispatched = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-idem',
      edgeId: 'edge-idem',
      workspaceRef: 'ws-1',
      text: 'idempotent-body',
      deadline: Date.now() + 60_000,
    })
    assert.equal(dispatched.ok, true)

    let waiterCount = 0
    const first = await h.a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-idem', 1_000).then((r) => {
      waiterCount += 1
      return r
    })
    assert.equal(first.state, 'completed')
    assert.equal(first.resultText, 'done:idempotent-body')
    assert.equal(waiterCount, 1)

    await waitUntil(() => h.resultAttempts() === 2, 1_000)
    await delay(120)

    assert.equal(h.resultAttempts(), 2, 'must stop immediately after EDGE_ALREADY_ENDED ack')
    assert.deepEqual(acks, [{ accepted: true }, { accepted: false, code: 'EDGE_ALREADY_ENDED' }])
    assert.equal(h.a.getOutboundEdge('inst-B', 'grant-ab', 'edge-idem')?.resultText, 'done:idempotent-body')
    assert.equal(waiterCount, 1)
  })

  it('4. stops immediately with 0 retries on PAIR_REVOKED, invalid message, protocol error, or explicit ack rejection', async () => {
    const nonTransientCases: ReadonlyArray<{
      readonly label: string
      readonly run: () => Promise<PeerEdgeResultAck>
    }> = [
      { label: 'PAIR_REVOKED error code', run: async () => { throw Object.assign(new Error('pair revoked'), { code: 'PAIR_REVOKED' }) } },
      { label: 'PAIR_REVOKED message', run: async () => { throw new Error('PAIR_REVOKED') } },
      { label: 'E_LINK_REVOKED', run: async () => { throw Object.assign(new Error('revoked'), { code: 'E_LINK_REVOKED', reason: 'revoked' }) } },
      { label: 'GRANT_REVOKED', run: async () => { throw new Error('GRANT_REVOKED') } },
      { label: 'INVALID_PEER_REPLY', run: async () => { throw new Error('INVALID_PEER_REPLY') } },
      { label: 'E_LINK_PROTOCOL', run: async () => { throw Object.assign(new Error('bad frame'), { code: 'E_LINK_PROTOCOL' }) } },
      { label: 'E_LINK_REMOTE', run: async () => { throw Object.assign(new Error('INVALID_PEER_REQUEST'), { code: 'E_LINK_REMOTE' }) } },
      { label: 'PEER_CLOSED', run: async () => { throw new Error('PEER_CLOSED') } },
      { label: 'explicit rejected ack', run: async () => ({ accepted: false, code: 'INVALID_RESULT_NOTICE' }) },
      { label: 'explicit bare false ack', run: async () => ({ accepted: false }) },
    ]

    for (const [idx, scenario] of nonTransientCases.entries()) {
      const h = createPairHarness({
        bOptions: { resultRetryDelaysMs: [15, 30, 60] },
        onSendEdgeResult: () => scenario.run(),
      })
      const edgeId = `edge-nt-${idx}`
      const dispatched = await h.a.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: `root-nt-${idx}`,
        edgeId,
        workspaceRef: 'ws-1',
        text: `nt-${idx}`,
        deadline: Date.now() + 60_000,
      })
      assert.equal(dispatched.ok, true, scenario.label)
      await waitUntil(() => h.resultAttempts() === 1, 500)
      await delay(120)
      assert.equal(h.resultAttempts(), 1, `${scenario.label}: must not retry non-transient failure`)
      h.a.close()
      h.b.close()
    }
  })

  it('5. cancels sleeping retries immediately on revocation, rotation, AbortSignal, or close with 0 extra sends', async () => {
    const triggers: ReadonlyArray<{
      readonly label: string
      readonly abortController?: () => AbortController
      readonly trigger: (h: PairHarness, ac?: AbortController) => Promise<void> | void
    }> = [
      {
        label: 'local inbound revokeGrant',
        trigger: async (h) => {
          await h.b.revokeGrant('grant-ab', 'inbound')
        },
      },
      {
        label: 'remote handleIncomingRevokeGrant',
        trigger: async (h) => {
          await h.b.handleIncomingRevokeGrant('inst-A', {
            grantId: 'grant-ab',
            revokedThroughGeneration: 1,
            edgeIds: ['edge-cancel-retry'],
          })
        },
      },
      {
        label: 'inbound grant rotation to generation 2',
        trigger: (h) => {
          h.b.registerGrant({
            grantId: 'grant-ab',
            direction: 'inbound',
            peerInstanceId: 'inst-A',
            generation: 2,
            workspaceRefs: ['ws-1'],
          })
        },
      },
      {
        label: 'coordinator close()',
        trigger: (h) => {
          h.b.close()
        },
      },
      {
        label: 'external resultRetrySignal abort',
        abortController: () => new AbortController(),
        trigger: (_h, ac) => {
          ac!.abort('STOP_RETRY')
        },
      },
    ]

    for (const item of triggers) {
      const ac = item.abortController?.()
      const h = createPairHarness({
        bOptions: {
          resultRetryDelaysMs: [60, 120, 240],
          ...(ac ? { resultRetrySignal: ac.signal } : {}),
        },
        onSendEdgeResult: async () => {
          throw Object.assign(new Error('transient pipe reset'), { code: 'ECONNRESET' })
        },
      })

      const dispatched = await h.a.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: 'root-cancel-retry',
        edgeId: 'edge-cancel-retry',
        workspaceRef: 'ws-1',
        text: 'stop-while-sleeping',
        deadline: Date.now() + 60_000,
      })
      assert.equal(dispatched.ok, true, item.label)
      await waitUntil(() => h.resultAttempts() === 1, 500)

      // Trigger stop/revocation while retry 1 (60ms) is sleeping.
      await item.trigger(h, ac)
      await delay(200)

      assert.equal(h.resultAttempts(), 1, `${item.label}: expected 0 extra sends after stop/revocation`)
      h.a.close()
      h.b.close()
    }
  })

  it('5b. PAIR_REVOKED on one edge also cancels sibling sleeping retries for the same peer', async () => {
    let attemptsEdge1 = 0
    let attemptsEdge2 = 0
    const h = createPairHarness({
      bOptions: { maxSlots: 2, resultRetryDelaysMs: [80, 160, 320] },
      onSendEdgeResult: async (_attempt, _to, notice) => {
        if (notice.edgeId === 'edge-sib-1') {
          attemptsEdge1 += 1
          throw Object.assign(new Error('transient blip'), { code: 'E_LINK_CLOSED' })
        }
        attemptsEdge2 += 1
        throw new Error('wrapped: PAIR_REVOKED')
      },
    })

    const d1 = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-sib-1',
      edgeId: 'edge-sib-1',
      workspaceRef: 'ws-1',
      text: 'sib-1',
      deadline: Date.now() + 60_000,
    })
    assert.equal(d1.ok, true)
    await waitUntil(() => attemptsEdge1 === 1, 500)

    const d2 = await h.a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-sib-2',
      edgeId: 'edge-sib-2',
      workspaceRef: 'ws-1',
      text: 'sib-2',
      deadline: Date.now() + 60_000,
    })
    assert.equal(d2.ok, true)
    await waitUntil(() => attemptsEdge2 === 1, 500)

    await delay(200)
    assert.equal(attemptsEdge1, 1, 'sibling sleeping retry must be cancelled on PAIR_REVOKED')
    assert.equal(attemptsEdge2, 1, 'PAIR_REVOKED edge must not retry')
  })

  it('5c. does not leak external resultRetrySignal listener if SQLite fails to open in constructor', () => {
    const ac = new AbortController()
    const missingDir = makeTempDir('hb-peer-retry-bad-db-')
    const invalidDbPath = join(missingDir, 'does-not-exist', 'nested', 'ledger.sqlite')
    const dummyTransport: PeerTransport = {
      sendDispatch: async () => ({ ok: false, code: 'UNUSED', message: 'unused' }),
      sendStopEdge: async (_p, r) => ({ edgeId: r.edgeId, confirmed: true, state: 'cancelled' }),
      sendRevokeGrant: async (_p, r) => ({
        grantId: r.grantId,
        revokedThroughGeneration: r.revokedThroughGeneration,
        persisted: true,
        edgeResults: {},
      }),
      sendEdgeResult: async () => ({ accepted: true }),
      sendRemoteRevoked: async (_p, n) => ({
        acknowledged: true,
        persisted: true,
        grantId: n.grantId,
        revokedThroughGeneration: n.revokedThroughGeneration,
      }),
    }
    assert.throws(() => {
      new PeerCoordinator({
        instanceId: 'inst-bad-db',
        transport: dummyTransport,
        executor: async () => ({ text: 'unused' }),
        dbPath: invalidDbPath,
        resultRetrySignal: ac.signal,
      })
    })
    assert.equal(
      getEventListeners(ac.signal, 'abort').length,
      0,
      'external resultRetrySignal must have 0 leaked abort listeners when constructor fails',
    )
  })

  it('6. actively clears pending retry timers on close(), revokeGrant(), abort, and PAIR_REVOKED (not relying on unref)', async () => {
    for (const mode of ['close', 'revoke', 'abort', 'pair_revoked'] as const) {
      const script = `
        const SENTINEL_DELAY = 45123;
        const origSetTimeout = globalThis.setTimeout;
        const origClearTimeout = globalThis.clearTimeout;
        const liveRetryTimers = new Set();
        let scheduledRetryTimers = 0;
        let clearedRetryTimers = 0;
        let unrefCalls = 0;
        let onTimerScheduled;
        const timerScheduled = new Promise((r) => { onTimerScheduled = r; });

        process.on('unhandledRejection', (err) => {
          console.error('UNHANDLED_REJECTION', err);
          process.exit(1);
        });

        globalThis.setTimeout = ((fn, ms, ...args) => {
          const handle = origSetTimeout(fn, ms, ...args);
          if (ms === SENTINEL_DELAY) {
            scheduledRetryTimers += 1;
            liveRetryTimers.add(handle);
            // Verify production code invokes unref(), then neutralize it here so an uncancelled
            // timer would genuinely keep Node's event loop alive for 45s instead of passing silently.
            handle.unref = () => {
              unrefCalls += 1;
              return handle;
            };
            onTimerScheduled?.();
          }
          return handle;
        });
        globalThis.clearTimeout = ((handle) => {
          if (liveRetryTimers.delete(handle)) {
            clearedRetryTimers += 1;
          }
          return origClearTimeout(handle);
        });

        const { PeerCoordinator } = await import(${JSON.stringify(COORDINATOR_MODULE_URL)});
        let attempts = 0;
        let firstAttemptDone;
        const attempted = new Promise((r) => { firstAttemptDone = r; });
        const transport = {
          sendDispatch: async () => ({ ok: false, code: 'UNUSED', message: 'unused' }),
          sendStopEdge: async (_p, r) => ({ edgeId: r.edgeId, confirmed: true, state: 'cancelled' }),
          sendRevokeGrant: async (_p, r) => ({ grantId: r.grantId, revokedThroughGeneration: r.revokedThroughGeneration, persisted: true, edgeResults: {} }),
          sendRemoteRevoked: async (_p, n) => ({ acknowledged: true, persisted: true, grantId: n.grantId, revokedThroughGeneration: n.revokedThroughGeneration }),
          sendEdgeResult: async () => {
            attempts += 1;
            firstAttemptDone();
            if (${JSON.stringify(mode)} === 'pair_revoked') {
              throw Object.assign(new Error('pair revoked'), { code: 'PAIR_REVOKED' });
            }
            throw Object.assign(new Error('transient drop'), { code: 'E_LINK_CLOSED' });
          },
        };
        const ac = new AbortController();
        const b = new PeerCoordinator({
          instanceId: 'inst-B',
          transport,
          executor: async () => ({ text: 'done' }),
          resultRetryDelaysMs: [SENTINEL_DELAY, SENTINEL_DELAY, SENTINEL_DELAY],
          ...( ${JSON.stringify(mode)} === 'abort' ? { resultRetrySignal: ac.signal } : {} ),
        });
        b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, workspaceRefs: ['ws-1'] });
        const reply = await b.handleIncomingDispatch('inst-A', {
          envelope: {
            originId: 'inst-A',
            rootJobId: 'root-exit',
            parentJobId: 'root-exit',
            edgeId: 'edge-exit',
            trace: ['inst-A'],
            hop: 1,
            maxHops: 1,
            grantId: 'grant-ab',
            generation: 1,
            workspaceRef: 'ws-1',
            deadline: Date.now() + 60000,
          },
          text: 'exit-check',
        });
        if (!reply.ok) throw new Error('dispatch failed: ' + reply.code);
        await attempted;
        let liveBeforeStop = 0;
        if (${JSON.stringify(mode)} === 'pair_revoked') {
          await new Promise((r) => origSetTimeout(r, 30));
          liveBeforeStop = liveRetryTimers.size;
        } else {
          await timerScheduled;
          liveBeforeStop = liveRetryTimers.size;
          if (liveBeforeStop !== 1) throw new Error('expected 1 armed retry timer before stop, got ' + liveBeforeStop);
          if (${JSON.stringify(mode)} === 'close') {
            b.close();
          } else if (${JSON.stringify(mode)} === 'revoke') {
            await b.revokeGrant('grant-ab', 'inbound');
          } else if (${JSON.stringify(mode)} === 'abort') {
            ac.abort('STOP_RETRY');
          }
        }
        const liveAfterStop = liveRetryTimers.size;
        if (liveAfterStop !== 0) {
          throw new Error('retry timer was not actively cleared; liveAfterStop=' + liveAfterStop);
        }
        // Let the Node event loop exit naturally without process.exit().
        // Because unref() was neutralized on the sentinel timer, any uncancelled handle hangs here.
        console.log(JSON.stringify({
          mode: ${JSON.stringify(mode)},
          attempts,
          scheduledRetryTimers,
          clearedRetryTimers,
          unrefCalls,
          liveBeforeStop,
          liveAfterStop,
        }));
      `
      const result = await runChildProcess(script, 8_000)
      assert.equal(result.code, 0, `${mode}: child failed with stderr=${result.stderr}`)
      assert.ok(result.elapsedMs < 5_000, `${mode}: child should exit quickly, took ${result.elapsedMs}ms`)
      const parsed = JSON.parse(result.stdout.trim()) as {
        mode: string
        attempts: number
        scheduledRetryTimers: number
        clearedRetryTimers: number
        unrefCalls: number
        liveBeforeStop: number
        liveAfterStop: number
      }
      assert.equal(parsed.attempts, 1, `${mode}: expected exactly 1 attempt with 0 retries`)
      assert.equal(parsed.liveAfterStop, 0, `${mode}: expected 0 live retry timers after stop`)
      if (mode === 'pair_revoked') {
        assert.equal(parsed.scheduledRetryTimers, 0, `${mode}: must not schedule any retry timer`)
        assert.equal(parsed.clearedRetryTimers, 0, `${mode}: no timer to clear`)
      } else {
        assert.equal(parsed.scheduledRetryTimers, 1, `${mode}: expected 1 scheduled retry timer`)
        assert.equal(parsed.liveBeforeStop, 1, `${mode}: expected timer live before stop`)
        assert.equal(parsed.clearedRetryTimers, 1, `${mode}: expected clearTimeout to actively cancel timer`)
        assert.equal(parsed.unrefCalls, 1, `${mode}: expected production code to call timer.unref()`)
      }
    }
  })

  it('7. delivers 0 result bodies over real encrypted local-link when revoked/closed mid-dial', async () => {
    const scenarios: ReadonlyArray<{
      readonly label: string
      readonly hideInitialBeacon: boolean
      readonly revokeAttempt: number
      readonly revokeKind: 'local' | 'remote' | 'close'
    }> = [
      { label: 'retry mid-dial + local revokeGrant', hideInitialBeacon: true, revokeAttempt: 2, revokeKind: 'local' },
      { label: 'retry mid-dial + remote handleIncomingRevokeGrant', hideInitialBeacon: true, revokeAttempt: 2, revokeKind: 'remote' },
      { label: 'initial push mid-dial + local revokeGrant', hideInitialBeacon: false, revokeAttempt: 1, revokeKind: 'local' },
      { label: 'initial push mid-dial + node.close()', hideInitialBeacon: false, revokeAttempt: 1, revokeKind: 'close' },
    ]

    for (const [idx, sc] of scenarios.entries()) {
      const base = makeTempDir(`hb-peer-dial-revoke-${idx}-`)
      const discoveryDir = join(base, 'discovery')
      mkdirSync(discoveryDir, { recursive: true })
      const key = randomBytes(32)
      const tag = randomBytes(4).toString('hex')
      const aliasA = `hb-da-${tag}`
      const aliasB = `hb-db-${tag}`

      let releaseExec!: () => void
      const execGate = new Promise<void>((resolve) => {
        releaseExec = resolve
      })
      let execStarted!: () => void
      const execRunning = new Promise<void>((resolve) => {
        execStarted = resolve
      })

      const nodeA = trackNode(
        await createPeerNode({
          instanceId: 'inst-A',
          peerInstanceId: 'inst-B',
          alias: aliasA,
          peerAlias: aliasB,
          deviceKey: key,
          discoveryDir,
          privateDirVerified: true,
          dbPath: join(base, 'a.sqlite'),
          executor: async () => ({ text: 'unused-A' }),
        }),
      )
      const nodeB = trackNode(
        await createPeerNode({
          instanceId: 'inst-B',
          peerInstanceId: 'inst-A',
          alias: aliasB,
          peerAlias: aliasA,
          deviceKey: key,
          discoveryDir,
          privateDirVerified: true,
          dbPath: join(base, 'b.sqlite'),
          resultRetryDelaysMs: [40, 120, 240],
          executor: async (ctx) => {
            execStarted()
            await execGate
            return { text: `secret-body:${ctx.text}` }
          },
        }),
      )

      const receivedByA: PeerEdgeResultNotice[] = []
      const origIncomingResult = nodeA.coordinator.handleIncomingEdgeResult.bind(nodeA.coordinator)
      nodeA.coordinator.handleIncomingEdgeResult = async (sender, notice) => {
        receivedByA.push(notice)
        return origIncomingResult(sender, notice)
      }

      nodeA.coordinator.registerGrant({
        grantId: 'grant-ab',
        direction: 'outbound',
        peerInstanceId: 'inst-B',
        generation: 1,
        workspaceRefs: ['ws-1'],
      })
      nodeB.coordinator.registerGrant({
        grantId: 'grant-ab',
        direction: 'inbound',
        peerInstanceId: 'inst-A',
        generation: 1,
        workspaceRefs: ['ws-1'],
      })

      const edgeId = `edge-dial-revoke-${idx}`
      const dispatched = await nodeA.coordinator.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: `root-dial-revoke-${idx}`,
        edgeId,
        workspaceRef: 'ws-1',
        text: `payload-${idx}`,
        deadline: Date.now() + 60_000,
      })
      assert.equal(dispatched.ok, true, sc.label)
      await execRunning

      const targetFile = readdirSync(discoveryDir).find((name) => {
        if (!name.endsWith('.json')) return false
        try {
          return JSON.parse(readFileSync(join(discoveryDir, name), 'utf8')).alias === aliasA
        } catch {
          return false
        }
      })
      assert.ok(targetFile, `${sc.label}: expected announcement file for aliasA`)
      const livePath = join(discoveryDir, targetFile)
      const hiddenPath = join(base, 'hidden-a-beacon.tmp')

      let attempts = 0
      let revokeDone: Promise<unknown> | undefined
      let targetSendDone: Promise<unknown> | undefined
      let firstAttemptFailed!: () => void
      const firstFailed = new Promise<void>((resolve) => {
        firstAttemptFailed = resolve
      })

      const origSendEdgeResult = nodeB.transport.sendEdgeResult
      nodeB.transport.sendEdgeResult = (peer, notice, signal) => {
        attempts += 1
        const attemptNum = attempts
        const p = origSendEdgeResult(peer, notice, signal)
        if (attemptNum === 1 && sc.hideInitialBeacon) {
          void p.catch(() => firstAttemptFailed())
        }
        if (attemptNum === sc.revokeAttempt) {
          // Right now `origSendEdgeResult` has synchronously entered `open()` and started the
          // real encrypted `connectLocal` dial, suspending at `await open()` before `link.request`.
          targetSendDone = p.then(
            () => undefined,
            () => undefined,
          )
          revokeDone =
            sc.revokeKind === 'local'
              ? nodeB.coordinator.revokeGrant('grant-ab', 'inbound')
              : sc.revokeKind === 'close'
                ? nodeB.close()
                : nodeB.coordinator.handleIncomingRevokeGrant('inst-A', {
                    grantId: 'grant-ab',
                    revokedThroughGeneration: 1,
                    edgeIds: [edgeId],
                  })
        }
        return p
      }

      if (sc.hideInitialBeacon) {
        renameSync(livePath, hiddenPath)
      }

      releaseExec()

      if (sc.hideInitialBeacon) {
        await firstFailed
        // Restore A's discovery file so retry attempt #2 starts dialing A over real local-link.
        renameSync(hiddenPath, livePath)
      }

      await waitUntil(() => revokeDone !== undefined && targetSendDone !== undefined, 2_000)
      const [revokeOutcome] = await Promise.all([revokeDone, targetSendDone])
      await delay(120)

      if (sc.revokeKind === 'local') {
        // Proves the real encrypted dial succeeded and carried peer.remote_revoked while blocking peer.result.
        assert.equal((revokeOutcome as { peerNotified?: boolean }).peerNotified, true, `${sc.label}: expected peerNotified`)
      }
      assert.equal(receivedByA.length, 0, `${sc.label}: revoked peer.result must never reach peer A`)
      assert.equal(
        nodeA.coordinator.getOutboundEdge('inst-B', 'grant-ab', edgeId)?.resultText,
        undefined,
        `${sc.label}: peer A must not record result body`,
      )
      assert.equal(attempts, sc.revokeAttempt, `${sc.label}: must not schedule extra attempts after mid-dial revoke`)

      await nodeB.close()
      await nodeA.close()
    }
  })

  it('8. sends 0 packets after same-tick close()/revokeGrant() at task completion and handles sync transport throws safely', async () => {
    const stops: ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly stop: (h: PairHarness) => Promise<void> | void
    }> = [
      { id: 'close', label: 'close()', stop: (h) => h.b.close() },
      { id: 'revoke', label: 'revokeGrant()', stop: async (h) => { await h.b.revokeGrant('grant-ab', 'inbound') } },
    ]

    for (const item of stops) {
      // Variant A: stop fires in the exact microtask after executor finalizes (where the old
      // `Promise.resolve().then(() => sendEdgeResult)` deferred the send past `#canDeliverEdgeResult`).
      {
        let releaseExec!: () => void
        const execGate = new Promise<void>((resolve) => {
          releaseExec = resolve
        })
        let execStarted!: () => void
        const execRunning = new Promise<void>((resolve) => {
          execStarted = resolve
        })
        let stopped = false
        let sendsAfterStop = 0

        const h = createPairHarness({
          bOptions: { resultRetryDelaysMs: [20, 40, 80] },
          executor: async () => {
            execStarted()
            await execGate
            return { text: 'same-tick-a' }
          },
          onSendEdgeResult: async (_attempt, _to, _notice, deliver) => {
            if (stopped) sendsAfterStop += 1
            return deliver()
          },
        })

        const dispatched = await h.a.dispatchToPeer({
          peerInstanceId: 'inst-B',
          grantId: 'grant-ab',
          rootJobId: `root-st-a-${item.id}`,
          edgeId: `edge-st-a-${item.id}`,
          workspaceRef: 'ws-1',
          text: 'st-a',
          deadline: Date.now() + 60_000,
        })
        assert.equal(dispatched.ok, true, item.label)
        await execRunning

        // Chain right behind the executor's `await execGate`: runs in the microtask immediately
        // after `#runInboundItem` commits & calls `#pushEdgeResultWithRetry`.
        const stopFinished = execGate.then(() =>
          Promise.resolve().then(async () => {
            stopped = true
            await item.stop(h)
          }),
        )
        releaseExec()
        await stopFinished
        await delay(100)

        assert.equal(sendsAfterStop, 0, `${item.label} (microtask boundary): expected 0 sends after stop`)
        h.a.close()
        h.b.close()
      }

      // Variant B: stop fires synchronously in the same tick right after executor resolves.
      {
        let releaseExec!: () => void
        const execGate = new Promise<void>((resolve) => {
          releaseExec = resolve
        })
        let execStarted!: () => void
        const execRunning = new Promise<void>((resolve) => {
          execStarted = resolve
        })

        const h = createPairHarness({
          bOptions: { resultRetryDelaysMs: [20, 40, 80] },
          executor: async () => {
            execStarted()
            await execGate
            return { text: 'same-tick-b' }
          },
        })

        const dispatched = await h.a.dispatchToPeer({
          peerInstanceId: 'inst-B',
          grantId: 'grant-ab',
          rootJobId: `root-st-b-${item.id}`,
          edgeId: `edge-st-b-${item.id}`,
          workspaceRef: 'ws-1',
          text: 'st-b',
          deadline: Date.now() + 60_000,
        })
        assert.equal(dispatched.ok, true, item.label)
        await execRunning

        releaseExec()
        await item.stop(h)
        await delay(100)

        assert.equal(h.resultAttempts(), 0, `${item.label} (same-tick sync stop): expected 0 sends total`)
        h.a.close()
        h.b.close()
      }
    }

    // Variant C: synchronous throws from transport.sendEdgeResult are caught cleanly by the retry loop
    // (transient sync throw retries; non-transient sync throw stops with 0 retries and 0 unhandled rejections).
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => {
      unhandled.push(err)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let syncTransientCalls = 0
      let aRef!: PeerCoordinator
      let bRef!: PeerCoordinator
      const makeSyncThrowTransport = (mode: 'transient' | 'pair_revoked'): PeerTransport => ({
        sendDispatch: async (_to, req) => bRef.handleIncomingDispatch('inst-A', req),
        sendStopEdge: async (_to, req) => bRef.handleIncomingStopEdge('inst-A', req),
        sendRevokeGrant: async (_to, req) => bRef.handleIncomingRevokeGrant('inst-A', req),
        sendRemoteRevoked: async (_to, notice) => aRef.handleIncomingRemoteRevoked('inst-B', notice),
        sendEdgeResult: (_to, notice) => {
          syncTransientCalls += 1
          if (mode === 'transient' && syncTransientCalls === 1) {
            throw Object.assign(new Error('sync pipe reset'), { code: 'ECONNRESET' })
          }
          if (mode === 'pair_revoked') {
            throw Object.assign(new Error('sync pair revoked'), { code: 'PAIR_REVOKED' })
          }
          return aRef.handleIncomingEdgeResult('inst-B', notice)
        },
      })

      for (const mode of ['transient', 'pair_revoked'] as const) {
        syncTransientCalls = 0
        const t = makeSyncThrowTransport(mode)
        aRef = trackCoord(new PeerCoordinator({ instanceId: 'inst-A', transport: t, executor: async () => ({ text: 'unused' }) }))
        bRef = trackCoord(
          new PeerCoordinator({
            instanceId: 'inst-B',
            transport: t,
            executor: async (ctx) => ({ text: `sync:${ctx.text}` }),
            resultRetryDelaysMs: [20, 40, 80],
          }),
        )
        aRef.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1, workspaceRefs: ['ws-1'] })
        bRef.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, workspaceRefs: ['ws-1'] })

        const d = await aRef.dispatchToPeer({
          peerInstanceId: 'inst-B',
          grantId: 'grant-ab',
          rootJobId: `root-sync-${mode}`,
          edgeId: `edge-sync-${mode}`,
          workspaceRef: 'ws-1',
          text: mode,
          deadline: Date.now() + 60_000,
        })
        assert.equal(d.ok, true)
        if (mode === 'transient') {
          const done = await aRef.waitForOutboundEdge('inst-B', 'grant-ab', `edge-sync-${mode}`, 1_000)
          assert.equal(done.state, 'completed')
          assert.equal(done.resultText, 'sync:transient')
          assert.equal(syncTransientCalls, 2)
        } else {
          await waitUntil(() => syncTransientCalls === 1, 500)
          await delay(120)
          assert.equal(syncTransientCalls, 1, 'non-transient sync throw must not retry')
        }
        aRef.close()
        bRef.close()
      }
      await delay(50)
      assert.deepEqual(unhandled, [], 'sync transport throws must produce 0 unhandled rejections')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

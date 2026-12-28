// @vitest-environment node
/**
 * Layer 3 (v0.6.0) · `peer-v1` bidirectional mutual bridging protocol test suite.
 *
 * Pure host-agnostic tests (zero DSH runtime, zero network ports, zero real accounts or secrets):
 * 1. Static zero `@deepseek-ai/*`, zero TCP/UDP/broadcast, UTF-8 no-BOM + LF hygiene checks.
 * 2. `peer-envelope.ts`: loop-before-hop-limit, anti-spoofing, deadline, monotonic narrowing.
 * 3. `peer-discovery.ts`: private 0700/0600 atomic beacons, strict 4-key whitelist, expiry,
 *    symlink/hardlink/over-broad-mode/invalid-alias rejection, and safe `unannounce()`.
 * 4. `peer-coordinator.ts`: simultaneous 1-slot A<->B deadlock-free completion & cancel,
 *    A->B->A & A->B->C->A `BRIDGE_LOOP` with 0 execution / 0 slot, `HOP_LIMIT` with 0 execution,
 *    spoofed envelopes rejected with 0 execution, `(grantScope, edgeId)` idempotency & conflict,
 *    A-side revocation (incl. late result rejection), B-side revocation (A stops waiting & no
 *    redispatch), disconnected peer revocation -> `uncertain` (never `stopped`), and SQLite-backed
 *    reconnect rejection of revoked generations.
 */
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  createInitialEnvelope,
  validateIncomingEnvelope,
  type PeerEnvelope,
} from '../src/peer-envelope.ts'
import {
  announcePeer,
  discoverPeers,
  isSafeAnnouncementDirStat,
  isSafeAnnouncementFileStat,
  isSameAnnouncementFileIdentity,
  PEER_ANNOUNCEMENT_KEYS,
  PeerDiscoveryError,
  resolveDiscoveredLinkPath,
} from '../src/peer-discovery.ts'
import {
  inboundGrantScope,
  outboundGrantScope,
  PeerCoordinator,
  PeerCoordinatorError,
  type InboundExecutionContext,
  type InboundExecutor,
  type PeerDispatchRequest,
  type PeerEdgeResultNotice,
  type PeerQueryEdgeRequest,
  type PeerRemoteRevokedNotice,
  type PeerRevokeNotice,
  type PeerStopEdgeRequest,
  type PeerTransport,
} from '../src/peer-coordinator.ts'

// Like the IPC suite, run with plain Node 24 locally or collect with Vitest in isolated Linux CI.
const runner = process.env.VITEST ? await import('vitest') : await import('node:test')
const describe: (name: string, body: () => void) => void = runner.describe
const it: (name: string, body: () => void | Promise<void>) => void = runner.it
const afterEach: (body: () => void) => void = runner.afterEach

// Keep the same strict Node assertions and matcher signatures under both runners.
function expect(value: unknown, message?: string) {
  return {
    toBe: (expected: unknown) => assert.equal(value, expected, message),
    toEqual: (expected: unknown) => assert.deepEqual(value, expected, message),
    toBeDefined: () => assert.notEqual(value, undefined, message),
    toBeUndefined: () => assert.equal(value, undefined, message),
    toHaveLength: (length: number) => assert.equal((value as { length: number }).length, length, message),
    toThrow: (error: object) => assert.throws(value as () => unknown, error, message),
    rejects: {
      toThrow: (error: RegExp) => assert.rejects(value as Promise<unknown>, error, message),
    },
    not: {
      toBe: (other: unknown) => assert.notEqual(value, other, message),
      toContain: (text: string) => assert.ok(!(value as string).includes(text), message),
      toMatch: (pattern: RegExp) => assert.doesNotMatch(value as string, pattern, message),
      toThrow: () => assert.doesNotThrow(value as () => unknown, message),
    },
  }
}

const IS_POSIX = platform() !== 'win32'
const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url))

const openCoordinators: PeerCoordinator[] = []
const tempDirs: string[] = []
const dirJunctions = new Map<string, string>()

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackCoordinator(coord: PeerCoordinator): PeerCoordinator {
  openCoordinators.push(coord)
  return coord
}

afterEach(() => {
  for (const coord of openCoordinators.splice(0)) {
    coord.close()
  }
  const keepRoots = new Set<string>()
  for (const [linkPath, root] of dirJunctions) {
    try {
      rmdirSync(linkPath)
    } catch {
      keepRoots.add(root)
    }
  }
  dirJunctions.clear()
  for (const dir of tempDirs.splice(0)) {
    if (!keepRoots.has(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  }
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(err: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Deterministic in-memory authenticated peer mesh for testing multi-node mutual bridging,
 * simulated link drops, hangs, and receipt loss without touching any network port.
 */
class PeerMesh {
  readonly #nodes = new Map<string, PeerCoordinator>()
  readonly #disconnectedPairs = new Set<string>()
  readonly #hangStopPairs = new Set<string>()
  readonly #dropDispatchReceiptOnce = new Set<string>()
  readonly #dropEdgeResultOnce = new Set<string>()
  readonly #dispatchGates = new Map<string, Promise<void>>()
  readonly dispatchLog: Array<{ readonly fromId: string; readonly toId: string; readonly req: PeerDispatchRequest }> = []

  register(coord: PeerCoordinator): void {
    this.#nodes.set(coord.instanceId, coord)
  }

  disconnect(fromId: string, toId: string): void {
    this.#disconnectedPairs.add(`${fromId}->${toId}`)
  }

  reconnect(fromId: string, toId: string): void {
    this.#disconnectedPairs.delete(`${fromId}->${toId}`)
  }

  hangStops(fromId: string, toId: string): void {
    this.#hangStopPairs.add(`${fromId}->${toId}`)
  }

  unhangStops(fromId: string, toId: string): void {
    this.#hangStopPairs.delete(`${fromId}->${toId}`)
  }

  dropReceiptOnce(fromId: string, toId: string, edgeId: string): void {
    this.#dropDispatchReceiptOnce.add(`${fromId}->${toId}:${edgeId}`)
  }

  dropEdgeResultOnce(fromId: string, toId: string, edgeId: string): void {
    this.#dropEdgeResultOnce.add(`${fromId}->${toId}:${edgeId}`)
  }

  gateDispatch(fromId: string, toId: string, edgeId: string, gate: Promise<void>): void {
    this.#dispatchGates.set(`${fromId}->${toId}:${edgeId}`, gate)
  }

  transportFor(fromId: string): PeerTransport {
    const target = (toId: string): PeerCoordinator => {
      if (this.#disconnectedPairs.has(`${fromId}->${toId}`)) {
        throw new Error(`PEER_DISCONNECTED:${fromId}->${toId}`)
      }
      const node = this.#nodes.get(toId)
      if (!node) throw new Error(`PEER_NOT_FOUND:${toId}`)
      return node
    }

    return {
      sendDispatch: async (toId: string, req: PeerDispatchRequest) => {
        this.dispatchLog.push({ fromId, toId, req })
        const gateKey = `${fromId}->${toId}:${req.envelope.edgeId}`
        const gate = this.#dispatchGates.get(gateKey)
        if (gate) {
          this.#dispatchGates.delete(gateKey)
          await gate
        }
        const dest = target(toId)
        const reply = await dest.handleIncomingDispatch(fromId, req)
        const dropKey = `${fromId}->${toId}:${req.envelope.edgeId}`
        if (this.#dropDispatchReceiptOnce.delete(dropKey)) {
          throw new Error('RECEIPT_LOST_AFTER_ACCEPT')
        }
        return reply
      },
      sendStopEdge: async (toId: string, req: PeerStopEdgeRequest) => {
        if (this.#hangStopPairs.has(`${fromId}->${toId}`)) {
          return new Promise(() => {
            /* intentionally unresponsive peer */
          })
        }
        return target(toId).handleIncomingStopEdge(fromId, req)
      },
      sendRevokeGrant: async (toId: string, req: PeerRevokeNotice) => {
        if (this.#hangStopPairs.has(`${fromId}->${toId}`)) {
          return new Promise(() => {
            /* intentionally unresponsive peer */
          })
        }
        return target(toId).handleIncomingRevokeGrant(fromId, req)
      },
      sendEdgeResult: async (toId: string, notice: PeerEdgeResultNotice) => {
        const dropKey = `${fromId}->${toId}:${notice.edgeId}`
        if (this.#dropEdgeResultOnce.delete(dropKey)) {
          throw new Error('EDGE_RESULT_LOST')
        }
        return target(toId).handleIncomingEdgeResult(fromId, notice)
      },
      sendRemoteRevoked: async (toId: string, notice: PeerRemoteRevokedNotice) => {
        return target(toId).handleIncomingRemoteRevoked(fromId, notice)
      },
      sendQueryEdge: async (toId: string, request: PeerQueryEdgeRequest) => {
        return target(toId).handleIncomingQueryEdge(fromId, request)
      },
    }
  }
}

describe('peer-v1 static host-agnosticism & zero-port hygiene', () => {
  const peerModules = ['peer-envelope.ts', 'peer-discovery.ts', 'peer-coordinator.ts'] as const

  it('new Layer 3 modules contain zero @deepseek-ai/* imports (runtime or type) and use UTF-8 no-BOM + LF', () => {
    for (const file of peerModules) {
      const raw = readFileSync(join(SRC_ROOT, file), 'utf8')
      expect(raw.startsWith('\uFEFF'), `${file} must not start with UTF-8 BOM`).toBe(false)
      expect(raw.includes('\r'), `${file} must use LF line endings only`).toBe(false)
      expect(raw, `${file} must contain zero @deepseek-ai/ references`).not.toContain('@deepseek-ai/')
      expect(raw, `${file} must not import @deepseek-ai/*`).not.toMatch(/from\s+['"]@deepseek-ai\//)
      expect(raw, `${file} must not require or dynamically import @deepseek-ai/*`).not.toMatch(
        /(?:require|import)\s*\(\s*['"`]@deepseek-ai\//,
      )
    }
  })

  it('new Layer 3 modules never import TCP/UDP/HTTP/DNS/child_process or bind network ports', () => {
    const forbidden = [
      /['"]node:dgram['"]/,
      /['"]node:http2?['"]/,
      /['"]node:https['"]/,
      /['"]node:tls['"]/,
      /['"]node:dns['"]/,
      /['"]node:child_process['"]/,
      /\bcreateSocket\s*\(/,
      /255\.255\.255\.255/,
      /0\.0\.0\.0/,
    ]
    for (const file of peerModules) {
      const raw = readFileSync(join(SRC_ROOT, file), 'utf8')
      for (const pattern of forbidden) {
        expect(raw, `${file} matched forbidden network pattern ${pattern}`).not.toMatch(pattern)
      }
    }
  })
})

describe('peer-envelope.ts · loop prevention, hop limit, anti-spoofing & monotonic narrowing', () => {
  const NOW = 1_700_000_000_000

  it('creates a frozen 1-hop initial envelope and validates A->B cleanly', () => {
    const env = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-1',
      edgeId: 'edge-1',
      grantId: 'grant-ab',
      generation: 1,
      workspaceRef: 'ws-alpha',
      deadline: NOW + 30_000,
      nowMs: NOW,
    })

    expect(env.trace).toEqual(['inst-A'])
    expect(env.hop).toBe(1)
    expect(env.maxHops).toBe(1)
    expect(env.parentJobId).toBe('root-1')
    expect(Object.isFrozen(env)).toBe(true)
    expect(Object.isFrozen(env.trace)).toBe(true)

    const res = validateIncomingEnvelope(env, {
      authenticatedSenderId: 'inst-A',
      selfInstanceId: 'inst-B',
      localMaxHops: 1,
      nowMs: NOW + 1_000,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.effectiveMaxHops).toBe(1)
      expect(res.envelope).toEqual(env)
    }
  })

  it('checks loops strictly BEFORE hop limits for A->B->A, A->B->C->A, duplicate trace, and self-loop', () => {
    // A -> B -> A arriving back at A even when localMaxHops = 1 and env.maxHops = 1
    const aba: PeerEnvelope = {
      originId: 'inst-A',
      rootJobId: 'root-1',
      parentJobId: 'job-B',
      edgeId: 'edge-ba',
      trace: ['inst-A', 'inst-B'],
      hop: 2,
      maxHops: 1,
      grantId: 'grant-ba',
      generation: 1,
      workspaceRef: 'ws-a',
      deadline: NOW + 30_000,
    }
    const abaRes = validateIncomingEnvelope(aba, {
      authenticatedSenderId: 'inst-B',
      selfInstanceId: 'inst-A',
      localMaxHops: 1,
      nowMs: NOW,
    })
    expect(abaRes.ok).toBe(false)
    if (!abaRes.ok) expect(abaRes.code).toBe('BRIDGE_LOOP')

    // A -> B -> C -> A arriving at A with localMaxHops = 1 (loop must still beat HOP_LIMIT)
    const abca: PeerEnvelope = {
      originId: 'inst-A',
      rootJobId: 'root-2',
      parentJobId: 'job-C',
      edgeId: 'edge-ca',
      trace: ['inst-A', 'inst-B', 'inst-C'],
      hop: 3,
      maxHops: 2,
      grantId: 'grant-ca',
      generation: 1,
      workspaceRef: 'ws-a',
      deadline: NOW + 30_000,
    }
    const abcaRes = validateIncomingEnvelope(abca, {
      authenticatedSenderId: 'inst-C',
      selfInstanceId: 'inst-A',
      localMaxHops: 1,
      nowMs: NOW,
    })
    expect(abcaRes.ok).toBe(false)
    if (!abcaRes.ok) expect(abcaRes.code).toBe('BRIDGE_LOOP')

    // Internal duplicate in trace arriving at D
    const dupTrace: PeerEnvelope = {
      originId: 'inst-A',
      rootJobId: 'root-3',
      parentJobId: 'job-A2',
      edgeId: 'edge-ad',
      trace: ['inst-A', 'inst-B', 'inst-A'],
      hop: 3,
      maxHops: 4,
      grantId: 'grant-ad',
      generation: 1,
      workspaceRef: 'ws-d',
      deadline: NOW + 30_000,
    }
    const dupRes = validateIncomingEnvelope(dupTrace, {
      authenticatedSenderId: 'inst-A',
      selfInstanceId: 'inst-D',
      localMaxHops: 4,
      nowMs: NOW,
    })
    expect(dupRes.ok).toBe(false)
    if (!dupRes.ok) expect(dupRes.code).toBe('BRIDGE_LOOP')

    // Self-send loop A -> A
    const selfEnv = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-4',
      edgeId: 'edge-aa',
      grantId: 'grant-aa',
      generation: 1,
      workspaceRef: 'ws-a',
      deadline: NOW + 30_000,
      nowMs: NOW,
    })
    const selfRes = validateIncomingEnvelope(selfEnv, {
      authenticatedSenderId: 'inst-A',
      selfInstanceId: 'inst-A',
      localMaxHops: 1,
      nowMs: NOW,
    })
    expect(selfRes.ok).toBe(false)
    if (!selfRes.ok) expect(selfRes.code).toBe('BRIDGE_LOOP')
  })

  it('enforces Math.min(localMaxHops, env.maxHops) with HOP_LIMIT', () => {
    const hop2: PeerEnvelope = {
      originId: 'inst-A',
      rootJobId: 'root-hop',
      parentJobId: 'job-B',
      edgeId: 'edge-bc',
      trace: ['inst-A', 'inst-B'],
      hop: 2,
      maxHops: 3,
      grantId: 'grant-bc',
      generation: 1,
      workspaceRef: 'ws-c',
      deadline: NOW + 30_000,
    }
    const localCap = validateIncomingEnvelope(hop2, {
      authenticatedSenderId: 'inst-B',
      selfInstanceId: 'inst-C',
      localMaxHops: 1,
      nowMs: NOW,
    })
    expect(localCap.ok).toBe(false)
    if (!localCap.ok) expect(localCap.code).toBe('HOP_LIMIT')

    const upstreamCap = validateIncomingEnvelope(
      { ...hop2, maxHops: 1 },
      {
        authenticatedSenderId: 'inst-B',
        selfInstanceId: 'inst-C',
        localMaxHops: 4,
        nowMs: NOW,
      },
    )
    expect(upstreamCap.ok).toBe(false)
    if (!upstreamCap.ok) expect(upstreamCap.code).toBe('HOP_LIMIT')
  })

  it('rejects forged originId, forged authenticatedSenderId, forged hop, expired deadline, extra keys, and illegal chars', () => {
    const base = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-spoof',
      edgeId: 'edge-s1',
      grantId: 'grant-ab',
      generation: 1,
      workspaceRef: 'ws-b',
      deadline: NOW + 10_000,
      nowMs: NOW,
    })

    const badOrigin = validateIncomingEnvelope(
      { ...base, originId: 'inst-FAKE' },
      { authenticatedSenderId: 'inst-A', selfInstanceId: 'inst-B', localMaxHops: 1, nowMs: NOW },
    )
    expect(badOrigin.ok).toBe(false)
    if (!badOrigin.ok) expect(badOrigin.code).toBe('ENVELOPE_ORIGIN_MISMATCH')

    const badSender = validateIncomingEnvelope(base, {
      authenticatedSenderId: 'inst-EVIL',
      selfInstanceId: 'inst-B',
      localMaxHops: 1,
      nowMs: NOW,
    })
    expect(badSender.ok).toBe(false)
    if (!badSender.ok) expect(badSender.code).toBe('ENVELOPE_SENDER_MISMATCH')

    const badHop = validateIncomingEnvelope(
      { ...base, trace: ['inst-A', 'inst-X'], hop: 1 },
      { authenticatedSenderId: 'inst-X', selfInstanceId: 'inst-B', localMaxHops: 3, nowMs: NOW },
    )
    expect(badHop.ok).toBe(false)
    if (!badHop.ok) expect(badHop.code).toBe('ENVELOPE_HOP_MISMATCH')

    const expired = validateIncomingEnvelope(base, {
      authenticatedSenderId: 'inst-A',
      selfInstanceId: 'inst-B',
      localMaxHops: 1,
      nowMs: NOW + 10_000,
    })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe('ENVELOPE_EXPIRED')

    const smuggled = validateIncomingEnvelope(
      { ...base, smuggledField: 'bad' },
      { authenticatedSenderId: 'inst-A', selfInstanceId: 'inst-B', localMaxHops: 1, nowMs: NOW },
    )
    expect(smuggled.ok).toBe(false)
    if (!smuggled.ok) expect(smuggled.code).toBe('INVALID_ENVELOPE')

    const badChars = validateIncomingEnvelope(
      { ...base, workspaceRef: '../secret/path' },
      { authenticatedSenderId: 'inst-A', selfInstanceId: 'inst-B', localMaxHops: 1, nowMs: NOW },
    )
    expect(badChars.ok).toBe(false)
    if (!badChars.ok) expect(badChars.code).toBe('INVALID_ENVELOPE')
  })

})

describe('peer-discovery.ts · zero-port local beacons, whitelist & filesystem hardening', () => {
  const NOW = 1_700_000_000_000

  it('writes strictly 4 whitelisted fields atomically, discovers valid peers, drops expired beacons, and cleans up on unannounce()', () => {
    const root = makeTempDir('hb-peer-disc-')
    const dir = join(root, 'peers')

    const handle = announcePeer({
      privateDirVerified: true,
      dir,
      alias: 'peer-alpha-1',
      ttlMs: 30_000,
      nowMs: NOW,
    })

    // Verify exact raw JSON schema on disk — zero sensitive fields, zero temp files left behind.
    const raw = JSON.parse(readFileSync(handle.filePath, 'utf8')) as Record<string, unknown>
    expect(Object.keys(raw).sort()).toEqual([...PEER_ANNOUNCEMENT_KEYS].sort())
    expect(raw.protoMajor).toBe(1)
    expect(raw.alias).toBe('peer-alpha-1')
    expect(raw.expiresAt).toBe(NOW + 30_000)
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([])
    expect(resolveDiscoveredLinkPath(handle.announcement)).toBe(handle.linkPath)

    if (IS_POSIX) {
      expect(lstatSync(dir).mode & 0o777).toBe(0o700)
      expect(lstatSync(handle.filePath).mode & 0o777).toBe(0o600)
    }

    // Active before expiry
    const active = discoverPeers(dir, NOW + 10_000, { privateDirVerified: true })
    expect(active).toHaveLength(1)
    expect(active[0]).toEqual(handle.announcement)

    // Filtered out at and after expiry
    expect(discoverPeers(dir, NOW + 30_000, { privateDirVerified: true })).toEqual([])
    expect(discoverPeers(dir, NOW + 31_000, { privateDirVerified: true })).toEqual([])

    // Clean removal on shutdown (idempotent)
    expect(handle.unannounce()).toBe(true)
    expect(existsSync(handle.filePath)).toBe(false)
    expect(handle.unannounce()).toBe(false)
    expect(discoverPeers(dir, NOW + 1_000, { privateDirVerified: true })).toEqual([])
  })

  it('unannounce() of an older bootGen never deletes a newer bootGen announcement for the same alias', () => {
    const dir = join(makeTempDir('hb-peer-gen-'), 'peers')
    const oldHandle = announcePeer({ privateDirVerified: true, dir, alias: 'peer-restarted', bootGen: 'bootgen-old-0001', ttlMs: 30_000, nowMs: NOW })
    const newHandle = announcePeer({ privateDirVerified: true, dir, alias: 'peer-restarted', bootGen: 'bootgen-new-0002', ttlMs: 30_000, nowMs: NOW })

    expect(oldHandle.unannounce()).toBe(false)
    const found = discoverPeers(dir, NOW + 1_000, { privateDirVerified: true })
    expect(found).toHaveLength(1)
    expect(found[0]?.bootGen).toBe('bootgen-new-0002')

    expect(newHandle.unannounce()).toBe(true)
    expect(discoverPeers(dir, NOW + 1_000, { privateDirVerified: true })).toEqual([])
  })

  it('rejects extra sensitive fields, bad protoMajor, and illegal aliases (paths/URLs/ports)', () => {
    const dir = join(makeTempDir('hb-peer-bad-'), 'peers')
    const valid = announcePeer({ privateDirVerified: true, dir, alias: 'peer-good', ttlMs: 60_000, nowMs: NOW })

    const writeBeacon = (name: string, payload: unknown) => {
      const p = join(dir, name)
      writeFileSync(p, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      if (IS_POSIX) chmodSync(p, 0o600)
    }

    // Extra sensitive fields MUST be rejected
    writeBeacon('poison-key.peer-v1.json', {
      protoMajor: 1,
      alias: 'peer-leak-1',
      bootGen: 'bootgen-leak-0001',
      expiresAt: NOW + 60_000,
      deviceKey: 'not-allowed-secret-value',
    })
    writeBeacon('poison-path.peer-v1.json', {
      protoMajor: 1,
      alias: 'peer-leak-2',
      bootGen: 'bootgen-leak-0002',
      expiresAt: NOW + 60_000,
      projectPath: '/tmp/workspace',
      capabilities: ['write'],
      account: 'user-acct',
    })
    // Wrong protoMajor
    writeBeacon('wrong-proto.peer-v1.json', {
      protoMajor: 2,
      alias: 'peer-v2',
      bootGen: 'bootgen-v2-00001',
      expiresAt: NOW + 60_000,
    })
    // Illegal aliases (URL, path traversal, uppercase, port)
    writeBeacon('url-alias.peer-v1.json', {
      protoMajor: 1,
      alias: 'http://127.0.0.1:8080',
      bootGen: 'bootgen-url-0001',
      expiresAt: NOW + 60_000,
    })
    writeBeacon('trav-alias.peer-v1.json', {
      protoMajor: 1,
      alias: '../escape',
      bootGen: 'bootgen-trv-0001',
      expiresAt: NOW + 60_000,
    })
    // Corrupt JSON
    const brokenPath = join(dir, 'corrupt.peer-v1.json')
    writeFileSync(brokenPath, '{"protoMajor":1', { encoding: 'utf8', mode: 0o600 })
    if (IS_POSIX) chmodSync(brokenPath, 0o600)

    // Invalid aliases on announcePeer throw PeerDiscoveryError
    for (const badAlias of ['', 'BadUpper', '../escape', 'http://127.0.0.1:9000', 'a--b', 'with space', 'a'.repeat(65)]) {
      expect(() => announcePeer({ privateDirVerified: true, dir, alias: badAlias, ttlMs: 30_000, nowMs: NOW })).toThrow(PeerDiscoveryError)
    }

    // Only the clean whitelisted beacon survives discovery
    const discovered = discoverPeers(dir, NOW + 1_000, { privateDirVerified: true })
    expect(discovered).toEqual([valid.announcement])
    valid.unannounce()
  })

  it('rejects symlinked directories, hard-linked files, file symlinks, and over-broad POSIX permissions', () => {
    const root = makeTempDir('hb-peer-sec-')
    const realDir = join(root, 'real-peers')
    const valid = announcePeer({ privateDirVerified: true, dir: realDir, alias: 'peer-real', ttlMs: 60_000, nowMs: NOW })

    // 1. Directory symlink / junction rejected by both announcePeer and discoverPeers
    const linkDir = join(root, 'link-peers')
    symlinkSync(realDir, linkDir, IS_POSIX ? 'dir' : 'junction')
    if (!IS_POSIX) dirJunctions.set(linkDir, root)

    expect(discoverPeers(linkDir, NOW + 1_000, { privateDirVerified: true })).toEqual([])
    expect(() => announcePeer({ privateDirVerified: true, dir: linkDir, alias: 'peer-evil', ttlMs: 30_000, nowMs: NOW })).toThrow(PeerDiscoveryError)
    expect(existsSync(join(realDir, 'peer-evil.peer-v1.json'))).toBe(false)

    // 2. Hard-linked announcement file (nlink > 1) rejected & ignored
    const outsideDir = join(root, 'outside')
    mkdirSync(outsideDir, { mode: 0o700 })
    const outsideFile = join(outsideDir, 'planted.peer-v1.json')
    writeFileSync(
      outsideFile,
      JSON.stringify({ protoMajor: 1, alias: 'peer-hardlink', bootGen: 'bootgen-hl-00001', expiresAt: NOW + 60_000 }),
      { encoding: 'utf8', mode: 0o600 },
    )
    if (IS_POSIX) chmodSync(outsideFile, 0o600)
    linkSync(outsideFile, join(realDir, 'peer-hardlink.peer-v1.json'))
    expect(discoverPeers(realDir, NOW + 1_000, { privateDirVerified: true }).map((p) => p.alias)).toEqual(['peer-real'])

    // 3. Real POSIX file symlink + over-broad file (0644) + over-broad dir (0755)
    if (IS_POSIX) {
      const symTarget = join(outsideDir, 'sym-target.peer-v1.json')
      writeFileSync(
        symTarget,
        JSON.stringify({ protoMajor: 1, alias: 'peer-symlink', bootGen: 'bootgen-sym-0001', expiresAt: NOW + 60_000 }),
        { encoding: 'utf8', mode: 0o600 },
      )
      chmodSync(symTarget, 0o600)
      symlinkSync(symTarget, join(realDir, 'peer-symlink.peer-v1.json'))

      const wideFile = join(realDir, 'peer-wide.peer-v1.json')
      writeFileSync(
        wideFile,
        JSON.stringify({ protoMajor: 1, alias: 'peer-wide', bootGen: 'bootgen-wide-001', expiresAt: NOW + 60_000 }),
        { encoding: 'utf8', mode: 0o644 },
      )
      chmodSync(wideFile, 0o644)

      // Both symlink and 0644 file are ignored; only 0600 plain file remains.
      expect(discoverPeers(realDir, NOW + 1_000, { privateDirVerified: true }).map((p) => p.alias)).toEqual(['peer-real'])

      // Over-broad directory (0755) causes read-only discoverPeers to reject the whole directory.
      chmodSync(realDir, 0o755)
      expect(discoverPeers(realDir, NOW + 1_000, { privateDirVerified: true })).toEqual([])
      chmodSync(realDir, 0o700)
      expect(discoverPeers(realDir, NOW + 1_000, { privateDirVerified: true }).map((p) => p.alias)).toEqual(['peer-real'])
    }

    // 4. Platform-independent policy unit checks for POSIX mode/uid/symlink/hardlink/size rules
    const policy = { uid: 1000, enforcePosixMode: true }
    const okFile = { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, mode: 0o100600, uid: 1000, nlink: 1, size: 120 }
    const okDir = { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true, mode: 0o040700, uid: 1000, nlink: 2, size: 64 }
    expect(isSafeAnnouncementFileStat(okFile, policy)).toBe(true)
    expect(isSafeAnnouncementFileStat({ ...okFile, mode: 0o100644 }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, mode: 0o100660 }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, mode: 0o100700 }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, uid: 1001 }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, nlink: 2 }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, isSymbolicLink: () => true }, policy)).toBe(false)
    expect(isSafeAnnouncementFileStat({ ...okFile, size: 1024 }, policy)).toBe(false)
    expect(isSafeAnnouncementDirStat(okDir, policy)).toBe(true)
    expect(isSafeAnnouncementDirStat({ ...okDir, mode: 0o040755 }, policy)).toBe(false)
    expect(isSafeAnnouncementDirStat({ ...okDir, uid: 0 }, policy)).toBe(false)
    expect(isSafeAnnouncementDirStat({ ...okDir, isSymbolicLink: () => true }, policy)).toBe(false)

    valid.unannounce()
  })
})

describe('peer-coordinator.ts · mutual 1-slot deadlock-free dispatch, loops, idempotency & bidirectional revocation', () => {
  function setupPair(
    mesh: PeerMesh,
    execA: InboundExecutor,
    execB: InboundExecutor,
    opts?: { maxSlots?: number; maxHops?: number; stopTimeoutMs?: number; dbPathA?: string; dbPathB?: string },
  ) {
    const maxSlots = opts?.maxSlots ?? 1
    const maxHops = opts?.maxHops ?? 1
    const stopTimeoutMs = opts?.stopTimeoutMs ?? 500
    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: execA,
        maxSlots,
        defaultLocalMaxHops: maxHops,
        stopTimeoutMs,
        ...(opts?.dbPathA ? { dbPath: opts.dbPathA } : {}),
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: execB,
        maxSlots,
        defaultLocalMaxHops: maxHops,
        stopTimeoutMs,
        ...(opts?.dbPathB ? { dbPath: opts.dbPathB } : {}),
      }),
    )
    mesh.register(a)
    mesh.register(b)

    // Direction A -> B uses grant-ab; direction B -> A uses grant-ba.
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1, maxHops })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, maxHops })
    b.registerGrant({ grantId: 'grant-ba', direction: 'outbound', peerInstanceId: 'inst-A', generation: 1, maxHops })
    a.registerGrant({ grantId: 'grant-ba', direction: 'inbound', peerInstanceId: 'inst-B', generation: 1, maxHops })
    return { a, b }
  }

  it('A->B and B->A at the same time complete with one slot each', async () => {
    const mesh = new PeerMesh()
    const { a, b } = setupPair(
      mesh,
      async (ctx: InboundExecutionContext) => ({ text: `A-answered:${ctx.text}` }),
      async (ctx: InboundExecutionContext) => ({ text: `B-answered:${ctx.text}` }),
      { maxSlots: 1, maxHops: 1 },
    )

    const [dispAB, dispBA] = await Promise.all([
      a.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: 'root-A1',
        edgeId: 'edge-ab-1',
        workspaceRef: 'ws-b',
        text: 'hello-from-A',
      }),
      b.dispatchToPeer({
        peerInstanceId: 'inst-A',
        grantId: 'grant-ba',
        rootJobId: 'root-B1',
        edgeId: 'edge-ba-1',
        workspaceRef: 'ws-a',
        text: 'hello-from-B',
      }),
    ])

    expect(dispAB.ok).toBe(true)
    expect(dispBA.ok).toBe(true)

    // Both mutual dispatches finish cleanly with zero deadlock.
    const [outAB, outBA] = await Promise.all([
      a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-ab-1', 3_000),
      b.waitForOutboundEdge('inst-A', 'grant-ba', 'edge-ba-1', 3_000),
    ])

    expect(outAB.state).toBe('completed')
    expect(outAB.resultText).toBe('B-answered:hello-from-A')
    expect(outBA.state).toBe('completed')
    expect(outBA.resultText).toBe('A-answered:hello-from-B')

    // Neither side ever exceeded 1 active slot.
    expect(a.getStats().peakActiveSlots).toBe(1)
    expect(b.getStats().peakActiveSlots).toBe(1)
    expect(a.getStats().activeSlots).toBe(0)
    expect(b.getStats().activeSlots).toBe(0)
  })

  it('simultaneous 1-slot A->B and B->A supports cancelling one direction while the other finishes normally', async () => {
    const mesh = new PeerMesh()
    const bStarted = deferred<void>()
    const aStarted = deferred<void>()
    const finishOnA = deferred<void>()
    let bAborted = false

    const { a, b } = setupPair(
      mesh,
      async (ctx) => {
        aStarted.resolve()
        await finishOnA.promise
        return { text: `A-done:${ctx.text}` }
      },
      async (ctx) => {
        bStarted.resolve()
        return new Promise<{ text: string }>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            bAborted = true
            reject(new Error('ABORTED'))
          })
        })
      },
      { maxSlots: 1, maxHops: 1 },
    )

    const [dAB, dBA] = await Promise.all([
      a.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: 'root-A-c',
        edgeId: 'edge-ab-cancel',
        workspaceRef: 'ws-b',
        text: 'cancel-me',
      }),
      b.dispatchToPeer({
        peerInstanceId: 'inst-A',
        grantId: 'grant-ba',
        rootJobId: 'root-B-k',
        edgeId: 'edge-ba-keep',
        workspaceRef: 'ws-a',
        text: 'keep-me',
      }),
    ])
    expect(dAB.ok).toBe(true)
    expect(dBA.ok).toBe(true)

    await Promise.all([aStarted.promise, bStarted.promise])

    // Cancel A -> B while B -> A is still running on A's single slot.
    const cancelOutcome = await a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-ab-cancel')
    expect(cancelOutcome.status).toBe('stopped')
    expect(cancelOutcome.state).toBe('cancelled')
    expect(cancelOutcome.confirmed).toBe(true)
    expect(bAborted).toBe(true)
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-ab-cancel')?.state).toBe('cancelled')
    expect(b.getStats().activeSlots).toBe(0)

    // B -> A completes completely unaffected.
    finishOnA.resolve()
    const baResult = await b.waitForOutboundEdge('inst-A', 'grant-ba', 'edge-ba-keep', 3_000)
    expect(baResult.state).toBe('completed')
    expect(baResult.resultText).toBe('A-done:keep-me')
  })

  it('rejects A->B->A and A->B->C->A on receipt, before the hop limit', async () => {
    const mesh = new PeerMesh()
    let execCountA = 0
    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => {
          execCountA += 1
          return { text: 'MUST_NEVER_RUN' }
        },
        maxSlots: 2,
        defaultLocalMaxHops: 3,
      }),
    )
    mesh.register(a)
    a.registerGrant({ grantId: 'grant-ba', direction: 'inbound', peerInstanceId: 'inst-B', generation: 1, maxHops: 1 })
    a.registerGrant({ grantId: 'grant-ca', direction: 'inbound', peerInstanceId: 'inst-C', generation: 1, maxHops: 1 })

    for (const [sender, grantId, trace] of [
      ['inst-B', 'grant-ba', ['inst-A', 'inst-B']],
      ['inst-C', 'grant-ca', ['inst-A', 'inst-B', 'inst-C']],
    ] as const) {
      const edgeId = 'edge-loop-' + sender
      const back = await mesh.transportFor(sender).sendDispatch('inst-A', {
        envelope: {
          originId: 'inst-A',
          rootJobId: 'root-loop',
          parentJobId: 'job-' + sender,
          edgeId,
          trace,
          hop: trace.length,
          maxHops: 3,
          grantId,
          generation: 1,
          workspaceRef: 'ws-a',
          deadline: Date.now() + 60_000,
        },
        text: 'bounce-to-A',
      })
      expect(back.ok).toBe(false)
      if (!back.ok) expect(back.code).toBe('BRIDGE_LOOP')
      expect(a.getInboundEdge(sender, grantId, edgeId)).toBeUndefined()
    }
    // Critical invariant: 0 execution, 0 slot acquisitions, 0 inbound ledger rows on A!
    expect(execCountA).toBe(0)
    expect(a.getStats().executorInvocations).toBe(0)
    expect(a.getStats().inboundSlotAcquisitions).toBe(0)
    expect(a.getStats().activeSlots).toBe(0)
  })

  it('rejects HOP_LIMIT and spoofed envelopes (trace/originId/authenticatedSenderId/hop) with 0 execution and 0 slots', async () => {
    const mesh = new PeerMesh()
    let execCountC = 0
    const c = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-C',
        transport: mesh.transportFor('inst-C'),
        executor: async () => {
          execCountC += 1
          return { text: 'MUST_NEVER_RUN' }
        },
        maxSlots: 1,
        defaultLocalMaxHops: 1,
      }),
    )
    c.registerGrant({ grantId: 'grant-bc', direction: 'inbound', peerInstanceId: 'inst-B', generation: 1, maxHops: 1 })

    const deadline = Date.now() + 60_000

    // 1. Over hop limit: hop=2 arriving at C with localMaxHops=1 -> HOP_LIMIT
    const hopLimitRes = await c.handleIncomingDispatch('inst-B', {
      envelope: {
        originId: 'inst-A',
        rootJobId: 'root-hl',
        parentJobId: 'job-B',
        edgeId: 'edge-hl-1',
        trace: ['inst-A', 'inst-B'],
        hop: 2,
        maxHops: 3,
        grantId: 'grant-bc',
        generation: 1,
        workspaceRef: 'ws-c',
        deadline,
      },
      text: 'should-hit-hop-limit',
    })
    expect(hopLimitRes.ok).toBe(false)
    if (!hopLimitRes.ok) expect(hopLimitRes.code).toBe('HOP_LIMIT')

    // 2. Spoofed originId (trace[0] !== originId)
    const spoofOrigin = await c.handleIncomingDispatch('inst-B', {
      envelope: {
        originId: 'inst-SPOOF',
        rootJobId: 'root-sp1',
        parentJobId: 'job-B',
        edgeId: 'edge-sp1',
        trace: ['inst-B'],
        hop: 1,
        maxHops: 1,
        grantId: 'grant-bc',
        generation: 1,
        workspaceRef: 'ws-c',
        deadline,
      },
      text: 'spoof-origin',
    })
    expect(spoofOrigin.ok).toBe(false)
    if (!spoofOrigin.ok) expect(spoofOrigin.code).toBe('ENVELOPE_ORIGIN_MISMATCH')

    // 3. Spoofed trace tail vs authenticatedSenderId
    const spoofSender = await c.handleIncomingDispatch('inst-B', {
      envelope: {
        originId: 'inst-A',
        rootJobId: 'root-sp2',
        parentJobId: 'job-A',
        edgeId: 'edge-sp2',
        trace: ['inst-A'],
        hop: 1,
        maxHops: 1,
        grantId: 'grant-bc',
        generation: 1,
        workspaceRef: 'ws-c',
        deadline,
      },
      text: 'spoof-sender',
    })
    expect(spoofSender.ok).toBe(false)
    if (!spoofSender.ok) expect(spoofSender.code).toBe('ENVELOPE_SENDER_MISMATCH')

    // 4. Forged hop count (hop=1 while trace has 2 entries)
    const spoofHop = await c.handleIncomingDispatch('inst-B', {
      envelope: {
        originId: 'inst-A',
        rootJobId: 'root-sp3',
        parentJobId: 'job-B',
        edgeId: 'edge-sp3',
        trace: ['inst-A', 'inst-B'],
        hop: 1,
        maxHops: 3,
        grantId: 'grant-bc',
        generation: 1,
        workspaceRef: 'ws-c',
        deadline,
      },
      text: 'spoof-hop',
    })
    expect(spoofHop.ok).toBe(false)
    if (!spoofHop.ok) expect(spoofHop.code).toBe('ENVELOPE_HOP_MISMATCH')

    // All rejected cleanly with ZERO execution and ZERO slot usage.
    expect(execCountC).toBe(0)
    expect(c.getStats().executorInvocations).toBe(0)
    expect(c.getStats().inboundSlotAcquisitions).toBe(0)
    expect(c.getStats().activeSlots).toBe(0)
  })

  it('deduplicates identical (grantScope, edgeId) replays, recovers lost receipts without re-execution, and rejects payload conflicts', async () => {
    const mesh = new PeerMesh()
    let execCountB = 0
    const { a, b } = setupPair(
      mesh,
      async () => ({ text: 'unused' }),
      async (ctx) => {
        execCountB += 1
        return { text: `exec#${execCountB}:${ctx.text}` }
      },
      { maxSlots: 2 },
    )

    // Simulate lost receipt on first dispatch: B accepts and executes, but transport drops the response to A.
    mesh.dropReceiptOnce('inst-A', 'inst-B', 'edge-idem-1')
    const first = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-idem',
      edgeId: 'edge-idem-1',
      workspaceRef: 'ws-b',
      text: 'exact-body',
    })
    expect(first.ok).toBe(false)
    if (!first.ok) {
      expect(first.code).toBe('TRANSPORT_UNAVAILABLE')
      expect(first.receiptLost).toBe(true)
    }
    // Sender persisted edgeId BEFORE sending, so it is NOT erased on receipt loss.
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-idem-1')).toBeDefined()

    // Retry with identical edgeId & payload recovers the ORIGINAL remoteJobId with 0 duplicate execution!
    const retry = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-idem',
      edgeId: 'edge-idem-1',
      workspaceRef: 'ws-b',
      text: 'exact-body',
    })
    expect(retry.ok).toBe(true)
    if (!retry.ok) return
    expect(retry.deduplicated).toBe(true)

    const completed = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-idem-1', 3_000)
    expect(completed.state).toBe('completed')
    expect(completed.resultText).toBe('exec#1:exact-body')
    expect(execCountB).toBe(1)

    // Direct receiver-level idempotent replay returns exact same receipt.
    const sameEnv = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-idem',
      edgeId: 'edge-idem-1',
      grantId: 'grant-ab',
      generation: 1,
      workspaceRef: 'ws-b',
      deadline: Date.now() + 60_000,
    })
    const replay = await b.handleIncomingDispatch('inst-A', { envelope: sameEnv, text: 'exact-body' })
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      expect(replay.deduplicated).toBe(true)
      expect(replay.receipt.remoteJobId).toBe(retry.remoteJobId)
    }

    // Reusing edgeId with modified text is rejected with EDGE_CONFLICT on both sender and receiver!
    const senderConflict = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-idem',
      edgeId: 'edge-idem-1',
      workspaceRef: 'ws-b',
      text: 'tampered-body',
    })
    expect(senderConflict.ok).toBe(false)
    if (!senderConflict.ok) expect(senderConflict.code).toBe('EDGE_CONFLICT')

    const receiverConflict = await b.handleIncomingDispatch('inst-A', {
      envelope: sameEnv,
      text: 'tampered-body',
    })
    expect(receiverConflict.ok).toBe(false)
    if (!receiverConflict.ok) expect(receiverConflict.code).toBe('EDGE_CONFLICT')
    expect(execCountB).toBe(1)

    // Same edgeId under a DIFFERENT grantScope is isolated and succeeds independently.
    b.registerGrant({ grantId: 'grant-ab-2', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })
    const otherGrant = await b.handleIncomingDispatch('inst-A', {
      envelope: createInitialEnvelope({
        originId: 'inst-A',
        rootJobId: 'root-other',
        edgeId: 'edge-idem-1',
        grantId: 'grant-ab-2',
        generation: 1,
        workspaceRef: 'ws-b',
        deadline: Date.now() + 60_000,
      }),
      text: 'different-grant-body',
    })
    expect(otherGrant.ok).toBe(true)
    if (otherGrant.ok) {
      expect(otherGrant.deduplicated).toBe(false)
      expect(otherGrant.receipt.remoteJobId).not.toBe(retry.remoteJobId)
    }
  })

  it('A-side revocation persists generation first, cancels queued/running edges on B, blocks new dispatches and late bodies, and preserves already-completed edges', async () => {
    const mesh = new PeerMesh()
    const runStarted = deferred<void>()
    let queuedExecuted = false
    let runningAborted = false

    const { a, b } = setupPair(
      mesh,
      async () => ({ text: 'unused' }),
      async (ctx) => {
        if (ctx.text === 'already-done') {
          return { text: 'truthful-completed-answer' }
        }
        if (ctx.text === 'queued-job') {
          queuedExecuted = true
          return { text: 'should-never-run' }
        }
        runStarted.resolve()
        return new Promise<{ text: string }>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            runningAborted = true
            reject(new Error('REVOKED'))
          })
        })
      },
      { maxSlots: 1 },
    )

    // 1. Complete one edge before revocation so we can verify its true terminal state is preserved.
    const doneDisp = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-done',
      edgeId: 'edge-done-before-revoke',
      workspaceRef: 'ws-b',
      text: 'already-done',
    })
    expect(doneDisp.ok).toBe(true)
    const doneRec = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-done-before-revoke', 3_000)
    expect(doneRec.state).toBe('completed')

    // 2. Start a running edge (takes B's only slot) and enqueue a second edge behind it.
    const runDisp = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-run',
      edgeId: 'edge-running',
      workspaceRef: 'ws-b',
      text: 'running-job',
    })
    expect(runDisp.ok).toBe(true)
    await runStarted.promise

    const qDisp = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-q',
      edgeId: 'edge-queued',
      workspaceRef: 'ws-b',
      text: 'queued-job',
    })
    expect(qDisp.ok).toBe(true)

    // 3. A revokes outbound grant-ab.
    const revokeOutcome = await a.revokeGrant('grant-ab', 'outbound')
    expect(revokeOutcome.localPersisted).toBe(true)
    expect(revokeOutcome.peerNotified).toBe(true)
    expect(revokeOutcome.revokedThroughGeneration).toBe(1)
    expect(revokeOutcome.uncertainEdgeIds).toEqual([])
    expect(runningAborted).toBe(true)
    expect(queuedExecuted).toBe(false)

    // Both active edges are confirmed stopped; previously completed edge stays completed.
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-running')?.state).toBe('cancelled')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-queued')?.state).toBe('cancelled')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-done-before-revoke')?.state).toBe('completed')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-done-before-revoke')?.resultText).toBe('truthful-completed-answer')

    // 4. New dispatch under revoked generation 1 is rejected immediately.
    const blocked = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-after',
      edgeId: 'edge-after-revoke',
      workspaceRef: 'ws-b',
      text: 'must-be-blocked',
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.code).toBe('GRANT_REVOKED')

    // 5. Late result body arriving from B for revoked generation 1 is strictly rejected!
    const lateAck = await a.handleIncomingEdgeResult('inst-B', {
      grantId: 'grant-ab',
      generation: 1,
      edgeId: 'edge-running',
      remoteJobId: runDisp.ok ? runDisp.remoteJobId : 'pjob-late',
      state: 'completed',
      resultText: 'late-leaked-body',
    })
    expect(lateAck.accepted).toBe(false)
    expect(lateAck.code).toBe('GRANT_REVOKED')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-running')?.resultText).toBeUndefined()
    expect(b.getGrant('grant-ab', 'inbound')?.revokedThroughGeneration).toBe(1)
  })

  it('B-side revocation stops B locally, notifies A upward so A ends waiting immediately with redispatchAllowed=false', async () => {
    const mesh = new PeerMesh()
    const bStarted = deferred<void>()
    let bAborted = false

    const { a, b } = setupPair(
      mesh,
      async () => ({ text: 'unused' }),
      async (ctx) => {
        bStarted.resolve()
        return new Promise<{ text: string }>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            bAborted = true
            reject(new Error('B_REVOKED'))
          })
        })
      },
      { maxSlots: 1 },
    )

    const disp = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-brev',
      edgeId: 'edge-brev-1',
      workspaceRef: 'ws-b',
      text: 'long-task',
    })
    expect(disp.ok).toBe(true)
    await bStarted.promise

    // A starts waiting for edge completion.
    const waitPromise = a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-brev-1', 3_000)

    // B revokes its inbound grant-ab.
    const bRevoke = await b.revokeGrant('grant-ab', 'inbound')
    expect(bRevoke.localPersisted).toBe(true)
    expect(bRevoke.peerNotified).toBe(true)
    expect(bAborted).toBe(true)

    // A's wait terminates immediately, marks grant revoked, and forbids auto-redispatch elsewhere!
    const terminated = await waitPromise
    expect(terminated.state).toBe('cancelled')
    expect(terminated.errorCode).toBe('PEER_GRANT_REVOKED')
    expect(terminated.redispatchAllowed).toBe(false)
    expect(a.getGrant('grant-ab', 'outbound')?.revokedThroughGeneration).toBe(1)

    // Subsequent dispatch on A under the same revoked grant is blocked.
    const after = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-brev-2',
      edgeId: 'edge-brev-2',
      workspaceRef: 'ws-b',
      text: 'retry-after-b-revoke',
    })
    expect(after.ok).toBe(false)
    if (!after.ok) expect(after.code).toBe('GRANT_REVOKED')
  })

  it('marks edges strictly `uncertain` (NEVER `stopped`) when peer is disconnected or stop confirmation times out', async () => {
    const mesh = new PeerMesh()
    const started1 = deferred<void>()
    const started2 = deferred<void>()

    const { a } = setupPair(
      mesh,
      async () => ({ text: 'unused' }),
      async (ctx) => {
        if (ctx.text === 'job-disconnect') started1.resolve()
        if (ctx.text === 'job-hang') started2.resolve()
        return new Promise<{ text: string }>(() => {
          /* hangs until coordinator closes */
        })
      },
      { maxSlots: 2, stopTimeoutMs: 60 },
    )

    // Case 1: Single-edge cancel while peer is disconnected -> strictly `uncertain`
    const d1 = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-u1',
      edgeId: 'edge-uncertain-cancel',
      workspaceRef: 'ws-b',
      text: 'job-disconnect',
    })
    expect(d1.ok).toBe(true)
    await started1.promise

    const d2 = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-u2',
      edgeId: 'edge-uncertain-revoke',
      workspaceRef: 'ws-b',
      text: 'job-hang',
    })
    expect(d2.ok).toBe(true)
    await started2.promise

    mesh.disconnect('inst-A', 'inst-B')

    const cancelOutcome = await a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-uncertain-cancel', { stopTimeoutMs: 50 })
    expect(cancelOutcome.status).toBe('uncertain')
    expect(cancelOutcome.status).not.toBe('stopped')
    expect(cancelOutcome.state).toBe('uncertain')
    expect(cancelOutcome.confirmed).toBe(false)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-uncertain-cancel')?.state).toBe('uncertain')

    // Case 2: Grant revocation while peer is disconnected -> local persisted, edge strictly `uncertain`
    const revokeOutcome = await a.revokeGrant('grant-ab', 'outbound', { stopTimeoutMs: 50 })
    expect(revokeOutcome.localPersisted).toBe(true)
    expect(revokeOutcome.peerNotified).toBe(false)
    // The prior unconfirmed cancellation also needs revocation on the remote peer.
    expect([...revokeOutcome.uncertainEdgeIds].sort()).toEqual(['edge-uncertain-cancel', 'edge-uncertain-revoke'])
    expect(revokeOutcome.edgeOutcomes).toHaveLength(2)
    for (const outcome of revokeOutcome.edgeOutcomes) {
      expect(outcome.status).toBe('uncertain')
      expect(outcome.state).toBe('uncertain')
      expect(outcome.confirmed).toBe(false)
    }
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-uncertain-revoke')?.state).toBe('uncertain')

    // Case 3: Peer connected but hangs without returning stop receipt within timeout -> strictly `uncertain`
    const mesh2 = new PeerMesh()
    const started3 = deferred<void>()
    const { a: a2 } = setupPair(
      mesh2,
      async () => ({ text: 'unused' }),
      async () => {
        started3.resolve()
        return new Promise<{ text: string }>(() => {
          /* intentionally ignores abort */
        })
      },
      { maxSlots: 1, stopTimeoutMs: 60 },
    )
    const d3 = await a2.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-u3',
      edgeId: 'edge-hang-timeout',
      workspaceRef: 'ws-b',
      text: 'hang-stop',
    })
    expect(d3.ok).toBe(true)
    await started3.promise

    mesh2.hangStops('inst-A', 'inst-B')
    const revTimeout = await a2.revokeGrant('grant-ab', 'outbound', { stopTimeoutMs: 50 })
    expect(revTimeout.localPersisted).toBe(true)
    expect(revTimeout.peerNotified).toBe(false)
    expect(revTimeout.uncertainEdgeIds).toEqual(['edge-hang-timeout'])
    expect(a2.getOutboundEdge('inst-B', 'grant-ab', 'edge-hang-timeout')?.state).toBe('uncertain')
  })

  it('rejects old revoked generation after SQLite restart/reconnect, and accepts newly authorized generation 2', async () => {
    const dir = makeTempDir('hb-peer-sql-')
    const dbPathB = join(dir, 'peer-b.sqlite')
    const mesh = new PeerMesh()
    let execCountB = 0

    const makeExecB = (): InboundExecutor => async (ctx) => {
      execCountB += 1
      return { text: `gen${ctx.envelope.generation}:${ctx.text}` }
    }

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
      }),
    )
    const b1 = new PeerCoordinator({
      instanceId: 'inst-B',
      transport: mesh.transportFor('inst-B'),
      executor: makeExecB(),
      dbPath: dbPathB,
    })
    mesh.register(a)
    mesh.register(b1)

    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b1.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    // B revokes generation 1 while A is offline, then B restarts from the same SQLite DB.
    mesh.disconnect('inst-B', 'inst-A')
    await b1.revokeGrant('grant-ab', 'inbound', { stopTimeoutMs: 50 })
    b1.close()

    const b2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: makeExecB(),
        dbPath: dbPathB,
      }),
    )
    mesh.register(b2)
    mesh.reconnect('inst-B', 'inst-A')

    // Attempting to re-register revoked generation 1 on restarted B MUST fail.
    expect(() =>
      b2.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 }),
    ).toThrow(PeerCoordinatorError)

    // Reconnected A tries to dispatch with stale generation 1 -> rejected with GRANT_REVOKED, 0 execution!
    const stale = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-stale',
      edgeId: 'edge-stale-gen1',
      workspaceRef: 'ws-b',
      text: 'stale-gen-1-work',
      generation: 1,
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('GRANT_REVOKED')
    expect(execCountB).toBe(0)
    expect(b2.getStats().inboundSlotAcquisitions).toBe(0)

    // Re-authorize generation 2 on both sides -> succeeds cleanly!
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 2 })
    b2.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 2 })

    const fresh = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-fresh',
      edgeId: 'edge-fresh-gen2',
      workspaceRef: 'ws-b',
      text: 'fresh-gen-2-work',
      generation: 2,
    })
    expect(fresh.ok).toBe(true)
    const done = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-fresh-gen2', 3_000)
    expect(done.state).toBe('completed')
    expect(done.resultText).toBe('gen2:fresh-gen-2-work')
    expect(execCountB).toBe(1)
  })

})

describe('peer-v1 concurrent ownership and reconciliation', () => {
  const task = (edgeId: string) => ({
    peerInstanceId: 'B', grantId: 'ab', rootJobId: 'root', edgeId, workspaceRef: 'work', text: 'payload',
  })
  const untilAbort: InboundExecutor = async ({ signal }) => {
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { state: 'cancelled' }
  }
  function pair(executor = untilAbort, dispatchTimeoutMs = 1_000) {
    const mesh = new PeerMesh()
    const transport = mesh.transportFor('A')
    const back = mesh.transportFor('B')
    const a = trackCoordinator(new PeerCoordinator({
      instanceId: 'A', transport, executor: untilAbort, maxSlots: 2, dispatchTimeoutMs,
    }))
    const b = trackCoordinator(new PeerCoordinator({
      instanceId: 'B', transport: back, executor, maxInboundQueued: 0, stopTimeoutMs: 200,
    }))
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'ab', direction: 'outbound', peerInstanceId: 'B', generation: 1, maxHops: 2 })
    b.registerGrant({ grantId: 'ab', direction: 'inbound', peerInstanceId: 'A', generation: 1, maxHops: 2 })
    return { mesh, a, b, transport, back }
  }

  it('joins concurrent dispatches only after checking payload', async () => {
    const { mesh, a, b } = pair()
    const gate = deferred<void>()
    mesh.gateDispatch('A', 'B', 'same', gate.promise)
    const sends = [a.dispatchToPeer(task('same')), a.dispatchToPeer(task('same'))]
    const conflict = await a.dispatchToPeer({ ...task('same'), text: 'different' })
    assert.ok(!conflict.ok && conflict.code === 'EDGE_CONFLICT')
    assert.equal(mesh.dispatchLog.length, 1)
    gate.resolve()
    const [one, two] = await Promise.all(sends)
    assert.ok(one.ok && two.ok && one.remoteJobId === two.remoteJobId && two.deduplicated)
    assert.equal(b.getStats().executorInvocations, 1)
    const stopped = await a.cancelOutboundEdge('B', 'ab', 'same')
    assert.equal(stopped.status, 'stopped')
    assert.equal(b.getInboundEdge('A', 'ab', 'same')?.state, 'cancelled')
  })

  it('a receipt timeout does not start a second copy while the first transport call is pending', async () => {
    const { mesh, a, b } = pair(untilAbort, 30)
    const gate = deferred<void>()
    mesh.gateDispatch('A', 'B', 'late', gate.promise)
    const first = await a.dispatchToPeer(task('late'))
    assert.ok(!first.ok && first.code === 'DISPATCH_TIMEOUT')
    const retry = await a.dispatchToPeer(task('late'))
    gate.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(!retry.ok && retry.receiptLost)
    assert.equal(mesh.dispatchLog.length, 1)
    assert.equal((await a.reconcileOutboundEdge('B', 'ab', 'late')).state, 'accepted')
    assert.equal((await a.cancelOutboundEdge('B', 'ab', 'late')).status, 'stopped')
    assert.equal(b.getInboundEdge('A', 'ab', 'late')?.state, 'cancelled')
  })

  it('a retry refusal cannot settle an earlier dispatch with a lost receipt', async () => {
    const { mesh, a, b, transport } = pair()
    mesh.dropReceiptOnce('A', 'B', 'lost')
    const first = await a.dispatchToPeer(task('lost'))
    assert.ok(!first.ok && first.receiptLost)
    transport.sendDispatch = async () => ({ ok: false, code: 'PEER_BUSY', message: 'busy' })
    await a.dispatchToPeer(task('lost'))
    assert.notEqual(a.getOutboundEdge('B', 'ab', 'lost')?.state, 'failed')
    assert.equal((await a.cancelOutboundEdge('B', 'ab', 'lost')).status, 'stopped')
    assert.equal(b.getInboundEdge('A', 'ab', 'lost')?.state, 'cancelled')
  })

  it('rotating an uncertain edge persists the old watermark on the peer and stops its executor', async () => {
    const { mesh, a, b, transport } = pair()
    assert.ok((await a.dispatchToPeer(task('old'))).ok)
    mesh.disconnect('A', 'B')
    assert.equal((await a.cancelOutboundEdge('B', 'ab', 'old')).state, 'uncertain')
    mesh.reconnect('A', 'B')
    const revoke = transport.sendRevokeGrant
    const notices: PeerRevokeNotice[] = []
    transport.sendRevokeGrant = (peer, notice) => {
      notices.push(notice)
      return revoke(peer, notice)
    }
    a.registerGrant({ grantId: 'ab', direction: 'outbound', peerInstanceId: 'B', generation: 2 })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(notices.map(n => n.edgeIds), [['old']])
    assert.equal(b.getGrant('ab', 'inbound')?.revokedThroughGeneration, 1)
    assert.equal(b.getInboundEdge('A', 'ab', 'old')?.state, 'cancelled')
    assert.equal(a.getOutboundEdge('B', 'ab', 'old')?.state, 'cancelled')
    assert.equal(a.getOutboundEdge('B', 'ab', 'old')?.redispatchAllowed, false)
  })

  it('binds a completed job on reconciliation after losing both receipt and result', async () => {
    const { a, b, mesh } = pair(async ({ text }) => ({ text: 'done: ' + text }))
    mesh.dropReceiptOnce('A', 'B', 'lost')
    mesh.dropEdgeResultOnce('B', 'A', 'lost')
    const sent = await a.dispatchToPeer(task('lost'))
    assert.ok(!sent.ok && sent.receiptLost)
    await new Promise<void>(resolve => setImmediate(resolve))
    const remote = b.getInboundEdge('A', 'ab', 'lost')
    assert.ok(remote && remote.state === 'completed')
    const before = a.getOutboundEdge('B', 'ab', 'lost')
    assert.ok(before && before.state === 'dispatched' && before.remoteJobId === undefined)

    const recovered = await a.reconcileOutboundEdge('B', 'ab', 'lost')
    assert.equal(recovered.state, 'completed')
    assert.equal(recovered.remoteJobId, remote.localJobId)
    assert.equal(recovered.resultText, 'done: payload')
    assert.equal(mesh.dispatchLog.length, 1)
  })

  it('requires a matching job for query text and accepts a bodyless cancellation', async () => {
    const { a, transport } = pair()
    const sent = await a.dispatchToPeer(task('query'))
    assert.ok(sent.ok)
    for (const remoteJobId of [undefined, '', 'other', 'pjob-other', sent.remoteJobId]) {
      transport.sendQueryEdge = async () => ({
        edgeId: 'query', found: true, confirmed: true, state: 'completed', resultText: 'body', remoteJobId,
      })
      const row = await a.reconcileOutboundEdge('B', 'ab', 'query')
      assert.equal(row.resultText, remoteJobId === sent.remoteJobId ? 'body' : undefined)
      assert.equal(row.remoteJobId, sent.remoteJobId)
    }
    const other = pair()
    assert.ok((await other.a.dispatchToPeer(task('bodyless'))).ok)
    other.transport.sendQueryEdge = async () => ({
      edgeId: 'bodyless', found: true, confirmed: true, state: 'cancelled',
    })
    assert.equal((await other.a.reconcileOutboundEdge('B', 'ab', 'bodyless')).state, 'cancelled')
  })

  it('gates dispatch through the last reconnect query, joins concurrent reconnects and permits stop', async () => {
    const { mesh, a, b, transport } = pair()
    assert.ok((await a.dispatchToPeer(task('old'))).ok)
    mesh.disconnect('A', 'B')
    await a.handlePeerDisconnected('B')
    mesh.reconnect('A', 'B')
    const query = transport.sendQueryEdge!
    const gate = deferred<void>()
    const entered = deferred<void>()
    let calls = 0
    transport.sendQueryEdge = async (peer, request) => {
      calls++
      entered.resolve()
      await gate.promise
      return query(peer, request)
    }
    const reconnects = [a.handlePeerReconnected('B'), a.handlePeerReconnected('B')]
    await entered.promise
    const blocked = await a.dispatchToPeer(task('new'))
    gate.resolve()
    await Promise.all(reconnects)
    assert.ok(!blocked.ok && blocked.code === 'PEER_DISCONNECTED')
    assert.equal(calls, 1)
    assert.equal(mesh.dispatchLog.length, 1)
    assert.equal(b.getInboundEdge('A', 'ab', 'old')?.state, 'cancelled')
    assert.ok((await a.dispatchToPeer(task('new'))).ok)
  })

  it('marks unverifiable active work uncertain and never thaws a newer disconnect', async () => {
    const { a, transport } = pair()
    assert.ok((await a.dispatchToPeer(task('old'))).ok)
    transport.sendQueryEdge = async () => { throw Error('no query reply') }
    const outcome = await a.handlePeerReconnected('B')
    assert.equal(outcome.reconciledEdges[0].state, 'uncertain')
    const gate = deferred<void>()
    transport.sendQueryEdge = async () => { await gate.promise; throw Error('lost again') }
    const reconnect = a.handlePeerReconnected('B')
    await a.handlePeerDisconnected('B')
    gate.resolve()
    await reconnect
    const blocked = await a.dispatchToPeer(task('new'))
    assert.ok(!blocked.ok && blocked.code === 'PEER_DISCONNECTED')
  })

  it('takes exclusive ownership before recovery across relative and absolute dbPath spellings', () => {
    const dbPath = join(makeTempDir('ledger-'), 'shared.sqlite')
    const opts = { instanceId: 'A', transport: new PeerMesh().transportFor('A'), executor: untilAbort, dbPath }
    const first = trackCoordinator(new PeerCoordinator(opts))
    assert.throws(() => trackCoordinator(new PeerCoordinator({
      ...opts, instanceId: 'other', dbPath: relative(process.cwd(), dbPath),
    })), { code: 'LEDGER_IN_USE' })
    first.close()
    trackCoordinator(new PeerCoordinator(opts))
  })

  it('a delayed upward revoke cannot expose stale permission to a simultaneous revoke waiter', async () => {
    const { a, b, back } = pair()
    assert.ok((await a.dispatchToPeer(task('both'))).ok)
    const gate = deferred<void>()
    const notify = back.sendRemoteRevoked
    back.sendRemoteRevoked = async (peer, notice) => { await gate.promise; return notify(peer, notice) }
    const waiting = a.waitForOutboundEdge('B', 'ab', 'both', 1_000)
    const revokes = [a.revokeGrant('ab', 'outbound'), b.revokeGrant('ab', 'inbound')]
    const frozen = a.getOutboundEdge('B', 'ab', 'both')
    const done = await waiting
    gate.resolve()
    await Promise.all(revokes)
    assert.equal(frozen?.redispatchAllowed, false)
    assert.equal(done.redispatchAllowed, false)
  })

  it('does not steal a paused writer’s old alias lock, or unlink a replacement token', () => {
    const dir = makeTempDir('peer-lock-')
    const alias = 'peer-lock'
    const lock = join(dir, '.peer-v1.peer-lock.lock')
    const replacement = `${process.pid}:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`
    writeFileSync(lock, replacement, { mode: 0o600 })
    utimesSync(lock, 1, 1)
    assert.throws(() => announcePeer({ dir, alias, privateDirVerified: true }), { code: 'LOCK_TIMEOUT' })
    assert.equal(readFileSync(lock, 'utf8'), replacement)
    rmSync(lock)
    let owner = ''
    const handle = announcePeer({
      dir, privateDirVerified: true,
      get alias() {
        if (existsSync(lock) && !owner) {
          owner = readFileSync(lock, 'utf8')
          writeFileSync(lock, replacement)
        }
        return alias
      },
    })
    handle.refresh()
    assert.match(owner, new RegExp('^' + process.pid + ':[a-f0-9]{32}$'))
    assert.equal(readFileSync(lock, 'utf8'), replacement)
  })
})

describe('peer-v1 audit regression suite (P0 #1-#5, P1 #1-#8, P2)', () => {
  it('P0 #1: early single-edge cancel records tombstone so late dispatch executes 0 times (even across restart) and checks generation', async () => {
    const dir = makeTempDir('hb-peer-p01-')
    const dbPathB = join(dir, 'peer-b.sqlite')
    const mesh = new PeerMesh()
    let execCountB = 0

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 500,
      }),
    )
    const b1 = new PeerCoordinator({
      instanceId: 'inst-B',
      transport: mesh.transportFor('inst-B'),
      executor: async () => {
        execCountB += 1
        return { text: 'MUST_NEVER_RUN' }
      },
      dbPath: dbPathB,
      stopTimeoutMs: 500,
    })
    mesh.register(a)
    mesh.register(b1)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b1.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    // Delay dispatch in transit while A sends cancel over control channel first.
    const releaseDispatch = deferred<void>()
    mesh.gateDispatch('inst-A', 'inst-B', 'edge-early-cancel', releaseDispatch.promise)

    const dispatchPromise = a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-p01',
      edgeId: 'edge-early-cancel',
      workspaceRef: 'ws-b',
      text: 'late-arrival-task',
    })

    // A cancels before B receives the dispatch: B persists tombstone and confirms stopped.
    const cancelOutcome = await a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-early-cancel')
    expect(cancelOutcome.status).toBe('stopped')
    expect(cancelOutcome.confirmed).toBe(true)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-early-cancel')?.state).toBe('cancelled')

    // Now release the delayed dispatch to B: tombstone blocks admission with 0 execution!
    releaseDispatch.resolve()
    const dispRes = await dispatchPromise
    expect(dispRes.ok).toBe(false)
    if (!dispRes.ok) expect(dispRes.code).toBe('EDGE_CANCELLED')
    expect(execCountB).toBe(0)
    expect(b1.getInboundEdge('inst-A', 'grant-ab', 'edge-early-cancel')).toBeUndefined()

    // Restart B and replay the same cancelled edge -> tombstone survived SQLite restart, still 0 execution!
    b1.close()
    const b2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async () => {
          execCountB += 1
          return { text: 'MUST_NEVER_RUN_2' }
        },
        dbPath: dbPathB,
        stopTimeoutMs: 500,
      }),
    )
    mesh.register(b2)
    const lateReplay = await b2.handleIncomingDispatch('inst-A', {
      envelope: createInitialEnvelope({
        originId: 'inst-A',
        rootJobId: 'root-p01',
        edgeId: 'edge-early-cancel',
        grantId: 'grant-ab',
        generation: 1,
        workspaceRef: 'ws-b',
        deadline: Date.now() + 60_000,
      }),
      text: 'late-arrival-task',
    })
    expect(lateReplay.ok).toBe(false)
    if (!lateReplay.ok) expect(lateReplay.code).toBe('EDGE_CANCELLED')
    expect(execCountB).toBe(0)

    // Future/mismatched generation stop cannot guarantee non-acceptance -> honestly returns `uncertain`.
    const futureStop = await b2.handleIncomingStopEdge('inst-A', {
      grantId: 'grant-ab',
      generation: 9,
      edgeId: 'edge-future-gen',
      reason: 'cancelled',
    })
    expect(futureStop.confirmed).toBe(false)
    expect(futureStop.state).toBe('uncertain')
    expect(futureStop.code).toBe('GENERATION_MISMATCH')

    // Existing edge stop with wrong generation must NOT cancel it and must return `uncertain`.
    const runStarted = deferred<void>()
    const finishRun = deferred<void>()
    const b3 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B3',
        transport: mesh.transportFor('inst-B3'),
        executor: async () => {
          runStarted.resolve()
          await finishRun.promise
          return { text: 'kept-running' }
        },
      }),
    )
    b3.registerGrant({ grantId: 'grant-g2', direction: 'inbound', peerInstanceId: 'inst-A', generation: 2 })
    const accepted = await b3.handleIncomingDispatch('inst-A', {
      envelope: createInitialEnvelope({
        originId: 'inst-A',
        rootJobId: 'root-g2',
        edgeId: 'edge-g2',
        grantId: 'grant-g2',
        generation: 2,
        workspaceRef: 'ws-b',
        deadline: Date.now() + 60_000,
      }),
      text: 'gen2-work',
    })
    expect(accepted.ok).toBe(true)
    await runStarted.promise
    const wrongGenStop = await b3.handleIncomingStopEdge('inst-A', {
      grantId: 'grant-g2',
      generation: 1,
      edgeId: 'edge-g2',
      reason: 'cancelled',
    })
    expect(wrongGenStop.confirmed).toBe(false)
    expect(wrongGenStop.state).toBe('uncertain')
    expect(wrongGenStop.code).toBe('GENERATION_MISMATCH')
    expect(b3.getInboundEdge('inst-A', 'grant-g2', 'edge-g2')?.state).toBe('running')
    finishRun.resolve()
  })

  it('P0 #2: terminal/cancelling/uncertain outbound edges without remote_job_id are NEVER redispatched', async () => {
    const mesh = new PeerMesh()
    const holdB = deferred<void>()
    let execCountB = 0

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 60,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          execCountB += 1
          if (ctx.text === 'hold-slot') {
            await holdB.promise
          }
          return { text: `done:${ctx.text}` }
        },
        maxSlots: 1,
        maxInboundQueued: 0,
        stopTimeoutMs: 60,
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    // 1. Occupy B's only slot so next dispatch fails with PEER_BUSY (`failed`, remote_job_id = null).
    const first = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-hold',
      edgeId: 'edge-hold',
      workspaceRef: 'ws-b',
      text: 'hold-slot',
    })
    expect(first.ok).toBe(true)

    const busy = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-busy',
      edgeId: 'edge-busy-1',
      workspaceRef: 'ws-b',
      text: 'retry-me',
    })
    expect(busy.ok).toBe(false)
    if (!busy.ok) expect(busy.code).toBe('PEER_BUSY')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-busy-1')?.state).toBe('failed')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-busy-1')?.remoteJobId).toBeUndefined()

    // Free B's slot so B WOULD accept if A erroneously resent!
    holdB.resolve()
    await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-hold', 2_000)

    const countBeforeFailedRetry = mesh.dispatchLog.length
    const retryFailed = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-busy',
      edgeId: 'edge-busy-1',
      workspaceRef: 'ws-b',
      text: 'retry-me',
    })
    expect(retryFailed.ok).toBe(false)
    if (!retryFailed.ok) expect(retryFailed.code).toBe('EDGE_ALREADY_TERMINAL')
    expect(mesh.dispatchLog.length).toBe(countBeforeFailedRetry)

    // Retrying with a NEW edgeId works cleanly.
    const retryNewEdge = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-busy',
      edgeId: 'edge-busy-2',
      workspaceRef: 'ws-b',
      text: 'retry-me',
    })
    expect(retryNewEdge.ok).toBe(true)
    await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-busy-2', 2_000)

    // 2. Lost receipt -> offline cancel -> `uncertain` (remote_job_id = null) -> MUST NOT resend!
    mesh.disconnect('inst-A', 'inst-B')
    const lost1 = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-unc',
      edgeId: 'edge-unc-noretry',
      workspaceRef: 'ws-b',
      text: 'offline-task',
    })
    expect(lost1.ok).toBe(false)
    const cancelUnc = await a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-unc-noretry', { stopTimeoutMs: 40 })
    expect(cancelUnc.state).toBe('uncertain')
    mesh.reconnect('inst-A', 'inst-B')

    const countBeforeUncRetry = mesh.dispatchLog.length
    const retryUnc = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-unc',
      edgeId: 'edge-unc-noretry',
      workspaceRef: 'ws-b',
      text: 'offline-task',
    })
    expect(retryUnc.ok).toBe(false)
    if (!retryUnc.ok) expect(retryUnc.code).toBe('EDGE_UNCERTAIN')
    expect(mesh.dispatchLog.length).toBe(countBeforeUncRetry)

    // 3. Lost receipt -> cancel confirmed (`cancelled`, remote_job_id = null) -> MUST NOT resend!
    mesh.disconnect('inst-A', 'inst-B')
    await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-can',
      edgeId: 'edge-can-noretry',
      workspaceRef: 'ws-b',
      text: 'cancel-task',
    })
    mesh.reconnect('inst-A', 'inst-B')
    const cancelOk = await a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-can-noretry')
    expect(cancelOk.state).toBe('cancelled')

    const countBeforeCanRetry = mesh.dispatchLog.length
    const retryCan = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-can',
      edgeId: 'edge-can-noretry',
      workspaceRef: 'ws-b',
      text: 'cancel-task',
    })
    expect(retryCan.ok).toBe(false)
    if (!retryCan.ok) expect(retryCan.code).toBe('EDGE_ALREADY_TERMINAL')
    expect(mesh.dispatchLog.length).toBe(countBeforeCanRetry)

    // 4. Lost receipt -> cancel in flight (`cancelling`, remote_job_id = null) -> MUST NOT resend!
    mesh.disconnect('inst-A', 'inst-B')
    await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-cing',
      edgeId: 'edge-cancelling-noretry',
      workspaceRef: 'ws-b',
      text: 'cancelling-task',
    })
    mesh.reconnect('inst-A', 'inst-B')
    mesh.hangStops('inst-A', 'inst-B')
    const inflightCancel = a.cancelOutboundEdge('inst-B', 'grant-ab', 'edge-cancelling-noretry', { stopTimeoutMs: 120 })
    const countBeforeCingRetry = mesh.dispatchLog.length
    const retryCing = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-cing',
      edgeId: 'edge-cancelling-noretry',
      workspaceRef: 'ws-b',
      text: 'cancelling-task',
    })
    expect(retryCing.ok).toBe(false)
    if (!retryCing.ok) expect(retryCing.code).toBe('EDGE_CANCELLING')
    expect(mesh.dispatchLog.length).toBe(countBeforeCingRetry)
    await inflightCancel
    expect(execCountB).toBe(2) // Only edge-hold and edge-busy-2 ever ran!
  })

  it('P0 #3: revoking both directions freezes each locally at once, even while the first ack is suspended', async () => {
    const mesh = new PeerMesh()
    const holdRevokeAck = deferred<void>()
    let execCountA = 0
    let execCountB = 0

    const baseTransportA = mesh.transportFor('inst-A')
    const suspendedTransportA: PeerTransport = {
      ...baseTransportA,
      sendRevokeGrant: async (toId, req) => {
        await holdRevokeAck.promise
        return baseTransportA.sendRevokeGrant(toId, req)
      },
    }

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: suspendedTransportA,
        executor: async () => {
          execCountA += 1
          return { text: 'MUST_NOT_RUN' }
        },
        stopTimeoutMs: 500,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async () => {
          execCountB += 1
          return { text: 'MUST_NOT_RUN' }
        },
        stopTimeoutMs: 500,
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })
    b.registerGrant({ grantId: 'grant-ba', direction: 'outbound', peerInstanceId: 'inst-A', generation: 1 })
    a.registerGrant({ grantId: 'grant-ba', direction: 'inbound', peerInstanceId: 'inst-B', generation: 1 })

    // Revoke both ways while the first direction's sendRevokeGrant is suspended!
    const revoking = Promise.all([a.revokeGrant('grant-ab', 'outbound'), a.revokeGrant('grant-ba', 'inbound')])

    // IMMEDIATELY (while first ack is still pending), BOTH directions on A MUST already be frozen!
    expect(a.getGrant('grant-ab', 'outbound')?.revokedThroughGeneration).toBe(1)
    expect(a.getGrant('grant-ba', 'inbound')?.revokedThroughGeneration).toBe(1)

    const outBlocked = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-ub1',
      edgeId: 'edge-ub-out',
      workspaceRef: 'ws-b',
      text: 'blocked-out',
    })
    expect(outBlocked.ok).toBe(false)
    if (!outBlocked.ok) expect(outBlocked.code).toBe('GRANT_REVOKED')

    const inBlocked = await a.handleIncomingDispatch('inst-B', {
      envelope: createInitialEnvelope({
        originId: 'inst-B',
        rootJobId: 'root-ub2',
        edgeId: 'edge-ub-in',
        grantId: 'grant-ba',
        generation: 1,
        workspaceRef: 'ws-a',
        deadline: Date.now() + 60_000,
      }),
      text: 'blocked-in',
    })
    expect(inBlocked.ok).toBe(false)
    if (!inBlocked.ok) expect(inBlocked.code).toBe('GRANT_REVOKED')

    holdRevokeAck.resolve()
    const outcomes = await revoking
    expect(outcomes.every((o) => o.localPersisted && o.peerNotified)).toBe(true)
    expect(execCountA).toBe(0)
    expect(execCountB).toBe(0)

    // Even if the first direction's transport throws synchronously, the second direction still completes!
    const throwingTransport: PeerTransport = {
      ...mesh.transportFor('inst-A2'),
      sendRevokeGrant: () => {
        throw new Error('SYNC_TRANSPORT_BOOM')
      },
    }
    const a2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A2',
        transport: throwingTransport,
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 200,
      }),
    )
    const b2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B2',
        transport: mesh.transportFor('inst-B2'),
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 200,
      }),
    )
    mesh.register(a2)
    mesh.register(b2)
    a2.registerGrant({ grantId: 'grant-a2b2', direction: 'outbound', peerInstanceId: 'inst-B2', generation: 1 })
    b2.registerGrant({ grantId: 'grant-a2b2', direction: 'inbound', peerInstanceId: 'inst-A2', generation: 1 })
    b2.registerGrant({ grantId: 'grant-b2a2', direction: 'outbound', peerInstanceId: 'inst-A2', generation: 1 })
    a2.registerGrant({ grantId: 'grant-b2a2', direction: 'inbound', peerInstanceId: 'inst-B2', generation: 1 })

    const [outRes, inRes] = await Promise.all([a2.revokeGrant('grant-a2b2', 'outbound'), a2.revokeGrant('grant-b2a2', 'inbound')])
    expect(outRes.localPersisted).toBe(true)
    expect(outRes.peerNotified).toBe(false)
    expect(inRes.localPersisted).toBe(true)
    expect(inRes.peerNotified).toBe(true)
    expect(b2.getGrant('grant-b2a2', 'outbound')?.revokedThroughGeneration).toBe(1)
  })

  it('P0 #4: same-gen scope change requires rotation, rotation stops/blocks old gen bodies & workspaces, dispatch checks active gen, and result checks remoteJobId strictly', async () => {
    const mesh = new PeerMesh()
    const gen1Started = deferred<void>()
    const finishGen1 = deferred<void>()
    let queuedWsBExecuted = false

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        maxSlots: 2,
        defaultLocalMaxHops: 2,
        stopTimeoutMs: 500,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          if (ctx.envelope.edgeId === 'edge-gen1-run') {
            gen1Started.resolve()
            // Intentionally ignore abort and try to return old-gen body after rotation!
            await finishGen1.promise
            return { text: 'OLD_GEN1_BODY_MUST_NOT_LEAK' }
          }
          if (ctx.envelope.edgeId === 'edge-gen1-wsb-queued') {
            queuedWsBExecuted = true
            return { text: 'OLD_WS_MUST_NOT_RUN' }
          }
          return { text: `ok:${ctx.envelope.generation}:${ctx.text}` }
        },
        maxSlots: 1,
        defaultLocalMaxHops: 2,
        stopTimeoutMs: 500,
      }),
    )
    mesh.register(a)
    mesh.register(b)

    a.registerGrant({
      grantId: 'grant-ab',
      direction: 'outbound',
      peerInstanceId: 'inst-B',
      generation: 1,
      workspaceRefs: ['ws-a', 'ws-b'],
      maxHops: 2,
    })
    b.registerGrant({
      grantId: 'grant-ab',
      direction: 'inbound',
      peerInstanceId: 'inst-A',
      generation: 1,
      workspaceRefs: ['ws-a', 'ws-b'],
      maxHops: 2,
    })

    // 1. Idempotent same-generation re-registration (different array order) succeeds.
    expect(() =>
      b.registerGrant({
        grantId: 'grant-ab',
        direction: 'inbound',
        peerInstanceId: 'inst-A',
        generation: 1,
        workspaceRefs: ['ws-b', 'ws-a'],
        maxHops: 2,
      }),
    ).not.toThrow()

    // 2. Narrowing workspaceRefs or changing maxHops on the SAME generation throws GENERATION_ROTATION_REQUIRED.
    expect(() =>
      b.registerGrant({
        grantId: 'grant-ab',
        direction: 'inbound',
        peerInstanceId: 'inst-A',
        generation: 1,
        workspaceRefs: ['ws-a'],
        maxHops: 2,
      }),
    ).toThrow(PeerCoordinatorError)
    try {
      b.registerGrant({
        grantId: 'grant-ab',
        direction: 'inbound',
        peerInstanceId: 'inst-A',
        generation: 1,
        workspaceRefs: ['ws-a', 'ws-b'],
        maxHops: 1,
      })
      assert.fail('should require generation rotation')
    } catch (err) {
      expect((err as PeerCoordinatorError).code).toBe('GENERATION_ROTATION_REQUIRED')
    }

    // 3. Start a gen-1 running job and queue a gen-1 ws-b job behind it on B.
    const dRun = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-g1-r',
      edgeId: 'edge-gen1-run',
      workspaceRef: 'ws-a',
      text: 'gen1-running',
    })
    expect(dRun.ok).toBe(true)
    await gen1Started.promise

    const dQ = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-g1-q',
      edgeId: 'edge-gen1-wsb-queued',
      workspaceRef: 'ws-b',
      text: 'gen1-queued-wsb',
    })
    expect(dQ.ok).toBe(true)

    // 4. Directly rotate B & A from generation 1 -> generation 2 (narrowed to ['ws-a']).
    b.registerGrant({
      grantId: 'grant-ab',
      direction: 'inbound',
      peerInstanceId: 'inst-A',
      generation: 2,
      workspaceRefs: ['ws-a'],
      maxHops: 2,
    })
    a.registerGrant({
      grantId: 'grant-ab',
      direction: 'outbound',
      peerInstanceId: 'inst-B',
      generation: 2,
      workspaceRefs: ['ws-a'],
      maxHops: 2,
    })

    // Queued gen-1 ws-b edge was immediately cancelled with 0 execution!
    expect(b.getGrant('grant-ab', 'inbound')?.revokedThroughGeneration).toBe(1)
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-gen1-wsb-queued')?.state).toBe('cancelled')

    // Let gen-1 executor finish: B must discard old-gen body and mark cancelled, NOT send/commit completed!
    finishGen1.resolve()
    await new Promise((r) => setTimeout(r, 30))
    expect(queuedWsBExecuted).toBe(false)
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-gen1-run')?.state).toBe('cancelled')
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-gen1-run')?.resultText).toBeUndefined()

    // Even if a forged gen-1 result notice arrives at A after direct rotation to gen 2, A rejects it!
    const forgedOldGen = await a.handleIncomingEdgeResult('inst-B', {
      grantId: 'grant-ab',
      generation: 1,
      edgeId: 'edge-gen1-run',
      remoteJobId: dRun.ok ? dRun.remoteJobId : 'pjob-fake',
      state: 'completed',
      resultText: 'FORGED_OLD_GEN_BODY',
    })
    expect(forgedOldGen.accepted).toBe(false)
    expect(forgedOldGen.code).toBe('GRANT_REVOKED')

    // 5. Strict remoteJobId match on handleIncomingEdgeResult (no COALESCE mixing another job's result!).
    const gen2Run = deferred<void>()
    const finishGen2 = deferred<void>()
    const b4 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B4',
        transport: mesh.transportFor('inst-B4'),
        executor: async () => {
          gen2Run.resolve()
          await finishGen2.promise
          return { text: 'genuine-result' }
        },
        maxSlots: 2,
      }),
    )
    mesh.register(b4)
    a.registerGrant({ grantId: 'grant-ab4', direction: 'outbound', peerInstanceId: 'inst-B4', generation: 1, workspaceRefs: ['ws-a'] })
    b4.registerGrant({ grantId: 'grant-ab4', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, workspaceRefs: ['ws-a'] })

    const dGen2 = await a.dispatchToPeer({
      peerInstanceId: 'inst-B4',
      grantId: 'grant-ab4',
      rootJobId: 'root-rm',
      edgeId: 'edge-rm-1',
      workspaceRef: 'ws-a',
      text: 'real-task',
    })
    expect(dGen2.ok).toBe(true)
    await gen2Run.promise

    // Forged result notice with wrong remoteJobId is REJECTED with REMOTE_JOB_ID_MISMATCH!
    const wrongJobAck = await a.handleIncomingEdgeResult('inst-B4', {
      grantId: 'grant-ab4',
      generation: 1,
      edgeId: 'edge-rm-1',
      remoteJobId: 'pjob-DIFFERENT-JOB',
      state: 'completed',
      resultText: 'hijacked-result',
    })
    expect(wrongJobAck.accepted).toBe(false)
    expect(wrongJobAck.code).toBe('REMOTE_JOB_ID_MISMATCH')
    expect(a.getOutboundEdge('inst-B4', 'grant-ab4', 'edge-rm-1')?.state).toBe('accepted')

    finishGen2.resolve()
    const realDone = await a.waitForOutboundEdge('inst-B4', 'grant-ab4', 'edge-rm-1', 2_000)
    expect(realDone.state).toBe('completed')
    expect(realDone.resultText).toBe('genuine-result')

    // 6. dispatchToPeer rejects generation > activeGeneration with GENERATION_MISMATCH!
    const higherGen = await a.dispatchToPeer({
      peerInstanceId: 'inst-B4',
      grantId: 'grant-ab4',
      rootJobId: 'root-highgen',
      edgeId: 'edge-out-highgen',
      workspaceRef: 'ws-a',
      text: 'too-new',
      generation: 5,
    })
    expect(higherGen.ok).toBe(false)
    if (!higherGen.ok) expect(higherGen.code).toBe('GENERATION_MISMATCH')
    expect(a.getOutboundEdge('inst-B4', 'grant-ab4', 'edge-out-highgen')).toBeUndefined()
  })

  it('P0 #5: startup recovery transitions orphan queued->cancelled/NOT_SENT and active->uncertain, replay wakes waiters, and disconnect/reconnect reconciles without infinite wait', async () => {
    const dir = makeTempDir('hb-peer-p05-')
    const dbPathA = join(dir, 'peer-a.sqlite')
    const dbPathB = join(dir, 'peer-b.sqlite')
    const mesh = new PeerMesh()
    const runStarted = deferred<void>()

    const a1 = new PeerCoordinator({
      instanceId: 'inst-A',
      transport: mesh.transportFor('inst-A'),
      executor: async () => ({ text: 'unused' }),
      dbPath: dbPathA,
      stopTimeoutMs: 60,
    })
    const b1 = new PeerCoordinator({
      instanceId: 'inst-B',
      transport: mesh.transportFor('inst-B'),
      executor: async () => {
        runStarted.resolve()
        return new Promise<{ text: string }>(() => {
          /* stays running until crash/close */
        })
      },
      dbPath: dbPathB,
      maxSlots: 1,
      stopTimeoutMs: 60,
    })
    mesh.register(a1)
    mesh.register(b1)
    a1.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b1.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    // Start 1 running edge and 1 queued edge on B, then simulate crash/close on both A and B.
    const d1 = await a1.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-r1',
      edgeId: 'edge-orphan-running',
      workspaceRef: 'ws-b',
      text: 'orphan-run',
    })
    expect(d1.ok).toBe(true)
    await runStarted.promise

    const d2 = await a1.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-r2',
      edgeId: 'edge-orphan-queued',
      workspaceRef: 'ws-b',
      text: 'orphan-queue',
    })
    expect(d2.ok).toBe(true)
    expect(b1.getInboundEdge('inst-A', 'grant-ab', 'edge-orphan-queued')?.state).toBe('queued')

    a1.close()
    b1.close()

    // Reopen both from SQLite -> exclusive startup recovery resolves all orphan states immediately!
    const a2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        dbPath: dbPathA,
        stopTimeoutMs: 80,
      }),
    )
    const b2 = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => ({ text: `fresh:${ctx.text}` }),
        dbPath: dbPathB,
        maxSlots: 2,
        stopTimeoutMs: 80,
      }),
    )
    mesh.register(a2)
    mesh.register(b2)

    expect(b2.getInboundEdge('inst-A', 'grant-ab', 'edge-orphan-queued')?.state).toBe('cancelled')
    expect(b2.getInboundEdge('inst-A', 'grant-ab', 'edge-orphan-queued')?.errorCode).toBe('NOT_SENT')
    expect(b2.getInboundEdge('inst-A', 'grant-ab', 'edge-orphan-running')?.state).toBe('uncertain')
    expect(b2.getInboundEdge('inst-A', 'grant-ab', 'edge-orphan-running')?.errorCode).toBe('PREVIOUS_OWNER_LOST')
    expect(a2.getOutboundEdge('inst-B', 'grant-ab', 'edge-orphan-running')?.state).toBe('uncertain')
    expect(a2.getOutboundEdge('inst-B', 'grant-ab', 'edge-orphan-queued')?.state).toBe('uncertain')

    // Reconcile on reconnect: orphan queued edge resolves to confirmed `cancelled/NOT_SENT`!
    const recon = await a2.handlePeerReconnected('inst-B')
    expect(recon.reconciledEdges.find((e) => e.edgeId === 'edge-orphan-queued')?.state).toBe('cancelled')

    // Replay receipt carrying a terminal state wakes an active waitForOutboundEdge waiter!
    mesh.dropReceiptOnce('inst-A', 'inst-B', 'edge-replay-wake')
    mesh.dropEdgeResultOnce('inst-B', 'inst-A', 'edge-replay-wake')
    const lost = await a2.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-rw',
      edgeId: 'edge-replay-wake',
      workspaceRef: 'ws-b',
      text: 'wake-on-replay',
    })
    expect(lost.ok).toBe(false)
    // Wait for B to complete (its sendEdgeResult was dropped, so A is still `dispatched`).
    await new Promise((r) => setTimeout(r, 25))
    expect(a2.getOutboundEdge('inst-B', 'grant-ab', 'edge-replay-wake')?.state).toBe('dispatched')
    const waitReplay = a2.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-replay-wake')
    const replayRes = await a2.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-rw',
      edgeId: 'edge-replay-wake',
      workspaceRef: 'ws-b',
      text: 'wake-on-replay',
    })
    expect(replayRes.ok).toBe(true)
    const woken = await waitReplay
    expect(woken.state).toBe('completed')
    expect(woken.resultText).toBe('fresh:wake-on-replay')

    // Lost result notification on an `accepted` edge resolves automatically at deadline (no infinite wait!).
    mesh.dropEdgeResultOnce('inst-B', 'inst-A', 'edge-lost-result-watchdog')
    const dWatch = await a2.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-wd',
      edgeId: 'edge-lost-result-watchdog',
      workspaceRef: 'ws-b',
      text: 'recover-via-watchdog',
      deadline: Date.now() + 500, // A slow machine needs more than 50 ms to finish the job.
    })
    expect(dWatch.ok).toBe(true)
    const watchResolved = await a2.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-lost-result-watchdog')
    expect(watchResolved.state).toBe('completed')
    expect(watchResolved.resultText).toBe('fresh:recover-via-watchdog')

    // Disconnect freezes peer and ends active outbound waits with `uncertain`, then reconnect reconciles!
    const holdDisconnect = deferred<void>()
    const bSlow = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-BSLOW',
        transport: mesh.transportFor('inst-BSLOW'),
        executor: async (ctx) => {
          await holdDisconnect.promise
          return { text: `slow:${ctx.text}` }
        },
        stopTimeoutMs: 60,
      }),
    )
    mesh.register(bSlow)
    a2.registerGrant({ grantId: 'grant-aslow', direction: 'outbound', peerInstanceId: 'inst-BSLOW', generation: 1 })
    bSlow.registerGrant({ grantId: 'grant-aslow', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })
    const dSlow = await a2.dispatchToPeer({
      peerInstanceId: 'inst-BSLOW',
      grantId: 'grant-aslow',
      rootJobId: 'root-disc',
      edgeId: 'edge-disc-1',
      workspaceRef: 'ws-b',
      text: 'disconnect-me',
    })
    expect(dSlow.ok).toBe(true)
    const waitSlow = a2.waitForOutboundEdge('inst-BSLOW', 'grant-aslow', 'edge-disc-1')

    mesh.disconnect('inst-A', 'inst-BSLOW')
    const discOutcome = await a2.handlePeerDisconnected('inst-BSLOW', { stopTimeoutMs: 40 })
    expect(discOutcome.outboundUncertainEdgeIds).toEqual(['edge-disc-1'])
    const endedUncertain = await waitSlow
    expect(endedUncertain.state).toBe('uncertain')

    // New dispatch while frozen is immediately rejected.
    const frozenDisp = await a2.dispatchToPeer({
      peerInstanceId: 'inst-BSLOW',
      grantId: 'grant-aslow',
      rootJobId: 'root-disc2',
      edgeId: 'edge-disc-2',
      workspaceRef: 'ws-b',
      text: 'blocked-while-disconnected',
    })
    expect(frozenDisp.ok).toBe(false)
    if (!frozenDisp.ok) expect(frozenDisp.code).toBe('PEER_DISCONNECTED')

    // Reconnect: B finished in the meantime -> reconcile recovers confirmed `completed`!
    holdDisconnect.resolve()
    await new Promise((r) => setTimeout(r, 20))
    mesh.reconnect('inst-A', 'inst-BSLOW')
    const reconSlow = await a2.handlePeerReconnected('inst-BSLOW')
    expect(reconSlow.reconciledEdges.find((e) => e.edgeId === 'edge-disc-1')?.state).toBe('completed')
  })

  it('P1 #1: simultaneous revocation sets redispatchAllowed=false regardless of order, and peerNotified requires persisted matching ack', async () => {
    const mesh = new PeerMesh()
    const bStarted = deferred<void>()
    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 60,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          bStarted.resolve()
          return new Promise<{ text: string }>((_res, rej) => {
            ctx.signal.addEventListener('abort', () => rej(new Error('ABORTED')))
          })
        },
        stopTimeoutMs: 60,
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-sim',
      edgeId: 'edge-sim-1',
      workspaceRef: 'ws-b',
      text: 'simultaneous-revoke',
    })
    await bStarted.promise

    // A's freeze alone must clear permission, even before B's notice arrives.
    const waiting = a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-sim-1', 1_000)
    const aRev = await a.revokeGrant('grant-ab', 'outbound')
    expect((await waiting).redispatchAllowed).toBe(false)
    expect(aRev.peerNotified).toBe(true)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-sim-1')?.state).toBe('cancelled')

    // Then B's upward revocation notice arrives: MUST still update redispatchAllowed=false while preserving verified `cancelled`!
    const ackFromA = await a.handleIncomingRemoteRevoked('inst-B', {
      grantId: 'grant-ab',
      revokedThroughGeneration: 1,
      edgeResults: { 'edge-sim-1': { edgeId: 'edge-sim-1', confirmed: true, state: 'cancelled' } },
    })
    expect(ackFromA.acknowledged).toBe(true)
    expect(ackFromA.persisted).toBe(true)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-sim-1')?.state).toBe('cancelled')
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-sim-1')?.redispatchAllowed).toBe(false)

    // peerNotified MUST be false when peer is closed or unauthorized (persisted: false) or returns mismatched metadata!
    const closedPeer = new PeerCoordinator({
      instanceId: 'inst-CLOSED',
      transport: mesh.transportFor('inst-CLOSED'),
      executor: async () => ({ text: 'unused' }),
    })
    closedPeer.close()
    mesh.register(closedPeer)
    a.registerGrant({ grantId: 'grant-closed', direction: 'outbound', peerInstanceId: 'inst-CLOSED', generation: 1 })
    const revClosed = await a.revokeGrant('grant-closed', 'outbound')
    expect(revClosed.peerNotified).toBe(false)

    // Malicious/buggy peer ack with wrong grantId, lower generation, or mismatched edgeId in edgeResults.
    const badTransport: PeerTransport = {
      sendDispatch: async (_peer, req) => ({
        ok: true,
        deduplicated: false,
        receipt: { edgeId: req.envelope.edgeId, remoteJobId: 'pjob-bad-1', state: 'queued', acceptedAt: Date.now() },
      }),
      sendStopEdge: async () => ({ edgeId: 'WRONG_EDGE', confirmed: true, state: 'cancelled' }),
      sendRevokeGrant: async () => ({
        grantId: 'grant-bad',
        revokedThroughGeneration: 1,
        persisted: true,
        edgeResults: {
          'edge-bad-1': { edgeId: 'DIFFERENT_EDGE_ID', confirmed: true, state: 'cancelled' },
        },
      }),
      sendEdgeResult: async () => ({ accepted: true }),
      sendRemoteRevoked: async () => ({ acknowledged: true, persisted: false, grantId: 'WRONG', revokedThroughGeneration: 0 }),
    }
    const aBad = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-ABAD',
        transport: badTransport,
        executor: async () => ({ text: 'unused' }),
        stopTimeoutMs: 60,
      }),
    )
    aBad.registerGrant({ grantId: 'grant-bad', direction: 'outbound', peerInstanceId: 'inst-X', generation: 1 })
    aBad.registerGrant({ grantId: 'grant-bad-in', direction: 'inbound', peerInstanceId: 'inst-X', generation: 1 })
    await aBad.dispatchToPeer({
      peerInstanceId: 'inst-X',
      grantId: 'grant-bad',
      rootJobId: 'root-bad',
      edgeId: 'edge-bad-1',
      workspaceRef: 'ws-x',
      text: 'bad-ack-test',
    })
    const badOutRev = await aBad.revokeGrant('grant-bad', 'outbound')
    expect(badOutRev.peerNotified).toBe(true)
    // Mismatched edgeId inside edgeResults MUST NOT confirm stop -> strictly `uncertain`!
    expect(badOutRev.uncertainEdgeIds).toEqual(['edge-bad-1'])
    expect(aBad.getOutboundEdge('inst-X', 'grant-bad', 'edge-bad-1')?.state).toBe('uncertain')

    const badInRev = await aBad.revokeGrant('grant-bad-in', 'inbound')
    expect(badInRev.peerNotified).toBe(false)
  })

  it('P1 #3: sendDispatch enforces timeout, a receipt commit error reaches the caller, and inbound settlement failure marks uncertain and continues queue', async () => {
    const dir = makeTempDir('hb-peer-p13-')
    const dbPathA = join(dir, 'a.sqlite')
    const dbPathB = join(dir, 'b.sqlite')

    // 1. sendDispatch timeout -> DISPATCH_TIMEOUT, receiptLost=true.
    const hangingTransport: PeerTransport = {
      sendDispatch: async () => new Promise(() => {
        /* never resolves */
      }),
      sendStopEdge: async (_p, r) => ({ edgeId: r.edgeId, confirmed: false, state: 'uncertain' }),
      sendRevokeGrant: async (_p, r) => ({ grantId: r.grantId, revokedThroughGeneration: r.revokedThroughGeneration, persisted: false, edgeResults: {} }),
      sendEdgeResult: async () => ({ accepted: false }),
      sendRemoteRevoked: async () => ({ acknowledged: false, persisted: false }),
    }
    const aTimeout = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-ATO',
        transport: hangingTransport,
        executor: async () => ({ text: 'unused' }),
        dispatchTimeoutMs: 40,
        stopTimeoutMs: 40,
      }),
    )
    aTimeout.registerGrant({ grantId: 'grant-to', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    const toRes = await aTimeout.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-to',
      rootJobId: 'root-to',
      edgeId: 'edge-to-1',
      workspaceRef: 'ws-b',
      text: 'timeout-dispatch',
    })
    expect(toRes.ok).toBe(false)
    if (!toRes.ok) {
      expect(toRes.code).toBe('DISPATCH_TIMEOUT')
      expect(toRes.receiptLost).toBe(true)
    }

    // 2. Peer accepts receipt, local SQLite commit throws.
    const mesh = new PeerMesh()
    const holdCommitFail = deferred<void>()
    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        dbPath: dbPathA,
        maxSlots: 1,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          if (ctx.envelope.edgeId === 'edge-commit-fail') {
            await holdCommitFail.promise
          }
          return { text: `ok:${ctx.text}` }
        },
        dbPath: dbPathB,
        maxSlots: 1,
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    const saboteurA = new DatabaseSync(dbPathA)
    saboteurA.exec(`
      CREATE TRIGGER fail_commit_receipt
      BEFORE UPDATE OF state ON outbound_edges
      WHEN NEW.edge_id = 'edge-commit-fail' AND NEW.state = 'accepted'
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_RECEIPT_COMMIT_FAIL');
      END;
    `)
    saboteurA.close()

    await expect(
      a.dispatchToPeer({
        peerInstanceId: 'inst-B',
        grantId: 'grant-ab',
        rootJobId: 'root-cf',
        edgeId: 'edge-commit-fail',
        workspaceRef: 'ws-b',
        text: 'commit-fail-test',
      }),
    ).rejects.toThrow(/SIMULATED_RECEIPT_COMMIT_FAIL/)
    holdCommitFail.resolve()
    await new Promise((r) => setTimeout(r, 20))

    // 3. Inbound settlement DB failure marks edge `uncertain/SETTLEMENT_FAILED` and pumps the next queued edge!
    const saboteurB = new DatabaseSync(dbPathB)
    saboteurB.exec(`
      CREATE TRIGGER fail_inbound_settlement
      BEFORE UPDATE OF state ON inbound_edges
      WHEN NEW.edge_id = 'edge-settle-fail' AND NEW.state IN ('completed', 'failed', 'cancelled')
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_SETTLEMENT_FAIL');
      END;
    `)
    saboteurB.close()

    const dFail = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-sf1',
      edgeId: 'edge-settle-fail',
      workspaceRef: 'ws-b',
      text: 'settle-fail',
    })
    expect(dFail.ok).toBe(true)

    const dNext = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-sf2',
      edgeId: 'edge-after-settle-fail',
      workspaceRef: 'ws-b',
      text: 'must-still-run',
    })
    expect(dNext.ok).toBe(true)

    const nextDone = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-after-settle-fail', 2_000)
    expect(nextDone.state).toBe('completed')
    expect(nextDone.resultText).toBe('ok:must-still-run')
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-settle-fail')?.state).toBe('uncertain')
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-settle-fail')?.errorCode).toBe('SETTLEMENT_FAILED')
    expect(b.getStats().activeSlots).toBe(0)
  })

  it('P1 #4: same-tick admission enforces activeSlots + inboundQueue.length >= maxSlots + maxInboundQueued while preserving idempotent replay', async () => {
    const mesh = new PeerMesh()
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => ({ text: `done:${ctx.text}` }),
        maxSlots: 1,
        maxInboundQueued: 0,
      }),
    )
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1 })

    const env1 = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-t1',
      edgeId: 'edge-tick-1',
      grantId: 'grant-ab',
      generation: 1,
      workspaceRef: 'ws-b',
      deadline: Date.now() + 60_000,
    })
    const env2 = createInitialEnvelope({
      originId: 'inst-A',
      rootJobId: 'root-t2',
      edgeId: 'edge-tick-2',
      grantId: 'grant-ab',
      generation: 1,
      workspaceRef: 'ws-b',
      deadline: Date.now() + 60_000,
    })

    // Fire two new dispatches AND one replay of env1 in the exact same tick before microtask pump runs!
    const first = b.handleIncomingDispatch('inst-A', { envelope: env1, text: 'first' })
    assert.equal(b.getStats().activeSlots, 0)
    const [r1, r2, r1Replay] = await Promise.all([
      first,
      b.handleIncomingDispatch('inst-A', { envelope: env2, text: 'second' }),
      b.handleIncomingDispatch('inst-A', { envelope: env1, text: 'first' }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.code).toBe('PEER_BUSY')
    expect(r1Replay.ok).toBe(true)
    if (r1Replay.ok) expect(r1Replay.deduplicated).toBe(true)
  })

  it('P1 #5: grantScope uses unambiguous tuple encoding (no (a:b,c) vs (a,b:c) collision) and migrates legacy SQLite rows', async () => {
    expect(inboundGrantScope('a:b', 'c')).not.toBe(inboundGrantScope('a', 'b:c'))
    expect(outboundGrantScope('a:b', 'c')).not.toBe(outboundGrantScope('a', 'b:c'))

    const mesh = new PeerMesh()
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => ({ text: `${ctx.envelope.originId}/${ctx.envelope.grantId}` }),
        maxSlots: 2,
      }),
    )
    b.registerGrant({ grantId: 'c', direction: 'inbound', peerInstanceId: 'a:b', generation: 1 })
    b.registerGrant({ grantId: 'b:c', direction: 'inbound', peerInstanceId: 'a', generation: 1 })

    const r1 = await b.handleIncomingDispatch('a:b', {
      envelope: createInitialEnvelope({
        originId: 'a:b',
        rootJobId: 'root-1',
        edgeId: 'same-edge',
        grantId: 'c',
        generation: 1,
        workspaceRef: 'ws-1',
        deadline: Date.now() + 60_000,
      }),
      text: 'from-ab-c',
    })
    const r2 = await b.handleIncomingDispatch('a', {
      envelope: createInitialEnvelope({
        originId: 'a',
        rootJobId: 'root-2',
        edgeId: 'same-edge',
        grantId: 'b:c',
        generation: 1,
        workspaceRef: 'ws-1',
        deadline: Date.now() + 60_000,
      }),
      text: 'from-a-bc',
    })
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    if (r1.ok && r2.ok) {
      expect(r1.receipt.remoteJobId).not.toBe(r2.receipt.remoteJobId)
    }

    // Legacy colon-delimited rows in SQLite are automatically migrated to canonical tuple scopes on open.
    const dir = makeTempDir('hb-peer-mig-')
    const legacyDbPath = join(dir, 'legacy.sqlite')
    const rawDb = new DatabaseSync(legacyDbPath)
    rawDb.exec(`
      CREATE TABLE peer_grants (
        grant_id TEXT NOT NULL, direction TEXT NOT NULL, peer_instance_id TEXT NOT NULL,
        active_generation INTEGER NOT NULL, revoked_through_generation INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 1, workspace_refs TEXT NOT NULL DEFAULT '*', updated_at INTEGER NOT NULL,
        PRIMARY KEY (grant_id, direction)
      );
      CREATE TABLE inbound_edges (
        grant_scope TEXT NOT NULL, edge_id TEXT NOT NULL, payload_hash TEXT NOT NULL, local_job_id TEXT NOT NULL UNIQUE,
        origin_id TEXT NOT NULL, root_job_id TEXT NOT NULL, parent_job_id TEXT NOT NULL, peer_instance_id TEXT NOT NULL,
        grant_id TEXT NOT NULL, generation INTEGER NOT NULL, workspace_ref TEXT NOT NULL, trace_json TEXT NOT NULL,
        hop INTEGER NOT NULL, max_hops INTEGER NOT NULL, effective_max_hops INTEGER NOT NULL, deadline INTEGER NOT NULL,
        state TEXT NOT NULL, result_text TEXT, error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (grant_scope, edge_id)
      );
      CREATE TABLE outbound_edges (
        grant_scope TEXT NOT NULL, edge_id TEXT NOT NULL, payload_hash TEXT NOT NULL, local_parent_job_id TEXT NOT NULL,
        root_job_id TEXT NOT NULL, peer_instance_id TEXT NOT NULL, grant_id TEXT NOT NULL, generation INTEGER NOT NULL,
        workspace_ref TEXT NOT NULL, remote_job_id TEXT, state TEXT NOT NULL, result_text TEXT, error_code TEXT,
        redispatch_allowed INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (grant_scope, edge_id)
      );
      INSERT INTO inbound_edges VALUES (
        'in:inst-A:grant-old', 'edge-leg-1', 'hash', 'pjob-leg-1', 'inst-A', 'root-leg', 'root-leg',
        'inst-A', 'grant-old', 1, 'ws-1', '["inst-A"]', 1, 1, 1, 9999999999999,
        'completed', 'legacy-ok', NULL, 1000, 1000
      );
    `)
    rawDb.close()
    const migrated = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-MIG',
        transport: mesh.transportFor('inst-MIG'),
        executor: async () => ({ text: 'unused' }),
        dbPath: legacyDbPath,
      }),
    )
    const rec = migrated.getInboundEdge('inst-A', 'grant-old', 'edge-leg-1')
    expect(rec?.state).toBe('completed')
    expect(rec?.grantScope).toBe(inboundGrantScope('inst-A', 'grant-old'))
  })

  it('P1 #6: settlement checks finishMs >= deadline and outbound replay preserves original deadline & maxHops without widening', async () => {
    const mesh = new PeerMesh()
    let clock = 1_700_000_000_000
    const finishExec = deferred<void>()

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
        defaultLocalMaxHops: 3,
        now: () => clock,
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          if (ctx.text === 'finish-late') {
            await finishExec.promise
            return { text: 'TOO_LATE_RESULT' }
          }
          return { text: `ok:${ctx.text}` }
        },
        defaultLocalMaxHops: 3,
        now: () => clock,
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1, maxHops: 3 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, maxHops: 3 })

    // 1. Executor resolves after clock passes deadline (even though real timer hasn't fired yet) -> ENVELOPE_EXPIRED!
    const deadline1 = clock + 10_000
    const d1 = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-dl1',
      edgeId: 'edge-finish-late',
      workspaceRef: 'ws-b',
      text: 'finish-late',
      deadline: deadline1,
      maxHops: 1,
    })
    expect(d1.ok).toBe(true)
    clock = deadline1 + 50 // Advance injected clock past deadline without waiting for real 10s timer!
    finishExec.resolve()
    const lateRes = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-finish-late', 2_000)
    expect(lateRes.state).toBe('failed')
    expect(lateRes.errorCode).toBe('ENVELOPE_EXPIRED')
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-finish-late')?.state).toBe('failed')
    expect(b.getInboundEdge('inst-A', 'grant-ab', 'edge-finish-late')?.resultText).toBeUndefined()

    // 2. Outbound replay preserves original deadline & maxHops (never widens on retry).
    const origDeadline = clock + 5_000
    mesh.disconnect('inst-A', 'inst-B')
    const first = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-dl2',
      edgeId: 'edge-preserve-budget',
      workspaceRef: 'ws-b',
      text: 'budget-task',
      deadline: origDeadline,
      maxHops: 1,
    })
    expect(first.ok).toBe(false)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-preserve-budget')?.deadline).toBe(origDeadline)
    expect(a.getOutboundEdge('inst-B', 'grant-ab', 'edge-preserve-budget')?.maxHops).toBe(1)

    // Advance clock slightly (still before origDeadline) and retry with wider deadline/maxHops -> MUST send original!
    clock += 1_000
    mesh.reconnect('inst-A', 'inst-B')
    const logIdx = mesh.dispatchLog.length
    const replay = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-dl2',
      edgeId: 'edge-preserve-budget',
      workspaceRef: 'ws-b',
      text: 'budget-task',
      deadline: clock + 99_000,
      maxHops: 3,
    })
    expect(replay.ok).toBe(true)
    const sentEnv = mesh.dispatchLog[logIdx]?.req.envelope
    expect(sentEnv?.deadline).toBe(origDeadline)
    expect(sentEnv?.maxHops).toBe(1)

    // 3. Once original deadline has elapsed, replaying a `dispatched` edge rejects ENVELOPE_EXPIRED without extending!
    const shortDeadline = clock + 1_000
    mesh.disconnect('inst-A', 'inst-B')
    await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-dl3',
      edgeId: 'edge-expired-replay',
      workspaceRef: 'ws-b',
      text: 'expired-replay',
      deadline: shortDeadline,
      maxHops: 1,
    })
    clock = shortDeadline + 10
    mesh.reconnect('inst-A', 'inst-B')
    const expReplay = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-dl3',
      edgeId: 'edge-expired-replay',
      workspaceRef: 'ws-b',
      text: 'expired-replay',
    })
    expect(expReplay.ok).toBe(false)
    if (!expReplay.ok) expect(expReplay.code).toBe('ENVELOPE_EXPIRED')
  })

  it('P1 #7 & P1 #8: peer-discovery serializes by alias, blocks stale bootGen refresh, verifies file identity, and supports privateDirVerified fail-closed', () => {
    const NOW = 1_700_000_000_000
    const dir = join(makeTempDir('hb-peer-p17-'), 'peers')

    // P1 #7: Publish A then B for the same alias -> A.refresh() MUST fail with STALE_BOOT_GEN and leave B intact!
    const handleA = announcePeer({ privateDirVerified: true, dir, alias: 'peer-raced', bootGen: 'bootgen-aaaa-0001', ttlMs: 30_000, nowMs: NOW })
    const origA = handleA.announcement
    const handleB = announcePeer({ privateDirVerified: true, dir, alias: 'peer-raced', bootGen: 'bootgen-bbbb-0002', ttlMs: 30_000, nowMs: NOW })

    expect(() => handleA.refresh(NOW + 5_000)).toThrow(PeerDiscoveryError)
    try {
      handleA.refresh(NOW + 5_000)
      assert.fail('stale handleA refresh must throw')
    } catch (err) {
      expect((err as PeerDiscoveryError).code).toBe('STALE_BOOT_GEN')
    }
    // In-memory `current` on A was NOT mutated on failed refresh, and B's beacon on disk is intact!
    expect(handleA.announcement).toEqual(origA)
    const found = discoverPeers(dir, NOW + 5_000, { privateDirVerified: true })
    expect(found).toHaveLength(1)
    expect(found[0]?.bootGen).toBe('bootgen-bbbb-0002')

    // Handle B refreshes cleanly and updates in-memory announcement after write succeeds.
    const refreshedB = handleB.refresh(NOW + 10_000, 40_000)
    expect(refreshedB.expiresAt).toBe(NOW + 50_000)
    expect(handleB.announcement.expiresAt).toBe(NOW + 50_000)
    // Zero leftover temp or lock files in directory.
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp') || n.endsWith('.lock'))).toEqual([])

    expect(handleA.unannounce()).toBe(false)
    expect(handleB.unannounce()).toBe(true)
    expect(readdirSync(dir).filter((n) => n.endsWith('.lock'))).toEqual([])

    // P1 #8: Pure file identity verification rejects dev/ino/size/mtime/symlink swaps.
    const baseStat = {
      isSymbolicLink: () => false,
      isFile: () => true,
      dev: 100n,
      ino: 200n,
      size: 120n,
      mtimeNs: 1_000_000n,
      birthtimeNs: 500_000n,
    }
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat })).toBe(true)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, dev: 101n })).toBe(false)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, ino: 201n })).toBe(false)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, size: 121n })).toBe(false)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, mtimeNs: 1_000_001n })).toBe(false)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, birthtimeNs: 500_001n })).toBe(false)
    expect(isSameAnnouncementFileIdentity(baseStat, { ...baseStat, isSymbolicLink: () => true })).toBe(false)

    // P1 #8: privateDirVerified: false disables auto-discovery fail-closed (roadmap line 158).
    const h = announcePeer({ privateDirVerified: true, dir, alias: 'peer-win-check', ttlMs: 30_000, nowMs: NOW })
    const stat = lstatSync(h.filePath, { bigint: true })
    assert.ok(isSameAnnouncementFileIdentity(stat, lstatSync(h.filePath, { bigint: true })))
    if (!IS_POSIX) {
      assert.deepEqual(discoverPeers(dir, NOW + 1_000), [])
      assert.throws(() => announcePeer({ dir, alias: 'no-isolation-proof' }), { code: 'UNSAFE_DIR' })
    }
    expect(discoverPeers(dir, NOW + 1_000, { privateDirVerified: false })).toEqual([])
    expect(discoverPeers(dir, NOW + 1_000, { privateDirVerified: true })).toHaveLength(1)
    expect(() =>
      announcePeer({ dir, alias: 'peer-win-unverified', ttlMs: 30_000, nowMs: NOW, privateDirVerified: false }),
    ).toThrow(PeerDiscoveryError)
    h.unannounce()
  })

  it('P2: whitespace-only text is rejected with 0 slots/execution', async () => {
    const mesh = new PeerMesh()
    let execCountB = 0

    const a = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-A',
        transport: mesh.transportFor('inst-A'),
        executor: async () => ({ text: 'unused' }),
      }),
    )
    const b = trackCoordinator(
      new PeerCoordinator({
        instanceId: 'inst-B',
        transport: mesh.transportFor('inst-B'),
        executor: async (ctx) => {
          execCountB += 1
          return { text: `ok:${ctx.text}` }
        },
      }),
    )
    mesh.register(a)
    mesh.register(b)
    a.registerGrant({ grantId: 'grant-ab', direction: 'outbound', peerInstanceId: 'inst-B', generation: 1, maxHops: 1 })
    b.registerGrant({ grantId: 'grant-ab', direction: 'inbound', peerInstanceId: 'inst-A', generation: 1, maxHops: 1 })
    b.registerGrant({ grantId: 'grant-ba', direction: 'outbound', peerInstanceId: 'inst-A', generation: 1, maxHops: 1 })
    a.registerGrant({ grantId: 'grant-ba', direction: 'inbound', peerInstanceId: 'inst-B', generation: 1, maxHops: 1 })

    // P2: Whitespace-only text rejected on BOTH dispatchToPeer and handleIncomingDispatch with 0 execution / 0 slots!
    const wsOut = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-ws1',
      edgeId: 'edge-ws-1',
      workspaceRef: 'ws-b',
      text: '   \n\t  ',
    })
    expect(wsOut.ok).toBe(false)
    if (!wsOut.ok) expect(wsOut.code).toBe('INVALID_PAYLOAD')

    const wsIn = await b.handleIncomingDispatch('inst-A', {
      envelope: createInitialEnvelope({
        originId: 'inst-A',
        rootJobId: 'root-ws2',
        edgeId: 'edge-ws-2',
        grantId: 'grant-ab',
        generation: 1,
        workspaceRef: 'ws-b',
        deadline: Date.now() + 60_000,
      }),
      text: '\r\n   \t ',
    })
    expect(wsIn.ok).toBe(false)
    if (!wsIn.ok) expect(wsIn.code).toBe('INVALID_PAYLOAD')
    expect(execCountB).toBe(0)
    expect(b.getStats().inboundSlotAcquisitions).toBe(0)

    // Valid text with surrounding whitespace runs and preserves exact raw text for hash/execution.
    const valid = await a.dispatchToPeer({
      peerInstanceId: 'inst-B',
      grantId: 'grant-ab',
      rootJobId: 'root-hb3',
      edgeId: 'edge-hb3-1',
      workspaceRef: 'ws-b',
      text: ' keep spaces ',
    })
    expect(valid.ok).toBe(true)
    const done = await a.waitForOutboundEdge('inst-B', 'grant-ab', 'edge-hb3-1', 2_000)
    expect(done.state).toBe('completed')
    expect(done.resultText).toBe('ok: keep spaces ')
  })
})

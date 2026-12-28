/**
 * B04 shared helpers. Every case runs under its own temporary DSH_HOME (and a temporary fake user
 * home for child processes); nothing here reads or writes the real home, credentials, settings or
 * logs, contacts the network or calls a model. Child processes are real Node 24 processes talking
 * over real named pipes; the live job store is a real SQLite file built with node:sqlite.
 */
import {execFile, fork, type ChildProcess} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import os, {tmpdir} from 'node:os'
import {dirname, join, relative, resolve, sep} from 'node:path'
import {DatabaseSync, type SQLInputValue} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {afterAll, afterEach, vi} from 'vitest'
import {deviceDirectory} from '../../../src/remembered-device.ts'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '../../..')
export const OWNER_DEVICE = join(ROOT, 'scripts', 'owner-device.mjs')
export const HOST_SCRIPT = join(HERE, 'host.ts')
export const CLIENT_SCRIPT = join(HERE, 'client.ts')
/** Every temporary path carries this marker; the guards below refuse anything else. */
export const MARK = 'hb-b04-'
export const RECORD = 'paired-device.v1.json'
export const LIVE_STORE = 'live-desktop-jobs.sqlite'
/** The child processes that load remembered-host.ts / remembered-client.ts need TypeScript
 * transforms: both use parameter properties, which strip-only mode refuses. */
export const TS_CHILD = ['--experimental-transform-types', '--no-warnings']

const TEMP = resolve(tmpdir())
export function isTemp(path: string): boolean {
  const full = resolve(path)
  return full.startsWith(TEMP + sep) && full.includes(MARK)
}
export function assertTemp(path: string): string {
  if (!isTemp(path)) throw new Error(`B04 refuses a non-temporary path: ${path}`)
  return path
}

// Any stray default deviceDirectory() call in this worker lands in a temporary sentinel home.
const SENTINEL = mkdtempSync(join(TEMP, MARK + 'sentinel-'))
process.env.DSH_HOME = join(SENTINEL, 'dsh')
assertTemp(deviceDirectory())

export type Home = Readonly<{
  /** Temporary root of the case: holds dsh/, user/ and the host ledger. */
  root: string
  /** The DSH_HOME given to every process of the case. */
  home: string
  /** <home>/state/harness-bridge, where the record and the live store live. */
  dir: string
  /** Fake user home (HOME / USERPROFILE) for child processes. */
  user: string
  /** JSONL ledger the test host writes: every pairing, request, refusal and send. */
  ledger: string
}>

export function tempHome(): Home {
  const root = mkdtempSync(join(TEMP, MARK))
  const home = join(root, 'dsh')
  const user = join(root, 'user')
  mkdirSync(home)
  mkdirSync(user)
  const h = {root, home, dir: join(home, 'state', 'harness-bridge'), user, ledger: join(root, 'ledger.jsonl')}
  for (const path of Object.values(h)) assertTemp(path)
  return Object.freeze(h)
}

/** Point this worker's default deviceDirectory() at the case home, and prove it took. */
export function useHome(h: Home): string {
  process.env.DSH_HOME = h.home
  const dir = deviceDirectory()
  if (dir !== h.dir) throw new Error('B04: DSH_HOME did not take effect')
  return assertTemp(dir)
}

/** Minimal environment for children: no user secrets, homes redirected into the temp root. */
export function childEnv(h: Home, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'windir', 'PATH', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'HB_LANG']) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return {...env, DSH_HOME: h.home, HOME: h.user, USERPROFILE: h.user, ...extra}
}

// Unix socket paths include HOME. Use the shorter spelling of the same private
// directory from each process's cwd so the real link fits its 103-byte limit.
function linkHome(h: Home, cwd: string): string {
  const user = assertTemp(h.user)
  const local = relative(cwd, user)
  return process.platform !== 'win32' && Buffer.byteLength(local) < Buffer.byteLength(user) ? local : user
}

export const recordPath = (h: Home) => join(h.dir, RECORD)
export const recordBytes = (h: Home): Buffer | undefined => (existsSync(recordPath(h)) ? readFileSync(recordPath(h)) : undefined)
/** Production refuses group/world-readable records on POSIX (0600); fixtures must write the same mode
 * regardless of the process umask. chmod is best-effort on Windows and filesystems without POSIX modes. */
function pinMode(path: string, mode: number): void {
  if (process.platform === 'win32') return
  try {
    chmodSync(path, mode)
  } catch {
    /* filesystem without POSIX modes */
  }
}
export function writeRecord(h: Home, value: unknown): void {
  mkdirSync(h.dir, {recursive: true, mode: 0o700})
  pinMode(h.dir, 0o700)
  const path = recordPath(h)
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), {mode: 0o600})
  pinMode(path, 0o600)
}
export const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

// ---------------------------------------------------------------------------------------------
// Real SQLite live store

export type JobRow = {id: string; scope: string | null; session_id: SQLInputValue; state: string}
export type StoreShape = {
  journal?: 'delete' | 'wal'
  /** Another file name, e.g. a store that is not the live desktop store. */
  file?: string
  /** session_id declared without a type, so SQLite keeps integers and blobs as they are. */
  untyped?: boolean
  /** id not a primary key, so two rows may share an id. */
  noKey?: boolean
}
/** A completed, owner-authorized live Desktop job for `sid`, as the maintenance entry requires. */
export const liveJob = (id: string, sid: string, state = 'completed'): JobRow => ({id, scope: 'live:' + sid, session_id: sid, state})

export function liveStore(h: Home, rows: JobRow[], shape: StoreShape = {}): string {
  mkdirSync(h.dir, {recursive: true, mode: 0o700})
  pinMode(h.dir, 0o700)
  const path = assertTemp(join(h.dir, shape.file ?? LIVE_STORE))
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA journal_mode=${shape.journal === 'wal' ? 'WAL' : 'DELETE'}`)
    db.exec(`CREATE TABLE jobs(
      ${shape.noKey ? 'id TEXT NOT NULL' : 'id TEXT PRIMARY KEY'},
      scope TEXT,
      ${shape.untyped ? 'session_id' : 'session_id TEXT'},
      state TEXT NOT NULL,
      text TEXT,
      created_at INTEGER NOT NULL)`)
    const insert = db.prepare('INSERT INTO jobs(id, scope, session_id, state, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    rows.forEach((row, i) => insert.run(row.id, row.scope, row.session_id, row.state, 'private prompt text ' + i, 1_000 + i))
  } finally {
    db.close()
  }
  return path
}

// ---------------------------------------------------------------------------------------------
// Maintenance entry, run the way the owner runs it: plain `node scripts/owner-device.mjs ...`

export type CliResult = {
  code: number | null
  stdout: string
  stderr: string
  /** Parsed JSON line of a successful run. */
  json: Record<string, unknown> | undefined
  /** The one refusal word the script prints (USAGE, DESKTOP_RUNNING, ...), if any. */
  refusal: string | undefined
}

export function ownerDevice(h: Home, ...args: string[]): Promise<CliResult> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [OWNER_DEVICE, ...args],
      {cwd: h.root, env: childEnv(h), timeout: 30_000, windowsHide: true},
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as {code?: unknown}).code === 'number' ? ((error as {code: number}).code) : null) : 0
        const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
        let json: Record<string, unknown> | undefined
        try {
          json = line ? (JSON.parse(line) as Record<string, unknown>) : undefined
        } catch {
          json = undefined
        }
        const refusal = stderr.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[A-Z][A-Z_]+$/.test(s)).at(-1)
        done({code, stdout, stderr, json, refusal})
      },
    )
  })
}

// ---------------------------------------------------------------------------------------------
// Test host process (host.ts) and its ledger

export type HostOptions = {
  /** Value of ctx.get('connection'); default {allowsRemoteAuthorities:false} (a local deployment). */
  connection?: unknown
  /** When set, ctx.get('webServer') is {host}. */
  webServerHost?: string
  /** Delay before onPair answers, to open a window during connect. */
  pairDelayMs?: number
  /** Fields merged over the honest health answer, to impersonate a simulation or another mode. */
  health?: Record<string, unknown>
}
export type Fault = 'exit' | 'throw' | 'hang' | 'revoke-peer'
type Message = {t?: unknown; seq?: unknown} & Record<string, unknown>

export class Host {
  private seq = 0
  private readonly waiters = new Map<number, (message: Message) => void>()
  readonly exited: Promise<number | null>
  constructor(readonly child: ChildProcess, readonly stderr: () => string) {
    this.exited = new Promise((done) => child.once('exit', (code) => done(code)))
    child.on('message', (raw) => {
      const message = raw as Message
      if (message.t === 'ack' && typeof message.seq === 'number') {
        this.waiters.get(message.seq)?.(message)
        this.waiters.delete(message.seq)
      }
    })
  }
  get running() {
    return this.child.exitCode === null && this.child.signalCode === null
  }
  send(message: Record<string, unknown>): Promise<Message> {
    const seq = ++this.seq
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('HOST_ACK_TIMEOUT ' + this.stderr())), 10_000)
      this.waiters.set(seq, (reply) => {
        clearTimeout(timer)
        done(reply)
      })
      this.child.send({...message, seq}, (error) => {
        if (error) {
          clearTimeout(timer)
          fail(error)
        }
      })
    })
  }
  /** The next accepted submit is recorded as sent, then fails this way. */
  fault(fault: Fault) {
    return this.send({t: 'fault', fault})
  }
  /** DeviceBinding.current() and .write as the host sees them now. */
  async state(): Promise<{current: boolean; write: boolean}> {
    const reply = await this.send({t: 'state'})
    return {current: reply.current === true, write: reply.write === true}
  }
  /** Orderly stop: close the listener (peers get bye 'closing'), then exit. */
  async stop(): Promise<void> {
    if (this.running) await this.send({t: 'stop'}).catch(() => undefined)
    await this.exited
  }
  /** Hard stop (TerminateProcess on Windows): a crash with no goodbye. */
  async kill(): Promise<void> {
    if (this.running) this.child.kill()
    await this.exited
  }
}

export async function startHost(h: Home, options: HostOptions = {}): Promise<{host: Host; bound: boolean; failure?: string}> {
  const child = fork(HOST_SCRIPT, [], {
    execPath: process.execPath,
    execArgv: TS_CHILD,
    cwd: h.root,
    env: childEnv(h, {HOME: linkHome(h, h.root), HB_LEDGER: h.ledger, HB_HOST_OPTIONS: JSON.stringify(options)}),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  child.stdout?.resume()
  const host = new Host(child, () => stderr.slice(-2000))
  const first = await new Promise<Message>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('HOST_START_TIMEOUT ' + stderr.slice(-2000))), 20_000)
    child.on('message', (raw) => {
      const message = raw as Message
      if (message.t === 'ready' || message.t === 'no-binding' || message.t === 'listen-failed') {
        clearTimeout(timer)
        done(message)
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`HOST_EXITED ${code} ${stderr.slice(-2000)}`))
    })
  })
  return {host, bound: first.t === 'ready', ...(first.t === 'listen-failed' ? {failure: String(first.code)} : {})}
}

export type LedgerEntry = {
  t: string
  pid: number
  at: number
  kind?: string
  requestId?: string
  id?: string
  ok?: boolean
  why?: string
  reason?: string
}
export function ledger(h: Home): LedgerEntry[] {
  if (!existsSync(h.ledger)) return []
  return readFileSync(h.ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry)
}
/** Accepted submits the host would have handed to a model. */
export const sends = (h: Home, requestId?: string) =>
  ledger(h).filter((e) => e.t === 'send' && (requestId === undefined || e.requestId === requestId)).length
/** Submit frames that reached handle() at all, refused or not. */
export const submitsReceived = (h: Home, requestId?: string) =>
  ledger(h).filter((e) => e.t === 'recv' && e.kind === 'submit' && (requestId === undefined || e.requestId === requestId)).length
export const count = (h: Home, t: string, pick: (e: LedgerEntry) => boolean = () => true) =>
  ledger(h).filter((e) => e.t === t && pick(e)).length

export async function until(predicate: () => boolean, ms = 5_000, step = 20): Promise<void> {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('UNTIL_TIMEOUT')
    await new Promise((done) => setTimeout(done, step))
  }
}
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

// ---------------------------------------------------------------------------------------------
// Fresh T3 connector process (client.ts)

export type ClientOutcome = {ok: boolean; value?: Record<string, unknown>; error?: string; code?: string; reason?: string}
export function clientProcess(h: Home, commands: unknown[]): Promise<{defaultDir: boolean; results: ClientOutcome[]}> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      [...TS_CHILD, CLIENT_SCRIPT],
      {cwd: h.root, env: childEnv(h, {HOME: linkHome(h, h.root), HB_COMMANDS: JSON.stringify(commands)}), timeout: 60_000, windowsHide: true},
      (error, stdout, stderr) => {
        if (error) return fail(new Error(`CLIENT_FAILED ${String(error)} ${stderr.slice(-2000)}`))
        try {
          done(JSON.parse(stdout) as {defaultDir: boolean; results: ClientOutcome[]})
        } catch {
          fail(new Error(`CLIENT_OUTPUT ${stdout.slice(-500)} ${stderr.slice(-1000)}`))
        }
      },
    )
  })
}

// ---------------------------------------------------------------------------------------------

export type Refusal = {message: string; code?: string; reason?: string; remoteCode?: string}
/** The error a promise settles with; fails the case if it resolves instead. */
export async function refusal(promise: Promise<unknown>): Promise<Refusal> {
  let value: unknown
  try {
    value = await promise
  } catch (error) {
    const e = error as Record<string, unknown> | null
    const text = (key: string) => (typeof e?.[key] === 'string' ? (e[key] as string) : undefined)
    return {message: String(e?.message ?? error), code: text('code'), reason: text('reason'), remoteCode: text('remoteCode')}
  }
  throw new Error(`expected a refusal, got ${JSON.stringify(value)}`)
}

/** Per-file bookkeeping: temp homes and host processes are torn down after every case. */
export function suite() {
  const homes: Home[] = []
  const hosts: Host[] = []
  let restoreHome: (() => void) | undefined
  afterEach(async () => {
    restoreHome?.()
    restoreHome = undefined
    await Promise.all(hosts.splice(0).map((host) => host.kill()))
    for (const h of homes.splice(0)) rmSync(assertTemp(h.root), {recursive: true, force: true, maxRetries: 10, retryDelay: 100})
  })
  afterAll(() => rmSync(assertTemp(SENTINEL), {recursive: true, force: true, maxRetries: 10, retryDelay: 100}))
  return {
    home(): Home {
      const h = tempHome()
      homes.push(h)
      // A Vitest worker thread's process.env.HOME does not change native os.homedir().
      if (process.platform !== 'win32') {
        restoreHome?.()
        const home = vi.spyOn(os, 'homedir').mockReturnValue(linkHome(h, process.cwd()))
        syncBuiltinESMExports()
        restoreHome = () => {
          home.mockRestore()
          syncBuiltinESMExports()
        }
      }
      return h
    },
    async host(h: Home, options?: HostOptions) {
      const started = await startHost(h, options)
      hosts.push(started.host)
      return started
    },
  }
}

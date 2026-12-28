/**
 * B04 · the local maintenance entry (scripts/owner-device.mjs), run the way the owner runs it:
 * plain Node 24 with no flags, DSH_HOME pointing at a temporary home that holds a real SQLite
 * live store. Every refusal is paired with a positive in the same home, so a refusal can never
 * be an artefact of a broken fixture. Output must never reveal the session id, device id or key.
 */
import {spawn} from 'node:child_process'
import {existsSync, mkdirSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {loadDevice} from '../../../src/remembered-device.ts'
import {
  childEnv,
  digest,
  LIVE_STORE,
  liveJob,
  liveStore,
  ownerDevice,
  RECORD,
  recordBytes,
  recordPath,
  suite,
  writeRecord,
  type CliResult,
  type Home,
  type JobRow,
  type StoreShape,
} from './kit.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const s = suite()
const GOOD = liveJob('good', 'sess-good')

function expectQuiet(result: CliResult, h: Home, ...secrets: string[]) {
  const printed = result.stdout + result.stderr
  const device = loadDevice(h.dir)
  for (const secret of [...secrets, ...(device ? [device.id, device.key.toString('base64url')] : [])]) {
    expect(printed).not.toContain(secret)
  }
}

async function expectRefused(h: Home, args: string[], word: string) {
  const result = await ownerDevice(h, ...args)
  expect(result.code, result.stderr).toBe(1)
  expect(result.refusal, result.stderr).toBe(word)
  expect(result.json).toBeUndefined()
  expect(recordBytes(h)).toBeUndefined()
  expect(loadDevice(h.dir)).toBeUndefined()
  return result
}

/** The paired positive: the same home enrols from its one valid job. */
async function expectGoodEnrols(h: Home, access: '--allow-send' | '--read-only' = '--allow-send') {
  const result = await ownerDevice(h, 'remember', GOOD.id, access)
  expect(result.code, result.stderr).toBe(0)
  expect(result.json).toEqual({remembered: true, allowSend: access === '--allow-send', changed: true})
  expect(loadDevice(h.dir)).toMatchObject({sessionId: 'sess-good', write: access === '--allow-send'})
  expectQuiet(result, h, 'sess-good')
}

describe('B04 maintenance entry · enrolment from a confirmed live job', () => {
  it('enrols one scoped grant from a completed, locally authorized live job, without touching the store', async () => {
    const h = s.home()
    const store = liveStore(h, [liveJob('job-1', 'sess-A'), liveJob('job-2', 'sess-B', 'running')])
    const before = digest(store)
    expect((await ownerDevice(h, 'status')).json).toEqual({remembered: false, allowSend: false})

    const result = await ownerDevice(h, 'remember', 'job-1', '--allow-send')
    expect(result.code, result.stderr).toBe(0)
    expect(result.json).toEqual({remembered: true, allowSend: true, changed: true})
    const device = loadDevice(h.dir)
    expect(device).toMatchObject({sessionId: 'sess-A', write: true})
    expect(device?.id).toMatch(/^[0-9a-f]{32}$/)
    expect(device?.key.length).toBe(32)
    expect((await ownerDevice(h, 'status')).json).toEqual({remembered: true, allowSend: true})
    expectQuiet(result, h, 'sess-A', 'private prompt text')

    // Opened read-only: not a byte of the store changed and no journal or other file appeared.
    expect(digest(store)).toBe(before)
    expect(readdirSync(h.dir).sort()).toEqual([LIVE_STORE, RECORD].sort())
  })

  it('a read-only enrolment records no send right', async () => {
    const h = s.home()
    liveStore(h, [liveJob('job-1', 'sess-A')])
    const result = await ownerDevice(h, 'remember', 'job-1', '--read-only')
    expect(result.json).toEqual({remembered: true, allowSend: false, changed: true})
    expect(loadDevice(h.dir)).toMatchObject({sessionId: 'sess-A', write: false})
    expect((await ownerDevice(h, 'status')).json).toEqual({remembered: true, allowSend: false})
  })

  it('reads a WAL-mode live store without changing its main file', async () => {
    const h = s.home()
    const store = liveStore(h, [liveJob('job-1', 'sess-A'), GOOD], {journal: 'wal'})
    const before = digest(store)
    await expectRefused(h, ['remember', 'missing', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    const result = await ownerDevice(h, 'remember', 'job-1', '--allow-send')
    expect(result.json, result.stderr).toEqual({remembered: true, allowSend: true, changed: true})
    expect(digest(store)).toBe(before)
  })

  it('sees a job committed only to the WAL of a store whose writer died', async () => {
    const h = s.home()
    const store = liveStore(h, [], {journal: 'wal'})
    // A separate real process commits the completed job and is then killed without closing.
    const writer = spawn(
      process.execPath,
      [
        '-e',
        `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);` +
          `db.exec("PRAGMA journal_mode=WAL");` +
          `db.prepare("INSERT INTO jobs(id,scope,session_id,state,text,created_at) VALUES(?,?,?,?,?,?)").run('job-wal','live:sess-W','sess-W','completed','x',1);` +
          `process.stdout.write('committed');setInterval(()=>{},1000)`,
        store,
      ],
      {env: childEnv(h, {NODE_NO_WARNINGS: '1'}), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true},
    )
    await new Promise<void>((done, fail) => {
      writer.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('committed') && done())
      writer.once('exit', (code) => fail(new Error('writer exited ' + code)))
    })
    writer.kill()
    await new Promise((done) => writer.once('exit', done))
    expect(existsSync(store + '-wal')).toBe(true)

    const result = await ownerDevice(h, 'remember', 'job-wal', '--allow-send')
    expect(result.json, result.stderr).toEqual({remembered: true, allowSend: true, changed: true})
    expect(loadDevice(h.dir)).toMatchObject({sessionId: 'sess-W', write: true})
  })
})

describe('B04 maintenance entry · simulated and other non-compliant jobs never bind', () => {
  const refused: Array<[string, JobRow]> = [
    ['a simulated job (sim: scope)', {id: 'bad', scope: 'sim:sess-A', session_id: 'sess-A', state: 'completed'}],
    ['a simulation-scoped job', {id: 'bad', scope: 'simulation:sess-A', session_id: 'sess-A', state: 'completed'}],
    ['a desktop job without the live grant scope', {id: 'bad', scope: 'desktop:sess-A', session_id: 'sess-A', state: 'completed'}],
    ['an ACP job', {id: 'bad', scope: 'acp:sess-A', session_id: 'sess-A', state: 'completed'}],
    ['a bare session scope', {id: 'bad', scope: 'sess-A', session_id: 'sess-A', state: 'completed'}],
    ['a live scope naming another session', {id: 'bad', scope: 'live:sess-B', session_id: 'sess-A', state: 'completed'}],
    ['a live scope with no session', {id: 'bad', scope: 'live:', session_id: null, state: 'completed'}],
    ['no scope at all', {id: 'bad', scope: null, session_id: 'sess-A', state: 'completed'}],
    ['a queued job', liveJob('bad', 'sess-A', 'queued')],
    ['a running job', liveJob('bad', 'sess-A', 'running')],
    ['a cancelling job', liveJob('bad', 'sess-A', 'cancelling')],
    ['a failed job', liveJob('bad', 'sess-A', 'failed')],
    ['a cancelled job', liveJob('bad', 'sess-A', 'cancelled')],
    ['an uncertain job', liveJob('bad', 'sess-A', 'uncertain')],
    ['an upper-case COMPLETED', liveJob('bad', 'sess-A', 'COMPLETED')],
    ['a padded completed state', liveJob('bad', 'sess-A', 'completed ')],
  ]
  for (const [name, row] of refused) {
    it(`refuses ${name}`, async () => {
      const h = s.home()
      liveStore(h, [row, GOOD])
      const result = await expectRefused(h, ['remember', 'bad', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
      expectQuiet(result, h, 'sess-A')
      await expectGoodEnrols(h)
    })
  }

  it('refuses an unknown job id', async () => {
    const h = s.home()
    liveStore(h, [GOOD])
    await expectRefused(h, ['remember', 'never-ran', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    await expectGoodEnrols(h)
  })

  it('refuses a completed job recorded only in another store file', async () => {
    const h = s.home()
    liveStore(h, [liveJob('elsewhere', 'sess-A')], {file: 'jobs.sqlite'})
    liveStore(h, [liveJob('elsewhere', 'sess-A')], {file: 'simulated-jobs.sqlite'})
    liveStore(h, [GOOD])
    await expectRefused(h, ['remember', 'elsewhere', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    await expectGoodEnrols(h)
  })

  it('refuses when there is no live store, and creates nothing', async () => {
    const h = s.home()
    await expectRefused(h, ['remember', 'good', '--allow-send'], 'DEVICE_MAINTENANCE_FAILED')
    expect(existsSync(h.dir)).toBe(false)
    liveStore(h, [GOOD])
    await expectGoodEnrols(h)
  })

  const untyped: Array<[string, JobRow]> = [
    ['an integer session id', {id: 'bad', scope: 'live:4242', session_id: 4242, state: 'completed'}],
    ['a real-number session id', {id: 'bad', scope: 'live:1.5', session_id: 1.5, state: 'completed'}],
    ['a blob session id', {id: 'bad', scope: 'live:ab', session_id: new Uint8Array([0x61, 0x62]), state: 'completed'}],
  ]
  for (const [name, row] of untyped) {
    it(`refuses ${name} even when the scope text matches`, async () => {
      const h = s.home()
      liveStore(h, [row, GOOD], {untyped: true})
      await expectRefused(h, ['remember', 'bad', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
      await expectGoodEnrols(h)
    })
  }

  it('refuses an ambiguous job id that matches two rows', async () => {
    const h = s.home()
    liveStore(h, [liveJob('dup', 'sess-A'), liveJob('dup', 'sess-A'), GOOD], {noKey: true} satisfies StoreShape)
    await expectRefused(h, ['remember', 'dup', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    await expectGoodEnrols(h)
  })

  const badSessions = ['bad/x', '../x', 'has space', '', '-lead', 'a'.repeat(101), 'sess-é']
  for (const sid of badSessions) {
    it(`refuses a confirmed job whose session id is not a valid scope (${JSON.stringify(sid.slice(0, 12))})`, async () => {
      const h = s.home()
      liveStore(h, [liveJob('bad', sid), GOOD])
      await expectRefused(h, ['remember', 'bad', '--allow-send'], 'DEVICE_MAINTENANCE_FAILED')
      await expectGoodEnrols(h)
    })
  }

  it('accepts the longest valid session id (positive edge)', async () => {
    const h = s.home()
    const sid = 'a'.repeat(100)
    liveStore(h, [liveJob('edge', sid)])
    const result = await ownerDevice(h, 'remember', 'edge', '--read-only')
    expect(result.json, result.stderr).toEqual({remembered: true, allowSend: false, changed: true})
    expect(loadDevice(h.dir)?.sessionId).toBe(sid)
  })
})

describe('B04 maintenance entry · conflicts and damaged decisions', () => {
  it('never overwrites an existing decision; only forget clears the way', async () => {
    const h = s.home()
    liveStore(h, [liveJob('job-a1', 'sess-A'), liveJob('job-a2', 'sess-A'), liveJob('job-b1', 'sess-B')])
    expect((await ownerDevice(h, 'remember', 'job-a1', '--allow-send')).json).toEqual({remembered: true, allowSend: true, changed: true})
    const first = recordBytes(h) as Buffer

    for (const [job, access] of [['job-b1', '--allow-send'], ['job-b1', '--read-only'], ['job-a1', '--read-only'], ['job-a2', '--read-only']]) {
      const result = await ownerDevice(h, 'remember', job as string, access as string)
      expect(result.code).toBe(1)
      expect(result.refusal).toBe('FORGET_EXISTING_FIRST')
      expect(recordBytes(h)?.equals(first)).toBe(true)
      expectQuiet(result, h, 'sess-A', 'sess-B')
    }
    // The same decision again, from the same or another job of that session: no rotation.
    for (const job of ['job-a1', 'job-a2']) {
      const result = await ownerDevice(h, 'remember', job, '--allow-send')
      expect(result.json).toEqual({remembered: true, allowSend: true, changed: false})
      expect(recordBytes(h)?.equals(first)).toBe(true)
    }

    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false})
    expect(recordBytes(h)).toBeUndefined()
    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false}) // idempotent
    expect((await ownerDevice(h, 'remember', 'job-b1', '--read-only')).json).toEqual({remembered: true, allowSend: false, changed: true})
    const old = JSON.parse(first.toString('utf8')) as {id: string; key: string}
    const next = loadDevice(h.dir)
    expect(next).toMatchObject({sessionId: 'sess-B', write: false})
    expect(next?.id).not.toBe(old.id)
    expect(next?.key.toString('base64url')).not.toBe(old.key)
  })

  it('two concurrent enrolments leave exactly one decision, the winner\'s', async () => {
    for (let round = 0; round < 4; round++) {
      const h = s.home()
      liveStore(h, [liveJob('job-a', 'sess-A'), liveJob('job-b', 'sess-B')])
      const [a, b] = await Promise.all([
        ownerDevice(h, 'remember', 'job-a', '--allow-send'),
        ownerDevice(h, 'remember', 'job-b', '--read-only'),
      ])
      const winners = [a, b].filter((r) => r.json?.changed === true)
      expect(winners, a.stderr + b.stderr).toHaveLength(1)
      const loser = winners[0] === a ? b : a
      expect(loser.code).toBe(1)
      expect(['FORGET_EXISTING_FIRST', 'DEVICE_MAINTENANCE_FAILED']).toContain(loser.refusal)
      expect(loadDevice(h.dir)).toMatchObject(winners[0] === a ? {sessionId: 'sess-A', write: true} : {sessionId: 'sess-B', write: false})
    }
  })

  const damaged = ['{', '', '[]', 'null', JSON.stringify({format: 1, id: 'x', sessionId: 'sess-A', write: true, key: 'short'})]
  it('a damaged record grants nothing and is never silently replaced', async () => {
    const h = s.home()
    liveStore(h, [liveJob('job-1', 'sess-A')])
    for (const text of damaged) {
      writeRecord(h, text)
      expect((await ownerDevice(h, 'status')).json).toMatchObject({remembered: false, allowSend: false, unreadable: true})
      const result = await ownerDevice(h, 'remember', 'job-1', '--allow-send')
      expect(result.code).toBe(1)
      expect(result.refusal).toBe('DEVICE_MAINTENANCE_FAILED')
      expect(recordBytes(h)?.toString('utf8')).toBe(text)
    }
    // Positive: once the damaged file is gone the same job enrols.
    rmSync(recordPath(h))
    expect((await ownerDevice(h, 'remember', 'job-1', '--allow-send')).json).toEqual({remembered: true, allowSend: true, changed: true})
  })

  it('explicit forget clears a damaged record and allows owner re-enrolment', async () => {
    const h = s.home()
    liveStore(h, [liveJob('job-1', 'sess-A')])
    writeRecord(h, '{')
    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false})
    expect(recordBytes(h)).toBeUndefined()
    expect((await ownerDevice(h, 'remember', 'job-1', '--allow-send')).json).toEqual({remembered:true,allowSend:true,changed:true})
  })

  it('refuses to enrol while the Desktop profile lock exists; forgetting stays possible', async () => {
    const h = s.home()
    liveStore(h, [liveJob('job-1', 'sess-A')])
    const lock = join(h.home, 'profiles', 'desktop', 'lock')
    mkdirSync(dirname(lock), {recursive: true})
    writeFileSync(lock, '')
    await expectRefused(h, ['remember', 'job-1', '--allow-send'], 'DESKTOP_RUNNING')
    rmSync(lock)
    expect((await ownerDevice(h, 'remember', 'job-1', '--allow-send')).json).toEqual({remembered: true, allowSend: true, changed: true})
    writeFileSync(lock, '')
    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false})
    expect(recordBytes(h)).toBeUndefined()
  })

  it('answers USAGE to every malformed call and changes nothing', async () => {
    const h = s.home()
    const store = liveStore(h, [liveJob('job-1', 'sess-A')])
    const before = digest(store)
    const emptyHelp = await ownerDevice(h)
    expect(emptyHelp.code, emptyHelp.stderr).toBe(0)
    expect(emptyHelp.stdout).toContain('remember')
    const calls = [
      ['remember'],
      ['remember', 'job-1'],
      ['remember', 'job-1', '--write'],
      ['remember', 'job-1', '--allow-send', 'extra'],
      ['remember', 'job 1', '--allow-send'],
      ['remember', 'job/1', '--allow-send'],
      ["remember", "job-1' OR '1'='1", '--allow-send'],
      ['remember', 'x'.repeat(101), '--allow-send'],
      ['status', 'job-1'],
      ['forget', 'job-1'],
      ['enroll', 'job-1', '--allow-send'],
    ]
    for (const call of calls) await expectRefused(h, call, 'USAGE')
    expect(digest(store)).toBe(before)
    // A valid id that is simply not in the store is not a usage error.
    await expectRefused(h, ['remember', 'x'.repeat(100), '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    expect((await ownerDevice(h, 'remember', 'job-1', '--allow-send')).json).toEqual({remembered: true, allowSend: true, changed: true})
    // A malformed forget does not revoke either.
    await ownerDevice(h, 'forget', 'job-1')
    expect(loadDevice(h.dir)).toMatchObject({sessionId: 'sess-A'})
  })

  it('prints Chinese usage on --help/-h and actionable Chinese guidance with trailing error codes', async () => {
    const h = s.home()
    for (const flag of ['--help', '-h']) {
      const help = await ownerDevice(h, flag)
      expect(help.code, help.stderr).toBe(0)
      expect(help.stdout).toContain('remember')
      expect(help.stdout).toContain('DSH_HOME')
      expect(help.stdout).toContain('应用 → 退出')
      expect(help.stdout).toContain('托盘')
      expect(existsSync(h.dir)).toBe(false)
    }

    // Missing task store directs the user to verify DSH_HOME and keeps trailing error code.
    const missingDb = await expectRefused(h, ['remember', 'good', '--allow-send'], 'DEVICE_MAINTENANCE_FAILED')
    expect(missingDb.stderr).toContain('DSH_HOME')
    expect(missingDb.stderr).toContain('live-desktop-jobs.sqlite')
    expect(missingDb.stderr.trim().endsWith('DEVICE_MAINTENANCE_FAILED')).toBe(true)

    // Running DSH uses unified 「应用 → 退出」 + tray reminder + trailing DESKTOP_RUNNING code.
    liveStore(h, [liveJob('job-1', 'sess-A')])
    const lock = join(h.home, 'profiles', 'desktop', 'lock')
    mkdirSync(dirname(lock), {recursive: true})
    writeFileSync(lock, '')
    const running = await expectRefused(h, ['remember', 'job-1', '--allow-send'], 'DESKTOP_RUNNING')
    expect(running.stderr).toContain('应用 → 退出')
    expect(running.stderr).toContain('托盘')
    expect(running.stderr.trim().endsWith('DESKTOP_RUNNING')).toBe(true)
    rmSync(lock)

    // Bad usage and missing job id both print Chinese next steps with trailing code.
    const badUsage = await expectRefused(h, ['remember'], 'USAGE')
    expect(badUsage.stderr).toContain('--help')
    expect(badUsage.stderr.trim().endsWith('USAGE')).toBe(true)
    const unknownJob = await expectRefused(h, ['remember', 'no-such-job', '--allow-send'], 'CONFIRMED_LIVE_JOB_REQUIRED')
    expect(unknownJob.stderr).toContain('已完成')
    expect(unknownJob.stderr.trim().endsWith('CONFIRMED_LIVE_JOB_REQUIRED')).toBe(true)
  })
})

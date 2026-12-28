/** 0.6.0: what the connector tells an AI client is in the language of the system. Codes, field names, answers and titles never change with it. */
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { localizeCliText, peerCliMessages, type CliLocale } from '../src/cli-i18n.ts'
import { DIAGNOSTIC_CATALOG, diagnosticNextForCode } from '../src/diagnostics.ts'
import { diagnose, NEXT, REMEMBERED_TIPS } from '../src/health-report.ts'
import { liveRoute } from '../src/live-service.ts'
import { classifyActivity } from '../src/liveness.ts'
import { createServer } from '../src/mcp.ts'
import type { Handle } from '../src/protocol.ts'
import { SPECIFIC_ERRORS, userWaitMessage, waitMessage } from '../src/runner.ts'
import { appendMaxTokensNotice, fullResultHintOf, publicAnswer } from '../src/safe-event.ts'

const CHINESE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of closing.splice(0)) await close()
})

type Desktop = NonNullable<Parameters<typeof createServer>[2]>
async function connect(handle: Handle, locale: CliLocale, desktopOnly = true, remembered?: Desktop['remembered']) {
  const client = new Client({ name: 'language', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([createServer(handle, desktopOnly, { remembered, locale }).connect(b), client.connect(a)])
  closing.push(() => client.close())
  return client
}
const textOf = (reply: unknown) => (reply as CallToolResult).content.map(c => c.type === 'text' ? c.text : '').join('')

const VALID = {
  bridge_submit: { requestId: 'r', text: 'hello' }, bridge_status: { id: 'j' }, bridge_list: {}, bridge_wait: { id: 'j', timeoutMs: 0, after: 0 },
  bridge_cancel: { id: 'j' }, bridge_route: {}, bridge_pair: { alias: 'ab' }, bridge_connection: {}, bridge_disconnect: {}, bridge_health: {},
}
/** Every code the server has a sentence for, and two it has never heard of. */
const CODES = [...new Set([
  ...[...readFileSync(join(ROOT, 'src/mcp.ts'), 'utf8').matchAll(/^\s+([A-Z][A-Z0-9_]+|conflict): /gm)].map(m => m[1]!),
  ...DIAGNOSTIC_CATALOG.map(row => row.code), 'NEVER_HEARD_OF', 'free text',
])].sort()
const MALFORMED: [tool: string, args: Record<string, unknown>][] = [
  ['bridge_submit', { requestId: 'a b', text: 'x' }], ['bridge_submit', { requestId: 'r', text: '  ' }], ['bridge_submit', { requestId: 'r', text: 'a\0b' }],
  ['bridge_submit', { requestId: 'r', text: 'x', extra: 1 }], ['bridge_submit', { requestId: 'r', text: 'x'.repeat(200_000) }],
  ['bridge_submit', { requestId: 'r', text: '/clear' }], ['bridge_submit', { requestId: 'r', text: 'x', cwd: 'C:\\x' }],
  ['bridge_submit', { requestId: 'r', text: 'x', sessionId: 'new', cwd: 'relative' }],
  ['bridge_status', {}], ['bridge_status', { id: 'a', ids: ['b'] }], ['bridge_status', { ids: [] }], ['bridge_status', { ids: ['a', 'a'] }],
  ['bridge_status', { ids: Array.from({ length: 99 }, (_, i) => `j${i}`) }], ['bridge_status', { ids: ['a'], trace: true }], ['bridge_cancel', { ids: ['a', 'a'] }],
  ['bridge_wait', { id: 'a', until: 'any' }], ['bridge_wait', { ids: ['a'], after: 1 }],
  ['bridge_list', { beforeId: 'a', open: true }], ['bridge_list', { open: true, requestId: 'r' }], ['bridge_route', { pick: 'official' }],
]

/** The tool table and every sentence an error can carry, for a paired, a remembered and an ACP connector. */
async function everything(locale: CliLocale) {
  const table: unknown[] = [], errors = new Set<string>()
  for (const [desktopOnly, remembered] of [[true], [true, REMEMBERED_TIPS], [false]] as const) {
    let thrown = ''
    const client = await connect(async () => { throw Error(thrown) }, locale, desktopOnly, remembered)
    table.push(...(await client.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))
    for (thrown of CODES) for (const [name, args] of Object.entries(VALID)) errors.add(JSON.parse(textOf(await client.callTool({ name, arguments: args }))).error.message)
    for (const [name, args] of MALFORMED) {
      const reply = await client.callTool({ name, arguments: args })
      expect(reply.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true)
      errors.add(textOf(reply))
    }
  }
  return { table: JSON.stringify(table, null, 1), errors: [...errors].sort() }
}

describe('the tool table and the errors', () => {
  it('an English system reads no Chinese', async () => {
    const { table, errors } = await everything('en')
    expect(table.split('\n').filter(line => CHINESE.test(line))).toEqual([])
    expect(errors.filter(line => CHINESE.test(line))).toEqual([])
  })

  // A changed Chinese sentence shows up here as a diff. If it was meant, accept it with `vitest run -u`.
  it('a Chinese system reads the same words as before', async () => {
    const { table, errors } = await everything('zh')
    await expect([table, ...errors, ''].join('\n')).toMatchFileSnapshot('fixtures/connector-zh.txt')
  })
})

it('who acts, and what must not be sent again, is the same in both languages', () => {
  const pairs = [...DIAGNOSTIC_CATALOG.map(row => row.text), ...Object.values(NEXT), ...Object.values(REMEMBERED_TIPS)].map(zh => [zh, localizeCliText(zh, 'en')] as const)
  for (const [zh, en] of [...pairs, ...Object.values(peerCliMessages)]) {
    if (/请用户/.test(zh)) expect(en, zh).toMatch(/\buser\b/i)
    if (/不要(?:自动重发|直接重提|重发)/.test(zh)) expect(en, zh).toMatch(/do not re(?:submit|send)/i)
    // Only the user tops up, or switches to another route or subscription.
    if (/充值|换用|切换其他|选用订阅线路/.test(zh)) expect([zh, en].every(text => /用户|\buser\b/i.test(text)), zh).toBe(true)
  }
})

describe('sentences the plugin puts in a reply', () => {
  const now = 1_800_000_000_000
  const job = (extra: object) => classifyActivity({ state: 'running', updatedAt: now, startedAt: now - 3_700_000, lastProgressAt: 0, lastHeartbeatAt: 0, ...extra }, now).message
  const wait = (reason: string, extra: object = {}) => waitMessage({ reason, since: now - 40_000, ...extra } as Parameters<typeof waitMessage>[0], now)
  const long = publicAnswer('x'.repeat(50_000)), cut = appendMaxTokensNotice('short'), both = appendMaxTokensNotice(long)
  const changed = (by: string | undefined, pick: string) => liveRoute({ apiVersion: 1, pick, picked: { at: now, by } }).changed
  const health = (reply: object, rememberedMode = true) => diagnose({ host: { status: 'loaded' }, rememberedMode, probe: { ok: true, reply: {
    simulation: false, mode: 'subscription', subscriptionOnly: true, target: 'desktop', ready: true, write: true, allowSend: true, flashAvailable: true, ...reply } } }).next
  const parallel = { enabled: true, max: 4, running: 0, queued: 0 }

  const SENTENCES: Record<string, (string | undefined)[]> = {
    activity: [
      ...['completed', 'failed', 'cancelled', 'uncertain', 'queued', 'cancelling', 'paused'].map(state => job({ state, startedAt: now - 1000 })), job({ state: 'uncertain', reviewed: true }),
      job({ startedAt: 0 }), job({ startedAt: now - 500 }), job({ startedAt: now - 65_000 }),
      ...[200, 5000, 60_000, 119_000].map(ago => job({ lastProgressAt: now - ago })), job({}), job({ lastProgressAt: now - 7_300_000, startedAt: now - 9_000_000 }),
      job({ state: 'cancelling' }),
      ...['running', 'queued'].flatMap(state => [undefined, 'permission', 'user', 'route', 'session'].map(waitingFor => job({ state, deadlineAt: now - 90_000, waitingFor }))),
    ],
    waiting: [
      ...['capacity', 'quota_check', 'quota_reset', 'rate_limited'].flatMap(reason => [undefined, 'go', 'dashscope', 'volcengine', 'siliconflow', 'deepseek-api', 'my-route']
        .flatMap(route => [wait(reason, { route }), wait(reason, { route, until: now + 20_000 })])),
      wait('worker_slot'), wait('session_busy'), wait('session_busy', { until: now + 20_000 }),
      ...(['approval', 'question', 'other'] as const).flatMap(kind => [userWaitMessage(kind, undefined), userWaitMessage(kind, true)]),
    ],
    fullResultHint: [long, cut, both].flatMap(answer => [fullResultHintOf(answer), fullResultHintOf(answer, true)]).concat(fullResultHintOf('short', true)),
    changed: ['t3', 'user', undefined].flatMap(by => ['auto', 'go', 'ollama', 'dashscope'].map(pick => changed(by, pick))),
    next: [undefined, 'review-required', 'busy', 'subscription-exhausted', 'subscription-not-configured', 'region-unavailable', 'permission-bypass', 'session-not-live']
      .flatMap(sessionState => [0, 2].flatMap(review => [true, false].flatMap(enabled => [undefined, 'approval', 'question', 'other'].flatMap(waitingForUser => [undefined, true]
        .map(waitingNoClient => health({ canSendNow: sessionState === undefined, sessionState, waitingForUser, waitingNoClient, parallel: { ...parallel, enabled, review } })))))),
  }

  it('the session states each have their own advice', () => expect(new Set(SENTENCES.next).size).toBeGreaterThan(40))

  it.each(Object.entries(SENTENCES))('%s', async (key, sentences) => {
    const client = async (locale: CliLocale) => connect(async () => sentences.map(text => ({ [key]: text, message: text })), locale)
    const read = async (locale: CliLocale) => JSON.parse(textOf(await (await client(locale)).callTool({ name: 'bridge_list', arguments: {} }))) as { message: string }[]
    const zh = (await read('zh')).map(row => row.message), en = (await read('en')).map(row => row.message)
    expect(zh).toEqual(sentences)
    expect(zh.filter(line => !CHINESE.test(line))).toEqual([])
    expect(en.filter(line => CHINESE.test(line))).toEqual([])
  })

  it('answers, titles, names and codes stay as they are', async () => {
    const said = '任务已完成（终态），无需操作。'
    const row = { id: 'j', state: 'completed', title: said, result: `${said}\n${'x'.repeat(500)}`, label: said, error: 'HTTP_429', activity: { kind: 'terminal', message: said } }
    const reply = async (locale: CliLocale) => JSON.parse(textOf(await (await connect(async () => row, locale)).callTool({ name: 'bridge_status', arguments: { id: 'j' } })))
    expect(await reply('zh')).toEqual(row)
    expect(await reply('en')).toEqual({ ...row, activity: { kind: 'terminal', message: 'Job completed. No action needed.' } })
  })

  it('an ended job from an older plugin gets the advice of this connector', async () => {
    const old = '上游线路触发限流（HTTP 429），已进入冷却。请等冷却结束，先核对已有步骤，再决定是否重新发起。'
    const said = async (job: object, locale: CliLocale) => JSON.parse(textOf(await (await connect(async () => ({ job: { id: 'j', ...job } }), locale)).callTool({ name: 'bridge_wait', arguments: { id: 'j', timeoutMs: 0, after: 0 } }))).job.activity.message as string
    const failed = (error: string, message = old) => ({ state: 'failed', error, activity: { kind: 'terminal', message } })
    expect(await said(failed('HTTP_429'), 'zh')).toBe(diagnosticNextForCode('HTTP_429'))
    for (const code of SPECIFIC_ERRORS) expect(await said(failed(code), 'en'), code).not.toMatch(CHINESE)
    // The plain sentence of a state, an unknown code and the owner stepping in keep their own words.
    const plain = classifyActivity({ state: 'failed', updatedAt: now, startedAt: now, lastProgressAt: 0, lastHeartbeatAt: 0 }, now).message
    expect(await said(failed('HTTP_429', plain), 'zh')).toBe(plain)
    expect(await said(failed('NEVER_HEARD_OF'), 'zh')).toBe(old)
    expect(await said({ ...failed('OWNER_JOINED'), state: 'cancelled' }, 'zh')).toBe(old)
    const noWindow = userWaitMessage('approval', true)
    expect(localizeCliText(noWindow.replace('请用户先', '请先'), 'en')).toBe(localizeCliText(noWindow, 'en'))
  })

  it('after an answer, only the notes of the plugin are in English', async () => {
    const answer = '结论：都做完了。\n\n---\n[desktop-agent] 这一笔在 DSH 里跑了 2 轮：\n第 1 轮：引用'
    const notes = (first: string, rounds = 3, told = ['先派两个子智能体。', '（没有正文）'], skipped = '') =>
      `${answer}\n\n---\n[desktop-agent] 这一笔在 DSH 里跑了 ${rounds} 轮：第 1 轮是${first}那一轮，它派出的子智能体做完后，DSH 叫醒会话接着跑了 ${rounds - 1} 轮；上面是第 ${rounds} 轮的回答。前面各轮：${skipped}${told.map((words, i) => `\n第 ${i + rounds - told.length} 轮：${words}`).join('')}`
    const read = async (result: string, locale: CliLocale = 'en') => (JSON.parse(textOf(await (await connect(async () => ({ id: 'j', result }), locale)).callTool({ name: 'bridge_status', arguments: { id: 'j' } }))) as { result: string }).result
    const head = (rounds: number, more: string) => `${answer}\n\n---\n[desktop-agent] This job took ${rounds} rounds in DSH. Round 1 received the job. After its subagents finished, DSH woke the session for ${more}. The answer above is from round ${rounds}. Earlier rounds:`
    for (const first of ['收到任务的', ' T3 派的']) expect(await read(notes(first))).toBe(`${head(3, '2 more rounds')}\nRound 1: 先派两个子智能体。\nRound 2: (no text)`)
    expect(await read(notes('收到任务的', 11, Array(8).fill('第 9 轮：原话'), '\n（更早的 2 轮略）'))).toBe(`${head(11, '10 more rounds')}\n(2 earlier rounds left out)${[3, 4, 5, 6, 7, 8, 9, 10].map(n => `\nRound ${n}: 第 9 轮：原话`).join('')}`)
    // Cut off inside the notes, by either limit, also as plugins before 0.4.88 wrote it.
    const half = notes('收到任务的', 3, ['先派两个', '再'])
    expect(await read(appendMaxTokensNotice(half))).toBe(`${head(3, '2 more rounds')}\nRound 1: 先派两个\nRound 2: 再\n\n… (${localizeCliText(fullResultHintOf(cut)!, 'en').slice(0, -1)})`)
    expect(await read('答\n\n…（输出已截断：超过 16,000 字回传上限，完整回答保留在对应 DSH 会话中，可到 DSH 打开该会话查看全文）')).toMatch(/^答\n\n… \(Output truncated: the answer is over the reply limit of 16,000 characters\. Ask the user [^\u4e00-\u9fff]+\)$/)
    // Anything else is the answer itself. Chinese gets every answer as it came.
    for (const own of [answer, notes('我派的'), notes('收到任务的', 5), `${notes('收到任务的')}\n还有一句`, '…（输出已截断：我自己写的）']) expect(await read(own)).toBe(own)
    expect(await read(notes('收到任务的'), 'zh')).toBe(notes('收到任务的'))
  })

  it('a sentence it does not know is passed on whole, not half translated', () => {
    for (const text of ['运行中，最近一次实质进展：很久前。', '等 我的线路 空出名额，已等 3 秒。正在排队，不是卡住；要停可以直接取消。']) expect(localizeCliText(text, 'en')).toBe(text)
  })
})

it('progress while waiting', async () => {
  vi.useFakeTimers()
  const states = [{ state: 'running', waiting: { reason: 'rate_limited', since: 1 } }, { state: 'queued', position: 3 }, { state: 'cancelling' },
    { state: 'running', waitingForUser: 'approval' }, { state: 'running', waitingForUser: 'question', waitingNoClient: true }]
  const heard = async (locale: CliLocale, args: Record<string, unknown>) => {
    let round = 0
    const client = await connect(async command => {
      const state = states[round++]
      if (!state) return args.ids ? { done: [{ id: 'a', state: 'completed' }, { id: 'b', state: 'completed' }], running: [] } : { job: { id: 'a', state: 'completed' }, events: [], cursor: 1 }
      await new Promise(done => setTimeout(done, command.kind === 'wait' ? command.timeoutMs ?? 15_000 : 0))
      return args.ids ? { done: [], running: [{ id: 'a', ...state }, { id: 'b', state: 'queued' }] } : { job: { id: 'a', ...state }, events: [], cursor: 1 }
    }, locale)
    const lines: string[] = []
    const reply = client.callTool({ name: 'bridge_wait', arguments: { ...args, timeoutMs: 200_000 } }, { timeout: 300_000, onprogress: p => { lines.push(p.message ?? '') } })
    await vi.advanceTimersByTimeAsync(100_000)
    await reply
    expect(lines).toHaveLength(states.length)
    return lines
  }
  for (const args of [{ id: 'a' }, { ids: ['a', 'b'], until: 'any' }, { ids: ['a', 'b'], until: 'all' }]) {
    expect((await heard('en', args)).filter(line => CHINESE.test(line))).toEqual([])
    expect((await heard('zh', args)).filter(line => !/^(任务还没结束|还没有任务结束|已完成 0\/2 笔)，已等 \d+ 秒（.+）$/.test(line))).toEqual([])
  }
})

describe('the connector process', () => {
  const box = mkdtempSync(join(realpathSync(tmpdir()), 'hb192-lang-'))
  afterAll(() => { rmSync(box, { recursive: true, force: true, maxRetries: 5 }) })
  it.each<[says: CliLocale, args: string[], env: Record<string, string>]>([
    ['en', [], { LANG: 'en_US.UTF-8' }], ['zh', [], { LANG: 'zh_CN.UTF-8' }],
    ['en', [], { LANG: 'zh_CN.UTF-8', HB_LANG: 'en' }], ['zh', ['--lang', 'zh'], { LANG: 'en_US.UTF-8', HB_LANG: 'en' }],
  ])('%s: %j %j', async (locale, args, env) => {
    const client = new Client({ name: 'language', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    closing.push(() => client.close())
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: box, stderr: 'ignore',
      args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', join(ROOT, 'src/subscription-cli.ts'), ...args],
      env: { HOME: box, USERPROFILE: box, APPDATA: box, LOCALAPPDATA: box, DSH_HOME: join(box, 'dsh'), ...env },
    }))
    const { tools } = await client.listTools()
    const inMemory = (await (await connect(async () => null, locale)).listTools()).tools
    expect(tools).toEqual(inMemory)
    const replies = [await client.callTool({ name: 'bridge_health', arguments: {} }), await client.callTool({ name: 'bridge_status', arguments: { id: 'j' } })]
    for (const reply of replies) (locale === 'en' ? expect(textOf(reply)).not : expect(textOf(reply))).toMatch(CHINESE)
  })
})

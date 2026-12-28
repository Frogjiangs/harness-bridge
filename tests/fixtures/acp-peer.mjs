#!/usr/bin/env node
// Local fake ACP v1 agent for tests/acp-client*.spec.ts.
// Pure Node, no dependencies, no network, no model. It speaks the same
// newline-delimited JSON-RPC 2.0 stdio wire as @deepseek-ai/dsh-acp and keeps a
// tiny JSON "persistence" file so a second process can list/resume sessions.
//
// Flags:  --store <file>   persist sessions (enables list/resume across processes)
//         --init-delay <ms> --new-delay <ms> --protocol <n> --page-size <n>
//         --no-resume --no-list --no-close --hang-close --linger --exit-on-init
//         --spawn-log <file>  append one line per process start
//         --prompt-log <file> append one line once session/prompt is registered
// Prompt text selects behaviour: see runPrompt().

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const option = (name, fallback) => {
  const index = argv.indexOf(name)
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback
}

const store = option('--store', undefined)
const initDelay = Number(option('--init-delay', '0'))
const newDelay = Number(option('--new-delay', '0'))
const protocolVersion = Number(option('--protocol', '1'))
const pageSize = Number(option('--page-size', '100'))
const spawnLog = option('--spawn-log', undefined)
const promptLog = option('--prompt-log', undefined)
if (spawnLog !== undefined) appendFileSync(spawnLog, `${process.pid}\n`)

const active = new Map() // sessionId -> { cwd, pending: { id, mode } | undefined }
const outstanding = new Map() // our request id -> resolve(response)
let nextId = 1
let clientInit

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const log = (text) => process.stderr.write(`[acp-peer] ${text}\n`)
const update = (sessionId, body) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } })
const say = (sessionId, text, messageId = 'msg-1') =>
  update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })

function ask(method, params) {
  const id = `peer-${nextId++}`
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => outstanding.set(id, resolve))
}

function loadStore() {
  if (store === undefined || !existsSync(store)) return []
  return JSON.parse(readFileSync(store, 'utf8'))
}

function persist(sessionId, cwd) {
  if (store === undefined) return
  const list = loadStore()
  if (!list.some((entry) => entry.sessionId === sessionId)) {
    list.push({ sessionId, cwd, createdAt: Date.now() * 1000 + list.length })
    writeFileSync(store, JSON.stringify(list))
  }
}

process.stdin.setEncoding('utf8')
let buffer = ''
process.stdin.on('data', (chunk) => {
  const lines = (buffer + chunk).split('\n')
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    if (line.trim().length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      log(`bad line from client: ${line}`)
      continue
    }
    void handle(message).catch((error) => log(`handler failed: ${error?.stack ?? error}`))
  }
})
process.stdin.on('end', () => {
  log('stdin ended')
  if (flag('--linger')) {
    setInterval(() => undefined, 1_000)
    return
  }
  setTimeout(() => process.exit(0), 10)
})

async function handle(message) {
  const { id, method, params } = message
  if (method === undefined) {
    const resolve = outstanding.get(id)
    outstanding.delete(id)
    resolve?.(message)
    return
  }
  const reply = (result) => send({ jsonrpc: '2.0', id, result })
  const fail = (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } })

  switch (method) {
    case 'initialize': {
      if (flag('--exit-on-init')) process.exit(7)
      clientInit = params
      if (initDelay > 0) await sleep(initDelay)
      const sessionCapabilities = {}
      if (!flag('--no-list')) sessionCapabilities.list = {}
      if (!flag('--no-resume')) sessionCapabilities.resume = {}
      if (!flag('--no-close')) sessionCapabilities.close = {}
      reply({
        protocolVersion,
        agentInfo: { name: 'acp-peer', version: '0.0.0' },
        agentCapabilities: {
          loadSession: false,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities,
        },
        authMethods: [],
      })
      return
    }
    case 'session/new': {
      if (typeof params?.cwd !== 'string' || !isAbsolute(params.cwd)) return fail(-32602, 'cwd must be absolute')
      if (!Array.isArray(params.mcpServers)) return fail(-32602, 'mcpServers is required')
      if (newDelay > 0) await sleep(newDelay)
      const sessionId = randomUUID()
      active.set(sessionId, { cwd: params.cwd, pending: undefined })
      persist(sessionId, params.cwd)
      log(`session/new ${sessionId}`)
      reply({ sessionId, configOptions: [] })
      return
    }
    case 'session/list': {
      const all = loadStore()
        .filter((entry) => !active.has(entry.sessionId))
        .sort((a, b) => b.createdAt - a.createdAt)
      const start = params?.cursor === undefined ? 0 : Number(params.cursor)
      const page = all.slice(start, start + pageSize).map(({ sessionId, cwd }) => ({ sessionId, cwd }))
      const next = start + pageSize < all.length ? String(start + pageSize) : undefined
      reply(next === undefined ? { sessions: page } : { sessions: page, nextCursor: next })
      return
    }
    case 'session/resume': {
      const sessionId = params?.sessionId
      if (active.has(sessionId)) return fail(-32602, `session is already active: ${sessionId}`)
      const persisted = loadStore().find((entry) => entry.sessionId === sessionId)
      if (persisted === undefined) return fail(-32602, `session is not resumable: ${sessionId}`)
      if (persisted.cwd !== params.cwd) return fail(-32602, `session cwd does not match: ${params.cwd}`)
      active.set(sessionId, { cwd: params.cwd, pending: undefined })
      reply({ configOptions: [] })
      return
    }
    case 'session/close': {
      if (flag('--hang-close')) return
      const session = active.get(params?.sessionId)
      if (session === undefined) return fail(-32602, `unknown session: ${params?.sessionId}`)
      if (session.pending !== undefined) {
        send({ jsonrpc: '2.0', id: session.pending.id, result: { stopReason: 'cancelled' } })
        session.pending = undefined
      }
      active.delete(params.sessionId)
      reply({})
      return
    }
    case 'session/cancel': {
      const session = active.get(params?.sessionId)
      const pending = session?.pending
      if (pending === undefined || pending.mode === 'ignore') return
      session.pending = undefined
      if (pending.mode === 'error') {
        send({ jsonrpc: '2.0', id: pending.id, error: { code: -32603, message: 'aborted by cancel' } })
      } else {
        send({ jsonrpc: '2.0', id: pending.id, result: { stopReason: 'cancelled' } })
      }
      return
    }
    case 'session/prompt': {
      const session = active.get(params?.sessionId)
      if (session === undefined) return fail(-32602, `unknown session: ${params?.sessionId}`)
      if (session.pending !== undefined) return fail(-32602, 'a prompt is already in flight')
      const text = (params.prompt ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
      await runPrompt(id, params.sessionId, session, text, reply, fail)
      if (promptLog !== undefined) appendFileSync(promptLog, `${params.sessionId}\n`)
      return
    }
    default:
      if (id !== undefined) fail(-32601, `Method not found: ${method}`)
  }
}

async function runPrompt(id, sessionId, session, text, reply, fail) {
  const [command, argument] = text.split(':')
  switch (command) {
    case 'hang':
      session.pending = { id, mode: 'cancel' }
      say(sessionId, 'working')
      return
    case 'hang-ignore-cancel':
      session.pending = { id, mode: 'ignore' }
      say(sessionId, 'stubborn')
      return
    case 'cancel-error':
      session.pending = { id, mode: 'error' }
      return
    case 'error':
      return fail(-32603, 'boom')
    case 'crash':
      say(sessionId, 'about to crash')
      setTimeout(() => process.exit(3), 20)
      return
    case 'slow': {
      const count = Number(argument ?? '5')
      for (let index = 0; index < count; index += 1) {
        say(sessionId, `${sessionId.slice(0, 4)}-${index};`)
        await sleep(15)
      }
      return reply({ stopReason: 'end_turn' })
    }
    case 'multi':
      say(sessionId, 'first', 'm1')
      say(sessionId, 'second', 'm2')
      return reply({ stopReason: 'end_turn' })
    case 'garbage':
      process.stdout.write('this is not json\n{"jsonrpc":"2.0"\n\n')
      say(sessionId, 'still fine')
      return reply({ stopReason: 'end_turn' })
    case 'unicode': {
      const line = Buffer.from(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，世界🌏' } } },
      })}\n`)
      const cut = line.indexOf(Buffer.from('世')) + 1 // split inside a multibyte character
      process.stdout.write(line.subarray(0, cut))
      await sleep(20)
      process.stdout.write(line.subarray(cut))
      return reply({ stopReason: 'end_turn' })
    }
    case 'big':
      say(sessionId, 'x'.repeat(1_000_000))
      return reply({ stopReason: 'end_turn' })
    case 'permission': {
      const options = argument === 'allow-only'
        ? [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
        : [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ]
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'write_file', kind: 'edit', status: 'pending' })
      const response = await ask('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'call-1' },
        options,
      })
      say(sessionId, `permission=${JSON.stringify(response.result?.outcome ?? response.error)}`)
      return reply({ stopReason: 'end_turn' })
    }
    case 'client-methods': {
      const results = []
      for (const method of ['fs/read_text_file', 'fs/write_text_file', 'terminal/create', 'elicitation/create', 'x/custom']) {
        const response = await ask(method, { sessionId, path: 'C:/secret.txt', command: 'whoami' })
        results.push(`${method}=${response.error?.code ?? 'ALLOWED'}`)
      }
      say(sessionId, results.join(','))
      return reply({ stopReason: 'end_turn' })
    }
    case 'env':
      say(sessionId, JSON.stringify(Object.keys(process.env).sort()))
      return reply({ stopReason: 'end_turn' })
    case 'init':
      say(sessionId, JSON.stringify(clientInit))
      return reply({ stopReason: 'end_turn' })
    case 'ipc':
      say(sessionId, `ipc=${typeof process.send === 'function'}`)
      return reply({ stopReason: 'end_turn' })
    case 'refusal':
      return reply({ stopReason: 'refusal' })
    default:
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', messageId: 'msg-1', content: { type: 'text', text: 'SECRET-THOUGHT' } })
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-9',
        title: 'read_file',
        kind: 'other',
        status: 'in_progress',
        rawInput: { path: 'a.txt', reasoning: 'SECRET-REASONING' },
        _meta: { thinking: 'SECRET-THINKING' },
      })
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-9',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'file body' } },
          { type: 'thinking', thinking: 'SECRET-BLOCK' },
        ],
      })
      say(sessionId, 'echo: ')
      say(sessionId, text)
      update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 })
      return reply({ stopReason: 'end_turn' })
  }
}

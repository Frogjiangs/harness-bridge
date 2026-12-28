import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { desktopAgent } from '../src/desktop-agent.ts'
import * as trees from '../src/task-tree.ts'

const stream = 'agent/assistant-stream'
type Listener = (...args: unknown[]) => void

// Deliver precisely ordered publications, including stale attempts that the real loop rarely interleaves.
function fixture() {
  const listeners = new Map<string, Set<Listener>>()
  const emit = (name: string, ...args: unknown[]) => {
    const callbacks = [...listeners.get(name) ?? []]
    for (const fn of callbacks) fn(...args)
    return callbacks.length
  }
  const agents = new Map<string, ReturnType<typeof open>>()
  function open(id: string, parentSession?: string) {
    const header = parentSession ? { parentSession, origin: 'subagent', createdAt: Date.now() } : {}
    const agent = {
      session: { id, header }, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => ({ provider: 'smart-flash', model: 'flash-1214' }) },
      followup(message: unknown) {
        agent.status = 'running'
        emit('agent/inbox/claimed', { agent, message, turn: 1 })
        emit('session/event', agent.session, { type: 'step/start', data: { turn: 1 } })
      },
    }
    agents.set(id, agent)
    return agent
  }
  let unload: () => void
  const ctx = {
    agents: {
      get: (id: string) => agents.get(id), list: () => [...agents.values()],
      currentInitiator: () => undefined,
      turnBoundaryOf: ({ id }: { id: string }) => ({ lastTurn: 1, openTurnStartSeq: agents.get(id)?.status === 'idle' ? null : 1 }),
    },
    sessions: { get: (id: string) => agents.get(id)?.session },
    llm: { listProviders: () => [{ id: 'smart-flash', name: '隔离模拟' }] },
    get: (key: string) => (ctx as unknown as Record<string, unknown>)[key],
    on(name: string, fn: Listener) {
      const group = listeners.get(name) ?? new Set<Listener>()
      listeners.set(name, group)
      group.add(fn)
      return () => group.delete(fn)
    },
    effect(setup: () => () => void) { unload = setup() },
  }
  const bridge = desktopAgent(ctx as unknown as Context)
  function submit(root: ReturnType<typeof open>) {
    const events: unknown[] = []
    const result = bridge.run(root.session.id, 'test', new AbortController().signal, (type, data) => events.push([type, data]))
    function finish(text: string) {
      emit('session/event', root.session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } })
      emit('session/event', root.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      root.status = 'idle'
    }
    return { root, events, result, finish }
  }
  return {
    open, submit, unload: () => unload(), count: () => listeners.get(stream)?.size ?? 0,
    send: (agent: ReturnType<typeof open>, frame: object) => emit(stream, { agent, frame }),
  }
}

const start = (attemptId: string, turn = 1) => ({ type: 'start', attemptId, step: 1, turn })
const block = (attemptId: string) => ({ type: 'chunk', attemptId, chunk: { type: 'block-start', index: 0, blockType: 'text' } })
const delta = (attemptId: string, text: string) => ({ type: 'chunk', attemptId, chunk: { type: 'text-delta', index: 0, text } })
const end = (attemptId: string, committed = false) => ({
  type: 'end', attemptId, outcome: committed ? { kind: 'committed', eventType: 'assistant/message' } : { kind: 'abandoned' },
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  trees.resetTrees()
})

it.for([4, 16, 64])('routes each frame once across %i simultaneous roots, including retries and child progress', async (n, { task }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const host = fixture(), baseline = host.count()
  expect(baseline).toBe(0)
  const begin = vi.spyOn(trees, 'beginTask')
  const jobs = Array.from({ length: n }, (_, i) => host.submit(host.open('root-' + i)))
  expect(host.count()).toBe(1)
  const rows = jobs.map((job, i) => ({ ...job, child: host.open('child-' + i, job.root.session.id) }))
  const user = host.open('user')
  // Count the shared TreeHost's actual calls, excluding admission and settlement scans.
  const header = vi.spyOn(begin.mock.calls[0]![2], 'header')
  const lookup = vi.spyOn(trees, 'treeOf')
  let frames = 0, callbacks = 0, maxLookups = 0
  function push(agent: typeof user, frame: object) {
    const before = lookup.mock.calls.length
    frames++
    callbacks += host.send(agent, frame)
    maxLookups = Math.max(maxLookups, lookup.mock.calls.length - before)
  }
  // Every session deliberately uses the same attempt ids.
  for (const { root } of rows) push(root, start('draft'))
  const wave = { callbacks, crossTask: callbacks - n, headers: header.mock.calls.length, lookups: lookup.mock.calls.length }
  for (const { root, child, events } of rows) {
    push(root, block('draft'))
    push(root, delta('draft', 'draft-' + root.session.id))
    push(child, start('draft'))
    expect(events.at(-1)).toEqual(['progress', { phase: 'step' }])
    push(child, block('draft'))
    push(user, start('draft'))
    push(user, block('draft'))
    push(user, delta('draft', 'private'))
    push(user, end('draft'))
    push(root, end('draft'))
  }
  vi.setSystemTime(Date.now() + 4_999)
  for (const { root, child } of rows) {
    push(child, delta('draft', 'child'))
    push(root, start('wrong-turn', 2))
    push(root, start('retry'))
    push(root, block('retry'))
    push(root, end('draft'))
    push(root, delta('draft', 'late'))
  }
  vi.setSystemTime(Date.now() + 1)
  for (const { root, child, events } of rows) {
    push(child, delta('draft', 'still working'))
    expect(events.at(-1)).toEqual(['progress', { phase: 'step' }])
    push(child, end('draft'))
    push(root, delta('retry', root.session.id))
    push(root, end('retry', true))
    push(root, end('retry'))
  }
  const counts = { frames, callbacks, maxLookups, headers: header.mock.calls.length, lookups: lookup.mock.calls.length }
  Object.assign(task.meta, { wave, counts })
  lookup.mockRestore()
  header.mockRestore()
  for (const { root, child, events, result, finish } of rows) {
    const id = root.session.id
    finish(id)
    host.send(root, start('after-settle'))
    expect(await result).toEqual({ stopReason: 'end_turn', text: id })
    host.send(root, end('after-settle'))
    host.send(child, start('late-child'))
    expect(events).toEqual([
      ['progress', { phase: 'queued' }], ['progress', { phase: 'started' }],
      ['progress', { phase: 'step', step: 1, attempt: 1 }], ['text', { attempt: 1, delta: 'draft-' + id }],
      ['progress', { phase: 'step' }], ['progress', { phase: 'retracted', attempt: 1 }],
      ['progress', { phase: 'step', step: 1, attempt: 2 }], ['progress', { phase: 'step' }],
      ['text', { attempt: 2, delta: id }], ['progress', { phase: 'finished', stopReason: 'end_turn' }],
    ])
  }
  expect(host.count()).toBe(baseline)
  host.unload()
  expect(host.count()).toBe(0)
  expect(wave).toEqual({ callbacks: n, crossTask: 0, headers: 0, lookups: 0 })
  // Four child and three user frames per task need a lookup. Only cold children read both headers.
  expect(counts).toEqual({ frames: n * 21, callbacks: frames, maxLookups: 1, headers: n * 5, lookups: n * 7 })
})

it('ignores an old tree and a replaced agent on a reused root, and detaches on unload', async () => {
  const host = fixture()
  const first = host.submit(host.open('same-root'))
  const child = host.open('old-child', 'same-root')
  host.send(child, start('old'))
  first.finish('first')
  expect(await first.result).toEqual({ stopReason: 'end_turn', text: 'first' })

  const next = host.submit(host.open('same-root'))
  expect(host.count()).toBe(1)
  host.send(next.root, start('current'))
  host.send(next.root, block('current'))
  const before = next.events.length
  host.send(child, start('late'))
  host.send(first.root, delta('current', 'old'))
  host.send(first.root, end('current'))
  expect(next.events).toHaveLength(before)
  host.send(next.root, delta('current', 'new'))
  expect(next.events.at(-1)).toEqual(['text', { attempt: 1, delta: 'new' }])
  host.unload()
  expect(host.count()).toBe(0)
  expect(await next.result).toMatchObject({ stopReason: 'error' })
})

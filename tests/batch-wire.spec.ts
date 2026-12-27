import { describe, expect, it } from 'vitest'
import { PARALLEL_MAX, parseAction, parseView, type BridgeView } from '../src/client/remote.ts'

const binding = 'batch-1'
const action = { kind: 'reconcile-batch', binding, ids: ['job-b', 'job-a'] }
const badIds = [undefined, null, 1, '', ' job', 'job ', 'x'.repeat(257)]

describe('parseAction · reconcile-batch', () => {
  it('keeps the binding and ordered ids, ignoring unrelated fields', () => {
    expect(parseAction({ ...action, ids: [...action.ids], id: 'other', allowSend: true })).toStrictEqual(action)
    const single = { ...action, binding: 'b'.repeat(256), ids: ['j'.repeat(256)] }
    expect(parseAction(single)).toStrictEqual(single)
  })

  it('applies the single-id rules to the binding and every entry', () => {
    for (const bad of badIds) {
      expect(() => parseAction({ ...action, binding: bad })).toThrow(TypeError)
      expect(() => parseAction({ ...action, ids: ['job-a', bad] })).toThrow(TypeError)
    }
  })

  it('rejects missing, non-array, empty and duplicate lists without silently deduplicating', () => {
    for (const ids of [undefined, null, 'job-a', [], ['job-a', 'job-b', 'job-a']]) {
      expect(() => parseAction({ ...action, ids })).toThrow(TypeError)
    }
  })

  it('allows the main session plus every worker and rejects one more', () => {
    const ids = Array.from({ length: PARALLEL_MAX + 1 }, (_, i) => `job-${i}`)
    expect(parseAction({ ...action, ids: [...ids] })).toStrictEqual({ ...action, ids })
    expect(() => parseAction({ ...action, ids: [...ids, 'extra'] })).toThrow(TypeError)
  })

  it('keeps single reconciliation independent of batch fields', () => {
    const single = { kind: 'reconcile', id: 'job-a' }
    expect(parseAction(single)).toStrictEqual(single)
    expect(parseAction({ ...action, ...single })).toStrictEqual(single)
  })
})

const base: BridgeView = {
  sessionId: 'main', available: true, busy: false, model: '', provider: '',
  enabled: true, alias: '', connected: true, allowSend: true, jobs: [],
}
const released = { id: 'job-a', state: 'released' }

// The host may refuse the view or omit an invalid receipt. Never keep a success-only subset.
function expectNoReceipt(fields: Record<string, unknown>) {
  let parsed: BridgeView
  try {
    parsed = parseView({ ...base, ...fields }, base.sessionId)
  } catch (error) {
    expect(error).toMatchObject({ code: 'harness-bridge/invalid-view' })
    return
  }
  expect(parsed).toMatchObject(base)
  expect(parsed).not.toHaveProperty('reviewResults')
  if (fields.reviewBatch !== binding) expect(parsed).not.toHaveProperty('reviewBatch')
}

describe('parseView · batch review receipts', () => {
  it('accepts older views and a batch marker without inventing results', () => {
    expect(parseView({ ...base }, base.sessionId)).toStrictEqual(base)
    const marked = { ...base, reviewBatch: binding }
    expect(parseView({ ...marked }, base.sessionId)).toStrictEqual(marked)
  })

  it('preserves each outcome with its job id and batch marker', () => {
    const reviewResults = [released, { id: 'job-b', state: 'held' }, { id: 'job-c', state: 'failed' }]
    const view = { ...base, reviewBatch: binding, reviewResults }
    expect(parseView(structuredClone(view), base.sessionId)).toStrictEqual(view)
    expect(() => parseView(view, 'other')).toThrow('another session')
  })

  it('never accepts a release without a valid batch marker on this view', () => {
    expectNoReceipt({ reviewResults: [released] })
    for (const reviewBatch of badIds) expectNoReceipt({ reviewBatch, reviewResults: [released] })
  })

  it('discards or refuses malformed receipts even when the first entry says released', () => {
    for (const reviewResults of [null, released, [released, null], [released, { id: 'job-b' }],
      [released, { id: 'job-b', state: 'success' }]]) {
      expectNoReceipt({ reviewBatch: binding, reviewResults })
    }
    for (const id of badIds) {
      expectNoReceipt({ reviewBatch: binding, reviewResults: [released, { id, state: 'released' }] })
    }
  })
})

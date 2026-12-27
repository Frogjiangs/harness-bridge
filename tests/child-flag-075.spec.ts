import { expect, it } from 'vitest'
import { parseView, type BridgeView } from '../src/client/remote.ts'

const base: BridgeView = {
  sessionId: 'main', available: true, busy: false, model: '', provider: '',
  enabled: true, alias: '', connected: true, allowSend: true, jobs: [],
}
const job = { id: 'pending', state: 'uncertain', updatedAt: 1, needsReview: true }
const workerOf = { mainSessionId: 'main', state: 'active', pendingReviewJobId: job.id }

it('keeps both background activity values and accepts older views without the flag', () => {
  for (const flag of [{ backgroundActive: true }, { backgroundActive: false }, {}]) {
    const owner: BridgeView = { ...base, jobs: [{ ...job, ...flag }] }
    const worker: BridgeView = { ...base, sessionId: 'worker', workerOf: { ...workerOf, ...flag } }
    expect(parseView(owner, 'main').jobs[0]).toStrictEqual({ ...job, ...flag })
    expect(parseView(worker, 'worker').workerOf).toStrictEqual({ ...workerOf, ...flag })
  }
})

it('refuses malformed activity on any job or the worker pending review', () => {
  const invalid = expect.objectContaining({ code: 'harness-bridge/invalid-view' })
  for (const backgroundActive of ['false', 0, null, undefined]) {
    const jobs = [{ ...job, id: 'first', backgroundActive: false }, { ...job, backgroundActive }]
    const worker = { ...base, sessionId: 'worker', workerOf: { ...workerOf, backgroundActive } }
    expect(() => parseView({ ...base, jobs }, 'main')).toThrow(invalid)
    expect(() => parseView(worker, 'worker')).toThrow(invalid)
  }
})

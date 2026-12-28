/**
 * A07 acceptance: a heartbeat never resets the no-progress clock — not in the grading
 * (liveness.ts), not in the public event projection (safe-event.ts), and not through the
 * runner and job store that feed `bridge_status`, and the diagnostic report says so.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticReport } from '../../../src/diagnostics.ts'
import { DEFAULT_STALL_MS, classifyActivity } from '../../../src/liveness.ts'
import { Runner, type Backend } from '../../../src/runner.ts'
import { normalizeUpdate } from '../../../src/safe-event.ts'
import { JobStore } from '../../../src/store.ts'

const T0 = Date.UTC(2026, 11, 16, 3, 0, 0)
const SEC = 1_000

afterEach(() => {
  vi.useRealTimers()
})

describe('grading: heartbeats are not progress', () => {
  it('a running task with fresh heartbeats and writes but no output for over two minutes is stalled', () => {
    let s = { state: 'running', startedAt: T0, updatedAt: T0, lastProgressAt: T0, lastHeartbeatAt: T0 }
    for (let t = 5 * SEC; t <= DEFAULT_STALL_MS; t += 5 * SEC) {
      // Each keep-alive refreshes the heartbeat and the record's write time, never the progress time.
      s = { ...s, updatedAt: T0 + t, lastHeartbeatAt: T0 + t }
      expect(classifyActivity(s, T0 + t).kind, String(t)).toBe('running')
    }
    const stalled = classifyActivity({ ...s, lastHeartbeatAt: T0 + DEFAULT_STALL_MS + 1 }, T0 + DEFAULT_STALL_MS + 1)
    expect(stalled).toMatchObject({ kind: 'stalled', action: 'report' })
    expect(stalled.message).toContain('心跳正常只说明连接还在')
    // Real output restarts the clock.
    expect(classifyActivity({ ...s, lastProgressAt: T0 + DEFAULT_STALL_MS }, T0 + DEFAULT_STALL_MS + 1).kind).toBe('running')
  })

  it('a stalled task is reported as stuck, with copy that says heartbeats do not count', () => {
    const report = diagnosticReport({
      job: { id: 'SF-hb', state: 'running', activity: { kind: 'stalled', action: 'report', message: '已 2 分 1 秒没有实质进展' } },
      trace: { id: 'SF-hb', state: 'running', steps: [{ phase: 'queued', at: T0 }, { phase: 'running', at: T0 + 10 }] },
    })
    expect(report).toMatchObject({ stage: 'waiting-response', breakpoint: 'job', next: { action: 'check-dsh' } })
    expect(report.next.text).toContain('心跳不算进展')
  })
})

describe('events: keep-alive traffic never becomes progress', () => {
  it('usage telemetry and empty chunks are non-progress; status-only ACP updates are dropped', () => {
    expect(normalizeUpdate({ sessionUpdate: 'usage_update', used: 10, size: 100 })?.progress).toBe(false)
    expect(normalizeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })?.progress).toBe(false)
    for (const sessionUpdate of ['session_info_update', 'available_commands_update', 'current_mode_update',
      'config_option_update', 'plan', 'agent_thought_chunk', 'heartbeat', 'keepalive', 'ping']) {
      expect(normalizeUpdate({ sessionUpdate, content: { type: 'text', text: 'tick' } }), sessionUpdate).toBeUndefined()
    }
    expect(normalizeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '4471' } })).toEqual({
      type: 'agent_message_chunk', data: { contentType: 'text', chars: 4 }, progress: true,
    })
  })
})

describe('runner and store: the status a caller reads keeps the no-progress clock', () => {
  it('non-progress events refresh updatedAt but not the stall clock; a heartbeat event is not even recorded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
    const store = new JobStore(':memory:')
    let emit: Parameters<Backend['run']>[3] | undefined
    let finish: (() => void) | undefined
    const backend: Backend = {
      async acquire(session) { return session ?? 'hb-session' },
      run(_session, _text, _signal, e) {
        emit = e
        return new Promise(resolve => { finish = () => resolve({ stopReason: 'end_turn', text: 'done' }) })
      },
    }
    const runner = new Runner(store, 'hb', backend, { timeoutMs: 3_600_000, cancelMs: 1_000 })
    try {
      const { id } = runner.submit('hb-1', 'payload')
      for (let i = 0; i < 20 && emit === undefined; i++) await new Promise(setImmediate)
      expect(emit, 'backend.run was reached').toBeDefined()
      expect(runner.status(id).state).toBe('running')
      const seq = runner.status(id).lastSeq

      for (let t = 5 * SEC; t <= DEFAULT_STALL_MS; t += 5 * SEC) {
        vi.setSystemTime(T0 + t)
        emit!('usage', { used: t / SEC }, false)
        emit!('heartbeat', {}, true)
      }
      const atThreshold = runner.status(id)
      expect(atThreshold.activity.kind).toBe('running')
      expect(atThreshold.updatedAt).toBe(T0 + DEFAULT_STALL_MS)
      // 24 usage events landed; none of the 24 heartbeats did.
      expect(atThreshold.lastSeq - seq).toBe(DEFAULT_STALL_MS / (5 * SEC))
      expect(runner.events(id, seq, 100).every(e => e.type === 'usage')).toBe(true)

      vi.setSystemTime(T0 + DEFAULT_STALL_MS + 1)
      const stalled = runner.status(id)
      expect(stalled.activity).toMatchObject({ kind: 'stalled', action: 'report' })
      const report = diagnosticReport({ job: stalled })
      expect(report).toMatchObject({ stage: 'waiting-response', next: { action: 'check-dsh' } })
      expect(JSON.stringify(report)).not.toContain('payload')

      // Real output restarts the clock.
      emit!('text', { chars: 12 }, true)
      expect(runner.status(id).activity.kind).toBe('running')
    } finally {
      finish?.()
      await runner.stop()
      store.close()
    }
  })
})

import { describe, expect, it } from 'vitest'
import { parseAction, parseView, type BridgeView, type PanelAction } from '../src/client/remote.ts'
import { assertCommand } from '../src/commands.ts'

it('keeps disconnect-manual panel-only and discards unrelated fields', () => {
  const action = { kind: 'disconnect-manual' } satisfies PanelAction
  expect(parseAction({ ...action })).toStrictEqual(action)
  expect(parseAction({ ...action, sessionId: 'other', id: 'peer', allowSend: true, version: 3 }))
    .toStrictEqual(action)
  expect(() => assertCommand(action)).toThrow('BAD_COMMAND')
})

it('keeps the original disconnect command and the two existing panel actions distinct', () => {
  const disconnect = { kind: 'disconnect' }
  expect(() => assertCommand(disconnect)).not.toThrow()
  expect(parseAction(disconnect)).toStrictEqual({ kind: 'disconnect' })
  expect(parseAction({ kind: 'forgetDevice' })).toStrictEqual({ kind: 'forgetDevice' })
})

const base: BridgeView = {
  sessionId: 'main', available: true, busy: false, model: '', provider: '',
  enabled: true, alias: '', connected: false, allowSend: false, jobs: [],
}

it('清理旧记录必须由面板写明版本，不能作为连接器命令或普通撤销', () => {
  const request = { kind: 'clear-revoked', version: 8 } as const
  expect(parseAction({ ...request, sessionId: 'other' })).toEqual(request)
  for (const version of [undefined, '8', 1.5, 0, -1, Infinity]) {
    expect(() => parseAction({ ...request, version })).toThrow()
  }
  expect(() => assertCommand(request)).toThrow('BAD_COMMAND')
  const remember = { hasCompletedJob: true, eligible: true, needsRememberedArg: false }
  // Optional blocks fail closed without hiding unrelated job and stop controls.
  expect(parseView({ ...base, remember: { ...remember, cleanupPending: 'false' } }, base.sessionId)).toEqual(base)
  const valid = { ...remember, cleanupPending: true }
  expect(parseView({ ...base, remember: valid }, base.sessionId).remember).toEqual(valid)
})

describe('parseView · sessionLinks', () => {
  it('preserves older views without inferring links from a saved grant or a live connection', () => {
    for (const view of [
      base, { ...base, remembered: true },
      { ...base, connected: true, allowSend: true }, { ...base, connected: true, remembered: true },
    ]) {
      expect(parseView({ ...view }, base.sessionId)).toStrictEqual(view)
    }
  })

  const cases = [
    { connected: false, remembered: true, allowSend: true, sessionLinks: { manual: 'off', remembered: 'off' } },
    { connected: true, allowSend: false, sessionLinks: { manual: 'read', remembered: 'off' } },
    { connected: true, remembered: true, allowSend: true, sessionLinks: { manual: 'off', remembered: 'write' } },
    { connected: true, remembered: true, allowSend: false, sessionLinks: { manual: 'write', remembered: 'read' } },
  ] as const

  it.each(cases)('preserves both access levels for $sessionLinks in the requested session', fields => {
    const view: BridgeView = { ...base, ...fields }
    expect(parseView(structuredClone(view), base.sessionId)).toStrictEqual(view)
    expect(() => parseView(view, 'other')).toThrow('another session')
  })

  it.each(cases)('refuses a contradictory connected flag for $sessionLinks', fields => {
    const view = { ...base, ...fields, connected: !fields.connected }
    expect(() => parseView(view, base.sessionId)).toThrow(expect.objectContaining({ code: 'harness-bridge/invalid-view' }))
  })

  it('refuses malformed or incomplete links instead of reading them as an older view', () => {
    const invalid = expect.objectContaining({ code: 'harness-bridge/invalid-view' })
    for (const sessionLinks of [
      undefined, null, 'read', [], { manual: 'read' }, { remembered: 'read' },
      { manual: true, remembered: 'read' }, { manual: 'read', remembered: 1 },
      { manual: 'write', remembered: 'unknown' }, { manual: 'unknown', remembered: 'off' },
    ]) {
      expect(() => parseView({ ...base, connected: true, sessionLinks }, base.sessionId)).toThrow(invalid)
    }
  })
})

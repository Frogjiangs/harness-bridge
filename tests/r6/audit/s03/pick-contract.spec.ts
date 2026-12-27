/**
 * S03 pre-review probe (read-only, no source change).
 * T1: bridge_route.pick went from z.enum(['auto','go','ollama']) to a bounded string + isValidPick.
 *     h09/contract.spec.ts reports it as a breaking `constraint` row; this checks whether it is in
 *     fact a pure widening for existing callers (every old value still accepted).
 * T3: route names also pass the runner's event filter (runner.ts payload(): `route` / `active`),
 *     which read-only peers can read. Digits-only names (pairing-code / phone shaped) are accepted.
 */
import { describe, expect, it } from 'vitest'
import { isValidPick, isValidRouteName } from '../../../../src/protocol.ts'

describe('S03 bridge_route.pick', () => {
  it('T1: every value of the shipped enum is still a valid pick (semantic widening)', () => {
    for (const old of ['auto', 'go', 'ollama']) expect(isValidPick(old)).toBe(true)
  })

  it('T1/T3: official and secret-shaped names stay refused', () => {
    expect(isValidPick('official')).toBe(false)
    expect(isValidPick('sk-abc123')).toBe(false)
    expect(isValidPick('ghp_abc')).toBe(false)
  })

  it('T3 (fixed): digits-only names are refused as route names so they cannot reach read-only event payloads', () => {
    expect(isValidRouteName('123456')).toBe(false)
    expect(isValidRouteName('13800138000')).toBe(false)
    expect(isValidRouteName('138-0013-8000')).toBe(false)
    expect(isValidPick('123456')).toBe(false)
    expect(isValidRouteName('p-123456')).toBe(true)
  })
})

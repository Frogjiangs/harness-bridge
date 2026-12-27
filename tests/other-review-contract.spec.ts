import { describe, expect, it, vi } from 'vitest'
import { parseView, type BridgeView } from '../src/client/remote.ts'

function legacyView() {
  return {
    sessionId: 'here', available: true, busy: false, model: '', provider: '',
    enabled: true, alias: '', connected: false, allowSend: false, jobs: [],
    rememberVersion: 7,
    remember: {
      hasCompletedJob: false, eligible: false, needsRememberedArg: true,
      grant: {
        sessionId: 'other', sessionLabel: '另一会话', isCurrentSession: false,
        write: true, rememberedAt: 1234,
      },
    },
  } satisfies BridgeView
}

function readGrant(grant: unknown, extra: Record<string, unknown> = {}) {
  const view = legacyView()
  return parseView({ ...view, ...extra, remember: { ...view.remember, grant } }, view.sessionId)
}

function expectLegacyView(view: BridgeView) {
  expect(view.remember?.grant).toBeDefined()
  expect('pendingReviewCount' in (view.remember?.grant ?? {})).toBe(false)
  expect(view).toStrictEqual(legacyView())
}

const invalidCounts: [string, unknown][] = [
  ['0', 0],
  ['-1', -1],
  ['1.5', 1.5],
  ['MAX_SAFE_INTEGER + 1', Number.MAX_SAFE_INTEGER + 1],
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['字符串 "3"', '3'],
  ['布尔 true', true],
  ['布尔 false', false],
  ['null', null],
  ['undefined', undefined],
]

describe('parseView · remember.grant.pendingReviewCount', () => {
  it.each([1, 3, Number.MAX_SAFE_INTEGER])('透传另一会话的待核实数 %i', pendingReviewCount => {
    const base = legacyView()
    const view = readGrant({ ...base.remember.grant, pendingReviewCount })
    expect(view).toStrictEqual({
      ...base,
      remember: { ...base.remember, grant: { ...base.remember.grant, pendingReviewCount } },
    })
  })

  it('旧版未提供计数时保留原授权，不推断为零', () => {
    expectLegacyView(readGrant(legacyView().remember.grant))
  })

  it.each(invalidCounts)(
    '原始对象其余合法时仍丢弃无效计数 %s，保留授权和版本且不改写原对象',
    (_label, pendingReviewCount) => {
      const rawGrant = { ...legacyView().remember.grant, pendingReviewCount }
      const view = readGrant(rawGrant)
      expectLegacyView(view)
      expect(Object.hasOwn(rawGrant, 'pendingReviewCount')).toBe(true)
    },
  )

  it('丢弃坏计数时保留撤销与清理所需的全部字段', () => {
    const expected = {
      ...legacyView(),
      connected: true,
      sessionLinks: { manual: 'read', remembered: 'off' },
      remember: {
        ...legacyView().remember,
        cleanupPending: true,
        canReRemember: true,
        unverified: false,
        ineligibleReason: '需先清理残留授权',
        t3ConfigSnippet: 'connector --remembered',
      },
    } satisfies BridgeView
    const raw = {
      ...expected,
      remember: {
        ...expected.remember,
        grant: { ...expected.remember.grant, pendingReviewCount: 0 },
      },
    }
    const view = parseView(raw, expected.sessionId)
    expect(view.remember?.grant).toBeDefined()
    expect('pendingReviewCount' in (view.remember?.grant ?? {})).toBe(false)
    expect(view).toStrictEqual(expected)
  })

  it('省略可选字段的授权遇到坏计数时，仅丢弃 pendingReviewCount 且不凭空补 undefined 字段', () => {
    const base = legacyView()
    const minimalGrant = { sessionId: 'other', isCurrentSession: false, write: true }
    const view = readGrant({ ...minimalGrant, pendingReviewCount: 0 })
    expect('pendingReviewCount' in (view.remember?.grant ?? {})).toBe(false)
    expect(view).toStrictEqual({
      ...base,
      remember: { ...base.remember, grant: minimalGrant },
    })
  })

  it('因其他坏诊断字段进入重建路径时，仍保留有效待核实数', () => {
    const base = legacyView()
    const view = readGrant({ ...base.remember.grant, pendingReviewCount: 3 }, { totalJobs: -1 })
    expect('totalJobs' in view).toBe(false)
    expect(view).toStrictEqual({
      ...base,
      remember: { ...base.remember, grant: { ...base.remember.grant, pendingReviewCount: 3 } },
    })
  })

  it('同时存在其他坏诊断字段和坏待核实数时，一并丢弃且保留原授权', () => {
    const view = readGrant({ ...legacyView().remember.grant, pendingReviewCount: 0 }, { totalJobs: -1 })
    expect('totalJobs' in view).toBe(false)
    expectLegacyView(view)
  })

  it.each([0, 3])('授权含禁止泄露字段时即使带待核实数 %i 也整块丢弃 remember', pendingReviewCount => {
    const base = legacyView()
    const view = readGrant({ ...base.remember.grant, key: 'secret-key', pendingReviewCount })
    const { remember: _dropped, ...withoutRemember } = base
    expect('remember' in view).toBe(false)
    expect(view).toStrictEqual(withoutRemember)
  })

  it.each(['own', 'inherited'] as const)('不调用或保留返回正整数的 %s getter', source => {
    const get = vi.fn(() => 3)
    const grant = legacyView().remember.grant
    const target = source === 'own' ? grant : {}
    Object.defineProperty(target, 'pendingReviewCount', { enumerable: true, get })
    const view = readGrant(source === 'own' ? grant : Object.assign(Object.create(target), grant))
    expect(get).not.toHaveBeenCalled()
    expectLegacyView(view)
    expect((view.remember?.grant as Record<string, unknown> | undefined)?.pendingReviewCount).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
  })

  it('不调用或保留不可枚举的自有 getter', () => {
    const get = vi.fn(() => 3)
    const grant = legacyView().remember.grant
    Object.defineProperty(grant, 'pendingReviewCount', { enumerable: false, get })
    const view = readGrant(grant)
    expect(get).not.toHaveBeenCalled()
    expectLegacyView(view)
    expect((view.remember?.grant as Record<string, unknown> | undefined)?.pendingReviewCount).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
  })

  it('不接受原型链上继承的正整数 pendingReviewCount', () => {
    const grant = Object.assign(Object.create({ pendingReviewCount: 3 }), legacyView().remember.grant)
    const view = readGrant(grant)
    expectLegacyView(view)
    expect((view.remember?.grant as Record<string, unknown> | undefined)?.pendingReviewCount).toBeUndefined()
  })
})

/**
 * 0.2.20 · s07 attack suite — per-account quota view exits (N14 contract).
 * Copy into harness-bridge/tests/suites/audit/s07/ of a tree that carries accounts-0220.patch.
 * Each `it` asserts the SAFE behaviour; a failing case is a defect (see s07 report).
 * Fake account names only; no real subscription data.
 */
import {describe, expect, it} from 'vitest'
import {liveRoute} from '../../../../src/live-service.ts'

const INTERNAL = {
  account: 'acct-hash-9f3a77', providerRef: 'opencode-go-2', apiKey: 'sk-s07fake000000000000',
  baseURL: 'https://relay.internal.example/v1', endpointId: 'go-1', provider: 'vendor-internal-7781', model: 'flash-internal',
}
const raw = (o: Record<string, unknown> = {}) => ({
  route: 'go', group: 'go-main', label: '老板私密账号名', limit: 2, limitSource: 'learned', inFlight: 1,
  usable: true, autoNext: true, ...INTERNAL, ...o,
})
const view = (accounts: unknown[]) => ({ apiVersion: 1, pick: 'auto', meters: {}, accounts })

const READ_ONLY_KEYS = ['route', 'meter', 'limit', 'limitSource', 'inFlight', 'usable', 'autoNext']
const WRITE_KEYS = [...READ_ONLY_KEYS, 'group', 'label']

describe('s07 · 各账号剩余额度 · 出口白名单', () => {
  it('S07-A1 只读出口：每个账号条目只含数字与状态字段，group 若保留只能是序号，不能是真实组 ID', () => {
    const out = liveRoute(view([raw()]), { readOnly: true })
    expect(out.accounts).toHaveLength(1)
    for (const a of out.accounts!) {
      expect(Object.keys(a).filter(k => !READ_ONLY_KEYS.includes(k) && k !== 'group')).toEqual([])
      expect(a.group).not.toBe('go-main')
    }
  })

  it('S07-A2 只读出口：label 留空时宿主回退显示的 group ID 就是账号名，只读端不得看到', () => {
    // routing.ts: label = g.label.trim() || eps[0].label.trim() || g.id
    const out = liveRoute(view([raw({ group: 'zhangsan-private', label: 'zhangsan-private' })]), { readOnly: true })
    expect(JSON.stringify(out)).not.toContain('zhangsan-private')
  })

  it('S07-A3 读写/面板出口：只含白名单字段，内部编号、Key、baseURL、provider、model 一律不出', () => {
    const out = liveRoute(view([raw(), raw({ group: 'go-sub', label: '备用', autoNext: undefined })]), { readOnly: false })
    expect(out.accounts).toHaveLength(2)
    for (const a of out.accounts!) expect(Object.keys(a).filter(k => !WRITE_KEYS.includes(k))).toEqual([])
    const text = JSON.stringify(out)
    for (const v of Object.values(INTERNAL)) expect(text).not.toContain(v)
  })

  it('S07-A4 账号名清洗：本机路径、无协议 baseURL、其他协议 URL 不得作为名字放出', () => {
    const bad = [
      'C:/Users/someone/AppData/Local/keys',
      '\\\\fileserver\\keys\\go',
      '/root/.dsh/state/harness-bridge',
      'relay.internal.example.com/v1',
      'wss://relay.internal.example/v1',
      '10.0.3.7:8443/v1',
    ]
    const out = liveRoute(view(bad.map((label, i) => raw({ group: `g-${i}`, label, autoNext: undefined }))), { readOnly: false })
    const leaked = (out.accounts ?? []).filter(a => a.label !== undefined).map(a => a.label)
    expect(leaked).toEqual([])
  })

  it('S07-A5 只读出口：超量与畸形条目不放大（最多 32 项、非法项丢弃）', () => {
    const many = Array.from({ length: 40 }, (_, i) => raw({ group: `g-${i}`, autoNext: undefined }))
    const junk = [null, 7, 'x', { route: 'go' }, raw({ limit: -1 }), raw({ group: 'sk-abcdef' })]
    const out = liveRoute(view([...junk, ...many]), { readOnly: true })
    expect((out.accounts ?? []).length).toBeLessThanOrEqual(32)
    expect(JSON.stringify(out)).not.toContain('sk-abcdef')
  })
})

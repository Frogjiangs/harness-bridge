// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import {
  FULL_HOST_READY, T0, buttonNamed, enabledLiveView, hasButton, mountRealDock, openManage, press,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const sessionId = 'links-fallback-079'
const host = { ...FULL_HOST_READY, bridgeVersion: '0.4.72' }
const remember = { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false }
const granted = { ...remember, grant: { sessionId, isCurrentSession: true, write: true, rememberedAt: T0 } }
const revocations = [
  ['撤销记住本机', '确认撤销', 'forgetDevice'],
  ['停用并撤销全部授权', '确认停用', 'disable'],
]

// .72 重启后只靠已保存的授权连上，既没有手动连接名，也没有 sessionLinks。
const automatic = enabledLiveView({
  sessionId, host, alias: '', connected: true, remembered: true, allowSend: true, rememberVersion: 1, remember: granted,
})
const dual = enabledLiveView({
  sessionId, host: { ...FULL_HOST_READY, bridgeVersion: '0.4.79' },
  connected: true, remembered: true, allowSend: true, rememberVersion: 1,
  remember: { ...granted, needsRememberedArg: true },
  sessionLinks: { manual: 'read', remembered: 'write' },
})

async function open(initial: BridgeView, reply: BridgeView, refreshed = initial) {
  vi.useFakeTimers()
  let reads = 0
  const dock = await mountRealDock({
    sessionId,
    async respond(_sid, action) {
      if (action.kind !== 'read') return { ok: true, value: reply }
      return { ok: true, value: ++reads === 1 ? initial : refreshed }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await openManage(dialog)
  const click = (name: string) => press(buttonNamed(dialog, name))
  const writes = () => dock.calls.filter(call => call.action.kind !== 'read')
  return { dialog, click, writes }
}

it.each(revocations)('.72 自动连接只能在确认「%s」后撤权', async (entry, confirm, kind) => {
  const { dialog, click, writes } = await open(automatic, enabledLiveView({
    sessionId, host, alias: '', enabled: kind !== 'disable', remember, rememberVersion: 2,
  }))
  for (const name of ['断开连接', '断开手动配对', '撤销本机授权']) expect(hasButton(dialog, name)).toBe(false)
  await click(entry)
  expect(writes()).toEqual([])
  await click(confirm)
  expect(writes()).toEqual([{ sessionId, action: { kind } }])
})

it('旧宿主没有记住信息时，普通手动连接仍用 disconnect 断开', async () => {
  const manual = enabledLiveView({ sessionId, host, connected: true })
  const { click, writes } = await open(manual, { ...manual, connected: false })
  await click('断开连接')
  expect(writes()).toEqual([{ sessionId, action: { kind: 'disconnect' } }])
})

it.each(revocations)('手动连接先掉线，刷新后「%s」收到旧授权状态也不补发', async (entry, confirm, kind) => {
  const { dialog, click, writes } = await open(dual, automatic, {
    ...dual, remember: granted, sessionLinks: { manual: 'off', remembered: 'write' },
  })
  expect(hasButton(dialog, '断开手动配对')).toBe(true)
  await click('刷新状态')
  expect(hasButton(dialog, '断开手动配对')).toBe(false)
  expect(hasButton(dialog, '断开连接')).toBe(false)
  await click(entry)
  expect(writes()).toEqual([])
  await click(confirm)
  expect(writes()).toEqual([{ sessionId, action: { kind } }])
  expect(dialog.querySelector('.hb-feedback [role="alert"]')).not.toBeNull()
})

it('断开手动配对收到没有 sessionLinks 的正常旧回复，不报成功也不补发 disconnect', async () => {
  const { dialog, click, writes } = await open(dual, automatic)
  await click('断开手动配对')
  expect(writes()).toEqual([{ sessionId, action: { kind: 'disconnect-manual' } }])
  expect(dialog.querySelector('.hb-feedback [role="alert"]')).not.toBeNull()
  expect(hasButton(dialog, '断开连接')).toBe(false)
})

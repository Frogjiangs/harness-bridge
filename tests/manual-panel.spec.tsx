// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, hasButton, kvValue, mountRealDock, openManage, press, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const sessionId = 'manual-panel-079'
const read = { sessionId, action: { kind: 'read' } }
const disconnectManual = { sessionId, action: { kind: 'disconnect-manual' } }
const forget = { sessionId, action: { kind: 'forgetDevice' } }

function view(manual: 'off' | 'write', remembered: 'off' | 'read') {
  const hasGrant = remembered === 'read'
  return enabledLiveView({
    sessionId, connected: hasGrant || manual === 'write', remembered: hasGrant,
    // 双连时旧字段只反映记住连接的只读权限。
    allowSend: !hasGrant && manual === 'write',
    sessionLinks: { manual, remembered },
    rememberVersion: hasGrant ? 1 : 2,
    remember: {
      hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false,
      grant: hasGrant ? { sessionId, isCurrentSession: true, write: false, rememberedAt: T0 } : undefined,
    },
  })
}

async function open(initial: BridgeView, reply: BridgeView | Error) {
  vi.useFakeTimers()
  const dock = await mountRealDock({
    sessionId,
    async respond(_sessionId, action) {
      if (action.kind === 'read') return { ok: true, value: initial }
      if (reply instanceof Error) return { ok: false, error: reply }
      return { ok: true, value: reply }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  await openManage(dialog)
  const button = (name: string) => buttonNamed(dialog, name)
  const feedback = () => textOf(dialog.querySelector('.hb-feedback')!)
  return { dock, dialog, button, feedback }
}

it('仅记住本机在连时没有一键断开，取消撤销不发请求，确认后只撤销记住本机', async () => {
  const { dock, dialog, button, feedback } = await open(view('off', 'read'), view('off', 'off'))
  expect(hasButton(dialog, '断开连接')).toBe(false)
  expect(hasButton(dialog, '断开手动配对')).toBe(false)
  await press(button('撤销记住本机'))
  expect(button('确认撤销').disabled).toBe(false)
  expect(dock.calls).toEqual([read])
  await press(button('取消'))
  expect(hasButton(dialog, '确认撤销')).toBe(false)
  expect(dock.calls).toEqual([read])
  await press(button('撤销记住本机'))
  expect(dock.calls).toEqual([read])
  await press(button('确认撤销'))
  expect(dock.calls).toEqual([read, forget])
  expect(feedback()).toContain('已撤销记住本机')
  expect(textOf(dock.trigger())).not.toContain('已记住本机')
  expect(hasButton(dialog, '撤销记住本机')).toBe(false)
})

it('双连时分清手动可发单和记住只读，状态栏和空任务提示不把 T3 说成只读', async () => {
  const dual = view('write', 'read')
  const { dialog } = await open(dual, dual)
  expect(kvValue(dialog, '记住权限')).toContain('只能查看')
  expect(textOf(dialog)).toMatch(/手动(?:配对|连接)?[^。；，]{0,12}可(?:以)?(?:发单|发送|派任务)/)
  expect(textOf(dialog.querySelector('.hb-status')!)).not.toMatch(/已连接 T3\s*·\s*只能查看/)
  expect(textOf(dialog)).not.toMatch(/当前连接只能查看|T3\s*(?:只能查看|不能发单)/)
})

it('断开手动配对后记住连接仍在，面板确认成功并保留撤销入口', async () => {
  const { dock, dialog, button, feedback } = await open(view('write', 'read'), view('off', 'read'))
  expect(hasButton(dialog, '断开连接')).toBe(false)
  await press(button('断开手动配对'))
  expect(dock.calls).toEqual([read, disconnectManual])
  expect(feedback()).not.toMatch(/断开手动配对：|结果未确认|已断开 T3 连接/)
  expect(dialog.querySelector('.hb-feedback .hb-tone--ok')).not.toBeNull()
  expect(textOf(dock.trigger())).toContain('已连接')
  await openManage(dialog)
  expect(hasButton(dialog, '断开手动配对')).toBe(false)
  expect(hasButton(dialog, '断开连接')).toBe(false)
  expect(button('撤销记住本机').disabled).toBe(false)
})

it('宿主拒绝断开手动配对时不退回旧 disconnect，也不撤销记住本机', async () => {
  const { dock, dialog, button } = await open(view('write', 'read'), new Error('UNKNOWN_ACTION'))
  await press(button('断开手动配对'))
  expect(dock.calls).toEqual([read, disconnectManual])
  expect(dialog.querySelector('.hb-feedback [role="alert"]')).not.toBeNull()
})

it('双连时确认撤销记住本机后，成功提示说明手动配对仍在', async () => {
  const { dock, dialog, button, feedback } = await open(view('write', 'read'), view('write', 'off'))
  await press(button('撤销记住本机'))
  expect(dock.calls).toEqual([read])
  await press(button('确认撤销'))
  expect(dock.calls).toEqual([read, forget])
  expect(feedback()).toContain('已撤销记住本机')
  expect(feedback()).toMatch(/手动配对[^。]*(?:仍|还|继续|保留|不受影响|未断开|没断开)|(?:保留|不影响)[^。]*手动配对/)
  expect(textOf(dock.trigger())).toContain('已连接')
  expect(textOf(dock.trigger())).not.toContain('已记住本机')
  expect(hasButton(dialog, '撤销记住本机')).toBe(false)
})

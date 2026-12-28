// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, liveView, mountRealDock, openManage, press, textOf,
} from './suites/first-run/harness.tsx'

afterEach(() => { vi.useRealTimers() })

const A = 'session-A-081'
const B = 'session-B-081'

it.each([
  { result: '停用回执', owner: A },
  { result: '清理失败后刷新', owner: A },
  { result: '停用回执', owner: B },
])('A 停用后，$result 显示授权仍属 $owner，只能直接撤销 A 自己的残留记录', async ({ result, owner }) => {
  vi.useFakeTimers()
  const remember = { hasCompletedJob: true, eligible: true, needsRememberedArg: false }
  const grant = { sessionId: A, isCurrentSession: true, write: false, rememberedAt: T0 }
  let state = enabledLiveView({
    sessionId: A, alias: '', connected: true, remembered: true, rememberVersion: 1,
    sessionLinks: { manual: 'off', remembered: 'read' }, remember: { ...remember, grant },
  })
  const dock = await mountRealDock({
    sessionId: A,
    async respond(_sessionId, action) {
      if (action.kind === 'disable') {
        // 连接已关闭。文件被占用时 A 的记录还在，换绑时磁盘上只有 B 的记录。
        state = liveView({
          sessionId: A, enabled: false, remembered: false, rememberVersion: owner === A ? 1 : 2,
          remember: {
            ...remember, needsRememberedArg: true,
            grant: owner === A ? grant : { ...grant, sessionId: B, isCurrentSession: false, rememberedAt: T0 + 1000 },
          },
        })
        if (result === '清理失败后刷新') return { ok: false, error: new Error('DEVICE_CLEANUP_FAILED') }
      } else if (action.kind === 'forgetDevice') {
        state = liveView({ sessionId: A, enabled: false, remembered: false, remember, rememberVersion: 2 })
      } else if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: state }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  const button = (name: string) => buttonNamed(dialog, name)
  const writes = () => dock.calls.filter(call => call.action.kind !== 'read')
  const disable = { sessionId: A, action: { kind: 'disable' } }

  await openManage(dialog)
  await press(button('停用并撤销全部授权'))
  await press(button('确认停用'))
  if (result === '清理失败后刷新') await press(button('刷新状态'))
  expect(writes()).toEqual([disable])
  expect(hasButton(dialog, '启用桥接')).toBe(true)
  expect(textOf(dialog)).not.toContain('已停用桥接并撤销本机授权')

  if (owner === B) {
    expect(textOf(dialog)).toContain(B)
    expect(hasButton(dialog, '撤销记住本机')).toBe(false)
    expect(hasButton(dialog, '确认撤销')).toBe(false)
    return
  }

  expect(button('撤销记住本机').disabled).toBe(false)
  await press(button('撤销记住本机'))
  expect(writes()).toEqual([disable])
  expect(button('确认撤销').disabled).toBe(false)
  await press(button('确认撤销'))
  expect(writes()).toEqual([disable, { sessionId: A, action: { kind: 'forgetDevice' } }])
  expect(hasButton(dialog, '启用桥接')).toBe(true)
  expect(hasButton(dialog, '撤销记住本机')).toBe(false)
  expect(hasButton(dialog, '确认撤销')).toBe(false)
  expect(textOf(dialog)).toContain('已撤销记住本机')
})

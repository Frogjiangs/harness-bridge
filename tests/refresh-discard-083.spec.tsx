// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, liveView, mountRealDock, openManage, press,
  settleMicrotasks, textOf, type MountedDock, type RemoteResponder,
} from './r6/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>

const SESSION_ID = 'refresh-discard-session-083'
const readCall = { sessionId: SESSION_ID, action: { kind: 'read' as const } }

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function setVisibility(
  spy: { mockReturnValue(value: DocumentVisibilityState): unknown },
  state: DocumentVisibilityState,
): Promise<void> {
  spy.mockReturnValue(state)
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await settleMicrotasks()
  })
}

function triggerLabel(dock: MountedDock): string {
  return textOf(dock.trigger().querySelector('.hb-open-text') ?? dock.trigger())
}

function statusChipText(scope: ParentNode): string {
  const chip = scope.querySelector('.hb-status .hb-chip')
  if (!(chip instanceof HTMLElement)) throw new Error('未找到状态 chip .hb-status .hb-chip')
  return textOf(chip)
}

function assertNoFlashError(dock: MountedDock): void {
  const dlg = dock.dialog()
  expect(textOf(dlg)).not.toContain('刷新失败')
  expect(textOf(dlg)).not.toContain('本次读取已结束')
  expect(dlg.querySelector('[role="alert"]')).toBeNull()
  expect(statusChipText(dlg)).not.toBe('连接未确认')
  expect(triggerLabel(dock)).not.toBe('桥接 · 状态未确认')
}

function assertReadFailureShown(dock: MountedDock, expectedDetail?: string): void {
  const dlg = dock.dialog()
  const alert = dlg.querySelector('[role="alert"]')
  expect(alert).not.toBeNull()
  if (alert === null) throw new Error('未找到 role="alert" 元素')
  expect(textOf(alert)).toContain('刷新失败')
  if (expectedDetail !== undefined) expect(textOf(alert)).toContain(expectedDetail)
  expect(statusChipText(dlg)).toBe('连接未确认')
  expect(triggerLabel(dock)).toBe('桥接 · 状态未确认')
}

describe('0.4.83 切走切回作废旧读与手动刷新错误处理', () => {
  describe('1. 切走切回中间态不闪报错', () => {
    it.each(['resolve', 'reject'] as const)(
      '切回发起替代新读期间不闪错、再点刷新复用在途新读，晚回旧读 %s 均不覆盖界面或弹错',
      async lateOutcome => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        visibility.mockReturnValue('visible')
        const initial = enabledLiveView({ sessionId: SESSION_ID, connected: false })
        const updated = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
        const slowRead = Promise.withResolvers<Reply>()
        const freshRead = Promise.withResolvers<Reply>()
        let reads = 0
        const dock = await mountRealDock({
          sessionId: SESSION_ID,
          async respond(sessionId, action) {
            if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
            switch (++reads) {
              case 1: return { ok: true, value: initial }
              case 2: return slowRead.promise
              case 3: return freshRead.promise
              default: throw new Error('意外的第 ' + reads + ' 次读取')
            }
          },
        })
        onTestFinished(async () => {
          await dock.dispose()
          slowRead.resolve({ ok: true, value: initial })
          freshRead.resolve({ ok: true, value: updated })
        })

        await dock.openModal()
        expect(dock.calls).toEqual([readCall])
        expect(statusChipText(dock.dialog())).toBe('未配对')
        expect(triggerLabel(dock)).toBe('桥接 · 等待配对')

        await press(buttonNamed(dock.dialog(), '刷新状态'))
        expect(dock.calls).toEqual([readCall, readCall])

        await setVisibility(visibility, 'hidden')
        expect(dock.calls).toEqual([readCall, readCall])

        await setVisibility(visibility, 'visible')
        expect(dock.calls).toEqual([readCall, readCall, readCall])
        assertNoFlashError(dock)
        expect(statusChipText(dock.dialog())).toBe('未配对')
        expect(triggerLabel(dock)).toBe('桥接 · 等待配对')

        // freshRead 仍在途时再点 ↻，应复用在途新读，不发起第 4 次 RPC。
        await press(buttonNamed(dock.dialog(), '刷新状态'))
        expect(dock.calls).toEqual([readCall, readCall, readCall])
        assertNoFlashError(dock)

        await act(async () => {
          freshRead.resolve({ ok: true, value: updated })
          await settleMicrotasks()
        })
        expect(statusChipText(dock.dialog())).toBe('已连接 T3 · 可发单')
        expect(triggerLabel(dock)).toBe('桥接 · 已连接')
        assertNoFlashError(dock)

        await act(async () => {
          if (lateOutcome === 'resolve') slowRead.resolve({ ok: true, value: initial })
          else slowRead.reject(new Error('HOST_NOT_LOADED'))
          await settleMicrotasks()
        })
        expect(dock.calls).toEqual([readCall, readCall, readCall])
        expect(statusChipText(dock.dialog())).toBe('已连接 T3 · 可发单')
        expect(triggerLabel(dock)).toBe('桥接 · 已连接')
        assertNoFlashError(dock)
      },
    )
  })

  describe('2. 切走切回后，替代新读本身真正失败或 15s 超时仍正常报错', () => {
    it('中间态无闪错，待替代新读返回 HOST_NOT_LOADED 后正常渲染刷新失败与状态未确认', async () => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      visibility.mockReturnValue('visible')
      const initial = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
      const slowRead = Promise.withResolvers<Reply>()
      const freshRead = Promise.withResolvers<Reply>()
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(sessionId, action) {
          if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          switch (++reads) {
            case 1: return { ok: true, value: initial }
            case 2: return slowRead.promise
            case 3: return freshRead.promise
            default: throw new Error('意外的第 ' + reads + ' 次读取')
          }
        },
      })
      onTestFinished(async () => {
        await dock.dispose()
        slowRead.resolve({ ok: true, value: initial })
        freshRead.resolve({ ok: true, value: initial })
      })

      await dock.openModal()
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toEqual([readCall, readCall])

      await setVisibility(visibility, 'hidden')
      await setVisibility(visibility, 'visible')
      expect(dock.calls).toEqual([readCall, readCall, readCall])
      assertNoFlashError(dock)

      await act(async () => {
        freshRead.resolve({ ok: false, error: new Error('HOST_NOT_LOADED') })
        await settleMicrotasks()
      })
      expect(dock.calls).toEqual([readCall, readCall, readCall])
      assertReadFailureShown(dock, '桥接插件没在运行')
    })

    it('中间态无闪错，被放弃旧读不提前超时，替代新读推进 15,000ms 超时后正常报错', async () => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      visibility.mockReturnValue('visible')
      const initial = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
      const slowRead = Promise.withResolvers<Reply>()
      const freshRead = Promise.withResolvers<Reply>()
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(sessionId, action) {
          if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          switch (++reads) {
            case 1: return { ok: true, value: initial }
            case 2: return slowRead.promise
            case 3: return freshRead.promise
            default: throw new Error('意外的第 ' + reads + ' 次读取')
          }
        },
      })
      onTestFinished(async () => {
        await dock.dispose()
        slowRead.resolve({ ok: true, value: initial })
        freshRead.resolve({ ok: true, value: initial })
      })

      await dock.openModal()
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toEqual([readCall, readCall])

      // 旧读已挂起 5 秒后切走切回，旧超时器应被清除，新读独立计时 15 秒。
      await advance(5_000)
      await setVisibility(visibility, 'hidden')
      await setVisibility(visibility, 'visible')
      expect(dock.calls).toEqual([readCall, readCall, readCall])
      assertNoFlashError(dock)

      await advance(10_000)
      expect(dock.calls).toEqual([readCall, readCall, readCall])
      assertNoFlashError(dock)

      await advance(5_000)
      expect(dock.calls).toEqual([readCall, readCall, readCall])
      assertReadFailureShown(dock, '等了 15 秒')
    })
  })

  describe('3. 手动刷新真正失败仍正常提示（含防误吞边界）', () => {
    const manualFailureCases: ReadonlyArray<{
      label: string
      failRead: () => Promise<Reply>
      expectedDetail?: string
    }> = [
      {
        label: 'HOST_NOT_LOADED',
        failRead: async () => ({ ok: false, error: new Error('HOST_NOT_LOADED') }),
        expectedDetail: '桥接插件没在运行',
      },
      {
        label: 'IPC 断开错误',
        failRead: async () => { throw new Error('IPC channel disconnected') },
        expectedDetail: 'IPC channel disconnected',
      },
      {
        label: '远端伪造字面文案「本次读取已结束。」',
        failRead: async () => ({ ok: false, error: new Error('本次读取已结束。') }),
        expectedDetail: '本次读取已结束',
      },
      {
        label: '远端伪造纯对象 { code: harness-bridge/read-discarded, message: 本次读取已结束。 }',
        failRead: async () => ({
          ok: false,
          error: { code: 'harness-bridge/read-discarded', message: '本次读取已结束。' },
        }),
      },
      {
        label: '远端伪造带 code 的 Error(本次读取已结束。)',
        failRead: async () => ({
          ok: false,
          error: Object.assign(new Error('本次读取已结束。'), { code: 'harness-bridge/read-discarded' }),
        }),
        expectedDetail: '本次读取已结束',
      },
    ]

    it.each(manualFailureCases)('无切走切回时，手动刷新返回 $label 仍显示刷新失败与 role="alert"', async ({ failRead, expectedDetail }) => {
      const initial = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(sessionId, action) {
          if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          return ++reads === 1 ? { ok: true, value: initial } : failRead()
        },
      })
      onTestFinished(() => dock.dispose())

      await dock.openModal()
      expect(dock.calls).toEqual([readCall])

      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toEqual([readCall, readCall])
      assertReadFailureShown(dock, expectedDetail)
    })

    it('无切走切回时，手动刷新 15s 超时仍显示刷新失败与 role="alert"', async () => {
      const initial = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
      const hangingRead = Promise.withResolvers<Reply>()
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(sessionId, action) {
          if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          return ++reads === 1 ? { ok: true, value: initial } : hangingRead.promise
        },
      })
      onTestFinished(async () => {
        await dock.dispose()
        hangingRead.resolve({ ok: true, value: initial })
      })

      await dock.openModal()
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toEqual([readCall, readCall])

      await advance(14_999)
      assertNoFlashError(dock)

      await advance(1)
      expect(dock.calls).toEqual([readCall, readCall])
      assertReadFailureShown(dock, '等了 15 秒')
    })

    const directSpoofCases: ReadonlyArray<{ label: string; makeError: () => unknown }> = [
      {
        label: 'Error 字面文案「本次读取已结束。」',
        makeError: () => new Error('本次读取已结束。'),
      },
      {
        label: '伪造对象 { code: harness-bridge/read-discarded, message: 本次读取已结束。 }',
        makeError: () => ({ code: 'harness-bridge/read-discarded', message: '本次读取已结束。' }),
      },
      {
        label: '带伪造 code 的 Error 实例',
        makeError: () => Object.assign(new Error('本次读取已结束。'), { code: 'harness-bridge/read-discarded' }),
      },
    ]

    it.each(directSpoofCases)(
      'BridgePanel.send 直接拒绝为 $label 时不误吞，仍渲染刷新失败与 role="alert"',
      async ({ makeError }) => {
        const container = document.createElement('div')
        document.body.append(container)
        const root = createRoot(container)
        onTestFinished(async () => {
          await act(async () => {
            root.unmount()
            await settleMicrotasks()
          })
          container.remove()
        })

        const send = vi.fn(async (_action: PanelAction): Promise<BridgeView> => {
          throw makeError()
        })
        await act(async () => {
          root.render(
            <BridgePanel
              view={enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })}
              send={send}
              close={() => {}}
            />,
          )
          await settleMicrotasks()
        })

        await press(buttonNamed(container, '刷新状态'))
        expect(send).toHaveBeenCalledTimes(1)
        const alert = container.querySelector('[role="alert"]')
        expect(alert).not.toBeNull()
        if (alert === null) throw new Error('未找到 role="alert" 元素')
        expect(textOf(alert)).toContain('刷新失败')
        expect(textOf(alert)).toContain('本次读取已结束')
        expect(statusChipText(container)).toBe('连接未确认')
      },
    )
  })

  describe('4. 写操作打断手动刷新保持原行为', () => {
    it.each(['disconnect', 'disable'] as const)(
      '(a) 已连接会话手动刷新挂起时立即触发 %s，写操作立刻发出且进行中不闪刷新失败，写完成后晚回旧读不覆盖',
      async writeKind => {
        const connected = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
        const afterWrite = writeKind === 'disconnect'
          ? enabledLiveView({ sessionId: SESSION_ID, connected: false, allowSend: false })
          : liveView({ sessionId: SESSION_ID })
        const slowRead = Promise.withResolvers<Reply>()
        const writeReply = Promise.withResolvers<Reply>()
        let reads = 0
        const dock = await mountRealDock({
          sessionId: SESSION_ID,
          async respond(sessionId, action) {
            if (sessionId !== SESSION_ID) throw new Error('非预期会话 ' + sessionId)
            if (action.kind === 'read') {
              switch (++reads) {
                case 1: return { ok: true, value: connected }
                case 2: return slowRead.promise
                default: throw new Error('意外的第 ' + reads + ' 次读取')
              }
            }
            if (action.kind === writeKind) return writeReply.promise
            throw new Error('非预期操作 ' + action.kind)
          },
        })
        onTestFinished(async () => {
          await dock.dispose()
          slowRead.resolve({ ok: true, value: connected })
          writeReply.resolve({ ok: true, value: afterWrite })
        })

        await dock.openModal()
        expect(statusChipText(dock.dialog())).toBe('已连接 T3 · 可发单')
        expect(triggerLabel(dock)).toBe('桥接 · 已连接')

        await press(buttonNamed(dock.dialog(), '刷新状态'))
        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read'])

        await openManage(dock.dialog())
        if (writeKind === 'disconnect') {
          await press(buttonNamed(dock.dialog(), '断开连接'))
        } else {
          await press(buttonNamed(dock.dialog(), '停用桥接'))
          await press(buttonNamed(dock.dialog(), '确认停用'))
        }

        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', writeKind])
        expect(textOf(dock.dialog())).toContain(writeKind === 'disconnect' ? '正在断开 T3 连接…' : '正在停用桥接…')
        assertNoFlashError(dock)

        await act(async () => {
          writeReply.resolve({ ok: true, value: afterWrite })
          await settleMicrotasks()
        })
        const expectedChip = writeKind === 'disconnect' ? '当前已断开 · 已手动断开' : '未连接'
        const expectedTrigger = writeKind === 'disconnect' ? '桥接 · 等待配对' : '桥接'
        const expectedNotice = writeKind === 'disconnect' ? '已断开 T3 连接' : '已停用桥接'
        expect(statusChipText(dock.dialog())).toBe(expectedChip)
        expect(triggerLabel(dock)).toBe(expectedTrigger)
        expect(textOf(dock.dialog())).toContain(expectedNotice)
        assertNoFlashError(dock)

        await act(async () => {
          slowRead.resolve({ ok: true, value: connected })
          await settleMicrotasks()
        })
        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', writeKind])
        expect(statusChipText(dock.dialog())).toBe(expectedChip)
        expect(triggerLabel(dock)).toBe(expectedTrigger)
        expect(textOf(dock.dialog())).toContain(expectedNotice)
        assertNoFlashError(dock)
      },
    )

    it.each(['disconnect', 'disable'] as const)(
      '(b) 点刷新后切走切回（新读挂起）立即发起 %s，全程不闪「本次读取已结束」且写结果正常落盘显示',
      async writeKind => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        visibility.mockReturnValue('visible')
        const connected = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
        const afterWrite = writeKind === 'disconnect'
          ? enabledLiveView({ sessionId: SESSION_ID, connected: false, allowSend: false })
          : liveView({ sessionId: SESSION_ID })
        const slowRead = Promise.withResolvers<Reply>()
        const freshRead = Promise.withResolvers<Reply>()
        const writeReply = Promise.withResolvers<Reply>()
        let reads = 0
        const dock = await mountRealDock({
          sessionId: SESSION_ID,
          async respond(sessionId, action) {
            if (sessionId !== SESSION_ID) throw new Error('非预期会话 ' + sessionId)
            if (action.kind === 'read') {
              switch (++reads) {
                case 1: return { ok: true, value: connected }
                case 2: return slowRead.promise
                case 3: return freshRead.promise
                default: throw new Error('意外的第 ' + reads + ' 次读取')
              }
            }
            if (action.kind === writeKind) return writeReply.promise
            throw new Error('非预期操作 ' + action.kind)
          },
        })
        onTestFinished(async () => {
          await dock.dispose()
          slowRead.resolve({ ok: true, value: connected })
          freshRead.resolve({ ok: true, value: connected })
          writeReply.resolve({ ok: true, value: afterWrite })
        })

        await dock.openModal()
        await press(buttonNamed(dock.dialog(), '刷新状态'))
        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read'])

        await setVisibility(visibility, 'hidden')
        await setVisibility(visibility, 'visible')
        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', 'read'])
        assertNoFlashError(dock)

        await openManage(dock.dialog())
        if (writeKind === 'disconnect') {
          await press(buttonNamed(dock.dialog(), '断开连接'))
        } else {
          await press(buttonNamed(dock.dialog(), '停用桥接'))
          await press(buttonNamed(dock.dialog(), '确认停用'))
        }

        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', 'read', writeKind])
        expect(textOf(dock.dialog())).toContain(writeKind === 'disconnect' ? '正在断开 T3 连接…' : '正在停用桥接…')
        assertNoFlashError(dock)

        await act(async () => {
          writeReply.resolve({ ok: true, value: afterWrite })
          await settleMicrotasks()
        })
        const expectedChip = writeKind === 'disconnect' ? '当前已断开 · 已手动断开' : '未连接'
        const expectedTrigger = writeKind === 'disconnect' ? '桥接 · 等待配对' : '桥接'
        const expectedNotice = writeKind === 'disconnect' ? '已断开 T3 连接' : '已停用桥接'
        expect(statusChipText(dock.dialog())).toBe(expectedChip)
        expect(triggerLabel(dock)).toBe(expectedTrigger)
        expect(textOf(dock.dialog())).toContain(expectedNotice)
        assertNoFlashError(dock)

        await act(async () => {
          freshRead.resolve({ ok: true, value: connected })
          slowRead.reject(new Error('HOST_NOT_LOADED'))
          await settleMicrotasks()
        })
        expect(dock.calls.map(c => c.action.kind)).toEqual(['read', 'read', 'read', writeKind])
        expect(statusChipText(dock.dialog())).toBe(expectedChip)
        expect(triggerLabel(dock)).toBe(expectedTrigger)
        expect(textOf(dock.dialog())).toContain(expectedNotice)
        assertNoFlashError(dock)
      },
    )
  })
})

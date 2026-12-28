// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, openManage, press,
  settleMicrotasks, textOf, type MountedDock, type RemoteResponder,
} from './suites/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>
type WriteKind = 'disconnect' | 'disable' | 'forgetDevice'

const SESSION_ID = 'write-abort-copy-session-084'
const SETTINGS_SESSION_ID = 'settings-write-abort-084'
const WRITE_KINDS: readonly WriteKind[] = ['disconnect', 'disable', 'forgetDevice']

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function viewForWrite(kind: WriteKind): BridgeView {
  if (kind === 'forgetDevice') {
    return enabledLiveView({
      sessionId: SESSION_ID,
      connected: true,
      allowSend: true,
      remembered: true,
      remember: {
        grant: {
          sessionId: SESSION_ID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0 - 60_000,
        },
        hasCompletedJob: true,
        eligible: true,
        needsRememberedArg: false,
      },
    })
  }
  return enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
}

async function triggerWrite(dlg: HTMLDialogElement, kind: WriteKind): Promise<void> {
  await openManage(dlg)
  if (kind === 'disconnect') {
    await press(buttonNamed(dlg, '断开连接'))
    return
  }
  if (kind === 'disable') {
    await press(buttonNamed(dlg, '停用桥接'))
    await press(buttonNamed(dlg, '确认停用'))
    return
  }
  await press(buttonNamed(dlg, '撤销记住本机'))
  await press(buttonNamed(dlg, '确认撤销'))
}

function requireAlert(scope: ParentNode): HTMLElement {
  const alerts = [...scope.querySelectorAll<HTMLElement>('[role="alert"]')]
  expect(alerts).toHaveLength(1)
  const alert = alerts[0]
  if (alert === undefined) throw new Error('未找到 role="alert" 元素')
  return alert
}

function triggerLabel(dock: MountedDock): string {
  return textOf(dock.trigger().querySelector('.hb-open-text') ?? dock.trigger())
}

function statusChipText(scope: ParentNode): string {
  const chip = scope.querySelector('.hb-status .hb-chip')
  if (!(chip instanceof HTMLElement)) throw new Error('未找到状态 chip .hb-status .hb-chip')
  return textOf(chip)
}

function assertAbortedWriteCopy(dock: MountedDock): void {
  const dlg = dock.dialog()
  const alert = requireAlert(dlg)
  const alertText = textOf(alert)
  const dlgText = textOf(dlg)
  expect(alertText).toContain('结果未确认，请刷新核对')
  expect(dlgText).not.toMatch(/was aborted/i)
  expect(dlgText).not.toContain('Remote invocation')
  expect(dlgText).not.toContain('gateway/cancelled')
  expect(dlgText).not.toContain('AbortError')
}

async function mountPanelAndRunWrite(
  kind: WriteKind,
  failWrite: () => Promise<Reply>,
): Promise<MountedDock> {
  const initial = viewForWrite(kind)
  const dock = await mountRealDock({
    sessionId: SESSION_ID,
    async respond(sessionId, action) {
      if (sessionId !== SESSION_ID) throw new Error('非预期会话 ' + sessionId)
      if (action.kind === 'read') return { ok: true, value: initial }
      if (action.kind === kind) return failWrite()
      throw new Error('非预期操作 ' + action.kind)
    },
  })
  onTestFinished(() => dock.dispose())

  await dock.openModal()
  await triggerWrite(dock.dialog(), kind)
  expect(dock.calls).toEqual([
    { sessionId: SESSION_ID, action: { kind: 'read' } },
    { sessionId: SESSION_ID, action: { kind } },
  ])
  return dock
}

async function mountSettingsAndSave(failSave: () => Promise<Reply>) {
  const initial: Reply = {
    ok: true,
    value: enabledLiveView({
      sessionId: SETTINGS_SESSION_ID,
      connected: true,
      allowSend: true,
      parallel: { enabled: true, max: 2, running: 0, queued: 0 },
    }),
  }
  const host = await mountRealDock({
    async respond(sessionId, action) {
      if (sessionId !== SETTINGS_SESSION_ID) throw new Error('非预期会话 ' + sessionId)
      if (action.kind === 'read') return initial
      if (action.kind === 'parallel') return failSave()
      throw new Error('非预期操作 ' + action.kind)
    },
  })
  onTestFinished(() => host.dispose())

  const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')
  const settings = host.registrations.find(r => r.def.name === 'settings.section')
  if (dock === undefined || settings === undefined) {
    throw new Error('client/index.tsx 未注册 conversation.input.right 或 settings.section')
  }

  await act(async () => {
    host.root.render(<>
      <dock.Component {...dock.def.inject(SETTINGS_SESSION_ID)} />
      <settings.Component {...settings.def.inject('')} />
    </>)
    await settleMicrotasks()
  })

  expect(host.calls).toContainEqual({ sessionId: SETTINGS_SESSION_ID, action: { kind: 'read' } })
  const live = host.container.querySelector<HTMLElement>('[data-hb="settings-live"]')
  if (live === null) throw new Error('未找到设置页容器 [data-hb="settings-live"]')
  const toggle = live.querySelector<HTMLInputElement>('input[role="switch"]')
  if (toggle === null) throw new Error('未找到并行开关 input[role="switch"]')

  await press(toggle)
  const writes = host.calls.filter(c => c.action.kind !== 'read')
  expect(writes).toEqual([
    { sessionId: SETTINGS_SESSION_ID, action: { kind: 'parallel', enabled: false, max: 2 } },
  ])
  return { live, toggle }
}

describe('0.4.84 写操作中止/取消错误中文收敛与设置页去重', () => {
  describe('1. 面板写操作收到 gateway/cancelled 取消错误', () => {
    it.each(WRITE_KINDS)(
      '%s 收到 gateway/cancelled + Remote invocation was aborted 时仅展示中文提示',
      async kind => {
        const dock = await mountPanelAndRunWrite(kind, async () => {
          throw Object.assign(
            new Error('client api: Remote invocation "harnessBridge/request" was aborted'),
            { code: 'gateway/cancelled' },
          )
        })
        assertAbortedWriteCopy(dock)
      },
    )
  })

  describe('2. 面板写操作收到标准 DOMException(AbortError)', () => {
    it.each(WRITE_KINDS)(
      '%s 收到 DOMException("The operation was aborted.", "AbortError") 时仅展示中文提示',
      async kind => {
        const dock = await mountPanelAndRunWrite(kind, async () => {
          throw new DOMException('The operation was aborted.', 'AbortError')
        })
        assertAbortedWriteCopy(dock)
      },
    )
  })

  describe('3. 面板写操作收到普通 Error 含 was aborted', () => {
    it.each(WRITE_KINDS)(
      '%s 收到普通 Error("stream was aborted during reload") 时仅展示中文提示',
      async kind => {
        const dock = await mountPanelAndRunWrite(kind, async () => {
          throw new Error('stream was aborted during reload')
        })
        assertAbortedWriteCopy(dock)
      },
    )

    it('大小写不敏感命中 /\\bwas aborted\\b/i 时同样转为中文提示', async () => {
      const dock = await mountPanelAndRunWrite('disconnect', async () => {
        throw new Error('Request WAS ABORTED by host')
      })
      assertAbortedWriteCopy(dock)
    })
  })

  describe('4. 纯对象取消/中止错误与 refresh-discard-083 防误命中边界', () => {
    const plainAbortCases: ReadonlyArray<{
      label: string
      kind: WriteKind
      error: unknown
    }> = [
      {
        label: '{ code: "gateway/cancelled" }',
        kind: 'disconnect',
        error: { code: 'gateway/cancelled' },
      },
      {
        label: '{ name: "AbortError" }',
        kind: 'disable',
        error: { name: 'AbortError' },
      },
    ]

    it.each(plainAbortCases)(
      '纯对象 $label 触发 $kind 时统一转为中文提示且不落回「操作未完成」',
      async ({ kind, error }) => {
        const dock = await mountPanelAndRunWrite(kind, async () => ({ ok: false, error }))
        assertAbortedWriteCopy(dock)
        expect(textOf(dock.dialog())).not.toContain('操作未完成')
      },
    )

    it('伪造纯对象 { code: "harness-bridge/read-discarded", message: "本次读取已结束。" } 在写操作上不误命中中止文案', async () => {
      const dock = await mountPanelAndRunWrite('disconnect', async () => ({
        ok: false,
        error: { code: 'harness-bridge/read-discarded', message: '本次读取已结束。' },
      }))
      const alertText = textOf(requireAlert(dock.dialog()))
      expect(alertText).toContain('操作未完成')
      expect(alertText).not.toContain('结果未确认，请刷新核对')
      expect(alertText).not.toContain('本次读取已结束')
    })

    it('伪造纯对象 { code: "harness-bridge/read-discarded", message: "本次读取已结束。" } 在手动刷新上不误吞且不误命中中止文案', async () => {
      const initial = enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true })
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(sessionId, action) {
          if (sessionId !== SESSION_ID || action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          return ++reads === 1
            ? { ok: true, value: initial }
            : {
                ok: false,
                error: { code: 'harness-bridge/read-discarded', message: '本次读取已结束。' },
              }
        },
      })
      onTestFinished(() => dock.dispose())

      await dock.openModal()
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toEqual([
        { sessionId: SESSION_ID, action: { kind: 'read' } },
        { sessionId: SESSION_ID, action: { kind: 'read' } },
      ])

      const alertText = textOf(requireAlert(dock.dialog()))
      expect(alertText).toContain('刷新失败')
      expect(alertText).toContain('操作未完成')
      expect(alertText).not.toContain('结果未确认，请刷新核对')
      expect(statusChipText(dock.dialog())).toBe('连接未确认')
      expect(triggerLabel(dock)).toBe('桥接 · 状态未确认')
    })
  })

  describe('5. 设置页保存收到取消/中止错误时去重且不暴露英文', () => {
    const settingsAbortCases: ReadonlyArray<{
      label: string
      failSave: () => Promise<Reply>
    }> = [
      {
        label: 'gateway/cancelled + Remote invocation was aborted',
        failSave: async () => {
          throw Object.assign(
            new Error('client api: Remote invocation "harnessBridge/request" was aborted'),
            { code: 'gateway/cancelled' },
          )
        },
      },
      {
        label: '普通 Error("stream was aborted during reload")',
        failSave: async () => {
          throw new Error('stream was aborted during reload')
        },
      },
      {
        label: '标准 DOMException("The operation was aborted.", "AbortError")',
        failSave: async () => {
          throw new DOMException('The operation was aborted.', 'AbortError')
        },
      },
      {
        label: '纯对象 { code: "gateway/cancelled" }',
        failSave: async () => ({ ok: false, error: { code: 'gateway/cancelled' } }),
      },
      {
        label: '纯对象 { name: "AbortError" }',
        failSave: async () => ({ ok: false, error: { name: 'AbortError' } }),
      },
    ]

    it.each(settingsAbortCases)(
      '保存并行设置收到 $label 时只说一遍「结果未确认，请刷新核对。」，不含英文',
      async ({ failSave }) => {
        const { live, toggle } = await mountSettingsAndSave(failSave)
        const alertText = textOf(requireAlert(live))
        const liveText = textOf(live)

        expect(alertText).toBe('结果未确认，请刷新核对。')
        expect(alertText.match(/结果未确认/g) ?? []).toHaveLength(1)
        expect(liveText).not.toMatch(/was aborted/i)
        expect(liveText).not.toContain('Remote invocation')
        expect(liveText).not.toContain('gateway/cancelled')
        expect(liveText).not.toContain('AbortError')
        expect(liveText).not.toContain('操作未完成')
        expect(liveText).not.toContain('已关闭同时派多笔')
        expect(toggle.checked).toBe(true)
        expect(toggle.disabled).toBe(false)
      },
    )
  })
})

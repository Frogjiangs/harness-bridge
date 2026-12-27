// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BridgeView } from '../src/client/BridgePanel.tsx'
import {
  T0, buttonNamed, enabledLiveView, mountRealDock, openManage, press,
  settleMicrotasks, textOf, type MountedDock, type RemoteResponder,
} from './r6/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>
type WriteKind = 'disconnect' | 'disable' | 'forgetDevice'

const SESSION_ID = 'unmount-copy-session-085'
const SETTINGS_SESSION_ID = 'settings-unmount-copy-085'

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

function assertUnmountWriteCopy(dock: MountedDock): void {
  const dlg = dock.dialog()
  const alert = requireAlert(dlg)
  const alertText = textOf(alert)
  const dlgText = textOf(dlg)

  expect(alertText).toContain('结果未确认，请刷新核对。')
  expect(alertText).not.toContain('操作未完成')
  expect(dlgText).not.toMatch(/client api/i)
  expect(dlgText).not.toMatch(/no longer mounted/i)
  expect(dlgText).not.toMatch(/Peer has been disposed/i)
  expect(dlgText).not.toContain('Remote method')
  expect(dlgText).not.toContain('gateway/internal')
  expect(dlgText).not.toContain('gateway/peer-disposed')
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

function remoteMethodUnmountedError(): Error {
  return new Error('client api: Remote method is no longer mounted')
}

function gatewayInternalUnmountedError(): Error {
  return Object.assign(
    new Error('client api: Remote method harnessBridge/request is no longer mounted'),
    { code: 'gateway/internal' },
  )
}

function peerDisposedError(): Error {
  return Object.assign(
    new Error('the calling Peer has been disposed'),
    { code: 'gateway/peer-disposed' },
  )
}

describe('0.4.85 插件卸载/连接释放英文错误转中文与设置保存细节回归', () => {
  describe('1. 面板写操作收到插件卸载/重载或连接释放错误（先红）', () => {
    const panelUnmountCases: ReadonlyArray<{
      label: string
      kind: WriteKind
      createError: () => Error
    }> = [
      {
        label: 'client api: Remote method is no longer mounted',
        kind: 'disconnect',
        createError: remoteMethodUnmountedError,
      },
      {
        label: 'client api: Remote method is no longer mounted',
        kind: 'disable',
        createError: remoteMethodUnmountedError,
      },
      {
        label: 'gateway/internal + Remote method harnessBridge/request is no longer mounted',
        kind: 'forgetDevice',
        createError: gatewayInternalUnmountedError,
      },
      {
        label: 'gateway/internal + Remote method harnessBridge/request is no longer mounted',
        kind: 'disconnect',
        createError: gatewayInternalUnmountedError,
      },
      {
        label: 'gateway/peer-disposed + the calling Peer has been disposed',
        kind: 'disconnect',
        createError: peerDisposedError,
      },
    ]

    it.each(panelUnmountCases)(
      '$kind 收到 $label 时呈现中文「结果未确认，请刷新核对。」且不露出英文网关错误',
      async ({ kind, createError }) => {
        const dock = await mountPanelAndRunWrite(kind, async () => {
          throw createError()
        })
        assertUnmountWriteCopy(dock)
      },
    )
  })

  describe('2. 设置页保存并行设置收到卸载/释放错误时去重且不暴露英文（先红）', () => {
    const settingsUnmountCases: ReadonlyArray<{
      label: string
      createError: () => Error
    }> = [
      {
        label: 'client api: Remote method is no longer mounted',
        createError: remoteMethodUnmountedError,
      },
      {
        label: 'gateway/internal + Remote method harnessBridge/request is no longer mounted',
        createError: gatewayInternalUnmountedError,
      },
      {
        label: 'gateway/peer-disposed + the calling Peer has been disposed',
        createError: peerDisposedError,
      },
    ]

    it.each(settingsUnmountCases)(
      '保存并行设置收到 $label 时只说一遍「结果未确认，请刷新核对。」，不说没改成，也不露英文',
      async ({ createError }) => {
        const { live, toggle } = await mountSettingsAndSave(async () => {
          throw createError()
        })
        const alertText = textOf(requireAlert(live))
        const liveText = textOf(live)

        expect(alertText).toBe('结果未确认，请刷新核对。')
        expect(alertText.match(/刷新/g) ?? []).toHaveLength(1)
        expect(alertText.match(/结果未确认/g) ?? []).toHaveLength(1)
        expect(liveText).not.toMatch(/client api/i)
        expect(liveText).not.toMatch(/no longer mounted/i)
        expect(liveText).not.toMatch(/Peer has been disposed/i)
        expect(liveText).not.toContain('Remote method')
        expect(liveText).not.toContain('gateway/internal')
        expect(liveText).not.toContain('gateway/peer-disposed')
        expect(liveText).not.toContain('操作未完成')
        expect(liveText).not.toContain('已关闭同时派多笔')
        expect(toggle.checked).toBe(true)
        expect(toggle.disabled).toBe(false)
      },
    )
  })

  describe('3. 设置页保存并行设置遇到真实业务拒绝时保留具体中文原因（回归守卫）', () => {
    it('收到 SESSION_BUSY 时说没改成，并给出 HOST_ERRORS 中文原因', async () => {
      const { live, toggle } = await mountSettingsAndSave(async () => {
        throw new Error('SESSION_BUSY')
      })
      const alertText = textOf(requireAlert(live))
      const liveText = textOf(live)

      expect(alertText).toBe('没改成：会话正忙，请等当前回合空闲后再试。')
      expect(liveText).not.toContain('SESSION_BUSY')
      expect(liveText).not.toContain('已关闭同时派多笔')
      expect(toggle.checked).toBe(true)
      expect(toggle.disabled).toBe(false)
    })
  })

  describe('4. 插件没在运行时照实说，不误判成结果未确认（回归守卫）', () => {
    it('面板首次打开时 remote 未挂载（真实 remote.ts 抛出 Harness Bridge remote is not mounted）提示插件没在运行，可以重试', async () => {
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        remoteMounted: false,
        async respond() {
          throw new Error('remote 未挂载时不应调用 remoteService.request')
        },
      })
      onTestFinished(() => dock.dispose())

      await dock.openModal()
      expect(dock.calls).toEqual([])
      const dlg = dock.dialog()
      const alertText = textOf(requireAlert(dlg))
      const dlgText = textOf(dlg)

      expect(alertText).toBe('桥接插件没在运行，可能正在重新加载，请稍后再试。')
      expect(dlgText).not.toContain('下一步')
      expect(dlgText).not.toContain('结果未确认')
      expect(dlgText).not.toContain('not mounted')
      expect(buttonNamed(dlg, '重试').disabled).toBe(false)
    })

    it('面板写操作收到 Harness Bridge remote is not mounted 时提示插件没在运行，不误判成结果未确认', async () => {
      const dock = await mountPanelAndRunWrite('disconnect', async () => {
        throw new Error('Harness Bridge remote is not mounted')
      })
      const dlg = dock.dialog()
      const alertText = textOf(requireAlert(dlg))
      const dlgText = textOf(dlg)

      expect(alertText).toBe('断开 T3 连接：桥接插件没在运行，可能正在重新加载，请稍后再试。')
      expect(dlgText).not.toContain('结果未确认')
      expect(dlgText).not.toContain('not mounted')
    })
  })

  describe('5. 宿主侧插件停用或重载时 DSH 在执行前就拒绝，指向插件未加载', () => {
    const codes = ['gateway/service-unavailable', 'gateway/method-unavailable', 'gateway/definition-unavailable', 'gateway/invocation-unavailable']
    const refused = (code: string) => Object.assign(new Error('Typert service "harnessBridge" is unavailable'), { code })

    it.each(codes)('写操作收到 %s 时说插件没在运行，不说结果未确认，也不露英文', async code => {
      const dock = await mountPanelAndRunWrite('disconnect', async () => { throw refused(code) })
      const alertText = textOf(requireAlert(dock.dialog())), dlgText = textOf(dock.dialog())
      expect(alertText).toBe('断开 T3 连接：桥接插件没在运行，可能正在重新加载，请稍后再试。')
      expect(dlgText).not.toContain('结果未确认')
      expect(dlgText).not.toMatch(/unavailable|Typert|gateway\//i)
    })

    it.each(codes)('首次打开收到 %s 时同样提示，且可以重试', async code => {
      const dock = await mountRealDock({ sessionId: SESSION_ID, async respond() { throw refused(code) } })
      onTestFinished(() => dock.dispose())
      await dock.openModal()
      const dlg = dock.dialog()
      expect(textOf(requireAlert(dlg))).toContain('桥接插件没在运行')
      expect(textOf(dlg)).not.toMatch(/unavailable|Typert|gateway\//i)
      expect(buttonNamed(dlg, '重试').disabled).toBe(false)
    })

    it('其他 gateway 码不借用这句话', async () => {
      const dock = await mountPanelAndRunWrite('disconnect', async () => {
        throw Object.assign(new Error('answer did not decode'), { code: 'gateway/result-invalid' })
      })
      expect(textOf(requireAlert(dock.dialog()))).not.toContain('桥接插件没在运行')
    })
  })

  describe('6. 只读状态时断开，没有结果可核对', () => {
    const lost: ReadonlyArray<{ label: string; createError: () => unknown }> = [
      { label: '插件卸载', createError: gatewayInternalUnmountedError },
      { label: '连接释放', createError: peerDisposedError },
      { label: '取消', createError: () => ({ code: 'gateway/cancelled' }) },
      { label: '中止', createError: () => new DOMException('The operation was aborted.', 'AbortError') },
    ]
    const noWriteWords = (scope: ParentNode) => {
      const text = textOf(scope)
      expect(text).toContain('没收到 DSH 的答复，请稍后重试。')
      expect(text).not.toContain('结果未确认')
      expect(text).not.toContain('请刷新核对')
      expect(text).not.toMatch(/no longer mounted|disposed|aborted|client api/i)
    }

    it.each(lost)('首次打开时遇到$label，说没读到状态并可重试', async ({ createError }) => {
      const dock = await mountRealDock({ sessionId: SESSION_ID, async respond() { throw createError() } })
      onTestFinished(() => dock.dispose())
      await dock.openModal()
      noWriteWords(requireAlert(dock.dialog()))
      expect(buttonNamed(dock.dialog(), '重试').disabled).toBe(false)
    })

    it.each(lost)('手动刷新时遇到$label，说没读到状态，不当成有一步操作待核对', async ({ createError }) => {
      let reads = 0
      const dock = await mountRealDock({
        sessionId: SESSION_ID,
        async respond(_sessionId, action) {
          if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
          if (++reads === 1) return { ok: true, value: enabledLiveView({ sessionId: SESSION_ID, connected: true, allowSend: true }) }
          throw createError()
        },
      })
      onTestFinished(() => dock.dispose())
      await dock.openModal()
      await press(buttonNamed(dock.dialog(), '刷新状态'))
      expect(dock.calls).toHaveLength(2)
      noWriteWords(requireAlert(dock.dialog()))
    })
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, buttonNamed, enabledLiveView, hasButton, liveView, mountRealDock, press,
  settleMicrotasks, textOf, type RemoteResponder,
} from './suites/first-run/harness.tsx'

type Reply = Awaited<ReturnType<RemoteResponder>>
const sessionId = 'offline-late-success-080'
const read = { sessionId, action: { kind: 'read' } }
const connected: Reply = { ok: true, value: enabledLiveView({ sessionId, connected: true }) }

beforeEach(() => { vi.useFakeTimers({ now: T0 }) })
afterEach(() => { vi.useRealTimers() })

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function openSlow(surface: 'dialog' | 'settings') {
  // 夹具在 service.request 中记录 calls，再进入 respond。这里只延迟已经发出的 read。
  const pending: PromiseWithResolvers<Reply>[] = []
  const host = await mountRealDock({
    async respond(id, action) {
      if (id !== sessionId || action.kind !== 'read') throw Error('只允许读取测试会话')
      const reply = Promise.withResolvers<Reply>()
      pending.push(reply)
      return reply.promise
    },
  })
  onTestFinished(async () => {
    await host.dispose()
    for (const reply of pending) reply.resolve(connected)
  })

  const dialog = surface === 'dialog'
  if (dialog) {
    await host.renderSession(sessionId)
    await host.openModal()
  } else {
    // 设置页从仍挂载的输入栏取得当前会话。
    const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
    const settings = host.registrations.find(r => r.def.name === 'settings.section')!
    await act(async () => {
      host.root.render(<>
        <dock.Component {...dock.def.inject(sessionId)} />
        <settings.Component {...settings.def.inject('')} />
      </>)
    })
  }

  const scope = () => host.container.querySelector<HTMLElement>(
    dialog ? 'dialog.hb-modal[open]' : '[data-hb="settings-live"]',
  )!
  const expectReads = (count: number) => expect(host.calls).toEqual(Array(count).fill(read))
  const usable = (button: HTMLButtonElement) => !button.disabled && button.getAttribute('aria-disabled') !== 'true'
  const waitForRetry = async (count: number) => {
    expectReads(count)
    await advance(14_999)
    expect(hasButton(scope(), '重试') && usable(buttonNamed(scope(), '重试'))).toBe(false)
    await advance(1)
    expectReads(count)
    const retry = buttonNamed(scope(), '重试')
    expect(usable(retry)).toBe(true)
    return retry
  }
  const answer = async (attempt: number, reply: Reply) => {
    await act(async () => {
      pending[attempt - 1].resolve(reply)
      await settleMicrotasks()
    })
  }
  const expectConnected = () => {
    const status = scope().querySelector(dialog ? '.hb-panel .hb-status .hb-chip' : '[data-hb="settings-status"]')
    expect(status && textOf(status)).toBe('已连接 · 只能查看')
    expect(scope().querySelector('[role="alert"], [data-hb="settings-host-error"]')).toBeNull()
    expect(hasButton(scope(), '重试')).toBe(false)
    expect(usable(buttonNamed(scope(), '刷新状态'))).toBe(true)
  }
  return { waitForRetry, answer, expectConnected, expectReads }
}

describe.each(['dialog', 'settings'] as const)('%s 首次读取已发到服务', surface => {
  it('第 15 秒可重试，没点时第 16 秒收到原请求的成功回执仍显示连接状态', async () => {
    const page = await openSlow(surface)
    await page.waitForRetry(1)
    await advance(1_000)
    await page.answer(1, connected)
    page.expectConnected()
    page.expectReads(1)
  })

  it('第一次重试也卡住，第二次重试成功后，前两次的迟到状态和错误都不能覆盖结果', async () => {
    const page = await openSlow(surface)
    await press(await page.waitForRetry(1))
    await press(await page.waitForRetry(2))
    page.expectReads(3)
    await page.answer(3, connected)
    page.expectConnected()
    await page.answer(2, { ok: true, value: liveView({ sessionId }) })
    page.expectConnected()
    await page.answer(1, { ok: false, error: new Error('SESSION_BUSY') })
    page.expectConnected()
    page.expectReads(3)
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import type { ParallelView } from '../src/client/remote.ts'
import { enabledLiveView, mountRealDock, textOf } from './suites/first-run/harness.tsx'

async function settingsLoad(parallel: ParallelView & { waiting?: number }) {
  const view = enabledLiveView({ connected: true, remembered: true, allowSend: true, parallel })
  const host = await mountRealDock({ respond: async () => ({ ok: true, value: view }) })
  try {
    // The settings section reads the session registered by the still-mounted input dock.
    const dock = host.registrations.find(r => r.def.name === 'conversation.input.right')!
    const settings = host.registrations.find(r => r.def.name === 'settings.section')!
    await act(async () => {
      host.root.render(<>
        <dock.Component {...dock.def.inject(view.sessionId)} />
        <settings.Component {...settings.def.inject('')} />
      </>)
    })
    expect(host.calls).toContainEqual({ sessionId: view.sessionId, action: { kind: 'read' } })
    return textOf(host.container.querySelector('[data-hb="settings-live"]')!)
  } finally {
    await host.dispose()
  }
}

it('设置页把三个占用名额分成等线路两笔和正在停一笔，另列排队，不重复算在跑', async () => {
  const load = await settingsLoad({ enabled: true, max: 3, running: 3, stopping: 1, waiting: 2, queued: 1 })
  expect(load).toMatch(/等线路\s*2(?!\d)/)
  expect(load).toMatch(/正在停\s*1(?!\d)/)
  expect(load).toMatch(/排队\s*1(?!\d)/)
  expect(load).not.toMatch(/在跑\s*[1-9]/)
})

it('旧宿主没有等待和正在停的细分时，设置页仍显示占用和排队数', async () => {
  const load = await settingsLoad({ enabled: true, max: 3, running: 3, queued: 1 })
  expect(load).toMatch(/(?:在跑|占用)\s*3(?!\d)/)
  expect(load).toMatch(/排队\s*1(?!\d)/)
})

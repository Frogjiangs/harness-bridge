// @vitest-environment jsdom
// 面板里的「T3 可以自己选文件夹」：何时出现、点了发什么、没改成怎么说。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../../../src/client/BridgePanel.tsx'
import { parseAction, parseView } from '../../../src/client/remote.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) c(); document.body.replaceChildren(); localStorage.clear() })

const view = (parallel: Partial<NonNullable<BridgeView['parallel']>> = {}): BridgeView => ({
  sessionId: 'main', simulation: false, available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214',
  enabled: true, alias: 'dsh-0123456789abcdef01234567', connected: true, allowSend: true, remembered: true, jobs: [],
  parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, ...parallel },
})
function mount(initial: BridgeView, reply: (a: PanelAction) => BridgeView | Promise<BridgeView>) {
  const send = vi.fn(async (action: PanelAction) => action.kind === 'read' ? initial : reply(action))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<BridgePanel view={initial} send={send} close={() => {}} />))
  cleanups.push(() => act(() => root.unmount()))
  const toggle = () => host.querySelector<HTMLInputElement>('.hb-folders-switch')
  const press = () => act(async () => { toggle()!.click(); await new Promise(r => setTimeout(r, 0)) })
  return { host, send, toggle, press, text: () => (host.textContent ?? '').replace(/\s+/g, ' ') }
}

describe('面板 · T3 可以自己选文件夹', () => {
  it('旧宿主没有这一项：不出现；默认关，点一下只发一个动作，确认后说清楚', async () => {
    expect(mount(view(), () => view()).toggle()).toBeNull()
    const p = mount(view({ folders: false }), () => view({ folders: true }))
    expect(p.toggle()!.checked).toBe(false)
    expect([p.text().includes('仅当前会话'), p.text().includes('T3 自己开的会话')]).toEqual([true, false])
    // 打开以后不再说「仅当前会话」。
    const on = mount(view({ folders: true }), () => view())
    expect([on.text().includes('仅当前会话'), on.text().includes('T3 自己开的会话')]).toEqual([false, true])
    await p.press()
    expect(p.send.mock.calls.map(([a]) => a).filter(a => a.kind !== 'read')).toEqual([{ kind: 'folders', enabled: true }])
    expect(p.text()).toContain('已打开：T3 可以自己选文件夹开新会话')
  })
  it('DSH 没确认或出错：恢复原样并说没改成；没开并行时先提示开并行，但已开着的随时能关', async () => {
    const same = mount(view({ folders: true }), () => view({ folders: true }))
    await same.press()
    expect([same.toggle()!.checked, same.text().includes('没改成')]).toEqual([true, true])
    // 旧面板上点关：回包里已经没有这一项（授权换到别的会话了），算关成了。
    const moved = mount(view({ folders: true }), () => view())
    await moved.press()
    expect([moved.text().includes('已关闭：T3 不能再自己选文件夹'), moved.text().includes('没改成')]).toEqual([true, false])
    const off = mount(view({ enabled: false, folders: false }), () => view())
    expect([off.toggle()!.disabled, off.text().includes('要先打开上面的')]).toEqual([true, true])
    expect(mount(view({ enabled: false, folders: true }), () => view()).toggle()!.disabled).toBe(false)
  })
  it('动作和回包只收规定的样子', () => {
    expect(parseAction({ kind: 'folders', enabled: true })).toEqual({ kind: 'folders', enabled: true })
    expect(() => parseAction({ kind: 'folders', enabled: 'yes' })).toThrow()
    expect(parseView(view({ folders: true }), 'main').parallel?.folders).toBe(true)
    expect(parseView(view({ folders: 'yes' as never }), 'main').parallel).toBeUndefined()
  })
})

// @vitest-environment jsdom
/**
 * R6 B09 / C06 · Defect regressions D1–D7, fixed in R6 D06.
 *
 * Each test asserts the REQUIRED post-fix user experience on the real mounted
 * `client/index.tsx` + `remote.ts` + `BridgePanel` + `TraceView` stack.
 * B09 wrote them as `it.fails` reproducers against the unfixed code; D06 fixed
 * the product and promoted all seven to plain `it`, assertions unchanged.
 */
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeView } from '../../../src/client/BridgePanel.tsx'
import {
  FULL_HOST_READY,
  T0,
  buttonNamed,
  completedTrace,
  dispatchKey,
  enabledLiveView,
  fieldLabelled,
  liveView,
  mountRealDock,
  openManage,
  press,
  settleMicrotasks,
  startIme,
  textOf,
  type MountedDock,
} from './harness.tsx'

const docks: MountedDock[] = []

afterEach(async () => {
  while (docks.length > 0) {
    await docks.pop()?.dispose()
  }
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function createDock(opts: Parameters<typeof mountRealDock>[0]): Promise<MountedDock> {
  const dock = await mountRealDock(opts)
  docks.push(dock)
  return dock
}

describe('B09 / C06 · 缺陷回归（D06 已修复，原 it.fails 已转为 it）', () => {
  it('D1 [D06 已修] 关闭面板期间授权过期后重新打开（desktop.ts 已附带 lastLink: expired），仍应指出「授权已失效」而非退回「未配对」或绿色「已完成」', async () => {
    let view: BridgeView & { lastLink?: { reason: 'expired' | 'revoked' | 'link-lost' | 'client-closed'; endedAt: number } } =
      enabledLiveView({
        sessionId: 'r6-defect-d1',
        connected: true,
        allowSend: true,
        expiresAt: Date.now() + 60_000,
        jobs: [{ id: 'SF-prev-ok', state: 'completed', updatedAt: T0 }],
      })

    const dock = await createDock({
      sessionId: 'r6-defect-d1',
      respond: async () => ({ ok: true, value: view }),
    })

    // 用户先打开看到已连接，再关闭面板回 T3 工作
    await dock.openModal()
    expect(textOf(dock.dialog())).toContain('已连接')
    await press(buttonNamed(dock.dialog(), '关闭面板'))

    // 面板关闭期间授权过期，真实 desktop.ts 返回 lastLink: { reason: 'expired', endedAt }
    view = {
      ...enabledLiveView({
        sessionId: 'r6-defect-d1',
        connected: false,
        allowSend: false,
        jobs: [{ id: 'SF-prev-ok', state: 'completed', updatedAt: T0 }],
      }),
      lastLink: { reason: 'expired', endedAt: T0 + 300_000 },
    }

    // 用户重新打开面板定位“为什么突然连不上了”
    await dock.openModal()
    const text = textOf(dock.dialog())
    expect(text).toContain('授权已失效')
    expect(text).toContain('不会静默重授')
  })

  it('D2 [D06 已修] 会话有历史已完成任务时用户主动点「断开连接」，指引区应显示手动断开而非绿色「短客户端退出不影响已完成结果」', async () => {
    let connected = true
    const dock = await createDock({
      sessionId: 'r6-defect-d2',
      async respond(_sessionId, action) {
        if (action.kind === 'disconnect') connected = false
        return {
          ok: true,
          value: enabledLiveView({
            sessionId: 'r6-defect-d2',
            connected,
            allowSend: connected,
            jobs: [{ id: 'SF-old-done', state: 'completed', updatedAt: T0 }],
          }),
        }
      },
    })

    await dock.openModal()
    // 0.2.3: 「断开连接」 sits behind 「管理连接」 in the footer; the assertions below are unchanged.
    await openManage(dock.dialog())
    await press(buttonNamed(dock.dialog(), '断开连接'))
    const text = textOf(dock.dialog())
    expect(text).toContain('当前已断开 · 已手动断开')
    // 期望指引与芯片一致（已手动断开），而非误导成「短客户端退出不影响已完成结果」
    expect(text).toContain('已手动断开。如需重新连接')
    expect(text).not.toContain('短客户端退出不影响已完成结果')
  })

  it('D3 [D06 已修] 按 Esc 退回任务取消内联确认后，焦点应留在对话框内（如回到「取消任务」按钮），避免落到 body 导致再按 Esc 无法关闭弹窗', async () => {
    const dock = await createDock({
      sessionId: 'r6-defect-d3',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-defect-d3',
          connected: true,
          allowSend: true,
          jobs: [{ id: 'SF-focus-1', state: 'running', updatedAt: T0 }],
        }),
      }),
    })

    await dock.openModal()
    await press(buttonNamed(dock.dialog(), '取消任务'))
    expect(document.activeElement).toBe(buttonNamed(dock.dialog(), '保留任务'))

    // 第 1 次 Esc 在当前焦点元素上退回内联确认
    await dispatchKey(document.activeElement!, 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(true)
    // 焦点应当留在 dialog 内部（例如回到「取消任务」），不应丢失到 document.body
    expect(dock.dialog().contains(document.activeElement)).toBe(true)

    // 第 2 次 Esc 直接发在当前焦点元素上应能顺利关闭对话框
    await dispatchKey(document.activeElement!, 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
  })

  it('D4 [D06 已修] 中文输入法组字期间输入框因轮询卸载（如配对超时消失）后，SessionDock 应复位 composing，避免 Esc 永久失效', async () => {
    vi.useFakeTimers()
    let state: BridgeView = enabledLiveView({
      sessionId: 'r6-defect-d4',
      pending: { id: 'req-vanish', code: '619204' },
    })
    const dock = await createDock({
      sessionId: 'r6-defect-d4',
      respond: async () => ({ ok: true, value: state }),
    })

    await dock.openModal()
    const codeInput = fieldLabelled(dock.dialog(), 'T3 显示的校验码')
    await startIme(codeInput)

    // 组字尚未结束时，轮询发现配对请求超时/被 T3 取消，PairPrompt 卸载
    state = enabledLiveView({ sessionId: 'r6-defect-d4', pending: undefined })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(dock.entry.BRIDGE_POLL_MS)
      await settleMicrotasks()
    })

    // 此时用户按 Esc 应当可以正常关闭对话框
    await dispatchKey(dock.dialog(), 'Escape')
    expect(dock.dialog().hasAttribute('open')).toBe(false)
  })

  it('D5 [D06 已修] 任务卡片 job.error 与跨会话 parseView 告警应输出中文说明而非原始英文码/TypeError', async () => {
    let crossSession = false
    const dock = await createDock({
      sessionId: 'r6-defect-d5',
      respond: async () => ({
        ok: true,
        value: crossSession
          ? enabledLiveView({ sessionId: 'wrong-session-id' })
          : enabledLiveView({
              sessionId: 'r6-defect-d5',
              connected: false,
              jobs: [{ id: 'SF-err-raw', state: 'failed', updatedAt: T0, error: 'PAIR_EXPIRED' }],
            }),
      }),
    })

    await dock.openModal()
    expect(textOf(dock.dialog())).not.toContain('错误：PAIR_EXPIRED')

    // 跨会话响应告警也应为中文提示，不直接回显英文 TypeError
    crossSession = true
    await press(buttonNamed(dock.dialog(), '关闭面板'))
    await dock.openModal()
    const alertText = dock.dialog().querySelector('[role="alert"]')?.textContent ?? ''
    expect(alertText).not.toContain('another session')
  })

  it('D6 [D06 已修] 多任务场景下「智能路由（只读）」与「宿主诊断」不应被 10–20 条历史任务压在最底部', async () => {
    const jobs = Array.from({ length: 12 }, (_, i) => ({
      id: `SF-many-${i + 1}`,
      state: 'completed',
      updatedAt: T0 + (12 - i) * 1000,
      trace: i === 0 ? completedTrace('SF-many-1', T0) : undefined,
    }))
    const dock = await createDock({
      sessionId: 'r6-defect-d6',
      respond: async () => ({
        ok: true,
        value: enabledLiveView({
          sessionId: 'r6-defect-d6',
          connected: true,
          allowSend: true,
          host: FULL_HOST_READY,
          jobs,
          route: {
            simulation: false,
            protocol: 1,
            mode: 'auto',
            lastUsed: 'go-1',
            lastReceipt: { route: 'go', endpointId: 'go-1', state: 'ok' },
            meters: { go: { eligible: true, checkedAt: T0 } },
          } as BridgeView['route'],
        }),
      }),
    })

    await dock.openModal()
    const sectionTitles = [...dock.dialog().querySelectorAll('h3.hb-section-title')].map(el => el.textContent?.trim())
    const jobsIndex = sectionTitles.findIndex(title => title?.startsWith('任务'))
    const routeIndex = sectionTitles.indexOf('订阅剩余')
    const hostIndex = sectionTitles.indexOf('宿主诊断')
    // 期望真实线路与宿主诊断不被 20 条长任务列表挤到滚动区最底端：线路随订阅剩余排在任务之前，诊断留在折叠区
    expect(routeIndex).toBeGreaterThanOrEqual(0)
    expect(hostIndex).toBeGreaterThanOrEqual(0)
    expect(routeIndex).toBeLessThan(jobsIndex)
    expect(textOf(dock.dialog().querySelector('.hb-usage .hb-route-line')!)).toContain('自动选路')
  })

  it('D7 [D06 已修] 未启用且无任务/无配对请求时，不可用横幅不应提示「仍可停用、断开、拒绝配对或取消任务」这些不存在的按钮', async () => {
    const dock = await createDock({
      sessionId: 'r6-defect-d7',
      respond: async () => ({
        ok: true,
        value: liveView({
          sessionId: 'r6-defect-d7',
          available: false,
          reason: 'effort-not-supported',
          enabled: false,
          connected: false,
          jobs: [],
        }),
      }),
    })

    await dock.openModal()
    const text = textOf(dock.dialog())
    expect(text).toContain('该模型不支持当前推理强度')
    expect(text).not.toContain('仍可停用、断开、拒绝配对或取消任务')
  })
})

describe('R6 D06 · lastLink 其余原因与畸形记录', () => {
  it('重开面板按 lastLink 区分意外中断、撤销与 T3 正常结束；畸形 lastLink 只被剔除，不拒绝视图', async () => {
    let lastLink: unknown = { reason: 'link-lost', endedAt: T0 }
    const dock = await createDock({
      sessionId: 'r6-d06-link',
      respond: async () => ({
        ok: true,
        value: {
          ...enabledLiveView({ sessionId: 'r6-d06-link', jobs: [{ id: 'SF-done-old', state: 'completed', updatedAt: T0 }] }),
          lastLink,
        },
      }),
    })
    const reopen = async () => {
      await press(buttonNamed(dock.dialog(), '关闭面板'))
      await dock.openModal()
      return textOf(dock.dialog())
    }

    await dock.openModal()
    let text = textOf(dock.dialog())
    // 意外中断不被历史已完成任务掩盖
    expect(text).toContain('当前已断开 · 连接意外中断')
    expect(text).toContain('断开不等于任务已完成')
    expect(text).not.toContain('短客户端退出不影响已完成结果')

    lastLink = { reason: 'revoked', endedAt: T0 + 60_000 }
    text = await reopen()
    expect(text).toContain('当前已断开 · 授权已撤销')
    expect(text).toContain('连接不会自动恢复')
    expect(text).not.toContain('短客户端退出不影响已完成结果')

    // 只有 T3 正常结束连接时才给绿色完成提示
    lastLink = { reason: 'client-closed', endedAt: T0 + 120_000 }
    text = await reopen()
    expect(text).toContain('当前已断开 · T3 已结束连接')
    expect(text).toContain('上次任务已完成，当前连接已结束')

    lastLink = { reason: 'vanished', endedAt: 'later' }
    text = await reopen()
    expect(dock.dialog().querySelector('[role="alert"]')).toBeNull()
    expect(text).toContain('已启用')
    expect(text).not.toContain('授权已撤销')
    expect(text).not.toContain('意外中断')
  })
})

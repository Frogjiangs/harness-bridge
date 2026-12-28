// @vitest-environment jsdom
/**
 * 0.4.88 · 工作会话归档收起后，面板任务行与查找仍保留工作会话标题（不退回「工作会话」）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { BridgeView, PanelAction } from '../src/client/BridgePanel.tsx'
import { T0, buttonNamed, enabledLiveView, mountRealDock, press, textOf, typeNative } from './suites/first-run/harness.tsx'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const baseView = (over: Partial<BridgeView> = {}): BridgeView => enabledLiveView({
  sessionId: 's-main',
  connected: true,
  allowSend: true,
  remembered: true,
  remember: {
    grant: { sessionId: 's-main', isCurrentSession: true, write: true, rememberedAt: T0 - 60_000 },
    hasCompletedJob: true,
    eligible: true,
    needsRememberedArg: false,
  },
  parallel: { enabled: true, max: 4, effective: 4, available: true, running: 0, queued: 0, folders: true },
  workers: [],
  jobs: [],
  ...over,
})

describe('0.4.88 面板任务行归档后保留工作会话标题', () => {
  it('清理归档后任务行不退回「工作会话」，且 Ctrl+F 查找仍能搜到该标题', async () => {
    const siteTitle = 'T3 · site · 在项目目录修登录页'
    const runTitle = 'T3 · 正在跑的并行任务'
    let current = baseView({
      workers: [
        { sessionId: 'w-site', title: siteTitle, folder: '/tmp/site', state: 'idle' },
        { sessionId: 'w-run', title: runTitle, state: 'running' },
      ],
      jobs: [
        { id: 'job-run', state: 'running', updatedAt: T0 - 1_000, sessionId: 'w-run', worker: true, title: runTitle },
        { id: 'job-site', state: 'completed', updatedAt: T0 - 10_000, sessionId: 'w-site', worker: true, title: siteTitle },
        { id: 'job-main-1', state: 'completed', updatedAt: T0 - 20_000, sessionId: 's-main' },
        { id: 'job-main-2', state: 'completed', updatedAt: T0 - 30_000, sessionId: 's-main' },
        { id: 'job-main-3', state: 'completed', updatedAt: T0 - 40_000, sessionId: 's-main' },
      ] as BridgeView['jobs'],
    })

    const dock = await mountRealDock({
      sessionId: 's-main',
      async respond(_sid, action: PanelAction) {
        if (action.kind === 'workers-cleanup') {
          current = {
            ...current,
            workers: [{ sessionId: 'w-run', title: runTitle, state: 'running' }],
          }
          return {
            ok: true,
            value: {
              ...current,
              cleanup: { archived: 1, skipped: { running: 1, queued: 0, review: 0, owner: 0, already: 0, failed: 0 } },
            },
          }
        }
        return { ok: true, value: current }
      },
    })
    cleanups.push(() => dock.dispose())
    await dock.openModal()

    const dlg = dock.dialog()
    const rowOf = (jobId: string) => [...dlg.querySelectorAll('.hb-jobs > li')].find(li => textOf(li).includes(jobId))!

    // 清理前
    expect(textOf(rowOf('job-site').querySelector('.hb-job-place-name')!)).toContain(siteTitle)

    // 清理归档
    await press(buttonNamed(dlg, '清理已完成的会话'))
    await press(buttonNamed(dlg, '归档 1 个'))

    // 清理后：w-site 已不在 workers 列表，但任务行仍保留「T3 · site · ...」，不退回「工作会话」
    const afterPlace = textOf(rowOf('job-site').querySelector('.hb-job-place-name')!)
    expect(afterPlace).toContain(siteTitle)
    expect(afterPlace).not.toBe('会话：工作会话')

    // 查找框搜「site」仍能命中已归档的工作会话任务
    await press(buttonNamed(dlg, '查找任务'))
    const input = dlg.querySelector<HTMLInputElement>('input[data-hb="find-input"]')!
    await typeNative(input, 'site')
    expect(rowOf('job-site').hasAttribute('hidden')).toBe(false)
    expect(rowOf('job-main-1').hasAttribute('hidden')).toBe(true)
  })

  it('活跃工作会话优先用 DSH 现名；旧宿主无 title 或异常类型回退「工作会话」', async () => {
    const view = baseView({
      workers: [
        { sessionId: 'w-live', title: '用户改过的新名字', state: 'idle' },
      ],
      jobs: [
        { id: 'job-live', state: 'completed', updatedAt: T0 - 1_000, sessionId: 'w-live', worker: true, title: 'T3 · 旧名字' },
        { id: 'job-legacy', state: 'completed', updatedAt: T0 - 2_000, sessionId: 'w-gone', worker: true },
        { id: 'job-bad', state: 'completed', updatedAt: T0 - 3_000, sessionId: 'w-bad', worker: true, title: 123 as unknown as string },
      ] as BridgeView['jobs'],
    })

    const dock = await mountRealDock({
      sessionId: 's-main',
      async respond() { return { ok: true, value: view } },
    })
    cleanups.push(() => dock.dispose())
    await dock.openModal()

    const dlg = dock.dialog()
    const placeText = (jobId: string) =>
      textOf([...dlg.querySelectorAll('.hb-jobs > li')].find(li => textOf(li).includes(jobId))!.querySelector('.hb-job-place-name')!)

    expect(placeText('job-live')).toContain('用户改过的新名字')
    expect(placeText('job-legacy')).toBe('会话：工作会话')
    expect(placeText('job-bad')).toBe('会话：工作会话')
  })
})

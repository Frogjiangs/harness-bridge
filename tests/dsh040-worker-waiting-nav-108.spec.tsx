// @vitest-environment jsdom
/**
 * 0.4.108 · ADAPT-2 前端原生 DSH 0.4 服务适配回归考题（jsdom 环境，零 esbuild 加载）：
 *
 * - settingsNavigation.open({ section: 'models' }) 优先调用；缺失 / 抛错 / reject / 返回 false 时平滑回退 DOM；
 * - 无用户手动覆盖时自动跟随 ctx.locale（'en'/'en-US' -> 'en'，'zh'/'zh-CN' -> 'zh'，动态切换与卸载清理），
 *   无 ctx.locale 时严格保持默认 'zh'；用户手动点 EN/中文 后始终以用户选择为准；
 * - bridge.css 尊重 --dsh-content-font-size 且平滑回退；dsh-client-caps.ts 与 BridgePanel.tsx 零 @deepseek-ai/* 运行时导入；
 * - 仅会话列表增减子会话时（不刷新 view、不等 2 秒轮询），JobsSection 子智能体徽标立刻刷新。
 *
 * Node 侧（独立工作会话 waitingForUser 下钻、hasLiveClient 无窗提示与 doctor.mjs esbuild 打包回归）
 * 位于 tests/dsh040-worker-waiting-nav-static-108.spec.ts。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDshClientCaps, normalizeHostLocale } from '../src/client/dsh-client-caps.ts'
import {
  LOCALE_STORAGE_KEY,
  getUiLocale,
  resetUiLocaleForTest,
  setUiLocale,
} from '../src/client/i18n.ts'
import type { BridgeView } from '../src/client/remote.ts'
import { T0, enabledLiveView, liveView, loadClientEntry, loadMergedClientCss, settleMicrotasks } from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function resolveRoot(): string {
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
    const candidate = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    if (existsSync(resolve(candidate, 'src/client/BridgePanel.tsx'))) return candidate
  }
  const cwd = process.cwd()
  if (existsSync(resolve(cwd, 'src/client/BridgePanel.tsx'))) return cwd
  return resolve(cwd, 'harness-bridge')
}

const ROOT = resolveRoot()
const cleanups: Array<() => Promise<unknown> | unknown> = []

beforeEach(() => {
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.lang = ''
  document.documentElement.removeAttribute('data-hb-lang')
})

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()?.() } catch { /* ignore */ }
  }
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  document.documentElement.lang = ''
  document.documentElement.removeAttribute('data-hb-lang')
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// 前端原生 DSH 0.4 服务适配（settingsNavigation / ctx.locale / --dsh-content-font-size）
// ---------------------------------------------------------------------------
describe('3. 前端原生 DSH 0.4 服务适配（dsh-client-caps.ts + index.tsx + i18n.ts + bridge.css）', () => {
  type SlotReg = {
    def: { name: string; id: string; label?: string; inject: (id: string) => Record<string, unknown> }
    Component: ComponentType<Record<string, unknown>>
  }

  async function mountWithClientCtx(opts: {
    view?: BridgeView
    settingsNavigation?: unknown
    locale?: unknown
    onEvent?: (ev: string, fn: (...args: unknown[]) => void) => () => void
    sessionList?: { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void }
  } = {}) {
    const entry = await loadClientEntry()
    vi.stubGlobal('__BRIDGE_CSS__', loadMergedClientCss().css)
    const disposers: Array<() => void> = []
    const regs: SlotReg[] = []
    const view = opts.view ?? liveView({
      sessionId: 'nav-108-s1',
      enabled: false,
      available: false,
      reason: 'subscription-not-configured',
      route: { simulation: false, protocol: 1, mode: 'auto', subscriptionRoutes: [], meters: {} },
    })
    let mounted = false
    const remoteService = {
      async request() { return { ok: true, value: view } },
    }
    const ctx: Record<string, unknown> = {
      fiber: {},
      effect(fn: () => () => void) { disposers.push(fn()) },
      remote: {
        $host: { isLoopback: true },
        async $mount() { mounted = true },
      },
      get(key: string) {
        if (key === 'remote.harnessBridge') return mounted ? remoteService : undefined
        if (key === 'settingsNavigation') return opts.settingsNavigation
        if (key === 'locale') return opts.locale
        return undefined
      },
      on(ev: string, fn: (...args: unknown[]) => void) {
        return opts.onEvent?.(ev, fn) ?? (() => {})
      },
      sessions: { subagentAddress: () => undefined, ...(opts.sessionList ? { list: opts.sessionList } : {}) },
      slots: {
        inject(_name: string, factory: () => () => void) { disposers.push(factory()) },
        register(def: SlotReg['def'], Component: ComponentType<Record<string, unknown>>) {
          regs.push({ def, Component })
          return () => {}
        },
      },
    }
    entry.apply(ctx as never)
    const dockReg = regs.find(r => r.def.name === 'conversation.input.right')!
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    const dispose = async () => {
      await act(async () => { root.unmount(); await settleMicrotasks() })
      container.remove()
      for (const d of disposers.splice(0).reverse()) d()
    }
    cleanups.push(dispose)
    await act(async () => {
      root.render(<dockReg.Component {...dockReg.def.inject(view.sessionId)} />)
      await settleMicrotasks()
    })
    return {
      container,
      regs,
      dockReg,
      dispose,
      openModal: async () => {
        const trigger = container.querySelector<HTMLButtonElement>('button.hb-open')!
        await act(async () => { trigger.click(); await settleMicrotasks() })
      },
    }
  }

  it('优先调用 ctx.settingsNavigation.open({ section: "models" })，失败或 DSH 0.3 缺失时平滑回退 DOM', async () => {
    // 3a. DSH 0.4 原生 settingsNavigation.open 可用时优先调用且不碰 DOM 按钮
    const openNative = vi.fn()
    const domModelsBtn = document.createElement('button')
    domModelsBtn.textContent = '模型'
    domModelsBtn.getBoundingClientRect = () => ({ width: 60, height: 24, top: 0, left: 0, right: 60, bottom: 24, x: 0, y: 0, toJSON: () => ({}) })
    const domClicked = vi.fn()
    domModelsBtn.addEventListener('click', domClicked)
    document.body.append(domModelsBtn)

    const m1 = await mountWithClientCtx({ settingsNavigation: { open: openNative } })
    await m1.openModal()
    const goBtn1 = [...m1.container.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('去设置添加账号'))!
    expect(goBtn1).toBeDefined()
    await act(async () => { goBtn1.click(); await settleMicrotasks() })
    expect(openNative).toHaveBeenCalledTimes(1)
    expect(openNative).toHaveBeenCalledWith({ section: 'models' })
    expect(domClicked).not.toHaveBeenCalled()
    expect(m1.container.querySelector('dialog')?.hasAttribute('open')).toBe(false)
    await m1.dispose()

    // 3b. DSH 0.3 缺失 settingsNavigation 或 open 抛错 / reject / 返回 false 时平滑回退 DOM 点击
    for (const nav of [
      undefined,
      { open: () => { throw new Error('unsupported') } },
      { open: async () => { throw new Error('async fail') } },
      { open: () => false },
    ]) {
      domClicked.mockClear()
      const m = await mountWithClientCtx({ settingsNavigation: nav })
      await m.openModal()
      const goBtn = [...m.container.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('去设置添加账号'))!
      expect(goBtn).toBeDefined()
      await act(async () => {
        goBtn.click()
        await new Promise(r => setTimeout(r, 15))
        await settleMicrotasks()
      })
      expect(domClicked, String(nav)).toHaveBeenCalledTimes(1)
      await m.dispose()
    }
  })

  it('无本地偏好覆盖时自动跟随 ctx.locale（en/en-US/zh 动态切换），无 ctx.locale 保持 zh，手动点击 EN/中文 后以用户选择为准', async () => {
    expect(normalizeHostLocale('en')).toBe('en')
    expect(normalizeHostLocale('en-US')).toBe('en')
    expect(normalizeHostLocale({ active: 'zh-CN' })).toBe('zh')
    expect(normalizeHostLocale({ getLocale: () => ({ active: 'en-GB' }) })).toBe('en')
    expect(normalizeHostLocale({ active: 'fr-FR' })).toBeUndefined()
    expect(normalizeHostLocale(undefined)).toBeUndefined()

    // 3a. 无 ctx.locale（DSH 0.3 / 现有测试环境）：严格保持默认 'zh'
    const m03 = await mountWithClientCtx({ view: enabledLiveView({ sessionId: 'locale-108-s0' }) })
    expect(getUiLocale()).toBe('zh')
    await m03.openModal()
    expect(m03.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('任务桥接')
    await m03.dispose()

    // 3b. 有 ctx.locale（DSH 0.4）且无本地偏好覆盖：初始 en-US 自动切英文，订阅切 zh-CN 实时回中文，再经 locale/change 切 en
    let activeLocale = 'en-US'
    const subListeners = new Set<() => void>()
    const eventListeners = new Set<(...args: unknown[]) => void>()
    const localeService = {
      getLocale: () => ({ active: activeLocale, revision: 1 }),
      subscribe: (fn: () => void) => {
        subListeners.add(fn)
        return () => { subListeners.delete(fn) }
      },
    }
    const m04 = await mountWithClientCtx({
      view: enabledLiveView({ sessionId: 'locale-108-s1' }),
      locale: localeService,
      onEvent: (ev, fn) => {
        if (ev === 'locale/change') eventListeners.add(fn)
        return () => { eventListeners.delete(fn) }
      },
    })
    expect(getUiLocale()).toBe('en')
    await m04.openModal()
    expect(m04.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('Task Bridge')

    // DSH 在设置里切到中文 -> 桥接面板自动切中文
    await act(async () => {
      activeLocale = 'zh-CN'
      for (const fn of subListeners) fn()
      await settleMicrotasks()
    })
    expect(getUiLocale()).toBe('zh')
    expect(m04.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('任务桥接')

    // DSH 通过 locale/change 事件切回英文 -> 桥接面板自动切英文
    await act(async () => {
      activeLocale = 'en'
      for (const fn of eventListeners) fn({ active: 'en' })
      await settleMicrotasks()
    })
    expect(getUiLocale()).toBe('en')
    expect(m04.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('Task Bridge')

    // 用户手动点击面板「中文」按钮 -> 写入 localStorage 覆盖，此后 DSH ctx.locale 再怎么切都不覆盖用户选择！
    const langBtn = m04.container.querySelector<HTMLButtonElement>('[data-hb="lang-toggle"]')!
    await act(async () => { langBtn.click(); await settleMicrotasks() })
    expect(getUiLocale()).toBe('zh')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh')
    expect(m04.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('任务桥接')

    await act(async () => {
      activeLocale = 'en-US'
      for (const fn of subListeners) fn()
      for (const fn of eventListeners) fn({ active: 'en-US' })
      await settleMicrotasks()
    })
    expect(getUiLocale()).toBe('zh')
    expect(m04.container.querySelector('[data-hb="title"]')?.textContent?.trim()).toBe('任务桥接')

    // 卸载清理：解绑订阅且清空 hostLocale，避免残留污染后续环境
    await m04.dispose()
    expect(subListeners.size).toBe(0)
    expect(eventListeners.size).toBe(0)

    // 已有 localStorage 覆盖时即使新挂载 en ctx.locale 仍尊重用户已存偏好
    resetUiLocaleForTest()
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh')
    const mSaved = await mountWithClientCtx({ locale: { getLocale: () => ({ active: 'en-US' }) } })
    expect(getUiLocale()).toBe('zh')
    await mSaved.dispose()

    // 单独验证 createDshClientCaps 在异常/空上下文下零抛错
    const emptyCaps = createDshClientCaps(undefined)
    expect(await emptyCaps.openSettingsSection('models')).toBe(false)
    expect(emptyCaps.readHostLocale()).toBeUndefined()
    setUiLocale('zh')
  })

  it('bridge.css 尊重 --dsh-content-font-size 平滑回退，且 dsh-client-caps.ts 与 BridgePanel.tsx 遵守零 @deepseek-ai/* 隔离红线', () => {
    const css = readFileSync(resolve(ROOT, 'src/client/bridge.css'), 'utf8')
    expect(css).toMatch(/var\(--dsh-content-font-size,\s*14px\)/)
    expect(css).toMatch(/--hb-fs-base:\s*clamp\([^)]*var\(--dsh-content-font-size,\s*14px\)[^)]*\)/)

    const capsSrc = readFileSync(resolve(ROOT, 'src/client/dsh-client-caps.ts'), 'utf8')
    expect(capsSrc).not.toMatch(/['"]@deepseek-ai\//)

    const panelSrc = readFileSync(resolve(ROOT, 'src/client/BridgePanel.tsx'), 'utf8')
    expect(panelSrc).not.toMatch(/['"]@deepseek-ai\//)
    expect(panelSrc).not.toContain('dsh-client-caps')
  })

  it('P2 #1: 仅会话列表增减子会话时（不刷新 view、不等 2 秒轮询），JobsSection 子智能体徽标立刻刷新', async () => {
    let snap: { byId: Record<string, { id: string; parentId?: string; running?: boolean }> } = {
      byId: { 'sub-live-w1': { id: 'sub-live-w1', running: true } },
    }
    const listListeners = new Set<() => void>()
    const sessionList = {
      getSnapshot: () => snap,
      subscribe: (fn: () => void) => {
        listListeners.add(fn)
        return () => { listListeners.delete(fn) }
      },
    }
    const view = enabledLiveView({
      sessionId: 'sub-live-main',
      jobs: [{ id: 'job-sub-live-1', state: 'running', sessionId: 'sub-live-w1', updatedAt: T0 }],
    })
    const m = await mountWithClientCtx({ view, sessionList })
    await m.openModal()
    expect(m.container.querySelector('[data-hb="job-subagents"]')).toBeNull()

    // 仅通知 DSH 会话列表新增 2 个子智能体（view 与 2s 轮询均未触发）
    await act(async () => {
      snap = {
        byId: {
          'sub-live-w1': { id: 'sub-live-w1', running: true },
          'child-1': { id: 'child-1', parentId: 'sub-live-w1', running: true },
          'child-2': { id: 'child-2', parentId: 'sub-live-w1', running: false },
        },
      }
      for (const fn of listListeners) fn()
      await settleMicrotasks()
    })
    expect(m.container.querySelector('[data-hb="job-subagents"]')?.textContent?.trim()).toBe('子智能体 2')
    await m.dispose()
  })
})

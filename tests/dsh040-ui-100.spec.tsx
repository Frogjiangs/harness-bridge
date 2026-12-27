// @vitest-environment jsdom
/**
 * DSH 0.4.0-rc.1 前端兼容回归考题（M1 窄窗按钮折叠 + M2 弹窗快捷键防穿透）：
 * 1. DSH 0.4.0 将 `--dsh-composer-model-*` 收窄到兄弟节点 `.uV2eYG_model` 上，
 *    桥接按钮须同时兼容 0.3.0 变量规则与 0.4.0 祖先 `[data-model-compact]` 属性折叠规则，
 *    且每条选择器遵守 `panel-style.spec.tsx` 的 `.hb-` 隔离约束。
 * 2. `<dialog className="hb-modal">` 仅在打开态挂载 `role="dialog"` 与 `aria-modal="true"`
 *    （供 DSH 0.4.0 `dsh-client-shortcuts` 识别弹窗），关闭态必须移除两者（避免锁死全局快捷键）；
 *    按 `Escape` 关闭时须 `stopPropagation()`，不得冒泡穿透到 `document` 触发底层弹层/快捷键。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  T0, enabledLiveView, loadClientEntry, loadMergedClientCss, mountRealDock, settleMicrotasks,
} from './r6/first-run/harness.tsx'

/** DSH 0.4.0 `dsh-client-ui-primitives` & `dsh-client-shortcuts` 用于判定模态层的精确选择器。 */
const DSH_040_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]'

const rawBridgeCss = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

function extractTopLevelRules(css: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = []
  let i = 0
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i++
    if (i >= css.length) break
    if (css[i] === '@') {
      const open = css.indexOf('{', i)
      const semi = css.indexOf(';', i)
      if (semi !== -1 && (open === -1 || semi < open)) { i = semi + 1; continue }
      if (open === -1) break
      let depth = 1
      i = open + 1
      while (i < css.length && depth > 0) {
        if (css[i] === '{') depth++
        else if (css[i] === '}') depth--
        i++
      }
      continue
    }
    const open = css.indexOf('{', i)
    if (open === -1) break
    const close = css.indexOf('}', open + 1)
    if (close === -1) break
    const selector = css.slice(i, open).trim()
    const body = css.slice(open + 1, close).trim()
    if (selector) out.push({ selector, body })
    i = close + 1
  }
  return out
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('DSH 0.4.0 前端 M1 · 窄窗输入栏桥接按钮折叠（0.3 / 0.4 双兼容）', () => {
  it('保留 0.3.0 CSS 变量折叠规则，并补齐 0.4.0 [data-model-compact] 折叠规则且在真实 DOM 结构下生效', async () => {
    // 1. 保留 0.3.0 原有自定义属性与 @container style(...) 规则
    expect(rawBridgeCss).toMatch(/\.hb-open-icon\s*\{[^}]*display:\s*var\(--dsh-composer-model-icon-display,\s*none\)/)
    expect(rawBridgeCss).toMatch(/@container\s+style\(--dsh-composer-model-text-display:\s*none\)\s*\{[\s\S]*?\.hb-open-text\s*\{/)

    // 2. 提取基于 [data-model-compact] 的规则，确认每条选择器遵守 hb- 隔离规则
    const compactRules = extractTopLevelRules(rawBridgeCss).filter(r => r.selector.includes('[data-model-compact]'))
    expect(compactRules.length, 'bridge.css 缺少针对 DSH 0.4.0 [data-model-compact] 的折叠规则').toBeGreaterThanOrEqual(2)
    for (const rule of compactRules) {
      for (const sel of rule.selector.split(',').map(s => s.trim())) {
        expect(sel, sel).toMatch(/\.hb-/)
        for (const [, name] of sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) expect(name, sel).toMatch(/^hb-/)
      }
    }

    // 3. 在模拟 DSH 0.4.0 输入栏 DOM（变量仅设在兄弟节点 .uV2eYG_model，不落在 .uV2eYG_row）上挂载真实 SessionDock
    const entry = await loadClientEntry()
    const disposers: Array<() => void> = []
    let dockSlot: { def: { inject: (id: string) => Record<string, unknown> }; Component: ComponentType<Record<string, unknown>> } | undefined
    const ctx = {
      fiber: {},
      effect(fn: () => () => void) { disposers.push(fn()) },
      remote: { $host: { isLoopback: true }, async $mount() {} },
      get() { return undefined },
      sessions: { subagentAddress: () => undefined },
      slots: {
        inject(_name: string, factory: () => () => void) { disposers.push(factory()) },
        register(def: { name: string; inject: (id: string) => Record<string, unknown> }, Component: ComponentType<Record<string, unknown>>) {
          if (def.name === 'conversation.input.right') dockSlot = { def, Component }
          return () => {}
        },
      },
    }
    vi.stubGlobal('__BRIDGE_CSS__', loadMergedClientCss().css)
    entry.apply(ctx as never)
    expect(dockSlot).toBeDefined()

    // 仅注入紧凑规则的独立样式表供 jsdom getComputedStyle 准确验证，避免 jsdom 旧 CSSOM 解析器被前文 @container 打断
    const style = document.createElement('style')
    style.textContent = `.hb-open-icon { display: none; }\n` + compactRules.map(r => `${r.selector} { ${r.body} }`).join('\n')
    document.head.append(style)

    const row = document.createElement('div')
    row.className = 'uV2eYG_row'
    const modelSibling = document.createElement('div')
    modelSibling.className = 'uV2eYG_model'
    // 复现 DSH 0.4.0 差异：CSS 变量只写在兄弟 .uV2eYG_model 上，.uV2eYG_trailing 无法继承
    modelSibling.style.setProperty('--dsh-composer-model-text-display', 'none')
    modelSibling.style.setProperty('--dsh-composer-model-icon-display', 'block')
    const trailing = document.createElement('div')
    trailing.className = 'uV2eYG_trailing'
    row.append(modelSibling, trailing)
    document.body.append(row)

    const root = createRoot(trailing)
    onTestFinished(async () => {
      await act(async () => { root.unmount(); await settleMicrotasks() })
      row.remove()
      style.remove()
      for (const d of disposers.reverse()) d()
      vi.unstubAllGlobals()
    })

    const Comp = dockSlot!.Component
    await act(async () => { root.render(<Comp {...dockSlot!.def.inject('dsh040-compact-s1')} />) })
    await act(async () => { await settleMicrotasks() })

    const icon = trailing.querySelector<HTMLElement>('.hb-open-icon')!
    const text = trailing.querySelector<HTMLElement>('.hb-open-text')!
    expect(icon).not.toBeNull()
    expect(text).not.toBeNull()

    // 宽窗（无 data-model-compact）：图标隐藏，文字正常在布局流中
    expect(getComputedStyle(icon).display).toBe('none')
    expect(getComputedStyle(text).position).not.toBe('absolute')

    // 窄窗（DSH 0.4.0 observeControlRow 挂上 data-model-compact）：即使兄弟节点才设变量，桥接按钮仍折叠为图标且文字视口隐藏
    row.toggleAttribute('data-model-compact', true)
    expect(getComputedStyle(icon).display).toBe('block')
    expect(getComputedStyle(text).position).toBe('absolute')
    expect(getComputedStyle(text).overflow).toBe('hidden')
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap')
    expect(compactRules.some(r => icon.matches(r.selector) && /display:\s*block/.test(r.body))).toBe(true)
    expect(compactRules.some(r => text.matches(r.selector) && /clip-path:\s*inset\(50%\)/.test(r.body))).toBe(true)

    // 恢复宽窗（移除 data-model-compact）：还原显示文字、隐藏图标
    row.removeAttribute('data-model-compact')
    expect(getComputedStyle(icon).display).toBe('none')
    expect(getComputedStyle(text).position).not.toBe('absolute')
  })
})

describe('DSH 0.4.0 前端 M2 · 弹窗动态 role/aria-modal 与 Esc 防冒泡穿透', () => {
  it('关闭态绝不命中 DSH 0.4.0 modalSelector，打开态命中，且 Esc 关闭（含长按 repeat）绝不冒泡到 document', async () => {
    const view = enabledLiveView({ sessionId: 'dsh040-modal-s1', connected: true, allowSend: true })
    const dock = await mountRealDock({
      sessionId: 'dsh040-modal-s1',
      async respond() { return { ok: true, value: view } },
    })
    onTestFinished(() => dock.dispose())

    const dlg = dock.dialog()

    // 1. 关闭态：绝不可带静态 role="dialog" 或 aria-modal="true"，避免锁死 DSH 0.4.0 全部全局快捷键
    expect(dlg.hasAttribute('open')).toBe(false)
    expect(dlg.getAttribute('role')).toBeNull()
    expect(dlg.getAttribute('aria-modal')).toBeNull()
    expect(document.querySelectorAll(DSH_040_MODAL_SELECTOR)).toHaveLength(0)

    // 2. 打开态：同时具备 role="dialog" 与 aria-modal="true"，被 DSH 0.4.0 dsh-client-shortcuts 准确识别为模态层
    await dock.openModal()
    expect(dlg.hasAttribute('open')).toBe(true)
    expect(dlg.getAttribute('role')).toBe('dialog')
    expect(dlg.getAttribute('aria-modal')).toBe('true')
    const activeModals = [...document.querySelectorAll(DSH_040_MODAL_SELECTOR)]
    expect(activeModals).toEqual([dlg])

    // 3. 在 document 挂 DSH 0.4.0 风格监听（不检查 defaultPrevented，模拟 dsh-client-ui-chat / dsh-client-shortcuts）
    const leakedEsc: Array<{ repeat: boolean; defaultPrevented: boolean }> = []
    const onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') leakedEsc.push({ repeat: ev.repeat, defaultPrevented: ev.defaultPrevented })
    }
    document.addEventListener('keydown', onDocKeyDown)
    onTestFinished(() => document.removeEventListener('keydown', onDocKeyDown))

    const panel = dlg.querySelector<HTMLElement>('.hb-panel')!
    expect(panel).not.toBeNull()

    // 3a. 长按 Esc (repeat: true)：不关闭面板，且必须阻断冒泡不穿透给底层 DSH
    await act(async () => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true }))
      await settleMicrotasks()
    })
    expect(dlg.hasAttribute('open')).toBe(true)
    expect(leakedEsc).toEqual([])

    // 3b. 单次 Esc：关闭桥接面板，且绝不冒泡到 document
    await act(async () => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await settleMicrotasks()
    })
    expect(dlg.hasAttribute('open')).toBe(false)
    expect(leakedEsc, 'Esc 关闭桥接面板时冒泡穿透到了 document').toEqual([])

    // 4. 关闭后：立即撤回 role 与 aria-modal，恢复 DSH 0.4.0 全局快捷键
    expect(dlg.getAttribute('role')).toBeNull()
    expect(dlg.getAttribute('aria-modal')).toBeNull()
    expect(document.querySelectorAll(DSH_040_MODAL_SELECTOR)).toHaveLength(0)
  })
})

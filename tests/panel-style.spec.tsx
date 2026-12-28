import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const css = read('../src/client/bridge.css').replace(/\/\*[\s\S]*?\*\//g, '')
const source = read('../src/client/BridgePanel.tsx')

describe('bridge.css', () => {
  it('每条选择器都限定在 hb- 类名内，且只用 hb- 类名', () => {
    const preludes = [...css.matchAll(/([^{};]+)\{/g)]
      .map(m => (m[1] ?? '').trim())
      .filter(prelude => !prelude.startsWith('@'))
    expect(preludes.length).toBeGreaterThan(30)
    for (const prelude of preludes) {
      for (const selector of prelude.split(',').map(s => s.trim())) {
        expect(selector, selector).toMatch(/\.hb-/)
        for (const [, name] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) expect(name, selector).toMatch(/^hb-/)
      }
    }
  })

  it('小节标题不在词中间断行：旁边那行先让', () => {
    const at = css.indexOf('.hb-section-head > .hb-section-title {')
    expect(css.slice(at, css.indexOf('}', at))).toMatch(/overflow-wrap: normal; word-break: keep-all;/)
    expect(css.slice(css.indexOf('}', at))).not.toMatch(/\.hb-section-title[^{}]*\{[^}]*(?:overflow-wrap|word-break)/)
  })

  it('不引入外部资源，继承页面深浅色，旧引擎有暗色回退', () => {
    expect(css).not.toMatch(/@import|url\(/i)
    expect(css).toMatch(/color-scheme:\s*var\(--hb-color-scheme\)/)
    expect(css).not.toMatch(/color-scheme:\s*var\(--hb-color-scheme,\s*light dark\)/)
    expect(css).toMatch(/light-dark\(/)
    expect(css).toMatch(/@supports not \(color: light-dark\(/)
    expect(css).toMatch(/prefers-color-scheme:\s*dark/)
    expect(css).toMatch(/forced-colors:\s*active/)
  })

  it('程序焦点容器不画框；键盘 Tab 到滚动正文时在内侧画完整四边焦点框', () => {
    expect(css).toMatch(/\.hb-panel:focus[\s\S]*?outline:\s*none/)
    expect(css).toMatch(/\.hb-modal:focus[\s\S]*?outline:\s*none/)
    expect(css).toMatch(/\.hb-body:focus\s*\{\s*outline:\s*none;\s*\}/)
    expect(css).toMatch(/\.hb-body:focus-visible\s*\{[^}]*outline-offset:\s*-2px/)
  })
})

describe('BridgePanel.tsx 与 src/client/panel/* 模块边界', () => {
  it('BridgePanel.tsx 轻量化门面只依赖 react、同层纯模块与 ./panel/*；不引入样式、入口或通信层', () => {
    const imports = [...source.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    const allowedTop = new Set(['react', './TraceView.tsx', './i18n.ts', './panel-errors.ts', './panel-meters.ts', './panel-jobs.ts'])
    for (const imp of imports) {
      expect(allowedTop.has(imp) || /^\.\/panel\/[A-Za-z0-9_-]+\.tsx?$/.test(imp), `unexpected import in BridgePanel.tsx: ${imp}`).toBe(true)
    }
    expect(imports.some(imp => imp.startsWith('./panel/'))).toBe(true)
    expect(source.split(/\r?\n/).length).toBeLessThanOrEqual(350)
    expect(source).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(source).not.toMatch(/import\s+['"][^'"]*\.css['"]/)
    expect(source).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*['"]\.\/(?:index\.tsx|remote\.ts)['"]/m)

    const errorsSource = read('../src/client/panel-errors.ts')
    expect([...errorsSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual(['./i18n.ts'])
    const metersSource = read('../src/client/panel-meters.ts')
    expect([...metersSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual(['./panel-errors.ts'])
    const jobsSource = read('../src/client/panel-jobs.ts')
    const jobsImports = [...jobsSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(jobsImports).toEqual(['./panel-errors.ts', './panel-meters.ts', '../protocol.ts'])
    expect(jobsSource).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(jobsSource).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
    expect(jobsSource).not.toMatch(/\.css['"]/)
    expect(jobsSource).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*['"]\.\/remote\.ts['"]/m)
  })

  it('递归扫描 src/client/panel/*.ts(x)：严守零 @deepseek-ai/*、零 CSS/入口/通信层、安全 DOM 与 ≤550 行红线', () => {
    const panelDir = fileURLToPath(new URL('../src/client/panel/', import.meta.url))
    const panelFiles = readdirSync(panelDir).filter(name => /\.tsx?$/.test(name)).sort()
    expect(panelFiles.length).toBeGreaterThanOrEqual(8)
    const allowedParent = new Set([
      'react',
      '../TraceView.tsx',
      '../i18n.ts',
      '../trace-model.ts',
      '../panel-errors.ts',
      '../panel-meters.ts',
      '../panel-jobs.ts',
    ])
    for (const file of panelFiles) {
      const text = read(`../src/client/panel/${file}`)
      expect(text.split(/\r?\n/).length, `panel/${file} exceeds 550 lines`).toBeLessThanOrEqual(550)
      expect(text, `panel/${file} must not import @deepseek-ai/*`).not.toMatch(/from\s+['"]@deepseek-ai\//)
      expect(text, `panel/${file} must not import CSS`).not.toMatch(/\.css['"]/)
      expect(text, `panel/${file} must not import index.tsx`).not.toMatch(/index\.tsx['"]/)
      expect(text, `panel/${file} must not runtime-import remote.ts`).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*remote\.ts['"]/m)
      expect(text, `panel/${file} must not inject HTML`).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
      expect(text, `panel/${file} must not render password input`).not.toMatch(/type=["']password["']/)
      expect(text, `panel/${file} must not access network`).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket/)
      const runtimeImports = [...text.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
      for (const imp of runtimeImports) {
        expect(
          allowedParent.has(imp) || /^\.\/[A-Za-z0-9_-]+\.tsx?$/.test(imp),
          `unexpected runtime import in panel/${file}: ${imp}`,
        ).toBe(true)
      }
    }
  })

  it('不注入 HTML，不渲染密码框', () => {
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
    expect(source).not.toMatch(/type=["']password["']/)
  })
})

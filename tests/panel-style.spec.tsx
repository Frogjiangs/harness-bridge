import { readFileSync } from 'node:fs'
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

describe('BridgePanel.tsx', () => {
  it('只依赖 react、同层展示组件 TraceView 与纯模块 panel-errors/panel-meters/panel-jobs/i18n：不引入样式、入口或通信层', () => {
    const imports = [...source.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(imports).toEqual(['react', './TraceView.tsx', './i18n.ts', './panel-errors.ts', './panel-meters.ts', './panel-jobs.ts'])
    expect(source).not.toMatch(/import\s+['"][^'"]*\.css['"]/)
    const errorsSource = read('../src/client/panel-errors.ts')
    expect([...errorsSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual(['./i18n.ts'])
    const metersSource = read('../src/client/panel-meters.ts')
    expect([...metersSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual(['./panel-errors.ts'])
    const jobsSource = read('../src/client/panel-jobs.ts')
    const jobsImports = [...jobsSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(jobsImports).toEqual(['./panel-errors.ts', './panel-meters.ts'])
    expect(jobsSource).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(jobsSource).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
    expect(jobsSource).not.toMatch(/\.css['"]/)
    expect(jobsSource).not.toMatch(/^(?:import|export)\s(?!type\s)[^'"]*['"]\.\/remote\.ts['"]/m)
  })

  it('不注入 HTML，不渲染密码框', () => {
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
    expect(source).not.toMatch(/type=["']password["']/)
  })
})

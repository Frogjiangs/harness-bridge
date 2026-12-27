import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const css = read('../../../src/client/trace.css').replace(/\/\*[\s\S]*?\*\//g, '')
const source = read('../../../src/client/TraceView.tsx')

describe('trace.css', () => {
  it('每条选择器都限定在 hb- 类名内，且所有类名均以 hb- 开头', () => {
    const preludes = [...css.matchAll(/([^{};]+)\{/g)]
      .map(m => (m[1] ?? '').trim())
      .filter(prelude => !prelude.startsWith('@'))
    expect(preludes.length).toBeGreaterThan(20)
    for (const prelude of preludes) {
      for (const selector of prelude.split(',').map(s => s.trim())) {
        expect(selector, selector).toMatch(/\.hb-/)
        for (const [, name] of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
          expect(name, selector).toMatch(/^hb-/)
        }
      }
    }
  })

  it('不引入外部资源，继承原生深浅色、旧引擎回退、窄屏、键盘焦点、减动效与高对比度', () => {
    expect(css).not.toMatch(/@import|url\(/i)
    expect(css).toMatch(/color-scheme:\s*var\(--hb-color-scheme\)/)
    expect(css).not.toMatch(/color-scheme:\s*var\(--hb-color-scheme,\s*light dark\)/)
    expect(css).toMatch(/light-dark\(/)
    expect(css).toMatch(/@supports not \(color: light-dark\(/)
    expect(css).toMatch(/prefers-color-scheme:\s*dark/)
    expect(css).toMatch(/@media \(max-width:\s*30rem\)/)
    expect(css).toMatch(/@media \(pointer:\s*coarse\)/)
    expect(css).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/)
    expect(css).toMatch(/@media \(forced-colors:\s*active\)/)
    expect(css).toMatch(/:focus-visible/)
  })

  it('可被主控按文件名顺序与 bridge.css 一同合并', () => {
    const clientDir = new URL('../../../src/client/', import.meta.url)
    const stylesheets = readdirSync(clientDir).filter(name => name.endsWith('.css')).sort()
    expect(stylesheets).toContain('bridge.css')
    expect(stylesheets).toContain('trace.css')
    expect(stylesheets.indexOf('bridge.css')).toBeLessThan(stylesheets.indexOf('trace.css'))
  })
})

describe('TraceView.tsx', () => {
  it('只依赖 react 与同层纯模块 trace-model.ts / i18n.ts：不 import CSS、主控入口、通信层或 Node 模块', () => {
    const imports = [...source.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(imports).toEqual(['react', './trace-model.ts', './i18n.ts'])
    expect(source).not.toMatch(/\.css['"]/)
    const modelSource = read('../../../src/client/trace-model.ts')
    expect([...modelSource.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])).toEqual([])
    expect(modelSource).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(modelSource).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
    expect(modelSource).not.toMatch(/\.css['"]/)
  })

  it('不注入原始 HTML、不访问网络、不渲染密码框', () => {
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/)
    expect(source).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket/)
    expect(source).not.toMatch(/type=["']password["']/)
  })
})

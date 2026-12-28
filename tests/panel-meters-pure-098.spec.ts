/**
 * 0.4.98：轻度剪线架构边界 — src/client/panel-meters.ts 独立无 DSH/React 运行时依赖 + 纯函数直测。
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  linesDown, meterHardError, money, rawReasonCode, remainingText, summarizeFolded,
  type MeterModel,
} from '../src/client/panel-meters.ts'

describe('轻度剪线架构边界：src/client/panel-meters.ts 独立无 DSH/React/样式依赖', () => {
  it('panel-meters.ts 存在且只允许导入同层纯模块 ./panel-errors.ts', () => {
    const file = fileURLToPath(new URL('../src/client/panel-meters.ts', import.meta.url))
    expect(existsSync(file)).toBe(true)
    const src = readFileSync(file, 'utf8')
    const runtimeImports = [...src.matchAll(/^import\s(?!type\s)[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(runtimeImports.every(imp => imp === './panel-errors.ts')).toBe(true)
    expect(src).not.toMatch(/from\s+['"]@deepseek-ai\//)
    expect(src).not.toMatch(/from\s+['"]react(?:-dom)?['"]/)
  })

  it('summarizeFolded 精确汇总异类硬错误、同类硬错误和没读到用量', () => {
    const mk = (name: string, text: string, tone: 'err' | 'warn' | 'muted' | 'ok'): MeterModel => ({
      name, status: { text, tone }, rows: [], facts: [], stale: false,
    })
    expect(summarizeFolded([mk('Go 2', '密钥无效', 'err'), mk('Go 3', '没权限', 'err')]))
      .toEqual({ text: '1 个密钥无效、1 个没权限', tone: 'err' })
    expect(summarizeFolded([mk('Go 2', '密钥无效', 'err'), mk('Go 3', '密钥无效', 'err')]))
      .toEqual({ text: '2 个密钥无效', tone: 'err' })
    expect(summarizeFolded([mk('Go 2', '没读到用量，会自动再查', 'muted'), mk('Go 3', '没读到用量，会自动再查', 'muted')]))
      .toEqual({ text: '2 个没读到用量', tone: 'muted' })
    expect(summarizeFolded([mk('Go 2', '额度用完', 'warn'), mk('Go 3', '没读到用量，会自动再查', 'muted')]))
      .toEqual({ text: '1 个额度用完、1 个没读到用量', tone: 'warn' })
    expect(summarizeFolded([mk('Go 2', '密钥无效', 'err'), mk('Go 3', '没读到用量，会自动再查', 'muted'), mk('Go 4', '额度用完', 'warn')]))
      .toEqual({ text: '1 个密钥无效、1 个额度用完、1 个没读到用量', tone: 'err' })
  })

  it('rawReasonCode / meterHardError / linesDown / remainingText / money 边界值稳定', () => {
    expect(rawReasonCode({ reason: 'Account.RegionUnavailable: switch to Global' })).toBe('HTTP_403')
    expect(rawReasonCode({ reason: '地区不可用，请切换全球节点' })).toBe('HTTP_403')
    expect(meterHardError({ reason: 'Account.RegionUnavailable' })).toBe('没权限')
    expect(linesDown({
      simulation: false, available: false,
      route: { simulation: false, mode: 'auto', meters: { go: { eligible: false, reason: 'Account.RegionUnavailable' } } },
    }, Date.now())).toMatchObject({ kind: 'error', label: '没权限', tone: 'err' })
    expect(remainingText(0)).toBe('0%')
    expect(remainingText(0.4)).toBe('<1%')
    expect(remainingText(99.9)).toBe('99%')
    expect(remainingText(100)).toBe('100%')
    expect(money(0.001, '$')).toBe('<$0.01')
  })
})

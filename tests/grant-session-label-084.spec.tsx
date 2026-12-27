// @vitest-environment jsdom
/**
 * 0.4.84 · BridgePanel 「已记住会话」 UUID 隐藏与标题回退单测（TDD 先红后绿）：
 * - 裸 UUID 与 `session-` 前缀 UUID 不在「管理连接 / 已记住会话」或 `cleanupOnly` 视图中裸露；
 * - 标题优先取 `grant.sessionLabel`，再回退前端 `sessionTitle` 目录，且忽略 UUID 假标题；
 * - 保留字面 `'主会话'` 与非 UUID 短 ID 历史契约（不破坏 `remember-panel` / `forget-refresh` / `moved-disable`）。
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView } from '../src/client/BridgePanel.tsx'
import type { RememberGrantView, RememberView } from '../src/client/remote.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 26, 12, 0, 0)
const BARE_UUID = '123e4567-e89b-12d3-a456-426614174000'
const PREFIXED_UUID_BODY = '987f6543-21ba-43dc-ba98-76543210fedc'
const PREFIXED_UUID = `session-${PREFIXED_UUID_BODY}`

function makeRemember(grant: RememberGrantView, over: Partial<RememberView> = {}): RememberView {
  return {
    grant,
    hasCompletedJob: true,
    eligible: true,
    needsRememberedArg: false,
    ...over,
  }
}

function baseView(over: Partial<BridgeView> = {}): BridgeView {
  return {
    simulation: false,
    sessionId: 'sess-current-084',
    available: true,
    busy: false,
    model: 'flash-1214',
    provider: 'smart-flash-live',
    enabled: true,
    alias: 'dev-084-alias',
    connected: true,
    allowSend: true,
    host: { bridgeVersion: '0.4.84', flashAvailable: true, capabilities: [] },
    jobs: [{ id: 'job-084', state: 'completed', updatedAt: T0 }],
    ...over,
  }
}

function textOf(el: ParentNode): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function kvValue(scope: ParentNode, key: string): string {
  const terms = [...scope.querySelectorAll('dt')]
  const hit = terms.find(dt => textOf(dt) === key)
  const dd = hit?.nextElementSibling
  if (!hit || dd?.tagName !== 'DD') {
    throw new Error(`未找到键值项「${key}」，现有：${terms.map(t => textOf(t)).join(' / ')}`)
  }
  return textOf(dd)
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => { root.unmount() })
  host.remove()
})

function renderPanel(view: BridgeView, sessionTitle?: (sessionId: string) => string | undefined) {
  const send = vi.fn(async (): Promise<BridgeView> => view)
  act(() => {
    root.render(
      sessionTitle !== undefined
        ? <BridgePanel view={view} send={send} close={() => {}} sessionTitle={sessionTitle} />
        : <BridgePanel view={view} send={send} close={() => {}} />,
    )
  })
}

function openManage() {
  const btn = host.querySelector<HTMLButtonElement>('.hb-manage-toggle')
  if (!btn) throw new Error('未找到「管理连接」按钮 .hb-manage-toggle')
  act(() => { btn.click() })
}

function manageRegion(): HTMLElement {
  const el = host.querySelector<HTMLElement>('[role="group"][aria-label="管理连接"]')
  if (!el) throw new Error('未找到「管理连接」区域')
  return el
}

function rememberRegion(): HTMLElement {
  const el = host.querySelector<HTMLElement>('[data-hb-remember="active"]')
  if (!el) throw new Error('未找到已记住本机区块 [data-hb-remember="active"]')
  return el
}

function rememberedSessionValue(): string {
  const summary = host.querySelector<HTMLElement>('[data-hb-remember-summary]')
  if (!summary) throw new Error('未找到已记住本机摘要 [data-hb-remember-summary]')
  return kvValue(summary, '已记住会话')
}

describe('0.4.84 · 管理连接与清理视图「已记住会话」UUID 脱敏与标题回退', () => {
  it('1. 非当前会话 + 裸 UUID 无标题时显示「主会话（未命名）」且不露出原始 UUID', () => {
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: BARE_UUID,
        isCurrentSession: false,
        write: true,
        rememberedAt: T0,
      }),
    }))
    openManage()
    expect(rememberedSessionValue()).toBe('主会话（未命名）')
    expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    expect(textOf(host)).not.toContain(BARE_UUID)
  })

  it('2. 非当前会话 + session- 前缀 UUID 无标题时显示「主会话（未命名）」且不露出原始 UUID', () => {
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: PREFIXED_UUID,
        isCurrentSession: false,
        write: false,
        rememberedAt: T0,
      }),
    }))
    openManage()
    expect(rememberedSessionValue()).toBe('主会话（未命名）')
    expect(textOf(manageRegion())).not.toContain(PREFIXED_UUID)
    expect(textOf(manageRegion())).not.toContain(PREFIXED_UUID_BODY)
    expect(textOf(host)).not.toContain(PREFIXED_UUID_BODY)
  })

  it.each([
    ['裸 UUID', BARE_UUID, BARE_UUID],
    ['session- 前缀 UUID', PREFIXED_UUID, PREFIXED_UUID_BODY],
  ])('3. 非当前会话 + %s + sessionLabel「研发主线」时只显示标题、不拼括号 UUID', (_kind, uuid, uuidBody) => {
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: uuid,
        sessionLabel: '研发主线',
        isCurrentSession: false,
        write: true,
        rememberedAt: T0,
      }),
    }))
    openManage()
    expect(rememberedSessionValue()).toBe('研发主线')
    expect(textOf(manageRegion())).not.toContain(uuid)
    expect(textOf(manageRegion())).not.toContain(uuidBody)
  })

  it('4. 非当前会话 + UUID + 无 sessionLabel 时回退前端 sessionTitle 目录「前端标题」', () => {
    const lookup = vi.fn((id: string) => (id === BARE_UUID ? '前端标题' : undefined))
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: BARE_UUID,
        isCurrentSession: false,
        write: true,
        rememberedAt: T0,
      }),
    }), lookup)
    openManage()
    expect(rememberedSessionValue()).toBe('前端标题')
    expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    expect(textOf(host)).not.toContain(BARE_UUID)
  })

  it('5a. 非当前会话 + UUID + sessionLabel 为 UUID 假标题时忽略并改用 sessionTitle「真实标题」', () => {
    const lookup = vi.fn((id: string) => (id === BARE_UUID ? '真实标题' : undefined))
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: BARE_UUID,
        sessionLabel: BARE_UUID,
        isCurrentSession: false,
        write: true,
        rememberedAt: T0,
      }),
    }), lookup)
    openManage()
    expect(rememberedSessionValue()).toBe('真实标题')
    expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    expect(textOf(host)).not.toContain(BARE_UUID)
  })

  it('5b. 非当前会话 + UUID + sessionLabel 与 sessionTitle 均为 UUID 时回落「主会话（未命名）」', () => {
    const lookup = vi.fn((id: string) => (id === BARE_UUID ? PREFIXED_UUID : undefined))
    renderPanel(baseView({
      connected: false,
      remembered: false,
      remember: makeRemember({
        sessionId: BARE_UUID,
        sessionLabel: BARE_UUID,
        isCurrentSession: false,
        write: false,
        rememberedAt: T0,
      }),
    }), lookup)
    openManage()
    expect(rememberedSessionValue()).toBe('主会话（未命名）')
    expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    expect(textOf(manageRegion())).not.toContain(PREFIXED_UUID)
    expect(textOf(manageRegion())).not.toContain(PREFIXED_UUID_BODY)
  })

  describe('6. 当前会话（isCurrentSession: true）+ UUID', () => {
    it('无标题时显示「当前会话」且管理连接中不露出原始 UUID', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        remembered: true,
        remember: makeRemember({
          sessionId: BARE_UUID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('当前会话')
      expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    })

    it('带 sessionLabel「研发主线」时显示「当前会话（研发主线）」', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        remembered: true,
        remember: makeRemember({
          sessionId: BARE_UUID,
          sessionLabel: '研发主线',
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('当前会话（研发主线）')
      expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    })

    it('无 sessionLabel 但前端 sessionTitle 查回「研发主线」时显示「当前会话（研发主线）」', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        remembered: true,
        remember: makeRemember({
          sessionId: BARE_UUID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }), id => (id === BARE_UUID ? '研发主线' : undefined))
      openManage()
      expect(rememberedSessionValue()).toBe('当前会话（研发主线）')
      expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    })

    it('sessionLabel 为字面「主会话」时保留并显示「当前会话（主会话）」（守住 remember-panel 契约）', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        remembered: true,
        remember: makeRemember({
          sessionId: BARE_UUID,
          sessionLabel: '主会话',
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('当前会话（主会话）')
      expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    })

    it('sessionLabel 为 UUID 假标题时忽略并显示「当前会话」', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        remembered: true,
        remember: makeRemember({
          sessionId: BARE_UUID,
          sessionLabel: BARE_UUID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('当前会话')
      expect(textOf(manageRegion())).not.toContain(BARE_UUID)
    })
  })

  describe('7. 非 UUID 短 ID 回归守卫', () => {
    it('sess-A 配 sessionLabel「主会话」仍显示「主会话（sess-A）」', () => {
      renderPanel(baseView({
        sessionId: 'sess-B',
        connected: false,
        remembered: false,
        remember: makeRemember({
          sessionId: 'sess-A',
          sessionLabel: '主会话',
          isCurrentSession: false,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('主会话（sess-A）')
    })

    it('other-077 无标题仍显示「other-077」', () => {
      renderPanel(baseView({
        sessionId: 'session-077',
        connected: false,
        remembered: false,
        remember: makeRemember({
          sessionId: 'other-077',
          isCurrentSession: false,
          write: true,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('other-077')
    })

    it('session-B-081 无标题仍显示「session-B-081」', () => {
      renderPanel(baseView({
        sessionId: 'session-A-081',
        connected: false,
        remembered: false,
        remember: makeRemember({
          sessionId: 'session-B-081',
          isCurrentSession: false,
          write: false,
          rememberedAt: T0,
        }),
      }))
      openManage()
      expect(rememberedSessionValue()).toBe('session-B-081')
    })
  })

  describe('8. cleanupOnly 紧急清理视图（isCurrentSession: true + UUID）', () => {
    it('无标题时显示「当前会话」且不露出原始 UUID', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        enabled: false,
        alias: '',
        connected: false,
        allowSend: false,
        remembered: false,
        remember: makeRemember({
          sessionId: BARE_UUID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      const region = rememberRegion()
      expect(kvValue(region, '记住权限')).toBe('当前未连接')
      expect(region.querySelector('[data-hb-action="change-permission"]')).toBeNull()
      expect(region.querySelector('[data-hb-action="revoke-remember"]')).not.toBeNull()
      expect(rememberedSessionValue()).toBe('当前会话')
      expect(textOf(region)).not.toContain(BARE_UUID)
    })

    it('sessionLabel 为 UUID 假标题时仍显示「当前会话」且不露出原始 UUID', () => {
      renderPanel(baseView({
        sessionId: PREFIXED_UUID,
        enabled: false,
        alias: '',
        connected: false,
        allowSend: false,
        remembered: false,
        remember: makeRemember({
          sessionId: PREFIXED_UUID,
          sessionLabel: PREFIXED_UUID,
          isCurrentSession: true,
          write: true,
          rememberedAt: T0,
        }),
      }))
      const region = rememberRegion()
      expect(kvValue(region, '记住权限')).toBe('当前未连接')
      expect(rememberedSessionValue()).toBe('当前会话')
      expect(textOf(region)).not.toContain(PREFIXED_UUID)
      expect(textOf(region)).not.toContain(PREFIXED_UUID_BODY)
    })

    it('cleanupPending 下无 sessionLabel 时透传前端 sessionTitle 显示「当前会话（待清理主会话）」且不露出原始 UUID', () => {
      renderPanel(baseView({
        sessionId: BARE_UUID,
        enabled: true,
        connected: false,
        remembered: false,
        rememberVersion: 1,
        remember: makeRemember(
          {
            sessionId: BARE_UUID,
            isCurrentSession: true,
            write: true,
            rememberedAt: T0,
          },
          { cleanupPending: true },
        ),
      }), id => (id === BARE_UUID ? '待清理主会话' : undefined))
      const region = rememberRegion()
      expect(kvValue(region, '记住权限')).toBe('已停止，记录待清除')
      expect(region.querySelector('[data-hb-action="change-permission"]')).toBeNull()
      expect(rememberedSessionValue()).toBe('当前会话（待清理主会话）')
      expect(textOf(region)).not.toContain(BARE_UUID)
    })
  })
})

/** 订阅线路用不了时的整条链：真实 DSH 运行时 + 真实 live 宿主 + 本地管道 + T3 MCP 服务端 + 面板渲染。Smart Flash 换成可控的假服务，不联网、不碰日用。 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { installLiveAdapter, type UpstreamPublicCode } from '../../dsh-smart-flash/subscription/adapter.ts'
import {
  SUBSCRIPTIONS_API_VERSION, SUBSCRIPTIONS_SERVICE, SubscriptionDispatches,
  type ObserveDispatchOptions, type SmartFlashSubscriptions, type SubscriptionWait,
} from '../../dsh-smart-flash/subscription/bridge-port.ts'
import type { LiveMeter, LivePick } from '../../dsh-smart-flash/subscription/contracts.ts'
import { BridgePanel, bridgeStatusSummary, type BridgeView } from '../src/client/BridgePanel.tsx'
import { parseView } from '../src/client/remote.ts'
import { createDesktopHealth, defaultProbes, HealthProbeError, REMEMBERED_TIPS } from '../src/health-report.ts'
import { createServer } from '../src/mcp.ts'
import { RememberedClient } from '../src/remembered-client.ts'
import { GO, OFFICIAL, OLLAMA, type Physical } from './r6/agent/live-fixture.ts'
import { openBridge, type Bridge } from './r6/audit/s06/kit.ts'

type ToolCallResult = { isError: boolean; raw: string; value: Record<string, unknown> }
type TestMeter = LiveMeter & { billing?: string; retryAtMs?: number; until?: number; resetsAt?: string }

interface EnvState {
  pick: LivePick
  meters: Record<string, TestMeter>
  subscriptionRoutes: string[]
  lines?: number
  linesVer: number
  officialBalanceEnabled: boolean
  waiting: Map<string, SubscriptionWait>
  slotGate?: (sessionId: string, signal: AbortSignal) => Promise<void>
  pickTarget: (sessionId: string, excludeEndpoints: readonly string[]) => {
    target: Physical | { route: string; provider: string; model: string; baseURL: string }
    billing: 'subscription' | 'payg'
    paidApproved?: boolean
  } | undefined
}

export interface QuotaEnv {
  bridge: Bridge
  state: EnvState
  call: (tool: string, args?: Record<string, unknown>) => Promise<ToolCallResult>
  readPanel: () => Promise<{ view: BridgeView } & ReturnType<typeof renderPanelParts>>
  setWait: (sessionId: string, wait: SubscriptionWait | undefined) => void
  notifyLinesChanged: () => void
  close: () => Promise<void>
}

const opened: QuotaEnv[] = []
export async function closeQuotaEnvs() { for (const env of opened.splice(0).reverse()) await env.close() }

function cleanText(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function renderPanelParts(view: BridgeView) {
  const html = renderToStaticMarkup(createElement(BridgePanel, {
    view,
    send: async () => view,
    close: () => {},
  }))
  const dom = new JSDOM(html)
  const doc = dom.window.document
  try {
    const text = (at: string) => cleanText(doc.querySelector(at))
    const officialEl = doc.querySelector('[data-hb="official-notice"]')
    return {
      chip: text('.hb-header .hb-chip'), card: bridgeStatusSummary(view).label, body: text('.hb-body'), usage: text('.hb-usage'),
      slots: text('.hb-parallel .hb-hint'), jobsText: text('.hb-jobs-section'), officialNotice: officialEl ? cleanText(officialEl) : null,
    }
  } finally {
    dom.window.close()
  }
}

export async function openQuotaEnv(initial: Partial<EnvState> = {}): Promise<QuotaEnv> {
  const bridge = await openBridge({ remember: true, write: true, parallel: { enabled: true, max: 4 } })
  await bridge.host.unloadFlash()

  const now = Date.now()
  const state: EnvState = {
    pick: 'auto',
    meters: {
      go: {
        eligible: false, checkedAt: now, reason: 'RATE_LIMITED', retryAtMs: now + 120_000,
        windows: [{ key: 'rolling', percent: 35, status: 'rate-limited', resetsAt: new Date(now + 120_000).toISOString() }],
      },
      ollama: {
        eligible: false, checkedAt: now, reason: 'RATE_LIMITED', retryAtMs: now + 120_000,
        includedUsd: 15, allowanceUsd: 20,
      },
    },
    subscriptionRoutes: ['go', 'ollama'],
    lines: undefined,
    linesVer: 1,
    officialBalanceEnabled: false,
    waiting: new Map(),
    pickTarget: (_sid, excluded) => {
      for (const target of [GO, OLLAMA]) {
        if (!excluded.includes(`${target.route}-1`)) return { target, billing: 'subscription' }
      }
      return undefined
    },
    ...initial,
  }

  const dispatches = new SubscriptionDispatches()
  const dispatchObservers = new Map<string, Set<(route: string, endpointId: string) => void>>()
  const failureObservers = new Map<string, Set<(code: UpstreamPublicCode | undefined) => void>>()
  const waitObservers = new Map<string, Set<(wait: SubscriptionWait | undefined) => void>>()
  const linesWatchers = new Set<() => void>()
  const active = new Map<string, { provider: string; model: string; route: string; endpointId: string; billing: 'subscription' | 'payg'; state: string }>()

  const notifyLinesChanged = () => {
    state.linesVer += 1
    for (const cb of [...linesWatchers]) cb()
  }

  const setWait = (sessionId: string, wait: SubscriptionWait | undefined) => {
    if (wait === undefined) state.waiting.delete(sessionId)
    else state.waiting.set(sessionId, wait)
    for (const cb of [...(waitObservers.get(sessionId) ?? [])]) cb(wait)
  }

  let flashFiber: Fiber | undefined = bridge.host.ctx.plugin({
    name: `rate-limited-088-flash-${Math.random().toString(36).slice(2, 8)}`,
    inject: ['llm', 'sessions'],
    apply(ctx: Context) {
      let disposed = false
      ctx.effect(() => () => { disposed = true; active.clear() }, 'rate-limited-088: stop mock flash')
      const live = () => !disposed && ctx.get(SUBSCRIPTIONS_SERVICE) === access
      const requireLive = () => {
        if (!live()) throw Object.assign(Error('SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'), { code: 'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE' })
      }

      const channels = () => [
        ...state.subscriptionRoutes.map(id => ({
          id, name: id, shortName: id, billing: 'subscription' as const, quota: id === 'go' ? 'opencode-go' : 'ollama',
          enabled: true, autoEnrolled: true, limit: 2, limitSource: 'default' as const,
          usable: state.lines === undefined ? 0 : Math.min(2, state.lines),
          defaultProvider: id === 'go' ? GO.provider : OLLAMA.provider,
        })),
        {
          id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方余额', billing: 'payg' as const, quota: 'deepseek',
          enabled: state.officialBalanceEnabled, autoEnrolled: false,
          paidApproved: state.officialBalanceEnabled,
          limit: 2, limitSource: 'default' as const, usable: state.officialBalanceEnabled ? 2 : 0,
          defaultProvider: OFFICIAL.provider,
        },
      ]

      const access: SmartFlashSubscriptions = {
        apiVersion: SUBSCRIPTIONS_API_VERSION,
        view(_id: string) {
          requireLive()
          return {
            endpointPlan: { revision: 1, groups: [], endpoints: [] },
            endpoints: [],
            channels: channels() as never,
            pick: state.pick,
            meters: { ...state.meters },
            receipts: [],
          }
        },
        pick(_id: string, value: LivePick) {
          requireLive()
          state.pick = value
          notifyLinesChanged()
        },
        owns(provider: string, model: string, id: string, purpose?: string) {
          if (!live() || purpose !== undefined) return false
          const cur = active.get(id)
          return cur !== undefined && cur.state === 'pending' && cur.provider === provider && cur.model === model
        },
        leaseBilling(provider: string, model: string, id: string, purpose?: string) {
          if (!live() || purpose !== undefined) return undefined
          const cur = active.get(id)
          return cur !== undefined && cur.state === 'pending' && cur.provider === provider && cur.model === model
            ? cur.billing : undefined
        },
        linesVersion() {
          requireLive()
          return state.linesVer
        },
        onLinesChanged(cb: () => void) {
          requireLive()
          linesWatchers.add(cb)
          return () => { linesWatchers.delete(cb) }
        },
        officialBalanceEnabled() {
          requireLive()
          return state.officialBalanceEnabled
        },
        project(id: string) {
          requireLive()
          const session = ctx.sessions.get(id as never)
          const base = dispatches.project(session, {
            pick: state.pick,
            meters: { ...state.meters },
          }, state.waiting.get(id))
          return {
            ...base,
            subscriptionRoutes: [...state.subscriptionRoutes],
            ...(state.lines !== undefined && state.lines > 0 ? { lines: state.lines } : {}),
            officialBalanceEnabled: state.officialBalanceEnabled,
          }
        },
        observeDispatch(id: string, receive: (route: string, endpointId: string) => void, options?: ObserveDispatchOptions) {
          requireLive()
          const set = dispatchObservers.get(id) ?? new Set()
          dispatchObservers.set(id, set)
          set.add(receive)
          const onFailure = options?.onFailure
          let fSet: Set<(code: UpstreamPublicCode | undefined) => void> | undefined
          if (typeof onFailure === 'function') {
            fSet = failureObservers.get(id) ?? new Set()
            failureObservers.set(id, fSet)
            fSet.add(onFailure)
          }
          return () => {
            set.delete(receive)
            if (!set.size) dispatchObservers.delete(id)
            if (fSet && onFailure) {
              fSet.delete(onFailure)
              if (!fSet.size) failureObservers.delete(id)
            }
          }
        },
        observeWait(id: string, receive: (wait: SubscriptionWait | undefined) => void) {
          requireLive()
          const set = waitObservers.get(id) ?? new Set()
          waitObservers.set(id, set)
          set.add(receive)
          return () => {
            set.delete(receive)
            if (!set.size) waitObservers.delete(id)
          }
        },
      }

      const router = {
        async acquire(sessionId: string, signal: AbortSignal, _provider?: string, _purpose?: string, options?: { excludeEndpoints?: readonly string[] }) {
          requireLive()
          if (state.slotGate) await state.slotGate(sessionId, signal)
          signal.throwIfAborted()
          requireLive()
          const chosen = state.pickTarget(sessionId, options?.excludeEndpoints ?? [])
          if (!chosen) throw Object.assign(Error('当前没有可用订阅线路'), { code: 'SMART_FLASH_LIVE_NO_ROUTE' })
          const endpointId = `${chosen.target.route}-1`
          const row = {
            route: chosen.target.route, endpointId, label: chosen.target.route,
            provider: chosen.target.provider, state: 'pending' as string, at: Date.now(),
          }
          const rec = {
            provider: chosen.target.provider, model: chosen.target.model,
            route: chosen.target.route, endpointId, billing: chosen.billing, state: 'pending',
          }
          active.set(sessionId, rec)
          const session = ctx.sessions.get(sessionId as never)
          return {
            endpointId,
            provider: chosen.target.provider,
            model: chosen.target.model,
            route: chosen.target.route,
            baseURL: chosen.target.baseURL,
            billing: chosen.billing,
            ...(chosen.paidApproved ? { paidApproved: true } : {}),
            admit: () => {
              if (!live() || active.get(sessionId) !== rec) return false
              if (session) dispatches.admitted(session, { ...rec, receipt: () => ({ ...row }) as never })
              for (const fn of dispatchObservers.get(sessionId) ?? []) fn(rec.route, rec.endpointId)
              return true
            },
            finish: (res: { state: string }) => {
              row.state = res.state
              rec.state = res.state
              if (active.get(sessionId) === rec) active.delete(sessionId)
              dispatches.settle(session, { receipt: () => ({ ...row }) as never })
            },
          }
        },
      }

      installLiveAdapter(ctx as never, router as never, undefined, {
        onFailure(sessionId, code, purpose) {
          if (purpose !== undefined) return
          const session = ctx.sessions.get(sessionId as never)
          dispatches.recordFailure(session, code)
          for (const fn of failureObservers.get(sessionId) ?? []) fn(code)
        },
      })
      ctx.provide(SUBSCRIPTIONS_SERVICE as never, access as never)
    },
  })
  await flashFiber

  const rememberedClient = new RememberedClient(bridge.dir)
  const dshHome = process.env.DSH_HOME ?? bridge.dir
  const health = createDesktopHealth(rememberedClient, {
    home: () => dshHome,
    rememberedMode: true,
    probes: { ...defaultProbes, alive: pid => pid === process.pid ? true : defaultProbes.alive(pid) },
  })
  const server = createServer(
    command => command.kind === 'health' ? health() : rememberedClient.handle(command),
    true,
    {
      healthError: cause => cause instanceof HealthProbeError ? cause : undefined,
      remembered: REMEMBERED_TIPS,
    },
  )
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: 'quota-env', version: '0.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)])

  const call = async (tool: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> => {
    const res = await mcp.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
    const raw = res.content[0]?.text ?? ''
    return { isError: res.isError === true, raw, value: JSON.parse(raw) as Record<string, unknown> }
  }

  const readPanel = async () => {
    const raw = await bridge.control({ kind: 'read' })
    const view = parseView(raw, bridge.main) as BridgeView
    return { view, ...renderPanelParts(view) }
  }

  const env: QuotaEnv = {
    bridge, state, call, readPanel, setWait, notifyLinesChanged,
    async close() {
      await mcp.close().catch(() => {})
      await server.close().catch(() => {})
      rememberedClient.close()
      const f = flashFiber
      flashFiber = undefined
      await f?.dispose().catch(() => {})
      await bridge.close()
    },
  }
  opened.push(env)
  await call('bridge_health', {})
  return env
}


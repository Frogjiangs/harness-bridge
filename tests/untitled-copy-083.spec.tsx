// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Client, type CallToolResult } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { createServer } from '../src/mcp.ts'
import { reconcileError } from '../src/runner.ts'
import { hasButton, liveView, textOf } from './suites/first-run/harness.tsx'

const RAW_UUID = '123e4567-e89b-12d3-a456-426614174000'
const PREFIXED_UUID = `session-${RAW_UUID}`
const NON_UUID_SESSION = 'session-B-081'

type GrantStatus = Pick<NonNullable<BridgeView['remember']>, 'unverified' | 'cleanupPending'>

type RenderOptions = {
  openSession?: (sessionId: string) => boolean
  sessionTitle?: (sessionId: string) => string | undefined
}

function mountPanel() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    act(() => root.unmount())
    host.remove()
  })
  let currentView: BridgeView = liveView()
  const send = vi.fn(async (_: PanelAction) => currentView)
  const close = vi.fn()

  function render(view: BridgeView, opts: RenderOptions = {}) {
    currentView = view
    act(() => root.render(
      <BridgePanel
        view={view}
        send={send}
        close={close}
        {...(opts.openSession ? { openSession: opts.openSession } : {})}
        {...(opts.sessionTitle ? { sessionTitle: opts.sessionTitle } : {})}
      />,
    ))
    return host
  }

  return { render, send, close }
}

function otherSessionView(opts: {
  sessionId: string
  sessionLabel?: string
  pendingReviewCount?: number
  status?: GrantStatus
}): BridgeView {
  return liveView({
    sessionId: 'ordinary-083',
    remember: {
      hasCompletedJob: false,
      eligible: false,
      needsRememberedArg: false,
      ...opts.status,
      grant: {
        sessionId: opts.sessionId,
        ...(opts.sessionLabel === undefined ? {} : { sessionLabel: opts.sessionLabel }),
        isCurrentSession: false,
        write: true,
        ...(opts.pendingReviewCount === undefined ? {} : { pendingReviewCount: opts.pendingReviewCount }),
      },
    },
  })
}

function workerSessionView(opts: {
  mainSessionId: string
  mainTitle?: string
  state?: string
}): BridgeView {
  return liveView({
    sessionId: 'worker-083',
    enabled: false,
    workerOf: {
      mainSessionId: opts.mainSessionId,
      ...(opts.mainTitle === undefined ? {} : { mainTitle: opts.mainTitle }),
      state: opts.state ?? 'running',
    },
  })
}

function requireOtherSessionNote(host: ParentNode): Element {
  const note = host.querySelector('[data-hb="other-session"]')
  if (!note) throw new Error('普通对话缺少主会话提示 [data-hb="other-session"]')
  return note
}

function requireWorkerOrigin(host: ParentNode): Element {
  const origin = host.querySelector('[data-hb-worker-origin]')
  if (!origin) throw new Error('工作会话面板缺少主会话归属区块 [data-hb-worker-origin]')
  return origin
}

function assertNoDuplicateMainOrUuid(text: string, rawUuid?: string) {
  expect(text).not.toContain('主会话 主会话')
  expect(text).not.toContain('主会话「主会话」')
  expect(text).not.toMatch(/主会话\s*主会话/)
  if (rawUuid !== undefined) {
    expect(text.toLowerCase()).not.toContain(rawUuid.toLowerCase())
  }
}

describe('普通非主会话卡片 [data-hb="other-session"] 文案', () => {
  const untitledCases: Array<{
    name: string
    pendingReviewCount?: number
    status: GrantStatus
    expectMatch: RegExp
    expectBridge?: boolean
    forbidCount?: boolean
  }> = [
    {
      name: 'pendingReviewCount: 2',
      pendingReviewCount: 2,
      status: {},
      expectMatch: /(?<![-\d])2\s*笔[\s\S]*(?:待核实|等你核实)/,
      expectBridge: true,
    },
    {
      name: '无计数',
      status: {},
      expectMatch: /已连接/,
      forbidCount: true,
    },
    {
      name: 'cleanupPending: true',
      status: { cleanupPending: true },
      expectMatch: /记录.*未清除/,
    },
    {
      name: 'unverified: true',
      status: { unverified: true },
      expectMatch: /授权.*未核实/,
    },
  ]

  it.each(untitledCases)('无标题标准 UUID 主会话在 $name 状态下不重复「主会话」也不露出原始 UUID', ({
    pendingReviewCount,
    status,
    expectMatch,
    expectBridge,
    forbidCount,
  }) => {
    const { render } = mountPanel()
    const host = render(
      otherSessionView({
        sessionId: RAW_UUID,
        sessionLabel: '',
        ...(pendingReviewCount === undefined ? {} : { pendingReviewCount }),
        status,
      }),
      {
        openSession: vi.fn((_: string) => true),
        sessionTitle: () => '',
      },
    )
    const note = requireOtherSessionNote(host)
    const text = textOf(note)
    expect(text).toContain('主会话')
    expect(text).toMatch(expectMatch)
    if (expectBridge) expect(text).toContain('桥接')
    if (forbidCount) expect(text).not.toMatch(/\d+\s*笔/)
    assertNoDuplicateMainOrUuid(text, RAW_UUID)
  })

  it('无标题 session- 前缀 UUID 主会话同样不重复「主会话」也不露出原始 UUID', () => {
    const { render } = mountPanel()
    const host = render(
      otherSessionView({ sessionId: PREFIXED_UUID }),
      {
        openSession: vi.fn((_: string) => true),
        sessionTitle: () => undefined,
      },
    )
    const text = textOf(requireOtherSessionNote(host))
    expect(text).toContain('主会话')
    expect(text).toContain('已连接')
    assertNoDuplicateMainOrUuid(text, PREFIXED_UUID)
  })

  const literalMainCases: Array<{
    source: string
    sessionLabel?: string
    titleFromCatalog?: string
    pendingReviewCount?: number
  }> = [
    { source: 'sessionLabel 字面为「主会话」（无计数）', sessionLabel: '主会话' },
    { source: 'sessionLabel 字面为「主会话」（2 笔待核实）', sessionLabel: '主会话', pendingReviewCount: 2 },
    { source: 'sessionTitle 返回字面「主会话」', sessionLabel: '', titleFromCatalog: '主会话' },
  ]

  it.each(literalMainCases)('主会话标题字面恰好为「主会话」时（$source）不出现重复主会话文案', ({
    sessionLabel,
    titleFromCatalog,
    pendingReviewCount,
  }) => {
    const { render } = mountPanel()
    const host = render(
      otherSessionView({
        sessionId: RAW_UUID,
        ...(sessionLabel === undefined ? {} : { sessionLabel }),
        ...(pendingReviewCount === undefined ? {} : { pendingReviewCount }),
      }),
      {
        openSession: vi.fn((_: string) => true),
        sessionTitle: () => titleFromCatalog,
      },
    )
    const text = textOf(requireOtherSessionNote(host))
    expect(text).toContain('主会话')
    assertNoDuplicateMainOrUuid(text, RAW_UUID)
  })

  it('非 UUID sessionId（session-B-081）无标题时仍正常展示该 ID', () => {
    const { render } = mountPanel()
    const host = render(
      otherSessionView({ sessionId: NON_UUID_SESSION }),
      {
        openSession: vi.fn((_: string) => true),
        sessionTitle: () => undefined,
      },
    )
    const text = textOf(requireOtherSessionNote(host))
    expect(text).toContain('主会话')
    expect(text).toContain(NON_UUID_SESSION)
    assertNoDuplicateMainOrUuid(text)
  })

  const noOpenSessionCases: Array<{
    name: string
    sessionId: string
    sessionLabel?: string
    expectTitle?: string
    rawUuid?: string
  }> = [
    { name: '有标题主会话', sessionId: 'main-083', sessionLabel: '研发主线', expectTitle: '研发主线' },
    { name: '无标题 UUID 主会话', sessionId: RAW_UUID, sessionLabel: '', rawUuid: RAW_UUID },
  ]

  it.each(noOpenSessionCases)('pendingReviewCount: 2 且未传 openSession 时（$name）不渲染按钮并指明从左侧会话列表点「桥接」查看', ({
    sessionId,
    sessionLabel,
    expectTitle,
    rawUuid,
  }) => {
    const { render } = mountPanel()
    const host = render(
      otherSessionView({
        sessionId,
        ...(sessionLabel === undefined ? {} : { sessionLabel }),
        pendingReviewCount: 2,
      }),
      { sessionTitle: () => '' },
    )
    const note = requireOtherSessionNote(host)
    const text = textOf(note)
    expect(hasButton(note, '打开主会话')).toBe(false)
    expect(note.querySelectorAll('button')).toHaveLength(0)
    expect(text).toMatch(/(?<![-\d])2\s*笔/)
    expect(text).toMatch(/待核实|等你核实/)
    expect(text).toContain('左侧会话列表')
    expect(text).toContain('桥接')
    expect(text).toMatch(/左侧会话列表[\s\S]*桥接/)
    expect(text).not.toMatch(/核实[。.]\s*打开后点「桥接」/)
    if (expectTitle !== undefined) expect(text).toContain(expectTitle)
    else expect(text).toContain('主会话')
    assertNoDuplicateMainOrUuid(text, rawUuid)
  })
})

describe('WorkerSessionPanel 主会话名称与提示文案', () => {
  const workerUntitledCases: Array<{ name: string; mainSessionId: string; withOpenSession: boolean }> = [
    { name: '标准 UUID + 有 openSession', mainSessionId: RAW_UUID, withOpenSession: true },
    { name: '标准 UUID + 无 openSession', mainSessionId: RAW_UUID, withOpenSession: false },
    { name: 'session- 前缀 UUID + 有 openSession', mainSessionId: PREFIXED_UUID, withOpenSession: true },
    { name: 'session- 前缀 UUID + 无 openSession', mainSessionId: PREFIXED_UUID, withOpenSession: false },
  ]

  it.each(workerUntitledCases)('无标题 UUID 主会话（$name）不出现重复主会话或原始 UUID', ({ mainSessionId, withOpenSession }) => {
    const { render } = mountPanel()
    const host = render(
      workerSessionView({ mainSessionId, mainTitle: '' }),
      {
        ...(withOpenSession ? { openSession: vi.fn((_: string) => true) } : {}),
        sessionTitle: () => '',
      },
    )
    const origin = requireWorkerOrigin(host)
    const intro = origin.querySelector('.hb-text')
    if (!intro) throw new Error('工作会话面板缺少主会话归属句 .hb-text')
    expect(textOf(intro)).toContain('主会话')
    expect(hasButton(origin, '回到主会话')).toBe(withOpenSession)

    if (!withOpenSession) {
      const hint = origin.querySelector('.hb-hint')
      if (!hint) throw new Error('无 openSession 时缺少左侧会话列表提示 .hb-hint')
      const hintText = textOf(hint)
      expect(hintText).toContain('左侧会话列表')
      expect(hintText).toContain('主会话')
      assertNoDuplicateMainOrUuid(hintText, mainSessionId)
    }

    assertNoDuplicateMainOrUuid(textOf(origin), mainSessionId)
  })

  it.each([true, false])('主会话标题字面恰好为「主会话」（withOpenSession = %s）不出现重复主会话文案', withOpenSession => {
    const { render } = mountPanel()
    const host = render(
      workerSessionView({ mainSessionId: RAW_UUID, mainTitle: '主会话' }),
      {
        ...(withOpenSession ? { openSession: vi.fn((_: string) => true) } : {}),
        sessionTitle: () => '主会话',
      },
    )
    const origin = requireWorkerOrigin(host)
    const text = textOf(origin)
    expect(text).toContain('主会话')
    if (!withOpenSession) expect(text).toContain('左侧会话列表')
    assertNoDuplicateMainOrUuid(text, RAW_UUID)
  })

  it.each([true, false])('非 UUID sessionId（session-B-081）无标题时（withOpenSession = %s）仍正常展示该 ID', withOpenSession => {
    const { render } = mountPanel()
    const host = render(
      workerSessionView({ mainSessionId: NON_UUID_SESSION }),
      {
        ...(withOpenSession ? { openSession: vi.fn((_: string) => true) } : {}),
        sessionTitle: () => undefined,
      },
    )
    const origin = requireWorkerOrigin(host)
    const text = textOf(origin)
    expect(text).toContain(NON_UUID_SESSION)
    if (!withOpenSession) {
      const hint = origin.querySelector('.hb-hint')
      if (!hint) throw new Error('无 openSession 时缺少左侧会话列表提示 .hb-hint')
      expect(textOf(hint)).toContain('左侧会话列表')
      expect(textOf(hint)).toContain(NON_UUID_SESSION)
    }
    assertNoDuplicateMainOrUuid(text)
  })
})

describe('mcp.ts SESSION_MUST_RECONCILE 错误文案', () => {
  it('被待核实旧任务拦下的 bridge_submit 返回旧任务 jobId、确认已停前提和解除暂停指引', async () => {
    const blockingJobId = 'job-old-083'
    const [local, remote] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'reconcile-copy-083', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
    const server = createServer(async cmd => {
      if (cmd.kind === 'submit') throw reconcileError(blockingJobId)
      throw new Error(`unexpected command: ${cmd.kind}`)
    }, true)
    try {
      await Promise.all([server.connect(remote), client.connect(local)])
      const res = await client.callTool(
        { name: 'bridge_submit', arguments: { requestId: 'req-083', text: '继续执行新任务' } },
        { timeout: 15_000 },
      ) as CallToolResult
      expect(res.isError).toBe(true)
      const first = res.content[0]
      if (!first || first.type !== 'text') throw new Error('预期 bridge_submit 返回文本错误载荷')
      const payload = JSON.parse(first.text) as {
        error: { code: string; reason: string; jobId?: string; message: string }
      }
      expect(payload.error).toMatchObject({
        code: 'bridge_command_failed',
        reason: 'SESSION_MUST_RECONCILE',
        jobId: blockingJobId,
      })
      expect(payload.error.message).toContain(blockingJobId)
      expect(payload.error.message).toMatch(/确认已停/)
      expect(payload.error.message).toContain('解除暂停')
    } finally {
      await client.close()
      await server.close()
    }
  })
})

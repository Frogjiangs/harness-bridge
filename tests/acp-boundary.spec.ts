import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, type McpServerStdio, type NewSessionRequest, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { boundaryWorkspace, BUNDLE, LOST_REPLY, OTHER_ROUTE } from './fixtures/boundary-stdio.ts'

const { initialize, session } = methods.agent
const INVALID_PARAMS = -32602
const METHOD_NOT_FOUND = -32601
const SIM_ROUTE = JSON.stringify(['smart-flash', 'flash-1214'])
type Workspace = Awaited<ReturnType<typeof boundaryWorkspace>>
type Host = ReturnType<Workspace['launch']>

function handshake(host: Host) {
  return host.agent.request(initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
}

function prompt(host: Host, sessionId: string, text: string) {
  return host.agent.request(session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
}

function answer(host: Host, sessionId: string) {
  return host.updates.flatMap(({ sessionId: id, update }) => (
    id === sessionId && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
      ? [update.content.text] : []
  )).join('')
}

function expectPinnedModel(options: SessionConfigOption[] | null | undefined) {
  const model = options?.find(option => option.id === 'model')
  if (model?.type !== 'select') throw new Error('ACP did not publish a model selector')
  expect(model.currentValue).toBe(SIM_ROUTE)
  const values = model.options.flatMap(option => 'options' in option
    ? option.options.map(nested => nested.value) : [option.value])
  expect(values).toEqual([SIM_ROUTE])
}

async function finishCleanly(host: Host) {
  expect(await host.finish(), host.stderr()).toEqual({ code: 0, signal: null })
  for (const line of host.stdout().trim().split('\n')) {
    expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' })
  }
}

/** Read the real rc.2 session journal only after the child has flushed on EOF. */
async function expectJournal(workspace: Workspace, sessionId: string, prompts: string[]) {
  type Row = { id?: string; type: string; data?: { content?: { text?: string }[] } }
  const root = join(workspace.stateDir, 'sessions')
  const paths = (await readdir(root, { recursive: true })).filter(path => path.endsWith('.jsonl'))
  const logs = await Promise.all(paths.map(async path => (await readFile(join(root, path), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line) as Row)))
  const owned = logs.filter(rows => rows[0]?.id === sessionId)
  expect(owned).toHaveLength(1)
  const rows = owned[0]!
  expect(rows.filter(row => row.type === 'user/message')
    .map(row => row.data?.content?.map(block => block.text).join(''))).toEqual(prompts)
  expect(rows.filter(row => row.type === 'turn/start')).toHaveLength(prompts.length)
  expect(rows.filter(row => row.type === 'step/start')).toHaveLength(prompts.length)
}

describe.skipIf(process.env.HB_CHECK_BUNDLE !== '1')('built ACP host stdio boundaries', () => {
  let box: Workspace
  beforeAll(async () => {
    await access(BUNDLE).catch(() => { throw new Error(`HB_CHECK_BUNDLE=1 requires the built ACP host: ${BUNDLE}`) })
  })
  beforeEach(async () => { box = await boundaryWorkspace() })
  afterEach(async () => { await box?.close() })

  it.each(['absent', 'relative'] as const)('refuses %s HB_STATE_DIR at startup', async state => {
    const host = box.launch({ state })
    expect(await host.finish(), host.stderr()).toEqual({ code: 1, signal: null })
    expect(host.stderr()).toMatch(/HB_STATE_DIR.*absolute/)
    expect(host.stdout()).toBe('')
    expect(await readdir(box.cwd)).toEqual(['subdirectory'])
    expect(await readdir(box.home)).toEqual([])
  }, 15_000)

  it('only admits the process cwd for new, list and resume, and cannot add another root', async () => {
    const host = box.launch()
    const init = await handshake(host)
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(init._meta?.['harness-bridge']).toMatchObject({ workspace: box.cwd, simulated: true })
    for (const cwd of ['.', box.subdir, box.sibling]) {
      await expect(host.agent.request(session.new, { cwd, mcpServers: [] }))
        .rejects.toMatchObject({ code: INVALID_PARAMS })
    }
    const open: NewSessionRequest = { cwd: box.cwd, mcpServers: [] }
    const withExtra = { ...open, additionalDirectories: [box.sibling] }
    await expect(host.agent.request(session.new, withExtra)).rejects.toMatchObject({ code: INVALID_PARAMS })
    const { sessionId } = await host.agent.request(session.new, open)
    await host.agent.request(session.close, { sessionId })
    await expect(host.agent.request(session.list, { cwd: box.sibling })).rejects.toMatchObject({ code: INVALID_PARAMS })
    expect((await host.agent.request(session.list, {})).sessions).toEqual([{ sessionId, cwd: box.cwd }])
    await expect(host.agent.request(session.resume, { ...open, sessionId, cwd: box.sibling }))
      .rejects.toMatchObject({ code: INVALID_PARAMS })
    await expect(host.agent.request(session.resume, { ...withExtra, sessionId }))
      .rejects.toMatchObject({ code: INVALID_PARAMS })
    await expect(host.agent.request(session.resume, { ...open, sessionId })).resolves.toBeDefined()
    await finishCleanly(host)
    expect(await readdir(box.stateDir)).toContain('sessions')
    expect(await readdir(box.cwd)).toEqual(['subdirectory'])
    expect(await readdir(box.home)).toEqual([])
    expect(await readdir(box.sibling)).toEqual([])
  }, 20_000)

  it('ignores environment model overrides, rejects a real model choice and rejects unknown calls', async () => {
    const host = box.launch()
    const init = await handshake(host)
    expect(init._meta?.['harness-bridge']).toMatchObject({ simulated: true, route: 'smart-flash/flash-1214' })
    const open: NewSessionRequest = { cwd: box.cwd, mcpServers: [] }
    const { sessionId, configOptions } = await host.agent.request(session.new, open)
    expectPinnedModel(configOptions)
    const model = { sessionId, configId: 'model' }
    await expect(host.agent.request(session.setConfigOption, { ...model, value: JSON.stringify(OTHER_ROUTE) }))
      .rejects.toMatchObject({ code: INVALID_PARAMS })
    await expect(host.agent.request('_boundary/unknown', {})).rejects.toMatchObject({ code: METHOD_NOT_FOUND })
    await expect(host.agent.request(session.load, { ...open, sessionId }))
      .rejects.toMatchObject({ code: METHOD_NOT_FOUND })
    // Prompt before reselecting the simulator, so a rejected switch cannot be silently repaired here.
    await expect(prompt(host, sessionId, 'boundary model canary')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(answer(host, sessionId)).toContain('隔离模拟')
    const kept = await host.agent.request<typeof session.setConfigOption>(session.setConfigOption, { ...model, value: SIM_ROUTE })
    expectPinnedModel(kept.configOptions)
    await finishCleanly(host)
  }, 20_000)

  it.each(['strip', 'reject'] as const)('never starts client-declared stdio MCP in %s mode, on new or resume', async mode => {
    const host = box.launch(mode === 'reject' ? { mcp: 'reject' } : {})
    const init = await handshake(host)
    expect(init.agentCapabilities?.mcpCapabilities).toMatchObject({ http: false, sse: false })
    const missingServer: McpServerStdio = {
      name: 'boundary-probe', command: join(box.sibling, 'boundary-no-such-command.exe'), args: [], env: [],
    }
    const clean: NewSessionRequest = { cwd: box.cwd, mcpServers: [] }
    const declared: NewSessionRequest = { ...clean, mcpServers: [missingServer] }
    const ignoredKey = 'harness-bridge/ignoredMcpServers'
    if (mode === 'reject') {
      await expect(host.agent.request(session.new, declared)).rejects.toMatchObject({ code: INVALID_PARAMS })
      expect((await host.agent.request(session.list, {})).sessions).toEqual([])
    }
    const opened = await host.agent.request(session.new, mode === 'strip' ? declared : clean)
    if (mode === 'strip') expect(opened._meta?.[ignoredKey]).toBe(1)
    const { sessionId } = opened
    await host.agent.request(session.close, { sessionId })
    if (mode === 'strip') {
      const restored = await host.agent.request<typeof session.resume>(session.resume, { ...declared, sessionId })
      expect(restored._meta?.[ignoredKey]).toBe(1)
    } else {
      await expect(host.agent.request(session.resume, { ...declared, sessionId }))
        .rejects.toMatchObject({ code: INVALID_PARAMS })
      await host.agent.request(session.resume, { ...clean, sessionId })
    }
    await finishCleanly(host)
  }, 20_000)

  it('rejects a second in-flight prompt without running it after the first finishes', async () => {
    const host = box.launch()
    await handshake(host)
    const { sessionId } = await host.agent.request(session.new, { cwd: box.cwd, mcpServers: [] })
    host.pairNextRequests()
    const first = prompt(host, sessionId, 'boundary first prompt')
    const second = prompt(host, sessionId, 'boundary rejected overlap')
    await Promise.all([
      expect(first).resolves.toMatchObject({ stopReason: 'end_turn' }),
      expect(second).rejects.toMatchObject({ code: INVALID_PARAMS, message: /prompt.*in flight/i }),
    ])
    await expect(prompt(host, sessionId, 'boundary explicit next prompt')).resolves.toMatchObject({ stopReason: 'end_turn' })
    await finishCleanly(host)
    await expectJournal(box, sessionId, ['boundary first prompt', 'boundary explicit next prompt'])
  }, 20_000)

  it('does not replay a prompt whose terminal reply was lost before reconnect and resume', async () => {
    const first = box.launch()
    await handshake(first)
    const open: NewSessionRequest = { cwd: box.cwd, mcpServers: [] }
    const { sessionId } = await first.agent.request(session.new, open)
    first.loseNextPromptReply()
    await expect(prompt(first, sessionId, 'boundary reply lost')).rejects.toThrow(LOST_REPLY)
    expect(first.lostReply).toMatchObject({ stopReason: 'end_turn' })
    expect(answer(first, sessionId)).toContain('隔离模拟')
    await finishCleanly(first)
    await expectJournal(box, sessionId, ['boundary reply lost'])

    const resumed = box.launch()
    await handshake(resumed)
    expect((await resumed.agent.request(session.list, {})).sessions).toContainEqual({ sessionId, cwd: box.cwd })
    await resumed.agent.request(session.resume, { ...open, sessionId })
    expect(answer(resumed, sessionId)).toBe('')
    await expect(prompt(resumed, sessionId, 'boundary new work after reconnect')).resolves.toMatchObject({ stopReason: 'end_turn' })
    await finishCleanly(resumed)
    await expectJournal(box, sessionId, ['boundary reply lost', 'boundary new work after reconnect'])
  }, 25_000)
})

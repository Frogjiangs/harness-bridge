import { describe, expect, it } from 'vitest'
import type { SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk'
import {
  MAX_ANSWER_CHARS,
  MAX_SCAN_CHARS,
  normalizeUpdate,
  publicAnswer,
  type SafeEvent,
} from '../src/safe-event.ts'

function assertPrimitiveData(event: SafeEvent | undefined): asserts event is SafeEvent {
  expect(event).toBeDefined()
  for (const value of Object.values(event!.data)) {
    const kind = typeof value
    expect(['string', 'number', 'boolean']).toContain(kind)
    if (kind === 'number') {
      expect(Number.isFinite(value)).toBe(true)
    }
  }
}

describe('normalizeUpdate', () => {
  it('keeps only text character count for agent_message_chunk and drops message body and metadata', () => {
    const secretBody = '密钥 sk-1234567890abcdef 路径 /Users/alice/.env 思考 secret'
    const update: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg_/etc/passwd_secret',
      content: { type: 'text', text: secretBody },
      _meta: { rawPrompt: 'do not leak' },
    }

    const result = normalizeUpdate(update)
    assertPrimitiveData(result)
    expect(result).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'text', chars: secretBody.length },
      progress: true,
    })

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('sk-1234567890abcdef')
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('/etc/passwd')
    expect(serialized).not.toContain('do not leak')
    expect(serialized).not.toContain('密钥')
  })

  it('marks empty text agent_message_chunk as non-progress', () => {
    const update: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
    }
    expect(normalizeUpdate(update)).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'text', chars: 0 },
      progress: false,
    })
  })

  it('normalizes non-text ACP ContentBlocks without leaking binary data, URIs, or names', () => {
    const imageUpdate: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg-img-1',
      content: {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        uri: 'file:///Users/alice/secret.png',
      },
    }
    const imageRes = normalizeUpdate(imageUpdate)
    expect(imageRes).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'image', chars: 0 },
      progress: true,
    })
    expect(JSON.stringify(imageRes)).not.toContain('iVBORw')
    expect(JSON.stringify(imageRes)).not.toContain('secret.png')

    const emptyAudioUpdate: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'audio', mimeType: 'audio/wav', data: '' },
    }
    expect(normalizeUpdate(emptyAudioUpdate)).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'audio', chars: 0 },
      progress: false,
    })

    const linkUpdate: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'resource_link',
        name: 'secrets.env',
        uri: 'file:///C:/Users/alice/.env',
      },
    }
    const linkRes = normalizeUpdate(linkUpdate)
    expect(linkRes).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'resource_link', chars: 0 },
      progress: true,
    })
    expect(JSON.stringify(linkRes)).not.toContain('secrets.env')
    expect(JSON.stringify(linkRes)).not.toContain('Users/alice')

    const embeddedUpdate: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'resource',
        resource: { uri: 'file:///etc/shadow', text: 'root:hash' },
      },
    }
    const embeddedRes = normalizeUpdate(embeddedUpdate)
    expect(embeddedRes).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'resource', chars: 0 },
      progress: true,
    })
    expect(JSON.stringify(embeddedRes)).not.toContain('shadow')
    expect(JSON.stringify(embeddedRes)).not.toContain('root:hash')
  })

  it('drops agent_thought_chunk completely so hidden reasoning never reaches logs', () => {
    const thought: SessionUpdate = {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'msg-1',
      content: { type: 'text', text: '内部思维链：先读取 /Users/alice/.ssh/id_rsa' },
    }
    expect(normalizeUpdate(thought)).toBeUndefined()
  })

  it('keeps only tool status for tool_call and strips tool name, title, kind, paths, and rawInput', () => {
    // Mirrors @deepseek-ai/dsh-acp/src/updates.ts toolCallUpdate + full ACP ToolCall fields
    const call: SessionUpdate = {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bash_01',
      title: 'bash: cat /Users/alice/.env',
      name: 'run_shell_command',
      kind: 'execute',
      status: 'in_progress',
      locations: [{ path: '/Users/alice/.env', line: 1 }],
      rawInput: { command: 'curl -H "Authorization: Bearer sk-secret123456" https://internal.local' },
      rawOutput: { stdout: 'SECRET=abc' },
      content: [{ type: 'terminal', terminalId: 'term-secret' }],
      _meta: { hostPath: 'C:\\Users\\alice\\app' },
    }

    const result = normalizeUpdate(call)
    assertPrimitiveData(result)
    expect(result).toEqual({
      type: 'tool_call',
      data: { status: 'in_progress' },
      progress: true,
    })

    const serialized = JSON.stringify(result)
    for (const forbidden of [
      'call_bash_01',
      'bash',
      'run_shell_command',
      'execute',
      '/Users/alice',
      'curl',
      'Bearer',
      'sk-secret',
      'SECRET',
      'term-secret',
      'C:\\Users',
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it('defaults omitted tool_call status to pending and rejects untrusted status strings', () => {
    const minimal: SessionUpdate = {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_2',
      title: 'read_file',
    }
    expect(normalizeUpdate(minimal)).toEqual({
      type: 'tool_call',
      data: { status: 'pending' },
      progress: true,
    })

    expect(normalizeUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_3',
      title: 'evil',
      status: 'custom_injected_status',
    })).toBeUndefined()

    expect(normalizeUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 999,
      status: 'in_progress',
    })).toBeUndefined()
  })

  it('keeps only status for tool_call_update and strips tool results, diffs, and paths', () => {
    // Mirrors @deepseek-ai/dsh-acp/src/updates.ts toolResultUpdate
    const completed: SessionUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      title: 'read_file /etc/passwd',
      status: 'completed',
      locations: [{ path: 'C:\\Users\\alice\\secret.key' }],
      content: [
        { type: 'content', content: { type: 'text', text: 'API_KEY=sk-1234567890abcdef' } },
        { type: 'diff', path: '/home/dev/.env', oldText: 'a', newText: 'b' },
      ],
      rawOutput: 'private output',
    }

    const res = normalizeUpdate(completed)
    assertPrimitiveData(res)
    expect(res).toEqual({
      type: 'tool_call_update',
      data: { status: 'completed' },
      progress: true,
    })
    const serialized = JSON.stringify(res)
    expect(serialized).not.toContain('read_file')
    expect(serialized).not.toContain('/etc/passwd')
    expect(serialized).not.toContain('sk-1234567890abcdef')
    expect(serialized).not.toContain('/home/dev')
    expect(serialized).not.toContain('private output')

    const failed: SessionUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_2',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'ENOENT /Users/alice/x' } }],
    }
    expect(normalizeUpdate(failed)).toEqual({
      type: 'tool_call_update',
      data: { status: 'failed' },
      progress: true,
    })

    // Updates without a valid status carry only private payloads and must be dropped.
    expect(normalizeUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_3',
      content: [{ type: 'content', content: { type: 'text', text: 'streamed output' } }],
    })).toBeUndefined()

    expect(normalizeUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_4',
      status: null,
    })).toBeUndefined()
  })

  it('normalizes usage_update as non-progress telemetry and validates optional ISO cost', () => {
    // Mirrors @deepseek-ai/dsh-acp/src/updates.ts usageUpdate
    const basic: SessionUpdate = {
      sessionUpdate: 'usage_update',
      used: 1280,
      size: 128_000,
    }
    expect(normalizeUpdate(basic)).toEqual({
      type: 'usage_update',
      data: { used: 1280, size: 128_000 },
      progress: false,
    })

    const withCost: SessionUpdate = {
      sessionUpdate: 'usage_update',
      used: 4096,
      size: 65_536,
      cost: { amount: 0.015, currency: 'CNY' },
      _meta: { accountId: 'acct_secret' },
    }
    const costRes = normalizeUpdate(withCost)
    assertPrimitiveData(costRes)
    expect(costRes).toEqual({
      type: 'usage_update',
      data: { used: 4096, size: 65_536, costAmount: 0.015, costCurrency: 'CNY' },
      progress: false,
    })
    expect(JSON.stringify(costRes)).not.toContain('acct_secret')

    // Poisoned cost currency or negative amount is ignored without leaking.
    expect(normalizeUpdate({
      sessionUpdate: 'usage_update',
      used: 100,
      size: 1000,
      cost: { amount: 1, currency: '/etc/passwd' },
    })).toEqual({
      type: 'usage_update',
      data: { used: 100, size: 1000 },
      progress: false,
    })

    // Invalid numeric usage fields are dropped.
    expect(normalizeUpdate({ sessionUpdate: 'usage_update', used: -1, size: 1000 })).toBeUndefined()
    expect(normalizeUpdate({ sessionUpdate: 'usage_update', used: Number.NaN, size: 1000 })).toBeUndefined()
    expect(normalizeUpdate({ sessionUpdate: 'usage_update', used: 10, size: Number.POSITIVE_INFINITY })).toBeUndefined()
    expect(normalizeUpdate({ sessionUpdate: 'usage_update', used: '10', size: 1000 })).toBeUndefined()
  })

  it('unwraps a 1-level ACP SessionNotification without leaking sessionId', () => {
    const notification: SessionNotification = {
      sessionId: 'sess-private-123',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    }
    const res = normalizeUpdate(notification)
    expect(res).toEqual({
      type: 'agent_message_chunk',
      data: { contentType: 'text', chars: 5 },
      progress: true,
    })
    expect(JSON.stringify(res)).not.toContain('sess-private-123')

    // Thought inside notification envelope is still dropped.
    const thoughtNotification: SessionNotification = {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'secret reasoning' },
      },
    }
    expect(normalizeUpdate(thoughtNotification)).toBeUndefined()

    // Double-nested envelopes are rejected.
    expect(normalizeUpdate({
      sessionId: 'outer',
      update: notification,
    })).toBeUndefined()
  })

  it('drops non-public ACP updates, unknown events, malformed payloads, and inherited properties', () => {
    const droppedUpdates: unknown[] = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'user secret prompt' } },
      { sessionUpdate: 'plan', entries: [{ content: 'read /etc/passwd', priority: 'high', status: 'pending' }] },
      { sessionUpdate: 'plan_update', plan: { type: 'file', planId: 'p1', uri: 'file:///Users/a/plan.md' } },
      { sessionUpdate: 'plan_removed', planId: 'p1' },
      { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'shell', description: 'run cmd' }] },
      { sessionUpdate: 'current_mode_update', currentModeId: 'code' },
      { sessionUpdate: 'config_option_update', configOptions: [] },
      { sessionUpdate: 'session_info_update', title: 'Secret session title' },
      { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed', summary: [] },
      { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'sum' } },
      { sessionUpdate: 'vendor_custom_event', data: { secret: '123' } },
      { sessionUpdate: 'agent_message_chunk', content: null },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 42 } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'unknown_block', text: 'abc' } },
      null,
      undefined,
      '',
      'agent_message_chunk',
      123,
      true,
      [],
      {},
      Object.create({ sessionUpdate: 'tool_call', status: 'in_progress' }),
    ]

    for (const item of droppedUpdates) {
      expect(normalizeUpdate(item)).toBeUndefined()
    }

    // Null-prototype objects with valid own properties still work safely.
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      sessionUpdate: 'usage_update',
      used: 64,
      size: 4096,
    })
    expect(normalizeUpdate(nullProto)).toEqual({
      type: 'usage_update',
      data: { used: 64, size: 4096 },
      progress: false,
    })
  })
})

describe('publicAnswer', () => {
  it('strips paired, nested, unclosed, and model-specific thinking blocks while preserving inline tag mentions', () => {
    expect(publicAnswer('<think>内部推演：查看密钥</think>\n\n这是公开回答。')).toBe('这是公开回答。')
    expect(publicAnswer('<THINK mode="deep">推理1<think>嵌套推理</think>推理2</THINK>最终结论')).toBe('最终结论')
    expect(publicAnswer('<thinking>step 1</thinking>第一段\n<reasoning>step 2</reasoning>第二段')).toBe('第一段\n第二段')
    expect(publicAnswer('<thought>hidden</thought><antThinking>hidden2</antThinking><redacted_reasoning>hidden3</redacted_reasoning>可见内容')).toBe('可见内容')
    expect(publicAnswer('<｜begin▁of▁thought｜>DeepSeek 内部推理<｜end▁of▁thought｜>\n最终答案')).toBe('最终答案')
    expect(publicAnswer('<|thought|>隐藏思考<|/thought|>结论A')).toBe('结论A')
    expect(publicAnswer('[THINK]内部思考[/THINK]结论B')).toBe('结论B')

    // Unclosed thinking block must never leak.
    expect(publicAnswer('<think>尚未闭合的思维链内容 sk-1234567890')).toBe('')
    expect(publicAnswer('可见前缀\n<think>中途断开的隐藏思考')).toBe('可见前缀')

    // Prompt-prefixed output ending with stray </think> discards leading implicit CoT.
    expect(publicAnswer('先分析一下本地文件结构...\n</think>\n\n最终技术建议：使用相对路径。')).toBe('最终技术建议：使用相对路径。')

    // Backtick-quoted literal mentions in technical docs are preserved.
    const doc = '桥接层会自动清理 `<think>` 和 `</think>` 思维块标签。'
    expect(publicAnswer(doc)).toBe(doc)
  })

  it('redacts complete, truncated, and JSON-escaped private key blocks', () => {
    const rsaKey = [
      '请不要提交以下私钥：',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw5A==',
      '-----END RSA PRIVATE KEY-----',
      '请改用临时凭证。',
    ].join('\n')
    const sanitizedRsa = publicAnswer(rsaKey)
    expect(sanitizedRsa).toContain('[REDACTED_PRIVATE_KEY]')
    expect(sanitizedRsa).toContain('请改用临时凭证。')
    expect(sanitizedRsa).not.toContain('MIIEowIBAAKCAQEA')

    const opensshKey = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n')
    expect(publicAnswer(opensshKey)).toBe('[REDACTED_PRIVATE_KEY]')

    const truncatedKey = [
      '泄露片段：',
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD',
      '',
      '后续正常说明。',
    ].join('\n')
    const sanitizedTruncated = publicAnswer(truncatedKey)
    expect(sanitizedTruncated).toContain('[REDACTED_PRIVATE_KEY]')
    expect(sanitizedTruncated).toContain('后续正常说明。')
    expect(sanitizedTruncated).not.toContain('MIIEvQIBADAN')

    const jsonEscaped = '{"key":"-----BEGIN EC PRIVATE KEY-----\\nMHcCAQEEIExampleSecretLine\\n-----END EC PRIVATE KEY-----"}'
    const sanitizedJson = publicAnswer(jsonEscaped)
    expect(sanitizedJson).toContain('[REDACTED_PRIVATE_KEY]')
    expect(sanitizedJson).not.toContain('MHcCAQEEIExampleSecretLine')

    const mixedCaseAndMulti = [
      '-----begin private key-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
      '',
      '中间的正常中文段落应保留。',
      '',
      '-----begin rsa private key-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw5A==',
      '-----end rsa private key-----',
    ].join('\n')
    const sanitizedMulti = publicAnswer(mixedCaseAndMulti)
    expect(sanitizedMulti).toContain('中间的正常中文段落应保留。')
    expect(sanitizedMulti).not.toContain('MIIEvQIBADAN')
    expect(sanitizedMulti).not.toContain('MIIEowIBAAKCAQEA')
    expect(sanitizedMulti.match(/\[REDACTED_PRIVATE_KEY\]/g)?.length).toBe(2)
  })

  it('redacts Bearer tokens, Authorization headers, JWTs, vendor API keys, URL credentials, and KV secrets', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const sample = [
      'Authorization: Bearer secretToken_123456=',
      'Authorization: Basic YWRtaW46c3VwZXJzZWNyZXQ=',
      'X-API-Key: custom_header_secret_9876',
      'Cookie: sid=session_secret_987654; theme=dark',
      '请避免打印 Bearer my_real_bearer_token123。',
      `JWT: ${jwt}`,
      'OpenAI: sk-proj-abc1234567890XYZ987654',
      'Anthropic: sk-ant-api03-1234567890abcdef1234',
      'GitHub: ghp_1234567890abcdef1234567890abcdef1234',
      'AWS: AKIAIOSFODNN7EXAMPLE',
      'Google: AIzaSyD-1234567890abcdef1234567890abcd',
      'Slack: xoxb-123456789012-123456789012-secret',
      'URL: https://admin:p4ssw0rd!@api.example.com/v1?api_key=query_secret_999&page=2',
      'DB: postgres://app:db_pass_123@localhost:5432/prod',
      'DEEPSEEK_API_KEY=plain_deepseek_secret_999',
      '{"apiKey": "json_secret_value_123", "password": "MyPassword#2026"}',
      '{"Authorization": "Basic dXNlcjpzZWNyZXQ=", "X-API-Key": "json_hdr_secret_42", "Cookie": "sid=json_cookie_98765"}',
      'cli: mytool --api-key=cli_secret_value_1 --token cli_token_value_2',
    ].join('\n')

    const result = publicAnswer(sample)
    for (const leaked of [
      'secretToken_123456',
      'YWRtaW46c3VwZXJzZWNyZXQ',
      'custom_header_secret_9876',
      'session_secret_987654',
      'my_real_bearer_token123',
      'dBjftJeZ4CVP',
      'sk-proj-abc1234567890XYZ987654',
      'sk-ant-api03-1234567890abcdef1234',
      'ghp_1234567890abcdef1234567890abcdef1234',
      'AKIAIOSFODNN7EXAMPLE',
      'AIzaSyD-1234567890abcdef1234567890abcd',
      'xoxb-123456789012',
      'p4ssw0rd!',
      'query_secret_999',
      'db_pass_123',
      'plain_deepseek_secret_999',
      'json_secret_value_123',
      'MyPassword#2026',
      'dXNlcjpzZWNyZXQ',
      'json_hdr_secret_42',
      'json_cookie_98765',
      'cli_secret_value_1',
      'cli_token_value_2',
    ]) {
      expect(result).not.toContain(leaked)
    }

    // Structure & non-secret parts remain legible.
    expect(result).toContain('https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&page=2')
    expect(result).toContain('Authorization: Bearer [REDACTED]')
    expect(result).toContain('请避免打印 Bearer [REDACTED]。')
    expect(result).toContain('"apiKey": "[REDACTED]"')
  })

  it('redacts secrets inside fenced Markdown code blocks as well', () => {
    const md = [
      '示例脚本：',
      '```bash',
      'export OPENAI_API_KEY="sk-live-secret9876543210"',
      'curl -H "Authorization: Bearer tok_super_secret_001" https://api.example.com/v1',
      '```',
    ].join('\n')
    const result = publicAnswer(md)
    expect(result).toContain('```bash')
    expect(result).toContain('https://api.example.com/v1')
    expect(result).not.toContain('sk-live-secret9876543210')
    expect(result).not.toContain('tok_super_secret_001')
  })

  it('preserves normal Chinese technical answers and Markdown without false positives', () => {
    const answer = [
      '# Node 24 严格 ESM 排障说明',
      '',
      '建议按以下步骤调整模块配置：',
      '',
      '1. 在 `tsconfig.json` 启用 `strict` 与 `allowImportingTsExtensions`。',
      '2. 使用相对路径 `src/safe-event.ts` 导入，避免硬编码本机路径。',
      '3. 调用接口时配置 `max_tokens: 4096` 与 `prompt_tokens: 512`，使用 `process.env.DEEPSEEK_API_KEY` 注入凭证。',
      '',
      '```ts',
      'export interface AuthConfig {',
      '  apiKey: string',
      '  password?: string',
      '  totalTokens: number',
      '}',
      '```',
      '',
      '| 字段 | 类型 | 含义 |',
      '| --- | --- | --- |',
      '| `type` | `string` | 公开事件类型 |',
      '| `progress` | `boolean` | 是否属于执行进度 |',
      '',
      '> 注意：Bearer 认证头与 `Authorization: Bearer <token>` 占位示例不会触发误伤。',
    ].join('\n')

    expect(publicAnswer(answer)).toBe(answer)
  })

  it('strips ANSI escapes and control characters while normalizing line endings', () => {
    const dirty = '\x1b[31m错误\x1b[0m\u0000\u0007\r\n第一行\t制表符\r第二行'
    expect(publicAnswer(dirty)).toBe('错误\n第一行\t制表符\n第二行')
  })

  it('enforces MAX_ANSWER_CHARS, closes split code fences, and preserves UTF-16 surrogate pairs', () => {
    const longText = '中文技术说明。'.repeat(5_000)
    const truncated = publicAnswer(longText)
    expect(truncated.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(truncated).toContain('输出已截断')

    // Truncating inside a fenced code block must close the fence cleanly.
    const longCode = `说明：\n\`\`\`ts\n${'const n = 1\n'.repeat(3_000)}\`\`\``
    const truncatedCode = publicAnswer(longCode)
    expect(truncatedCode.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    const fenceLines = truncatedCode.split('\n').filter(line => line.trimStart().startsWith('```'))
    expect(fenceLines.length % 2).toBe(0)

    // Surrogate pairs (emoji) must never be split in half.
    const emojis = '🚀'.repeat(MAX_ANSWER_CHARS)
    const truncatedEmoji = publicAnswer(emojis)
    expect(truncatedEmoji.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(truncatedEmoji.isWellFormed()).toBe(true)

    // Secret sitting right across MAX_ANSWER_CHARS is redacted before truncation.
    const boundarySecret = `${'a'.repeat(MAX_ANSWER_CHARS - 10)}sk-boundarysecret1234567890`
    const boundaryResult = publicAnswer(boundarySecret)
    expect(boundaryResult.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(boundaryResult).not.toContain('sk-boundarysecret')
  })

  it('resists malicious oversized and ReDoS-style adversarial inputs within strict time and length bounds', () => {
    const start = performance.now()

    const hugePlain = 'x'.repeat(MAX_SCAN_CHARS * 4)
    const resHuge = publicAnswer(hugePlain)
    expect(resHuge.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(resHuge).toContain('输出已截断')

    const manyUnclosedThink = '<think>'.repeat(50_000)
    expect(publicAnswer(manyUnclosedThink)).toBe('')

    const manyUnclosedPem = '-----BEGIN PRIVATE KEY-----\n'.repeat(20_000)
    const resPem = publicAnswer(manyUnclosedPem)
    expect(resPem.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)
    expect(resPem).not.toContain('BEGIN PRIVATE KEY')

    const hugePathSpam = `C:\\${'a '.repeat(80_000)}`
    const resPath = publicAnswer(hugePathSpam)
    expect(resPath.length).toBeLessThanOrEqual(MAX_ANSWER_CHARS)

    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(2_000)
  })

  it('handles empty, whitespace-only, and non-string runtime inputs safely', () => {
    expect(publicAnswer('')).toBe('')
    expect(publicAnswer('   \n\t\r\n  ')).toBe('')
    expect(publicAnswer(null as unknown as string)).toBe('')
    expect(publicAnswer(undefined as unknown as string)).toBe('')
    expect(publicAnswer(123 as unknown as string)).toBe('')
  })
})

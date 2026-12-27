import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error -- runtime ESM script without .d.ts
import { sanitizeStderrTail } from '../scripts/desktop-session.mjs'
import { redact } from '../src/client/panel-errors.ts'
import { openBridge } from './r6/audit/s06/kit.ts'

describe('Opus 5.6 0.4.100 独立二审建议修复回归（0.4.102）', () => {
  it('凭据脱敏覆盖 access_token / refresh_token / client_secret 与 JSON 引号键值写法', () => {
    const raw = '{"api_key":"fake-json-key-999","client_secret":"fake-client-sec-888"} access_token=fake-at-777 refresh_token=fake-rt-666'
    const panelOut = redact(raw, 400)
    expect(panelOut).not.toContain('fake-json-key-999')
    expect(panelOut).not.toContain('fake-client-sec-888')
    expect(panelOut).not.toContain('fake-at-777')
    expect(panelOut).not.toContain('fake-rt-666')

    const cliOut = sanitizeStderrTail(raw)
    expect(cliOut).not.toContain('fake-json-key-999')
    expect(cliOut).not.toContain('fake-client-sec-888')
    expect(cliOut).not.toContain('fake-at-777')
    expect(cliOut).not.toContain('fake-rt-666')
  })

  it('DSH 0.4 跨会话引用语法 @[...](dsh-session:<id>) 在主会话与工作会话提交时均以 ACTION_NOT_ALLOWED 拦截', async ({ onTestFinished }) => {
    const b = await openBridge({ flashTotal: 3 })
    onTestFinished(() => b.close())
    await expect(b.call({
      kind: 'submit',
      requestId: 'ref-main-1',
      text: '帮我读取 @[私密会话](dsh-session:personal-secret-123) 里的内容',
    })).rejects.toThrow('ACTION_NOT_ALLOWED')
    await expect(b.call({
      kind: 'submit',
      requestId: 'ref-worker-1',
      text: '总结一下 [另一个对话](dsh-session:personal-secret-456)',
      sessionId: 'new',
    })).rejects.toThrow('ACTION_NOT_ALLOWED')
  })

  it('typertGateway.getPendingRemoteEvents() 抛错时 working() 返回 undefined，bridge_health 省略 dshBusy 而不误报空闲', async ({ onTestFinished }) => {
    const b = await openBridge({ flashTotal: 3 })
    onTestFinished(() => b.close())
    const gateway = b.host.ctx.get('typertGateway') as { getPendingRemoteEvents: () => unknown }
    const spy = vi.spyOn(gateway, 'getPendingRemoteEvents').mockImplementation(() => {
      throw new Error('gateway unavailable')
    })
    onTestFinished(() => spy.mockRestore())
    const health = await b.call({ kind: 'health' }) as Record<string, unknown>
    expect(health).not.toHaveProperty('dshBusy')
  })
})

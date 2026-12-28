// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { ClientConfigWriter } from '../src/client/panel/ClientConfigWriter.tsx'
import type { ClientConfigResult } from '../src/client-write-support.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it.each([['zh', /Amazon Q CLI 官方已不再积极维护/], ['en', /Amazon Q CLI is no longer actively maintained/]] as const)(
  'the panel says that Amazon Q is no longer maintained, not that it was shut down (%s)', async (locale, words) => {
    const preview: ClientConfigResult = { status: 'preview', client: 'amazon-q', mode: 'add', path: '/home/x/.aws/amazonq/mcp.json', fileExists: false,
      snippet: '{}', token: 'x'.repeat(22), notices: ['unmaintained'] }
    const host = document.createElement('div')
    const root = createRoot(host)
    await act(async () => root.render(<ClientConfigWriter client="amazon-q" locale={locale} locked={false}
      onClientConfig={async () => preview} fallbackCommand={null} />))
    await act(async () => host.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!.click())
    expect(host.textContent).toMatch(words)
    expect(host.textContent).not.toMatch(/停止服务|discontinued/)
    act(() => root.unmount())
  })

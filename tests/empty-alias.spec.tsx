// @vitest-environment jsdom
// 079：靠「记住本机」恢复的会话没有手动连接名（desktop.ts enable(...,device) 给 alias:''，视图 alias:b?.server?b.alias:''）。
// 撤销记住本机后桥接仍开着（forgetInPanel 只拆授权，enabled:true、connected:false）。面板不能再叫人复制不存在的连接名、
// 盲等输码，只能指向真能走通的「重新记住」或「停用后重新启用」；有连接名时原来的提示照旧。
// 放到 harness-bridge/tests/ 下运行（与 probe-077 的 *.spec.tsx 同一位置和写法）。
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  LINK_NAME, T0, buttonNamed, hasButton, liveView, mountRealDock, openManage, press, textOf,
} from './suites/first-run/harness.tsx'

type View = ReturnType<typeof liveView>
type Remember = NonNullable<View['remember']>

afterEach(() => { vi.useRealTimers() })

const SESSION = 'session-079'
const ENDED = T0 + 30_000
const DONE = [{ id: 'SF-079-done', state: 'completed', updatedAt: T0 }]
/** 撤销后宿主照实给的：本会话有已完成任务、曾被记住（wasRemembered），所以能重新记住。 */
const CAN_REMEMBER: Remember = { hasCompletedJob: true, eligible: true, canReRemember: true, needsRememberedArg: false }
/** 这次不能重新记住：「记住这台电脑」按钮不出现（RememberDeviceControl 只显示前提说明）。 */
const NO_REMEMBER: Remember = {
  hasCompletedJob: false, eligible: false, ineligibleReason: 'no-completed-job', canReRemember: true, needsRememberedArg: false,
}
const REVOKED_LINK = { lastLink: { reason: 'revoked' as const, endedAt: ENDED } }

/** 撤销记住本机前：靠记住本机恢复，T3 可能连着也可能没连着。 */
function rememberedView(connected: boolean, alias = ''): View {
  return liveView({
    sessionId: SESSION, enabled: true, alias, connected, remembered: true, allowSend: true, rememberVersion: 1, jobs: DONE,
    remember: {
      ...CAN_REMEMBER, needsRememberedArg: !connected,
      grant: { sessionId: SESSION, isCurrentSession: true, write: true, rememberedAt: T0 },
    },
  })
}

/** 撤销记住本机后：桥接仍开着，没有手动连接名，T3 不在线。 */
function revokedView(over: Partial<View> = {}): View {
  return liveView({
    sessionId: SESSION, enabled: true, alias: '', connected: false, allowSend: false,
    rememberVersion: 2, remember: CAN_REMEMBER, jobs: DONE, ...over,
  })
}

/** 重新记住（只能查看）后宿主给的样子。 */
function reRememberedView(base: View): View {
  return {
    ...base, remembered: true, rememberVersion: 3,
    remember: {
      ...CAN_REMEMBER, needsRememberedArg: true,
      grant: { sessionId: SESSION, isCurrentSession: true, write: false, rememberedAt: T0 + 60_000 },
    },
  }
}

type Script = Partial<Record<'forgetDevice' | 'remember' | 'disable' | 'enable', () => View>>

/** 真面板 + 假宿主：读状态给当前样子，其余操作只认脚本里写了的，别的一律算错。 */
async function mountScripted(start: View, script: Script) {
  let state = start
  const dock = await mountRealDock({
    sessionId: SESSION,
    async respond(_sessionId, action) {
      if (action.kind !== 'read') {
        const next = (script as Record<string, (() => View) | undefined>)[action.kind]
        if (next === undefined) throw new Error('非预期操作 ' + action.kind)
        state = next()
      }
      return { ok: true, value: state }
    },
  })
  onTestFinished(() => dock.dispose())
  const sent = (kind: string) => dock.calls.map(call => call.action).filter(action => action.kind === kind)
  return { dock, sent }
}

/** 引导用户去复制连接名或输码的说法（来自 DisconnectGuidance 各分支）。 */
const BLIND = ['复制下方完整连接名', '复制完整连接名', '点「复制连接名」', '复制连接名发给', '连上这个 DSH 会话', '输码框', '由你本人输入']
const REMEMBER_AGAIN = /重新记住/
const DISABLE_THEN_ENABLE = /停用.{0,12}重新启用/

/** 用户看得见的字：收起的 <details> 只留标题，[hidden] 不算。 */
function shownText(scope: Element): string {
  const copy = scope.cloneNode(true) as Element
  copy.querySelectorAll('[hidden]').forEach(el => el.remove())
  copy.querySelectorAll('details:not([open])').forEach(el => {
    for (const child of [...el.children]) if (child.tagName !== 'SUMMARY') child.remove()
  })
  return textOf(copy)
}

/** 连接区给的下一步（原先错误提示所在的位置）。 */
function guidance(dialog: HTMLDialogElement): string {
  const section = dialog.querySelector('.hb-connection-section')
  if (section === null) throw new Error('连接区没有给出下一步，面板上现在是：' + shownText(dialog).slice(0, 240))
  return shownText(section)
}

function expectNoBlindPairing(dialog: HTMLDialogElement) {
  const text = shownText(dialog)
  for (const phrase of BLIND) expect(text, `不该出现「${phrase}」`).not.toContain(phrase)
  expect(text).not.toMatch(/输入\s*(?:6\s*位数字|T3 显示的校验码)/)
  expect(dialog.querySelector('[data-hb="connection-name"]')).toBeNull()
  expect(hasButton(dialog, '复制连接名')).toBe(false)
}

function findButton(scope: ParentNode, match: (name: string) => boolean): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll('button')].find(button => match((button.textContent ?? '').trim()))
}

/** 提示说的那条路要在面板上真找得到：没露出来就打开「管理连接」再找（用户也只多点这一下）。 */
async function reveal(dialog: HTMLDialogElement, path: string, match: (name: string) => boolean): Promise<HTMLButtonElement> {
  if (findButton(dialog, match) === undefined && hasButton(dialog, '管理连接')) await openManage(dialog)
  const hit = findButton(dialog, match)
  if (hit === undefined) {
    const all = [...dialog.querySelectorAll('button')].map(button => button.textContent?.trim()).join(' / ')
    throw new Error(`提示让人「${path}」，面板上却找不到对应按钮。现有按钮：${all}`)
  }
  return hit
}

const isRememberEntry = (name: string) => name === '记住这台电脑' || name.startsWith('重新记住')

it.each<[string, boolean, boolean]>([
  ['T3 连着时撤销', true, false],
  ['T3 没连着时撤销', false, false],
  ['撤销后重开面板', true, true],
])('记住本机恢复、没有连接名：%s后，不再让人复制连接名或盲等输码，而是指向能走通的「重新记住」', async (_start, connected, reopened) => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 60_000)
  // 撤销时 T3 正连着，宿主会留下 lastLink revoked（detachDevice）；没连着则没有。
  const revoked = revokedView(connected ? REVOKED_LINK : {})
  const { dock, sent } = await mountScripted(reopened ? revoked : rememberedView(connected), {
    forgetDevice: () => revoked,
    remember: () => reRememberedView(revoked),
  })
  const dialog = () => dock.dialog()

  await dock.openModal()
  if (!reopened) {
    expect(textOf(dock.trigger())).toContain('已记住本机')
    await openManage(dialog())
    await press(buttonNamed(dialog(), '撤销记住本机'))
    await press(buttonNamed(dialog(), '确认撤销'))
    expect(sent('forgetDevice')).toEqual([{ kind: 'forgetDevice' }])
    expect(textOf(dialog())).toContain('已撤销记住本机')
  }
  expect(textOf(dock.trigger())).not.toContain('已记住本机')

  expectNoBlindPairing(dialog())
  const next = guidance(dialog())
  expect(next).toMatch(REMEMBER_AGAIN)
  if (DISABLE_THEN_ENABLE.test(next)) await reveal(dialog(), '停用后重新启用', name => name === '停用桥接')

  // 照着「重新记住」走一遍：默认只能查看，带上撤销后的版本号，记住后回到「已记住本机」。
  const entry = await reveal(dialog(), '重新记住', isRememberEntry)
  expect(entry.disabled).toBe(false)
  await press(entry)
  const confirm = findButton(dialog(), name => /^确认.*记住/.test(name))
  if (confirm !== undefined) await press(confirm)
  expect(sent('remember')).toEqual([{ kind: 'remember', allowSend: false, version: 2 }])
  expect(textOf(dialog())).toMatch(/记住[^。]*（只能查看）/)
  expect(textOf(dock.trigger())).toContain('已记住本机')
  expectNoBlindPairing(dialog())
  expect(sent('disable')).toEqual([])
  expect(sent('enable')).toEqual([])
})

it('记住本机恢复、没有连接名、这次又不能重新记住：指向「停用后重新启用」，照着走完才出现真的连接名', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 60_000)
  // 停用后新开的绑定没有记过、也没配对过，宿主不再给 canReRemember。
  const fresh: Remember = { hasCompletedJob: false, eligible: false, ineligibleReason: 'no-completed-job', needsRememberedArg: false }
  const { dock, sent } = await mountScripted(revokedView({ remember: NO_REMEMBER, jobs: [], ...REVOKED_LINK }), {
    disable: () => liveView({ sessionId: SESSION, remember: fresh }),
    enable: () => liveView({ sessionId: SESSION, enabled: true, alias: LINK_NAME, remember: fresh }),
  })
  const dialog = () => dock.dialog()

  await dock.openModal()
  expectNoBlindPairing(dialog())
  expect(guidance(dialog())).toMatch(DISABLE_THEN_ENABLE)
  await openManage(dialog())
  expect(findButton(dialog(), isRememberEntry)).toBeUndefined()

  // 照着「停用后重新启用」走一遍。
  await press(await reveal(dialog(), '停用后重新启用', name => name === '停用桥接'))
  await press(buttonNamed(dialog(), '确认停用'))
  expect(sent('disable')).toEqual([{ kind: 'disable' }])
  await press(buttonNamed(dialog(), '日常调试'))
  await press(buttonNamed(dialog(), '启用桥接'))
  expect(sent('enable')).toEqual([{ kind: 'enable', alias: '日常调试' }])

  // 重新启用后才有真的连接名，这时让人复制它才对。
  expect(dialog().querySelector('[data-hb="connection-name"]')?.textContent).toBe(LINK_NAME)
  expect(hasButton(dialog(), '复制连接名')).toBe(true)
  expect(guidance(dialog())).toContain('连接名')
  expect(sent('remember')).toEqual([])
})

it('有连接名时撤销记住本机：原来的「复制下方完整连接名、由你本人输入 6 位数字」提示照旧', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 60_000)
  const revoked = revokedView({ alias: LINK_NAME, ...REVOKED_LINK })
  const { dock, sent } = await mountScripted(rememberedView(true, LINK_NAME), { forgetDevice: () => revoked })
  const dialog = () => dock.dialog()

  await dock.openModal()
  await openManage(dialog())
  await press(buttonNamed(dialog(), '撤销记住本机'))
  await press(buttonNamed(dialog(), '确认撤销'))
  expect(sent('forgetDevice')).toEqual([{ kind: 'forgetDevice' }])

  const next = guidance(dialog())
  expect(next).toContain('复制下方完整连接名')
  expect(next).toContain('由你本人输入 6 位数字')
  expect(dialog().querySelector('[data-hb="connection-name"]')?.textContent).toBe(LINK_NAME)
  expect(hasButton(dialog(), '复制连接名')).toBe(true)
})

it('自动恢复的 A 没有连接名，授权移到 B 后提示「换到当前会话」，取消后仍记住 B', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 60_000)
  const other = 'session-B-079'
  let state: View = { ...rememberedView(true), sessionLinks: { manual: 'off', remembered: 'write' } }
  const dock = await mountRealDock({
    sessionId: SESSION,
    async respond(_sessionId, action) {
      if (action.kind !== 'read') throw new Error('非预期操作 ' + action.kind)
      return { ok: true, value: state }
    },
  })
  onTestFinished(() => dock.dispose())
  await dock.openModal()
  const dialog = dock.dialog()
  expect(textOf(dock.trigger())).toContain('已记住本机')

  // B 在另一面板接手授权。A 保留已完成任务和空连接名，刷新后只能看到 B 的授权。
  state = revokedView({
    ...REVOKED_LINK,
    sessionLinks: { manual: 'off', remembered: 'off' },
    remember: {
      ...CAN_REMEMBER, needsRememberedArg: true,
      grant: { sessionId: other, isCurrentSession: false, write: true, rememberedAt: ENDED },
    },
  })
  await press(buttonNamed(dialog, '刷新状态'))
  expectNoBlindPairing(dialog)
  const next = guidance(dialog)
  expect(next).toContain('管理连接')
  expect(next).toContain('换到当前会话')
  expect(next).not.toContain('「记住这台电脑」')
  expect(next).not.toContain('撤销记住本机')

  await openManage(dialog)
  const summary = () => textOf(dialog.querySelector('[data-hb-remember-summary]')!)
  expect(summary()).toContain(other)
  expect(hasButton(dialog, '记住这台电脑')).toBe(false)
  await press(buttonNamed(dialog, '换到当前会话'))
  expect(buttonNamed(dialog, '确认换到当前会话').disabled).toBe(false)
  await press(buttonNamed(dialog, '取消'))
  expect(hasButton(dialog, '确认换到当前会话')).toBe(false)
  expect(buttonNamed(dialog, '换到当前会话').disabled).toBe(false)
  expect(summary()).toContain(other)
  expectNoBlindPairing(dialog)
  expect(dock.calls.filter(call => call.action.kind !== 'read')).toEqual([])
})

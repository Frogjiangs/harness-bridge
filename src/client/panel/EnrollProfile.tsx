/**
 * Give a tool its own access to this session: a name, what it may do, one button. Open while no tool has any, folded after.
 */
import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import { INVALID_PROFILE_TEXT, normalizeReasonCode } from '../panel-errors.ts'
import { formatGrantSession, rememberIneligibleText } from '../panel-jobs.ts'
import type { InstalledClient } from '../../client-installed.ts'
import { hasConnector, StateTag } from './ClientConnectCard.tsx'
import { useCardOrder } from './useInstalledClients.ts'
import {
  COMMON_NAMES, focusLost, foldOnEscape, installedState, isDeviceProfileName, isProfileName, quickNames, resolveClientId, retired, searchClients,
} from './PanelPrimitives.tsx'
import { canWriteFor, type RememberedProfilesProps } from './RememberedProfiles.tsx'

const NONE: readonly InstalledClient[] = []

/** Tools whose name, alias or Chinese name fits what was typed, by the names that can be saved: "Kilo Code" is kilo-code. */
function namesLike(typed: string): readonly string[] {
  if (/[^\p{L}\p{N}\s.+_-]/u.test(typed)) return []
  return (searchClients(typed) ?? []).filter(id => isDeviceProfileName(id) && !retired[id]).slice(0, COMMON_NAMES.length)
}

export type EnrollProfileProps = {
  /** No tool has access yet and the bridge is off: this form is the way in. */
  first: boolean
  /** The line for T3 Code and manual pairing is below. */
  manualBelow: boolean
  /** What stops the owner is already said above. */
  reasonAbove: boolean
  /** The tool's row has what comes next. `focus`: the pressed button took the keyboard focus with it. */
  onSaved: (profile: string, focus: boolean) => void
} & Pick<RememberedProfilesProps, 'view' | 'sessionTitle' | 'running' | 'locked' | 'locale' | 'perform' | 'connectorCliPath' | 'connectorNodePath'
  | 'installed' | 'onToggle' | 'onClientConfig'>

export function EnrollProfile({
  view, first, manualBelow, reasonAbove, connectorCliPath, connectorNodePath, sessionTitle, running, locked, locale, perform, onClientConfig,
  installed = NONE, onToggle, onSaved,
}: EnrollProfileProps) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const pressed = useRef<string>(undefined)
  const [text, setText] = useState('')
  // What was typed, not picked: a click on a name must not rearrange the names.
  const [typed, setTyped] = useState('')
  // A refresh never folds the form over what is being typed in it.
  const [open, setOpen] = useState(first)
  const [wasFirst, setWasFirst] = useState(first)
  if (wasFirst !== first) {
    setWasFirst(first)
    if (first || text === '') setOpen(first)
  }
  const [composing, setComposing] = useState(false)
  // Sending is allowed to one name at a time. Leaving a name, or saving it, resets back to read-only.
  const [sender, setSender] = useState<string>()
  const name = text.trim().toLowerCase()
  const isT3 = resolveClientId(name.replace(/\s+/g, '-')) === 't3'
  const valid = isDeviceProfileName(name)
  const invalid = name !== '' && !valid && !composing
  const reservedSystem = invalid && isProfileName(name) && name !== 't3' && name !== 'default'
  const allowSend = valid && sender === name
  // The names change only with the arrangement. The one in use stays among them.
  const { order, inUse, onCardToggle } = useCardOrder(installed, onToggle)
  const [offered, setOffered] = useState({ order: NONE, names: COMMON_NAMES })
  if (offered.order !== order) {
    setOffered({ order, names: quickNames(order, view.rememberedProfiles?.map(r => r.profile) ?? [], offered.names.includes(name) ? name : undefined) })
  }
  const like = offered.names.includes(typed.trim().toLowerCase()) ? [] : namesLike(typed)
  // "Kilo Code" only needs a click on its match. A name that is refused for a reason of its own still says so.
  const problem = invalid && (like.length === 0 || isProfileName(name))
  const row = view.rememberedProfiles?.find(r => r.profile === name)
  if (sender !== undefined && (row || sender !== name)) setSender(undefined)
  const changeName = (next: string) => {
    setText(next)
    const normalized = next.trim().toLowerCase()
    setSender(prev => prev !== undefined && prev === normalized ? prev : undefined)
  }
  // As for remembering T3: a busy session can be saved, one with full access cannot.
  const blocked = !view.available && normalizeReasonCode(view.reason ?? '') !== 'busy'
  const key = `enroll-profile:${name}`

  // The pressed button is disabled while saving and gone once the name is in the list. The dock then catches the lost focus
  // on the panel itself, so that counts as lost here too. Focus the owner has moved elsewhere stays there.
  useEffect(() => {
    const saved = pressed.current
    if (locked || saved === undefined) return
    pressed.current = undefined
    const lost = focusLost() || document.activeElement?.classList.contains('hb-panel') === true
    if (view.rememberedProfiles?.some(r => r.profile === saved && r.sessionId === view.sessionId && !r.unreadable)) {
      if (name === saved) {
        setText('')
        setTyped('')
        setOpen(false)
      }
      // Someone already typing the next name keeps the focus.
      onSaved(saved, lost || (name === saved && input.current?.closest('details')?.contains(document.activeElement) === true))
    } else if (lost) {
      const target = row || saveButton.current?.disabled ? input.current : saveButton.current
      if (target?.closest('details')?.open) target.focus({ preventScroll: true })
    }
  }, [locked])

  const save = () => {
    pressed.current = name
    const directWrite = Boolean(onClientConfig && canWriteFor(name, view, connectorCliPath, connectorNodePath))
    void perform(key, { kind: 'enroll-profile', profile: name, allowSend }, {
      action: `授权 ${name}`,
      actionEn: `Save access for ${name}`,
      done: `已授权 ${name}（${allowSend ? '可发单' : '只能查看'}）。` + (directWrite
        ? `下一步：在「设置 ${name}」里点「写入配置」，或复制命令。`
        : hasConnector(connectorCliPath) ? `下一步：复制「设置 ${name}」里的命令。` : ''),
      doneEn: `Access saved for ${name} (${allowSend ? 'can send' : 'read-only'}).` + (directWrite
        ? ` Next, click "Write config" or copy the command under "Configure ${name}".`
        : hasConnector(connectorCliPath) ? ` Next, copy the command under "Configure ${name}".` : ''),
      check: v => v.rememberedProfiles?.some(r => r.profile === name && r.sessionId === v.sessionId && r.write === allowSend && !r.unreadable) === true,
    })
  }

  function standing(at: NonNullable<typeof row>) {
    if (at.unreadable) return <p className="hb-hint">{t(`${name} 有一份损坏的记录，请先在上面清理。`, `${name} has a damaged record. Clean it up above first.`, locale)}</p>
    if (at.sessionId !== view.sessionId) {
      const other = formatGrantSession({ ...at, isCurrentSession: false }, sessionTitle, locale)
      return <p className="hb-hint">{t(`${name} 已授权给「${other}」。要改到当前会话，请先在上面撤销。`, `${name} already has access to "${other}". To move it to this chat, revoke it above first.`, locale)}</p>
    }
    return <p className="hb-hint">{t(`${name} 已授权，设置在上面的「设置 ${name}」里。要改权限，请先撤销再重新添加。`, `${name} already has access. Find its setup above, under "Configure ${name}". To change what it can do, revoke it, then add it again.`, locale)}</p>
  }

  return (
    <details className={first ? 'hb-details hb-enroll hb-enroll--first' : 'hb-details hb-enroll'} open={open} onKeyDown={foldOnEscape} onToggle={event => {
      if (event.target === event.currentTarget && event.currentTarget.open !== open) setOpen(event.currentTarget.open)
      onCardToggle(event)
    }}>
      <summary className="hb-details-summary">
        {first ? t('连接一个编程工具', 'Connect a coding tool', locale) : t('再加一个工具', 'Add another tool', locale)}
      </summary>
      <div className="hb-details-body" {...inUse}>
        {first && <p className="hb-text">{t('选好工具和权限，授权后按提示设置它。', 'Pick a tool and its access, save, then follow the setup shown.', locale)}</p>}
        <div className="hb-field">
          <label className="hb-label" htmlFor={id}>{t('工具名称', 'Tool name', locale)}</label>
          <input ref={input} id={id} className="hb-input" value={text} maxLength={64} autoComplete="off" autoCapitalize="none" spellCheck={false}
            placeholder={t('选一个，或输入名称', 'Pick one or type a name', locale)}
            aria-invalid={problem} aria-describedby={problem ? `${id}-problem` : undefined}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={e => { setComposing(false); changeName(e.currentTarget.value); setTyped(e.currentTarget.value) }}
            onChange={e => {
              changeName(e.currentTarget.value)
              if (!composing) setTyped(e.currentTarget.value)
            }} />
          <div className="hb-quick-row">
            {like.length > 0 ? <p className="hb-hint">{t('找到这些工具，点一下就填好：', 'Matching tools. Click one to use its name:', locale)}</p>
              : order.length > 0 && <p className="hb-hint">{t('本机已装的排在前面。', 'Tools installed on this computer come first.', locale)}</p>}
            {(like.length > 0 ? like : offered.names).map(common => (
              <button key={common} type="button" className="hb-btn hb-btn--chip" aria-pressed={name === common} onClick={() => changeName(common)}>
                {common}<StateTag state={installedState(installed, resolveClientId(common))} locale={locale} />
              </button>
            ))}
          </div>
          {problem && (
            <p className="hb-error-text" id={`${id}-problem`} role="alert">
              {isT3 && manualBelow ? t('T3 Code 不在这里添加，请展开下面的「T3 Code，或用六位数字手动配对」。', 'T3 Code is not added here. Open "T3 Code, or pair with a six-digit code" below.', locale)
                : reservedSystem
                ? t('这个名称不能用。不能连用点、以点结尾，也不能用 con、nul、com1 等系统保留名。', 'This name cannot be used. Avoid consecutive or trailing dots and reserved system names such as con, nul, or com1.', locale)
                : `${localize(INVALID_PROFILE_TEXT, locale)}${t('。', '.', locale)}`}
            </p>
          )}
        </div>
        {row ? standing(row) : (
          <>
            <div className="hb-actions" role="radiogroup" aria-label={t('权限', 'Access', locale)}>
              <label className="hb-check">
                <input type="radio" className="hb-radio" name={`${id}-access`} value="read-only" checked={!allowSend} disabled={!valid || locked}
                  onChange={() => setSender(undefined)} />
                <span>{t('只能查看', 'Read-only', locale)}</span>
              </label>
              <label className="hb-check">
                <input type="radio" className="hb-radio" name={`${id}-access`} value="allow-send" checked={allowSend} disabled={!valid || locked}
                  onChange={() => setSender(name)} />
                <span>{t('可发单', 'Can send', locale)}</span>
              </label>
            </div>
            <p className="hb-hint">
              {!allowSend ? t('只能看连接状态，不能发任务。', 'Can check the connection but not send tasks.', locale)
                : t('可以向当前会话发任务。任务只用订阅额度，不扣官方余额。', 'Can send tasks to this chat. Tasks use subscription quota only; official balance is not billed.', locale)}
            </p>
            {blocked && <p className="hb-hint">
              {reasonAbove ? t('请先处理上面的提示，再授权。', 'Fix the issue above first, then save.', locale) : localize(rememberIneligibleText(view.reason), locale)}
            </p>}
            <div className="hb-actions">
              <button ref={saveButton} type="button" className="hb-btn hb-btn--primary" disabled={!valid || locked || blocked} onClick={save}>
                {running === key ? t('正在授权…', 'Saving…', locale) : t('授权给当前会话', 'Save for this chat', locale)}
              </button>
            </div>
          </>
        )}
      </div>
    </details>
  )
}

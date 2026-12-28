/**
 * Preview, write and undo the bridge entry in a client's user-level settings, from the local owner's panel.
 *
 * `prepareSettingsEdit` makes every edit and `saveClientConfigFile` every save, so the written bytes match `init --write`.
 * Results and refusals hold codes and the bridge's own values, never the user's settings or parser excerpts.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { resolveClientId, retired, type McpClient } from './client-catalog.ts'
import { EditRefusal, prepareSettingsEdit } from './client-config-edit.ts'
import { saveClientConfigFile } from './client-config-file.ts'
import { planClientInit, usesTomlFile, type ClientFilePlan, type InitDefaults } from './client-config-gen.ts'
import { MovedElsewhere, hasLocationVariables, settingsFiles } from './client-config-moves.ts'
import {
  isUserWritableClient,
  type ClientConfigAction,
  type ClientConfigChange,
  type ClientConfigErrorCode,
  type ClientConfigNotice,
  type ClientConfigResult,
} from './client-write-support.ts'
import { assertDeviceProfile, defaultDshHome } from './dsh-home.ts'

const MAX_TICKETS = 64

class Refusal extends Error {
  declare readonly message: ClientConfigErrorCode
  readonly path?: string
  // Doctor runs this file with the types only stripped, so no parameter property.
  constructor(code: ClientConfigErrorCode, path?: string) { super(code); this.path = path }
}

function refusalCode(err: unknown): ClientConfigErrorCode {
  if (err instanceof Refusal) return err.message
  if (err instanceof MovedElsewhere) return 'moved'
  if (err instanceof EditRefusal) {
    return err.message === 'missing-parent' ? 'missing-dir' : err.message === 'mimo-files' ? 'multiple-configs' : err.message
  }
  const { code, syscall } = err as NodeJS.ErrnoException
  switch (code) {
    case 'EACCES': case 'EPERM': case 'EROFS':
      // By now the folder has taken new files and the file is not read-only. Windows still refuses while a program has it open.
      return syscall === 'rename' || syscall === 'unlink' ? 'busy' : 'readonly'
    case 'EBUSY': case 'EEXIST': case 'ETXTBSY': case 'EMFILE': return 'busy'
    case undefined: return 'format' // The settings editor's own parse error.
    default: return 'io'
  }
}

/** Look at each folder from the root down, then at the file. Never follow a link or a directory junction. */
function probe(path: string): 'file' | 'file-link' | 'free' | 'dir-link' | 'missing-dir' {
  const { root, dir } = parse(path)
  let at = root
  for (const part of dir.slice(root.length).split(sep).filter(Boolean)) {
    at = join(at, part)
    const stat = lstatSync(at, { throwIfNoEntry: false })
    if (!stat) return 'missing-dir'
    if (!stat.isDirectory()) return 'dir-link'
  }
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return !stat ? 'free' : stat.isFile() && stat.nlink === 1 ? 'file' : 'file-link'
}

/** Bytes of a file that may be edited now, or undefined when there is none. */
function readEditable(path: string): Buffer | undefined {
  const state = probe(path)
  if (state === 'dir-link') throw new Refusal('path')
  if (state === 'missing-dir') return undefined
  // Checked before the file itself: on POSIX a leftover temporary file can be a second link to it.
  if (lstatSync(path + '.dsh-bridge.tmp', { throwIfNoEntry: false })) throw new Refusal('busy')
  if (state === 'file-link') throw new Refusal('path')
  accessSync(dirname(path), constants.W_OK)
  if (state === 'free') return undefined
  if (!(lstatSync(path).mode & 0o222)) throw new Refusal('readonly')
  accessSync(path, constants.W_OK)
  return readFileSync(path)
}

function utf8(bytes: Buffer | undefined): string {
  const text = bytes?.toString() ?? ''
  if (bytes && !Buffer.from(text).equals(bytes)) throw new Refusal('format')
  return text
}

const sameBytes = (a: Buffer | undefined, b: Buffer | undefined) => a && b ? a.equals(b) : a === b

/** The one user-level file this client reads. `planFor` refuses a path that is not absolute and local before it is touched. */
function locate(client: McpClient, planFor: (path: string) => ClientFilePlan): { plan: ClientFilePlan; legacy: boolean } {
  const { files, check } = settingsFiles(client)
  const all = files.map(file => ({ ...file, plan: planFor(file.path), state: probe(file.path) }))
  const existing = all.filter(c => c.state.startsWith('file'))
  if (existing.length > 1) throw new Refusal('multiple-configs')
  const hit = existing[0] ?? all.find(c => c.state === 'dir-link') ?? all.find(c => c.state === 'free' && !c.legacy)
  check(hit ?? all[0]!)
  if (!hit) throw new Refusal('missing-dir', dirname(all[0]!.path))
  return hit
}

type Notes = { notices?: ClientConfigNotice[] }

function noticesFor({ client, warning }: ClientFilePlan, legacy: boolean): ClientConfigNotice[] {
  const notices: ClientConfigNotice[] = []
  if (warning) notices.push('windows-spaces')
  if (retired[client]) notices.push('retired')
  if (client === 'jetbrains-ai') notices.push('junie-shared')
  if (client === 'zeroclaw') notices.push('zeroclaw-grant')
  if (legacy) notices.push('codewhale-migration')
  return notices
}

const noted = (notices: ClientConfigNotice[]): Notes => notices.length ? { notices } : {}

/** Only the first block of a preview is the entry. Setup notes follow. */
const snippetOf = (preview: string) => preview.split('\n\n', 1)[0]!

type Launch = { node: string; entry: string; home?: string; runAsNode: boolean }

/** Read the launch values from entries shaped like ours. A loose match is safe because `moveEntry` lets the editor verify it. */
function launches(text: string, { client, name }: ClientFilePlan): Launch[] {
  const found: Launch[] = []
  const add = (node: unknown, entry: unknown, home: string | undefined, runAsNode: boolean) => {
    if (typeof node === 'string' && typeof entry === 'string' && /[\\/]dsh-bridge\.mjs$/i.test(entry)) found.push({ node, entry, home, runAsNode })
  }
  if (client === 'hermes' || usesTomlFile(client)) {
    // Generated strings are JSON strings here too. An entry's environment comes before the next command.
    const pattern = /command(?: =|:) ("(?:[^"\\]|\\.)*")\n *args(?: = \[|:\n *- )("(?:[^"\\]|\\.)*")((?:(?!command(?: =|:))[^])*)/g
    for (const [, node, entry, rest] of text.matchAll(pattern)) {
      // Only a line the generator writes counts, not a comment that mentions the variable.
      const variable = (name: string): string | undefined => {
        const line = new RegExp(`^ *(?:env = \\{ (?:.*, )?)?${name}(?: =|:) ("(?:[^"\\\\]|\\\\.)*")`, 'm').exec(rest!)
        return line ? JSON.parse(line[1]!) : undefined
      }
      add(JSON.parse(node!), JSON.parse(entry!), variable('DSH_HOME'), variable('ELECTRON_RUN_AS_NODE') === '1')
    }
  } else {
    JSON.parse(text.replace(/^\uFEFF/, ''), (key, value) => {
      if (key === name && value) {
        const [node, entry] = [value.command, value.args].flat(), env = value.env ?? value.environment
        add(node, entry, env?.DSH_HOME, env?.ELECTRON_RUN_AS_NODE === '1')
      }
      return value
    })
  }
  return found
}

/** Before 0.5.8, a Codex entry kept its environment on one line, ahead of the timeouts. */
function inlineEnv(preview: string): string {
  const [server, vars] = snippetOf(preview).split(/\n\[.*\.env\]\n/)
  return vars ? server!.replace(/\nargs = .*/, args => `${args}\nenv = { ${vars.replaceAll('\n', ', ')} }`) : preview
}

/** Swap an entry written for an earlier bridge location: remove it exactly, then add the current one. */
function moveEntry(plan: ClientFilePlan, source: string, planFor: (old: Launch) => ClientFilePlan) {
  // With \n throughout, the new entry gets the right line ends even when the old one held every line of the file.
  const text = source.replaceAll('\r\n', '\n')
  const shapes = [(preview: string) => preview, ...(plan.client === 'codex' ? [inlineEnv] : [])]
  for (const old of launches(text, plan)) for (const shape of shapes) {
    try {
      const mine = planFor(old)
      const rest = prepareSettingsEdit({ ...mine, preview: shape(mine.preview), mode: 'remove' }, text).result
      // In a mixed OpenCode file the old entry tells us which map to update.
      const { result, preview } = prepareSettingsEdit(plan, rest, text), [next] = launches(snippetOf(preview), plan)
      // Same paths, so the conflict is about something else in the entry.
      if (isDeepStrictEqual(old, next)) continue
      return { result: text === source ? result : result.replaceAll('\n', '\r\n'), preview, change: describeChange(old, next!) }
    } catch { /* Not exactly ours, so the conflict stands. */ }
  }
}

function describeChange(old: Launch, next: Launch): ClientConfigChange {
  return {
    previousEntry: old.entry, nextEntry: next.entry,
    ...(old.node !== next.node ? { previousNode: old.node, nextNode: next.node } : {}),
    ...(old.home !== next.home ? { previousDshHome: old.home ?? '', nextDshHome: next.home ?? '' } : {}),
  }
}

type PlanFor = (path: string, old?: Launch) => ClientFilePlan

/** What writing this plan makes of the file, either by adding the entry or by moving an earlier one. */
function edited(plan: ClientFilePlan, source: string, planFor: PlanFor): { result: string; preview: string; change?: ClientConfigChange } {
  try {
    return prepareSettingsEdit(plan, source)
  } catch (err) {
    const moved = refusalCode(err) === 'conflict' && moveEntry(plan, source, old => planFor(plan.path, old))
    if (!moved) throw err
    return moved
  }
}

/** Whether the entry is still exactly what was written. Removal alone also accepts older entries with fields missing. */
function intact(plan: ClientFilePlan, source: string): boolean {
  try {
    return prepareSettingsEdit(plan, source).result === source
  } catch (err) {
    return refusalCode(err) === 'disabled' // MCP was switched off around it. The entry itself has not changed.
  }
}

type Who = Pick<ClientConfigAction, 'client' | 'profile'>

/** Kept from preview to write and from write to undo. The file's contents never leave this process. */
type Ticket = Who & {
  sessionId: string
  plan: ClientFilePlan
  mode: 'add' | 'update'
  before: Buffer | undefined
  after: string
  notes: Notes
  backup?: string
}

export type ClientConfigControllerOptions = {
  markKey: Buffer
  resolveRuntime: () => { connectorCliPath?: string; connectorNodePath?: string; dshHome: string; customHome: boolean }
}

export function createClientConfigController(options: ClientConfigControllerOptions) {
  const tickets = { write: new Map<string, Ticket>(), undo: new Map<string, Ticket>() }

  function issue(op: 'write' | 'undo', ticket: Ticket): string {
    const token = createHmac('sha256', options.markKey).update(randomUUID()).digest('base64url').slice(0, 22), kept = tickets[op]
    kept.set(token, ticket)
    if (kept.size > MAX_TICKETS) kept.delete(kept.keys().next().value!)
    return token
  }

  function planner({ client, profile }: Who): PlanFor {
    const { connectorCliPath, connectorNodePath, dshHome, customHome } = options.resolveRuntime()
    if (!connectorCliPath || connectorCliPath === 'dsh-bridge.mjs' || !connectorNodePath) throw new Refusal('not-ready')
    const defaults: InitDefaults = {
      runtime: { command: connectorNodePath, runAsNode: false }, entryPath: connectorCliPath, dshHome, customHome,
      windows: process.platform === 'win32',
    }
    return (path, old) => {
      try {
        const plan = planClientInit(
          ['--client', client, ...(profile ? ['--remembered', '--profile', profile] : []), '--config', path, '--write'],
          old ? {
            ...defaults, runtime: { command: old.node, runAsNode: old.runAsNode }, entryPath: old.entry,
            dshHome: old.home ?? dshHome, customHome: old.home !== undefined,
          } : defaults)
        if (typeof plan !== 'string') return plan
      } catch { /* A path the command line would not take either. */ }
      throw new Refusal('path')
    }
  }

  const written = (who: Who, undoToken: string, { plan, mode, backup, notes }: Ticket): ClientConfigResult =>
    ({ status: 'written', ...who, mode, path: plan.path, ...(backup ? { backup } : {}), undoToken, ...notes })

  /** The panel may have been closed, or lost the reply, after a write. It can still be undone. */
  const writes = (sessionId: string, who: Who) =>
    [...tickets.undo].filter(([, t]) => t.sessionId === sessionId && t.client === who.client && t.profile === who.profile)

  const asWritten = ({ plan, after }: Ticket) => {
    try { return sameBytes(readEditable(plan.path), Buffer.from(after)) } catch { return false }
  }

  function preview(sessionId: string, who: Who): ClientConfigResult {
    const planFor = planner(who)
    let found: ReturnType<typeof locate>
    try { found = locate(who.client, planFor) } catch (err) {
      // The client may read another file by now. The one written here last is still ours to undo.
      const last = err instanceof MovedElsewhere ? writes(sessionId, who).at(-1) : undefined
      if (last && asWritten(last[1])) return written(who, ...last)
      throw err
    }
    const { plan, legacy } = found
    const { path } = plan, notices = noticesFor(plan, legacy)
    const before = readEditable(path), source = utf8(before)
    const { result: after, preview: entry, change } = edited(plan, source, planFor)
    const shown = noted(hasLocationVariables(who.client) ? [...notices, 'location-variable'] : notices)
    if (after === source) {
      const kept = writes(sessionId, who).findLast(([, t]) => t.plan.path === path && t.after === source)
      return kept ? written(who, ...kept) : { status: 'already-configured', ...who, path, ...shown }
    }
    const mode = change ? 'update' : 'add'
    return {
      status: 'preview', ...who, mode, path, fileExists: before !== undefined, snippet: snippetOf(entry),
      token: issue('write', { ...who, sessionId, plan, mode, before, after, notes: noted(notices) }), ...(change ? { change } : {}), ...shown,
    }
  }

  function write(who: Who, ticket: Ticket): ClientConfigResult {
    const { plan: { path }, before, after } = ticket
    // Work it out again: the file, its location or the bridge's own paths may have changed since the preview.
    const planFor = planner(who), { plan } = locate(who.client, planFor)
    if (plan.path !== path || !sameBytes(readEditable(path), before) || edited(plan, utf8(before), planFor).result !== after) {
      throw new Refusal('changed')
    }
    const backup = saveClientConfigFile(plan, before, after)
    const done = { ...ticket, plan, ...(backup ? { backup: basename(backup) } : {}) }
    return written(who, issue('undo', done), done)
  }

  function undo(who: Who, { plan, mode, before, after }: Ticket): ClientConfigResult {
    const { path } = plan, current = readEditable(path)
    if (!current) throw new Refusal('undo-missing')
    let restored = before?.toString()
    if (!current.equals(Buffer.from(after))) {
      // The file changed after the write. Only an entry added there can still be taken out on its own.
      const source = utf8(current)
      restored = prepareSettingsEdit({ ...plan, mode: 'remove' }, source).result
      if (restored === source) throw new Refusal('undo-missing')
      if (mode === 'update' || !intact(plan, source)) throw new Refusal('undo-modified')
    }
    if (restored === undefined) {
      unlinkSync(path)
      return { status: 'undone', ...who, mode, path, removedFile: true }
    }
    const backup = saveClientConfigFile(plan, current, restored)
    return { status: 'undone', ...who, mode, path, ...(backup ? { backup: basename(backup) } : {}) }
  }

  function handle(sessionId: string, { op, client, profile, token = '' }: ClientConfigAction): ClientConfigResult {
    if (profile !== undefined) assertDeviceProfile(profile)
    const who: Who = { client, ...(profile !== undefined ? { profile } : {}) }
    try {
      if (!isUserWritableClient(client) || (profile !== undefined && resolveClientId(profile) !== client)) throw new Refusal('unsupported')
      if (op === 'preview') return preview(sessionId, who)
      const ticket = tickets[op].get(token)
      if (!ticket || ticket.sessionId !== sessionId || ticket.client !== client || ticket.profile !== profile) {
        throw new Refusal(op === 'write' ? 'stale-preview' : 'stale-undo')
      }
      if (op === 'write') {
        tickets.write.delete(token)
        return write(who, ticket)
      }
      const result = undo(who, ticket)
      tickets.undo.delete(token)
      return result
    } catch (err) {
      const code = refusalCode(err)
      if (code === 'undo-missing') tickets.undo.delete(token)
      return {
        status: 'refused', ...who, op, code: op === 'undo' && code === 'conflict' ? 'undo-modified' : code,
        ...(err instanceof MovedElsewhere ? { by: err.by } : err instanceof Refusal && err.path ? { path: err.path } : {}),
      }
    }
  }

  function clear() {
    tickets.write.clear()
    tickets.undo.clear()
  }

  /** Whether 「写入配置」 would replace this tool's entry with a current one, under the tool's own name or for all tools at once. */
  const canUpdate = (client: McpClient) => [{ client, profile: client }, { client }].some(who => {
    const found = handle('', { kind: 'client-config', op: 'preview', ...who })
    return found.status === 'preview' && found.mode === 'update'
  })

  return { handle, clear, canUpdate }
}

/** The DSH home behind the panel's own state folder, and whether an entry must name it, as in `init`. */
export function resolvePanelDshHome(deviceDir: string | undefined, env: NodeJS.ProcessEnv = process.env): { dshHome: string; customHome: boolean } {
  const state = deviceDir && basename(deviceDir) === 'harness-bridge' ? dirname(deviceDir) : ''
  const dshHome = basename(state) === 'state' ? dirname(state) : defaultDshHome(env)
  return { dshHome, customHome: !!env.DSH_HOME?.trim() || resolve(dshHome) !== defaultDshHome({ ...env, DSH_HOME: undefined }) }
}

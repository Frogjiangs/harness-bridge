import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { buildClientQuickCommand } from '../src/client-catalog.ts'
import { parseView } from '../src/client/remote.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, writeFile: vi.fn(fs.writeFile), rename: vi.fn(fs.rename), unlink: vi.fn(fs.unlink) }
})

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const names = ['dsh-bridge.mjs', 'peer-bridge.mjs', 'doctor.mjs', 'owner-device.mjs']
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hb142-'))
  dirs.push(root)
  vi.stubEnv('LOCALAPPDATA', join(root, 'Local'))
  vi.stubEnv('DSH_BRIDGE_CONNECTOR_DIR', undefined)
  const home = join(root, "用户's home"), device = join(home, 'state', 'harness-bridge')
  mkdirSync(device, { recursive: true })
  const local = join(home, 'connector'), current = join(local, 'current')
  const entry = join(current, names[0]!)
  const bundle = (version: string) => {
    const dir = join(root, version)
    mkdirSync(dir, { recursive: true })
    for (const file of names) writeFileSync(join(dir, file), version + file)
    return dir
  }
  const prepare = async (version: string) => {
    const { prepareConnector } = await import('../src/live-connector.ts')
    await prepareConnector(device, bundle(version), version)
  }
  return { root, home, device, local, current, entry, bundle, prepare }
}

it('installs four complete scripts with an ownership record and upgrades numerically without downgrading', async () => {
  const { current, prepare } = setup()
  await Promise.all([prepare('0.5.9'), prepare('0.5.9')])
  for (const version of ['0.5.9', '0.5.32']) {
    await prepare(version)
    await prepare('0.5.8')
    const marker = JSON.parse(readFileSync(join(current, '.harness-bridge.json'), 'utf8'))
    expect(marker.version).toBe(version)
    expect(readdirSync(current).sort()).toEqual([...names, '.harness-bridge.json'].sort())
    for (const file of names) {
      expect(readFileSync(join(current, file), 'utf8')).toBe(version + file)
      expect(marker.files[file]).toBe(createHash('sha256').update(version + file).digest('hex'))
    }
  }
})

it('upgrades an intact five-file installation and preserves a modified legacy probe', async () => {
  for (const edited of [false, true]) {
    const { current, prepare } = setup()
    await prepare('0.5.32')
    const file = 'desktop-session.mjs', path = join(current, file), record = join(current, '.harness-bridge.json')
    const marker = JSON.parse(readFileSync(record, 'utf8'))
    marker.files[file] = createHash('sha256').update('legacy').digest('hex')
    writeFileSync(record, JSON.stringify(marker))
    writeFileSync(path, edited ? 'user edit' : 'legacy')
    await prepare('0.6.0')
    expect(JSON.parse(readFileSync(record, 'utf8')).version).toBe(edited ? '0.5.32' : '0.6.0')
    if (edited) expect(readFileSync(path, 'utf8')).toBe('user edit')
    else expect(readdirSync(current).sort()).toEqual([...names, '.harness-bridge.json'].sort())
  }
})

it('preserves a user edit anywhere in the set, an absent marker and an empty user directory', async () => {
  for (const mode of ['edited', 'missing', 'empty', 'invalid']) {
    const { current, prepare } = setup()
    if (mode === 'empty') mkdirSync(current, { recursive: true })
    else {
      await prepare('0.5.26')
      if (mode === 'edited') writeFileSync(join(current, 'doctor.mjs'), 'mine')
      if (mode === 'missing') rmSync(join(current, '.harness-bridge.json'))
      if (mode === 'invalid') writeFileSync(join(current, '.harness-bridge.json'), '{}')
    }
    const files = () => readdirSync(current).map(file => [file, readFileSync(join(current, file), 'utf8')])
    const before = files()
    await prepare('0.5.32')
    expect(files()).toEqual(before)
  }
})

it('leaves an installer record, loose connector and plugin-add sibling alone', async () => {
  for (const kind of ['record', 'direct', 'archive']) {
    const { home, device, local, current, root, prepare } = setup()
    const dir = kind === 'direct' ? local : join(root, 'connector')
    mkdirSync(dir)
    writeFileSync(join(dir, names[0]!), 'var CONNECTOR_VERSION = "0.5.32";')
    if (kind === 'record') writeFileSync(join(device, 'connector-dir.json'), JSON.stringify({ connectorDir: dir }))
    if (kind === 'archive') {
      const profile = join(home, 'profiles', 'desktop')
      mkdirSync(profile, { recursive: true })
      const tgz = join(root, 'personal-harness-bridge-0.5.32.tgz')
      writeFileSync(tgz, '')
      writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { '@personal/harness-bridge': 'file:' + tgz } }))
    }
    await prepare('0.5.32')
    expect(existsSync(current)).toBe(false)
    expect(readFileSync(join(dir, names[0]!), 'utf8')).toBe('var CONNECTOR_VERSION = "0.5.32";')
  }
})

it('refuses linked directories and incomplete packages without blocking startup', async () => {
  const { prepareConnector } = await import('../src/live-connector.ts')
  for (const kind of ['parent', 'current', 'above', 'incomplete']) {
    const { device, current, local, root, bundle } = setup()
    const outside = join(root, 'elsewhere'), payload = bundle('0.5.32')
    mkdirSync(outside)
    let state = device
    if (kind === 'current') mkdirSync(local)
    if (kind === 'above') {
      const link = join(root, 'linked')
      symlinkSync(root, link, 'junction')
      state = join(link, '用户\'s home', 'state', 'harness-bridge')
    } else if (kind === 'incomplete') rmSync(join(payload, 'doctor.mjs'))
    else symlinkSync(outside, kind === 'current' ? current : local, 'junction')
    await prepareConnector(state, payload, '0.5.32')
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(join(current, names[0]!))).toBe(false)
  }
})

it('quotes programs and scripts for PowerShell and sh, including smart quotes and shell metacharacters', () => {
  expect(buildClientQuickCommand('cursor', { connectorCliPath: "C:\\我的 目录\\O'Neil\\dsh-bridge.mjs",
    connectorNodePath: "C:\\it’s $(bad)\\node.exe", profile: 'cursor' }))
    .toBe("& 'C:\\it’’s $(bad)\\node.exe' 'C:\\我的 目录\\O''Neil\\dsh-bridge.mjs' init --client cursor --remembered")
  expect(buildClientQuickCommand('t3', { connectorCliPath: "/my's/dsh-bridge.mjs", connectorNodePath: "/a'b/我的 $(bad)/node" }))
    .toBe("'/a'\\''b/我的 $(bad)/node' '/my'\\''s/dsh-bridge.mjs' init --client t3")
})

it('only projects a matching, absolute Node path as own data alongside the script', () => {
  const view = { sessionId: 's', simulation: false, available: true, enabled: true, busy: false, connected: false, allowSend: false,
    model: 'model', provider: 'provider', alias: 'test', jobs: [] }
  const base = { ...view, connectorCliPath: '/kit/dsh-bridge.mjs' }
  const project = (input: object) => parseView(input, 's').connectorNodePath
  expect(project({ ...base, connectorNodePath: '/dsh/bin/node' })).toBe('/dsh/bin/node')
  expect(project({ ...view, connectorNodePath: '/dsh/bin/node' })).toBeUndefined()
  expect(project(Object.assign(Object.create({ connectorNodePath: '/bad/node' }), base))).toBeUndefined()
  expect(project(Object.defineProperty({ ...base }, 'connectorNodePath', { enumerable: true, get() { throw Error('secret') } }))).toBeUndefined()
  for (const connectorNodePath of ['node', '/bin/sh', '//remote/node', 'C:\\node.exe', '/tmp/../node', '/bad\n/node', '/bad\ud800/node']) {
    expect(project({ ...base, connectorNodePath })).toBeUndefined()
    expect(buildClientQuickCommand('t3', { ...base, connectorNodePath })).toBe("node '/kit/dsh-bridge.mjs' init --client t3")
  }
})

it('staging failure and a busy current directory leave the previous release usable and allow the next upgrade', async () => {
  const { current, prepare } = setup()
  await prepare('0.5.26')
  const snapshot = () => readdirSync(current).map(file => [file, readFileSync(join(current, file), 'utf8')])
  const original = snapshot()
  vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(Error('full'), { code: 'ENOSPC' }))
  await prepare('0.5.32')
  expect(snapshot()).toEqual(original)
  const { rename: move } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(from) === current) throw Object.assign(Error('in use'), { code: 'EBUSY' })
    return move(from, to)
  })
  try {
    await prepare('0.5.32')
    expect(snapshot()).toEqual(original)
  } finally { vi.mocked(rename).mockImplementation(move) }
  await prepare('0.5.32')
  expect(readFileSync(join(current, names[0]!), 'utf8')).toBe('0.5.32' + names[0])
})

it('a recorded installation is authoritative even if it points at a previously managed directory', async () => {
  const { prepare, device, current, entry } = setup()
  await prepare('0.5.26')
  writeFileSync(join(device, 'connector-dir.json'), JSON.stringify({ connectorDir: current }))
  await prepare('0.5.32')
  expect(readFileSync(entry, 'utf8')).toBe('0.5.26dsh-bridge.mjs')
})

it('concurrent upgrades never publish a mix of two versions', async () => {
  const { prepare, current } = setup()
  await prepare('0.5.26')
  await Promise.all([prepare('0.5.32'), prepare('0.5.31')])
  const marker = JSON.parse(readFileSync(join(current, '.harness-bridge.json'), 'utf8'))
  expect(['0.5.31', '0.5.32']).toContain(marker.version)
  for (const file of names) expect(readFileSync(join(current, file), 'utf8')).toBe(marker.version + file)
})

it('does not replace a read-only file even when its directory is writable', async () => {
  const { prepare, entry } = setup()
  await prepare('0.5.26')
  chmodSync(entry, 0o444)
  try {
    await prepare('0.5.32')
    expect(readFileSync(entry, 'utf8')).toBe('0.5.26dsh-bridge.mjs')
  } finally { chmodSync(entry, 0o755) }
})

it('publishes an upgrade by two directory renames and restores the old directory if the second fails', async () => {
  const { prepare, current, local, entry } = setup()
  await prepare('0.5.26')
  const { rename: move } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const moves: string[][] = []
  vi.mocked(rename).mockImplementation(async (from, to) => {
    moves.push([String(from), String(to)])
    if (moves.length === 2) throw Object.assign(Error('busy'), { code: 'EBUSY' })
    return move(from, to)
  })
  try { await prepare('0.5.32') } finally { vi.mocked(rename).mockImplementation(move) }
  expect(moves).toHaveLength(3)
  expect(moves[0]![0]).toBe(current)
  expect(moves[0]![1]).toContain('.harness-bridge-old-')
  expect(moves[1]![1]).toBe(current)
  expect(moves[2]).toEqual([moves[0]![1], current])
  expect(readFileSync(entry, 'utf8')).toBe('0.5.26dsh-bridge.mjs')
  expect(readdirSync(local)).toEqual(['current'])
  vi.mocked(rename).mockClear()
  await prepare('0.5.32')
  expect(rename).toHaveBeenCalledTimes(2)
  expect(readdirSync(local)).toEqual(['current'])
})

it('respects the winner if another desktop publishes during the swap', async () => {
  const { prepare, device, local, current, entry, bundle } = setup()
  await prepare('0.5.26')
  const { prepareConnector } = await import('../src/live-connector.ts')
  const { rename: move } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await move(from, to)
    if (String(from) === current) await prepareConnector(device, bundle('0.5.34'), '0.5.34')
  })
  try { await prepare('0.5.32') } finally { vi.mocked(rename).mockImplementation(move) }
  expect(readFileSync(entry, 'utf8')).toBe('0.5.34dsh-bridge.mjs')
  expect(readdirSync(local)).toEqual(['current'])
})

it('never discards an extra file or edits in an old directory after it was moved', async () => {
  const { prepare, local, current, entry } = setup()
  await prepare('0.5.26')
  const note = join(current, 'notes.txt')
  writeFileSync(note, 'mine')
  await prepare('0.5.32')
  expect(readFileSync(note, 'utf8')).toBe('mine')
  expect(readFileSync(entry, 'utf8')).toBe('0.5.26dsh-bridge.mjs')
  rmSync(note)
  const { rename: move } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let old = ''
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await move(from, to)
    if (String(from) === current) {
      old = String(to)
      writeFileSync(join(old, 'doctor.mjs'), 'mine')
    }
  })
  try { await prepare('0.5.32') } finally { vi.mocked(rename).mockImplementation(move) }
  expect(readdirSync(local)).toHaveLength(2)
  expect(readFileSync(join(old, 'doctor.mjs'), 'utf8')).toBe('mine')
  utimesSync(old, 1, 1)
  await prepare('0.5.32')
  expect(readFileSync(join(old, 'doctor.mjs'), 'utf8')).toBe('mine')
})

it('repairs missing scripts, including the main entry, but never replaces a changed survivor', async () => {
  const { prepare, current, entry } = setup()
  await prepare('0.5.32')
  for (const file of ['dsh-bridge.mjs', 'doctor.mjs']) {
    const path = join(current, file)
    rmSync(path)
    await prepare('0.5.32')
    expect(readFileSync(path, 'utf8')).toBe('0.5.32' + file)
  }
  // Back on 0.5.32 after a newer release left an incomplete set: use the bundled one again.
  await prepare('0.5.34')
  rmSync(entry)
  await prepare('0.5.32')
  for (const file of names) expect(readFileSync(join(current, file), 'utf8')).toBe('0.5.32' + file)
  rmSync(entry)
  writeFileSync(join(current, 'doctor.mjs'), 'mine')
  await prepare('0.5.34')
  expect(existsSync(entry)).toBe(false)
  expect(readFileSync(join(current, 'doctor.mjs'), 'utf8')).toBe('mine')
})

it('cleans stale private staging directories, leaving recent, unrelated and unsafe entries untouched', async () => {
  const { root, prepare, local } = setup()
  await prepare('0.5.32')
  const temp = (suffix: string, file = 'doctor.mjs', age = true) => {
    const dir = join(local, '.harness-bridge-' + suffix)
    mkdirSync(dir)
    if (file) writeFileSync(join(dir, file), 'partial')
    if (age) utimesSync(dir, 1, 1)
    return dir
  }
  const stale = temp(process.pid + '-xyz123'), empty = temp(process.pid + '-xyz456', '')
  const backup = temp('backup'), lock = temp('upgrade', '')
  const recent = temp(process.pid + '-recent', 'doctor.mjs', false), unknown = temp(process.pid + '-def456', 'mine.txt')
  const nested = temp(process.pid + '-def789', '')
  mkdirSync(join(nested, 'doctor.mjs'))
  utimesSync(nested, 1, 1)
  const link = join(local, '.harness-bridge-' + process.pid + '-abc123')
  symlinkSync(root, link, 'junction')
  await prepare('0.5.32')
  expect([stale, empty].map(existsSync)).toEqual([false, false])
  expect([recent, unknown, nested, link, backup, lock].every(existsSync)).toBe(true)
})

it('uses a DSH home junction itself and ignores a stale install record', async () => {
  const { prepareConnector, liveConnectorCliPath } = await import('../src/live-connector.ts')
  for (const kind of ['junction', 'gone']) {
    const { root, home, device, bundle, entry } = setup()
    const link = join(root, 'linked-home')
    if (kind === 'junction') symlinkSync(home, link, 'junction')
    else writeFileSync(join(device, 'connector-dir.json'), JSON.stringify({ connectorDir: join(root, 'gone') }))
    const state = kind === 'junction' ? join(link, 'state', 'harness-bridge') : device
    await prepareConnector(state, bundle('0.5.32'), '0.5.32')
    expect(existsSync(entry)).toBe(true)
    expect(readFileSync(liveConnectorCliPath(state)!, 'utf8')).toBe('0.5.32dsh-bridge.mjs')
  }
})

it.runIf(process.platform === 'win32')('keeps the same connector as T3 for either legacy Windows location', async () => {
  const { liveConnectorCliPath } = await import('../src/live-connector.ts')
  const { resolveExistingConnectorDir } = await import('../src/device-maintenance.ts')
  for (const folder of ['DSH-Bridge', 'DSH-Smart-Flash-Lab']) {
    const { root, device, local, prepare } = setup()
    const dir = join(root, 'Local', folder, 'connector', 'current')
    mkdirSync(dir, { recursive: true })
    const cli = join(dir, 'dsh-bridge.mjs')
    writeFileSync(cli, 'var CONNECTOR_VERSION = "0.5.34";')
    expect(resolveExistingConnectorDir({ deviceDir: device })).toBe(dir)
    await prepare('0.5.32')
    expect(resolveExistingConnectorDir({ deviceDir: device })).toBe(dir)
    expect(liveConnectorCliPath(device)).toBe(cli)
    expect(existsSync(local)).toBe(false)
  }
})

it('retains the marker until old scripts are gone so an interrupted cleanup can finish', async () => {
  const { prepare, local } = setup()
  await prepare('0.5.26')
  const { unlink: remove } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let deleted = 0
  vi.mocked(unlink).mockImplementation(async path => {
    if (++deleted === 3) throw Error('interrupted')
    await remove(path)
  })
  try { await prepare('0.5.32') } finally { vi.mocked(unlink).mockImplementation(remove) }
  const dir = join(local, readdirSync(local).find(n => n.startsWith('.harness-bridge-old-'))!)
  expect(existsSync(join(dir, '.harness-bridge.json'))).toBe(true)
  utimesSync(dir, 1, 1)
  const empty = join(local, '.harness-bridge-old-' + process.pid + '-zxy789')
  mkdirSync(empty)
  utimesSync(empty, 1, 1)
  await prepare('0.5.32')
  expect(readdirSync(local)).toEqual(['current'])
})

const pluginVersion = '0.5.32'
function script(dir: string, version?: string) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'dsh-bridge.mjs')
  writeFileSync(file, 'throw Error("do not run this script")\n' + (version ? 'var CONNECTOR_VERSION = "' + version + '".length > 0 ? "' + version + '" : "dev";\n' : ''))
  return file
}
async function sameSelection(deviceDir: string, entry: string) {
  const { liveConnectorCliPath } = await import('../src/live-connector.ts')
  const { buildRememberedT3Config } = await import('../src/device-maintenance.ts')
  expect(liveConnectorCliPath(deviceDir, pluginVersion)).toBe(entry)
  expect(buildRememberedT3Config({ deviceDir, pluginVersion }).entry).toBe(entry)
}
async function publish(x: ReturnType<typeof setup>) {
  const { prepareConnector } = await import('../src/live-connector.ts')
  const dir = x.bundle(pluginVersion)
  script(dir, pluginVersion)
  await prepareConnector(x.device, dir, pluginVersion)
}
function record(device: string, connectorDir: string) {
  writeFileSync(join(device, 'connector-dir.json'), JSON.stringify({ connectorDir }))
}

it('prefers the plugin over an old recorded, loose or legacy connector, without changing it', async () => {
  for (const kind of ['record','direct','legacy','unknown']) {
    const x = setup()
    const dir = kind === 'direct' ? x.local : kind === 'legacy'
      ? join(x.root, 'Local', 'DSH-Bridge', 'connector', 'current') : join(x.root, 'installed')
    const old = script(dir, kind === 'unknown' ? undefined : '0.5.16')
    if (kind === 'record' || kind === 'unknown') record(x.device, dir)
    const before = readFileSync(old)
    await publish(x)
    await sameSelection(x.device, x.entry)
    expect(readFileSync(old)).toEqual(before)
  }
})

it('reads the version, prefers an archive sibling to legacy and honours explicit overrides', async () => {
  const x = setup()
  const profile = join(x.home, 'profiles', 'desktop'), tgz = join(x.root, 'personal-harness-bridge-0.5.32.tgz')
  mkdirSync(profile, { recursive: true })
  writeFileSync(tgz, '')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { '@personal/harness-bridge': 'file:' + tgz } }))
  const sibling = script(join(x.root, 'connector'), '0.5.32')
  script(join(x.root, 'Local', 'DSH-Smart-Flash-Lab', 'connector', 'current'), '0.5.99')
  const oldDir = join(x.root, 'old')
  record(x.device, oldDir)
  script(oldDir, '0.5.9')
  await publish(x)
  await sameSelection(x.device, sibling)
  const dir = join(x.root, 'chosen'), manual = script(dir)
  vi.stubEnv('DSH_BRIDGE_CONNECTOR_DIR', dir)
  await publish(x)
  await sameSelection(x.device, manual)
  // Hand-written forms of the same folder count too. A path with ".." does not.
  for (const form of [dir + '/', ...(process.platform === 'win32' ? [dir + '\\', dir.replaceAll('\\', '/')] : [])]) {
    vi.stubEnv('DSH_BRIDGE_CONNECTOR_DIR', form)
    await sameSelection(x.device, manual)
  }
  vi.stubEnv('DSH_BRIDGE_CONNECTOR_DIR', dir + '/../chosen')
  await sameSelection(x.device, sibling)
  expect(existsSync(x.current)).toBe(false)
})

it('uses the same read-only directory links in the panel and T3, and leaves their targets untouched', async () => {
  for (const where of ['record','current','legacy']) for (const version of ['0.5.16','0.5.32','0.6.0']) {
    const x = setup()
    const real = join(x.root, 'target'), original = script(real, version), before = readFileSync(original)
    const dir = where === 'record' ? join(x.root, 'link') : where === 'current' ? x.current : join(x.root, 'Local', 'DSH-Bridge', 'connector', 'current')
    mkdirSync(join(dir, '..'), { recursive: true })
    symlinkSync(real, dir, 'junction')
    if (where === 'record') record(x.device, dir)
    await publish(x)
    const replace = version === '0.5.16' && where !== 'current'
    await sameSelection(x.device, replace ? x.entry : join(dir, 'dsh-bridge.mjs'))
    expect(readFileSync(original)).toEqual(before)
    expect(readdirSync(real)).toEqual(['dsh-bridge.mjs'])
    if (where !== 'current') expect(existsSync(x.current)).toBe(replace)
  }
})

it('falls back to the first old connector only if setup fails, and does not promise init before 0.5.0', async () => {
  const { selectInstalledConnector } = await import('../src/device-maintenance.ts')
  for (const version of ['0.4.71','0.4.102','0.5.0','0.5.16','0.5.28']) {
    const x = setup(), dir = join(x.root, 'old')
    record(x.device, dir)
    const old = script(dir, version)
    script(x.local, '0.5.30')
    mkdirSync(x.current)
    await publish(x)
    await sameSelection(x.device, old)
    expect(selectInstalledConnector({ deviceDir: x.device, pluginVersion })?.tooOld).toBe(version.startsWith('0.4.'))
  }
})

it('restores a complete old directory when killed between renames and the next write fails', async () => {
  const x = setup()
  await x.prepare('0.5.26')
  const saved = join(x.local, '.harness-bridge-old-' + process.pid + '-old123')
  renameSync(x.current, saved)
  utimesSync(saved, 1, 1)
  vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }))
  await publish(x)
  expect(readFileSync(x.entry, 'utf8')).toBe('0.5.26dsh-bridge.mjs')
  expect(readdirSync(x.local)).toEqual(['current'])
  await publish(x)
  await sameSelection(x.device, x.entry)
})

it('updates past ordinary Finder and isolated Linux CI metadata, but never consumes report.txt', async () => {
  const x = setup()
  await x.prepare('0.5.26')
  for (const name of ['.DS_Store','desktop.ini','Thumbs.db']) writeFileSync(join(x.current, name), 'metadata')
  await x.prepare('0.5.32')
  expect(readFileSync(x.entry, 'utf8')).toBe('0.5.32dsh-bridge.mjs')
  expect(readdirSync(x.local)).toEqual(['current'])
  writeFileSync(join(x.current, 'report.txt'), 'keep me')
  await x.prepare('0.5.34')
  expect(readFileSync(join(x.current, 'report.txt'), 'utf8')).toBe('keep me')
})

it('explains the command after doctor when launched by DSH Node, without disclosing the program path', async () => {
  const { initCommand } = await import('../src/doctor-clients.ts')
  const node = 'C:\\Secret Folder\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
  const zh = initCommand('zh', ' --client cursor', node)
  expect(zh).toContain('init --client cursor\n没装 Node 时，把 node 换成你刚才运行 doctor 用的那个程序。')
  expect(zh).not.toContain('Secret Folder')
  expect(initCommand('en', ' --list', '/opt/Resources/runtime/primary-runtime/dependencies/node/bin/node')).toContain('If Node is not installed')
  expect(initCommand('en', ' --list', '/usr/bin/node')).not.toContain('If Node is not installed')
})

it('a stale record naming current does not block its first installation', async () => {
  const x = setup()
  record(x.device, x.current)
  await publish(x)
  await sameSelection(x.device, x.entry)
})

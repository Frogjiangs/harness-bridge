/**
 * 0.2.20 · s07 attack suite — remembered-device file layer.
 * Copy into harness-bridge/tests/suites/audit/s07/. Each `it` asserts the SAFE behaviour;
 * a failing case is a defect (see s07 report). No real DSH, account or secret is used.
 *
 * Junction cleanup rule: junctions are removed with rmdirSync only; a temp root that
 * still holds a junction is left on disk rather than removed recursively.
 */
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {
  deviceRecordPath, loadDevice, RECORD_FILE, saveDevice,
} from '../../../../src/remembered-device.ts'
import {
  buildRememberedT3Config, commitDeviceInHost, prepareDeviceInHost, readDeviceStatus,
} from '../../../../src/device-maintenance.ts'

const roots: string[] = []
const junctions = new Map<string, string>() // junction path -> owning root
afterEach(() => {
  const keep = new Set<string>()
  for (const [j, root] of junctions) {
    try { rmdirSync(j) } catch { keep.add(root) }
  }
  junctions.clear()
  for (const r of roots.splice(0)) {
    if (!keep.has(r)) rmSync(r, { recursive: true, force: true, maxRetries: 3 })
  }
})
function tempRoot() {
  const r = mkdtempSync(join(tmpdir(), 'hb-s07-file-'))
  roots.push(r)
  return r
}

/** Fixture records must match production's POSIX 0600 shape unless a case tests over-broad modes. */
function writeRecordFile(path: string, text: string) {
  writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(path, 0o600)
}

const canFileSymlink = (() => {
  const r = mkdtempSync(join(tmpdir(), 'hb-s07-probe-'))
  try {
    writeFileSync(join(r, 't'), 'x')
    symlinkSync(join(r, 't'), join(r, 'l'), 'file')
    return true
  } catch { return false } finally {
    try { unlinkSync(join(r, 'l')) } catch { /* not created */ }
    rmSync(r, { recursive: true, force: true })
  }
})()

/** 「记住这台电脑」的两步写法，和 desktop.ts 一样：先备好新授权，再写盘。 */
function rememberInPanel(dir: string, o: { sessionId: string; write: boolean; onStage?: () => void }) {
  return commitDeviceInHost(dir, prepareDeviceInHost(dir, o), { onStage: o.onStage })
}

function secretsOf(d: { id: string; key: Buffer }) {
  return [d.id, d.key.toString('base64url'), d.key.toString('base64'), d.key.toString('hex'), 'hb-device-']
}

describe('s07 · 记住这台电脑 · 记录文件攻击', () => {
  it('S07-F1a 设备目录被换成目录联接时，面板记住不得把 key 写进联接目标', () => {
    const root = tempRoot()
    const elsewhere = join(root, 'attacker-share')
    mkdirSync(elsewhere)
    const stateDir = join(root, 'dsh', 'state')
    mkdirSync(stateDir, { recursive: true })
    const deviceDir = join(stateDir, 'harness-bridge')
    symlinkSync(elsewhere, deviceDir, 'junction')
    junctions.set(deviceDir, root)

    try { rememberInPanel(deviceDir, { sessionId: 'sess-A', write: true }) } catch { /* refusing is the safe outcome */ }
    expect(existsSync(join(elsewhere, RECORD_FILE))).toBe(false)
  })

  it('S07-F1b 设备目录是联接时，读取方不得把联接目标里的记录当成授权', () => {
    const root = tempRoot()
    const elsewhere = join(root, 'attacker-share')
    saveDevice(elsewhere, 'sess-planted', true, { replace: true })
    const stateDir = join(root, 'dsh', 'state')
    mkdirSync(stateDir, { recursive: true })
    const deviceDir = join(stateDir, 'harness-bridge')
    symlinkSync(elsewhere, deviceDir, 'junction')
    junctions.set(deviceDir, root)

    expect(loadDevice(deviceDir)).toBeUndefined()
    expect(readDeviceStatus(deviceDir).remembered).toBe(false)
  })

  it('S07-F1c 记录文件被硬链接到别处（nlink>1）时不得当成授权', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    const planted = join(root, 'planted')
    const d = saveDevice(planted, 'sess-planted', true, { replace: true })
    mkdirSync(dir, { recursive: true })
    linkSync(deviceRecordPath(planted), deviceRecordPath(dir))
    expect(statSync(deviceRecordPath(dir)).nlink).toBeGreaterThan(1)
    const loaded = loadDevice(dir)
    expect(loaded?.id === d.id).toBe(false)
  })

  it.skipIf(!canFileSymlink)('S07-F1d 记录文件被换成符号链接时不得跟随读取', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    const planted = join(root, 'planted')
    saveDevice(planted, 'sess-planted', true, { replace: true })
    mkdirSync(dir, { recursive: true })
    symlinkSync(deviceRecordPath(planted), deviceRecordPath(dir), 'file')
    expect(loadDevice(dir)).toBeUndefined()
  })

  it('S07-F2 新版本写下的记录（format:2）不得被面板记住静默覆盖', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    mkdirSync(dir, { recursive: true })
    const newer = JSON.stringify({ format: 2, id: 'f'.repeat(32), sessionId: 'sess-new', write: false, key: 'A'.repeat(43), scopes: ['read'] })
    writeRecordFile(deviceRecordPath(dir), newer)

    expect(() => rememberInPanel(dir, { sessionId: 'sess-A', write: true })).toThrow()
    expect(readFileSync(deviceRecordPath(dir), 'utf8')).toBe(newer)
  })

  it('S07-F3 损坏的记录不得被面板记住静默覆盖（CLI enroll 已拒绝，面板应一致）', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    mkdirSync(dir, { recursive: true })
    const damaged = '{"format":1,"id":"0123'
    writeRecordFile(deviceRecordPath(dir), damaged)

    expect(() => rememberInPanel(dir, { sessionId: 'sess-A', write: true })).toThrow()
    expect(readFileSync(deviceRecordPath(dir), 'utf8')).toBe(damaged)
  })

  it('S07-F4 写盘提交前崩溃：旧授权完整保留、权限不变宽、不留临时文件', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    const first = saveDevice(dir, 'sess-A', false, { replace: true })
    expect(() => rememberInPanel(dir, {
      sessionId: 'sess-A', write: true, onStage: () => { throw Object.assign(Error('CRASH'), { code: 'CRASH' }) },
    })).toThrow('CRASH')
    const now = loadDevice(dir)!
    expect(now.id).toBe(first.id)
    expect(now.write).toBe(false)
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('S07-F5 权限过宽（0644）的记录不得当成授权（POSIX）', () => {
    const root = tempRoot()
    const dir = join(root, 'state', 'harness-bridge')
    saveDevice(dir, 'sess-A', true, { replace: true })
    chmodSync(deviceRecordPath(dir), 0o644)
    expect(loadDevice(dir)).toBeUndefined()
  })

  it('S07-L1 出口白名单：状态读取与 T3 配置片段只含允许字段，不含 id/key/管道名', () => {
    const root = tempRoot()
    const dir = join(root, 'dsh', 'state', 'harness-bridge')
    const d = saveDevice(dir, 'sess-A', true, { replace: true })
    const status = readDeviceStatus(dir)
    expect(Object.keys(status).sort()).toEqual(['allowSend', 'remembered', 'rememberedAt', 'sessionId'])
    const connDir = join(root, 'connector', 'current')
    mkdirSync(connDir, { recursive: true })
    writeFileSync(join(connDir, 'dsh-bridge.mjs'), '// stub\n')
    const cfg = buildRememberedT3Config({ deviceDir: dir, connectorDir: connDir, nodePath: 'node' })
    expect(Object.keys(cfg).sort()).toEqual(['config', 'connectorDir', 'entry', 'snippet'])
    expect(Object.keys(cfg.config.mcpServers['dsh-bridge']).sort()).toEqual(['args', 'command', 'env'])
    expect(Object.keys(cfg.config.mcpServers['dsh-bridge'].env)).toEqual(['DSH_HOME'])
    const missingCfg = buildRememberedT3Config({ deviceDir: dir, connectorDir: join(root, 'missing-conn'), nodePath: 'node' })
    expect(missingCfg.entry).toBe('')
    expect(missingCfg.snippet).not.toContain('DSH-Smart-Flash-Lab')
    const all = JSON.stringify({ status, cfg, missingCfg })
    for (const s of secretsOf(d)) expect(all).not.toContain(s)
  })
})

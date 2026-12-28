/**
 * CLI & Deployment Hardening (P0-1, P0-3, P1-1, P1-2, P1-3, P1-4, P1-6).
 * Cross-platform suite designed to run on Linux cluster (--pool=threads) without
 * touching daily DSH, real user home, or Windows-only shell tools.
 */
import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  buildRememberedT3Config,
  CONNECTOR_META_FILE,
  readDeviceStatus,
} from '../src/device-maintenance.ts'
import { deviceRecordPath, saveDevice } from '../src/remembered-device.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let buildConnector: any
let VERSION_PATTERN: RegExp
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let deployDesktop: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let DesktopProbe: any

beforeAll(async () => {
  const connMod = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  buildConnector = connMod.buildConnector
  VERSION_PATTERN = connMod.VERSION_PATTERN
  const deployMod = await import(/* @vite-ignore */ new URL('../scripts/deploy-desktop.mjs', import.meta.url).href)
  deployDesktop = deployMod.deployDesktop
  const sessMod = await import(/* @vite-ignore */ new URL('../scripts/doctor-probe.mjs', import.meta.url).href)
  DesktopProbe = sessMod.DesktopProbe
})

const PROJECT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPTS = join(PROJECT, 'scripts')
const DEPLOY_SCRIPT = join(SCRIPTS, 'deploy-desktop.mjs')
const DOCTOR_SCRIPT = join(SCRIPTS, 'doctor.mjs')
const OWNER_SCRIPT = join(SCRIPTS, 'owner-device.mjs')
const SUB_CLI = join(PROJECT, 'src', 'subscription-cli.ts')
const RC3_TEST = join(PROJECT, 'tests', 'suites', 'deploy', 'deploy-desktop-rc3.test.mjs')

const HOST = '@deepseek-ai/dsh-desktop-host'
const FLASH = '@personal/dsh-smart-flash'
const BRIDGE = '@personal/harness-bridge'
const PLUGINS = [FLASH, BRIDGE]
const LEGACY_CONNECTOR_FILES = ['dsh-bridge.mjs', 'desktop-session.mjs', 'doctor.mjs', 'owner-device.mjs']
const CONNECTOR_FILES = ['dsh-bridge.mjs', 'doctor.mjs', 'owner-device.mjs', 'peer-bridge.mjs']
const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
const IS_WIN = platform() === 'win32'
const TAR = IS_WIN ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

function tempDir(prefix = 'hb-wf100-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

const pkgName = (name: string, ver: string) => `${name.slice(1).replace('/', '-')}-${ver}.tgz`
const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n', 'utf8')
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

function buildAsar(fileMap: Record<string, string | Buffer>) {
  const root: { files: Record<string, unknown> } = { files: {} }
  const chunks: Buffer[] = []
  let offset = 0
  for (const [relPath, content] of Object.entries(fileMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const parts = relPath.split('/').filter(Boolean)
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      node.files[parts[i]!] ??= { files: {} }
      node = node.files[parts[i]!] as { files: Record<string, unknown> }
    }
    node.files[parts.at(-1)!] = { size: buf.length, offset: String(offset) }
    chunks.push(buf)
    offset += buf.length
  }
  const headerBuf = Buffer.from(JSON.stringify(root), 'utf8')
  const pad = (4 - (headerBuf.length % 4)) % 4
  const strPicklePayload = 4 + headerBuf.length + pad
  const outerPayload = 4 + strPicklePayload
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(outerPayload, 4)
  prefix.writeUInt32LE(strPicklePayload, 8)
  prefix.writeUInt32LE(headerBuf.length, 12)
  return Buffer.concat([prefix, headerBuf, Buffer.alloc(pad), ...chunks])
}

function makeFakeElectron(wire: string) {
  return Buffer.concat([
    Buffer.alloc(4096, 0x41),
    Buffer.from(FUSE_SENTINEL, 'latin1'),
    Buffer.from([1, wire.length]),
    Buffer.from(wire, 'latin1'),
    Buffer.alloc(64),
  ])
}

function makeTarball(root: string, dir: string, name: string, version: string, dshEngine = '^0.3.0-rc.2 || ^0.4.0-rc.1') {
  const tree = join(root, `pack-${name.replace(/[^a-z0-9]/gi, '-')}-${version}-${Math.random().toString(16).slice(2, 8)}`)
  const content = join(tree, 'package')
  mkdirSync(join(content, 'lib'), { recursive: true })
  const files = ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']
  for (const f of files) writeFileSync(join(content, f), '')
  writeJson(join(content, 'package.json'), {
    name,
    version,
    main: 'lib/index.js',
    engines: { dsh: dshEngine },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  execFileSync(TAR, ['-czf', join(dir, pkgName(name, version)), '-C', tree, ...files.map(f => `package/${f}`)], { windowsHide: true })
}

type DeployFixtureOpts = {
  dshVersion?: string
  layout?: 'asar' | 'unpacked'
  exeBytes?: Buffer | string
  version?: string
  previous?: string | null
  installedFlash?: string | null
  installedBridge?: string | null
  withConnector?: boolean
  omitModulesYaml?: boolean
  candidatePackages?: string[]
  recoveryPackages?: string[]
}

function makeDeployFixture(opts: DeployFixtureOpts = {}) {
  const root = tempDir('hb-wf-deploy-')
  const dshVersion = opts.dshVersion ?? '0.4.0-rc.1'
  const layout = opts.layout ?? 'asar'
  const version = opts.version ?? '0.5.0'
  const previous = opts.previous === undefined ? null : opts.previous
  const app = join(root, 'DeepSeek Harness')
  const home = join(root, 'dsh-home')
  const candidate = join(root, 'candidate')
  const recovery = join(root, 'recovery')
  const backup = join(root, 'backups')
  const scratch = join(root, 'scratch')
  const store = join(root, 'pnpm-store')
  const profile = join(home, 'profiles', 'desktop')
  const modules = join(profile, 'node_modules')
  const runtime = join(app, 'resources', 'runtime', 'primary-runtime', 'dependencies')
  const exe = join(app, 'DeepSeek Harness.exe')
  const node = join(runtime, 'node', 'bin', 'node.exe')
  const pnpm = join(runtime, 'pnpm', 'bin', 'pnpm.mjs')
  for (const d of [candidate, recovery, backup, scratch, join(modules, '.pnpm'), join(store, 'v11'), dirname(node), dirname(pnpm)]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(exe, opts.exeBytes ?? makeFakeElectron('1011'))
  writeFileSync(node, 'node-fixture')
  writeFileSync(pnpm, 'pnpm-fixture')

  const hostManifest = JSON.stringify({ name: HOST, version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const baseManifest = JSON.stringify({ name: '@deepseek-ai/dsh-base', version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  if (layout === 'asar') {
    const asar = join(app, 'resources', 'app.asar')
    writeFileSync(asar, buildAsar({
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json': hostManifest,
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js': '// cli fixture',
      'dsh/node_modules/@deepseek-ai/dsh-base/package.json': baseManifest,
    }))
  } else {
    const nm = join(app, 'resources', 'app', 'dsh', 'node_modules')
    mkdirSync(join(nm, HOST, 'lib'), { recursive: true })
    mkdirSync(join(nm, '@deepseek-ai/dsh-base'), { recursive: true })
    writeFileSync(join(nm, HOST, 'package.json'), hostManifest)
    writeFileSync(join(nm, HOST, 'lib', 'cli.js'), '// cli fixture')
    writeFileSync(join(nm, '@deepseek-ai/dsh-base', 'package.json'), baseManifest)
  }

  for (const name of opts.candidatePackages ?? PLUGINS) {
    makeTarball(root, candidate, name, version)
  }
  if (previous) {
    for (const name of opts.recoveryPackages ?? PLUGINS) {
      makeTarball(root, recovery, name, previous)
    }
  }
  if (opts.withConnector) {
    mkdirSync(join(candidate, 'connector'), { recursive: true })
    for (const f of CONNECTOR_FILES) writeFileSync(join(candidate, 'connector', f), `// ${f} @ ${version}\n`, 'utf8')
    if (previous) {
      mkdirSync(join(recovery, 'connector'), { recursive: true })
      for (const f of LEGACY_CONNECTOR_FILES) writeFileSync(join(recovery, 'connector', f), `// ${f} @ ${previous}\n`, 'utf8')
    }
  }

  const deps: Record<string, string> = {}
  const bundles = ['@deepseek-ai/dsh-base', HOST]
  const flashVer = opts.installedFlash !== undefined ? opts.installedFlash : previous
  const bridgeVer = opts.installedBridge !== undefined ? opts.installedBridge : previous
  for (const [name, ver] of [[FLASH, flashVer], [BRIDGE, bridgeVer]] as const) {
    if (ver) {
      deps[name] = `file:${pkgName(name, ver)}`
      bundles.push(name)
      mkdirSync(join(modules, name), { recursive: true })
      writeJson(join(modules, name, 'package.json'), { name, version: ver })
    }
  }
  const manifest = join(profile, 'package.json')
  writeJson(manifest, {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles } },
  })
  if (!opts.omitModulesYaml) {
    writeJson(join(modules, '.modules.yaml'), { virtualStoreDir: join(modules, '.pnpm'), storeDir: join(store, 'v11') })
  }

  const baseArgs = [
    '--app-dir', app,
    '--dsh-home', home,
    '--version', version,
    '--package-dir', candidate,
    '--backup-dir', backup,
    ...(previous ? ['--previous-version', previous, '--recovery-dir', recovery] : []),
  ]

  const applyTargets = (names: string[], targetVer: string | null) => {
    const m = readJson(manifest)
    for (const name of names) {
      if (targetVer === null) {
        delete m.dependencies[name]
        rmSync(join(modules, name), { recursive: true, force: true })
      } else {
        m.dependencies[name] = `file:${pkgName(name, targetVer)}`
        if (!m.dsh.profile.bundles.includes(name)) m.dsh.profile.bundles.push(name)
        mkdirSync(join(modules, name), { recursive: true })
        writeJson(join(modules, name, 'package.json'), { name, version: targetVer })
      }
    }
    writeJson(manifest, m)
  }

  return { root, app, home, profile, modules, candidate, recovery, backup, scratch, exe, node, manifest, version, previous, baseArgs, applyTargets }
}

function runNode(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: options.cwd ?? PROJECT, env: { HB_LANG: 'zh', ...options.env ?? process.env }, timeout: 25_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code !== 'number') {
          reject(err)
          return
        }
        const code = err ? ((err as { code: number }).code) : 0
        resolveRun({ code, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

function makeLiveJobsDb(home: string, rows: Array<{ id: string; scope: string; sessionId: string; state: string }>) {
  const dir = join(home, 'state', 'harness-bridge')
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'live-desktop-jobs.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY, scope TEXT, session_id TEXT, state TEXT NOT NULL, text TEXT, created_at INTEGER NOT NULL)')
    const ins = db.prepare('INSERT INTO jobs(id, scope, session_id, state, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    rows.forEach((r, i) => ins.run(r.id, r.scope, r.sessionId, r.state, 'body', 1000 + i))
  } finally {
    db.close()
  }
  return { dir, dbPath }
}

describe('P0-1 · 版本上限放开与双插件独立版本兼容', () => {
  it('build-connector VERSION_PATTERN 支持 0.[2-9].x 与 1+.x.y，继续拒绝 -sim 与预发布，并能成功打包 0.6.8', async () => {
    for (const ok of ['0.2.16', '0.4.98', '0.5.0', '0.6.8', '0.9.12', '1.0.0', '1.4.2', '2.0.0']) {
      expect(VERSION_PATTERN.test(ok), ok).toBe(true)
    }
    for (const bad of ['0.1.0', '0.1.0-sim.2', '0.5.0-rc.1', '0.6.8-beta.1', '1.0.0-sim.1', '1.0.0-rc.1', '', 'bridge']) {
      expect(VERSION_PATTERN.test(bad), bad).toBe(false)
    }
    const out = tempDir('hb-wf-conn-')
    const built = await buildConnector({ version: '0.6.8', out })
    expect(built.version).toBe('0.6.8')
    expect(built.entries.map((e: { file: string }) => e.file)).toEqual(CONNECTOR_FILES)
    const entry = join(out, 'dsh-bridge.mjs')
    expect(readFileSync(entry, 'utf8')).not.toMatch(/^\s*import\s+[^;\n]*['"]node:sqlite['"]/m)
    expect(built.entries[0].inputs).not.toContain('src/peer-coordinator.ts')
    expect(built.entries[0].inputs).not.toContain('src/peer-cli.ts')
    const help = await runNode([entry, 'peer', '--help', '--lang', 'en'], { cwd: out })
    expect(help.code, help.stderr).toBe(0)
    expect(help.stdout).toContain('node dsh-bridge.mjs peer <command>')
    // Bundled owner-device.mjs must not statically import node:sqlite at top level (so Node < 24 guard runs first).
    const ownerBundle = readFileSync(join(out, 'owner-device.mjs'), 'utf8')
    expect(ownerBundle).not.toMatch(/^\s*import\s+[^;\n]*['"]node:sqlite['"]/m)
  }, 60_000)

  it('deploy-desktop 支持 0.5.x / 0.6.x / 1.x / 2.x 升级与完整 major.minor.patch 比较', async () => {
    const f = makeDeployFixture({ version: '1.0.0', previous: '0.9.5' })
    const pre = await deployDesktop(['preflight', ...f.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => { throw new Error('preflight must not invoke') },
    })
    expect(pre).toMatchObject({ status: 'preflight-ok', version: '1.0.0', previousVersion: '0.9.5' })

    const f2 = makeDeployFixture({ version: '2.0.0', previous: '1.3.4' })
    const pre2 = await deployDesktop(['preflight', ...f2.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: f2.scratch,
      invoke: () => { throw new Error('preflight must not invoke') },
    })
    expect(pre2).toMatchObject({ status: 'preflight-ok', version: '2.0.0', previousVersion: '1.3.4' })

    // Reversed major (1.0.0 -> 0.9.5) must be refused by complete major.minor.patch order.
    await expect(
      deployDesktop(
        ['preflight', '--app-dir', f.app, '--dsh-home', f.home, '--version', '0.9.5', '--package-dir', f.candidate, '--previous-version', '1.0.0', '--recovery-dir', f.recovery],
        { inspectProcesses: () => [], scratchRoot: f.scratch },
      ),
    ).rejects.toMatchObject({ code: 'VERSION' })

    // Pre-release / -sim still refused.
    await expect(
      deployDesktop(
        ['preflight', '--app-dir', f.app, '--dsh-home', f.home, '--version', '0.6.0-sim.1', '--package-dir', f.candidate],
        { inspectProcesses: () => [], scratchRoot: f.scratch },
      ),
    ).rejects.toMatchObject({ code: 'VERSION' })
  })

  it('deploy-desktop 允许已安装的 Smart Flash 为更高独立版本（如 0.6.8），不误报 PLUGIN_CONFLICT 且不降级它，同时保留真冲突检测', async () => {
    // 1. Fresh Bridge 0.4.98 install alongside already-installed Smart Flash 0.6.8.
    const fresh = makeDeployFixture({
      version: '0.4.98',
      previous: null,
      installedFlash: '0.6.8',
      installedBridge: null,
      candidatePackages: [BRIDGE],
    })
    const preFresh = await deployDesktop(['preflight', ...fresh.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: fresh.scratch,
      invoke: () => { throw new Error('preflight must not invoke') },
    })
    expect(preFresh).toMatchObject({
      status: 'preflight-ok',
      action: 'install',
      version: '0.4.98',
      current: { [FLASH]: '0.6.8', [BRIDGE]: null },
    })
    const invokedAdd: string[][] = []
    const installedFresh = await deployDesktop(['install', '--apply', ...fresh.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: fresh.scratch,
      invoke: (_bin: string, argv: string[]) => {
        invokedAdd.push(argv)
        fresh.applyTargets([BRIDGE], '0.4.98')
        return { status: 0 }
      },
    })
    expect(installedFresh).toMatchObject({
      status: 'installed',
      current: { [FLASH]: '0.6.8', [BRIDGE]: '0.4.98' },
    })
    expect(invokedAdd).toHaveLength(1)
    expect(invokedAdd[0]!.some(a => a.includes('personal-dsh-smart-flash'))).toBe(false)
    expect(invokedAdd[0]!.some(a => a.includes('personal-harness-bridge-0.4.98.tgz'))).toBe(true)

    // Rollback of fresh Bridge install removes only Bridge and keeps Smart Flash 0.6.8 intact.
    const invokedRemove: string[][] = []
    const rolledFresh = await deployDesktop(['rollback', '--apply', ...fresh.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: fresh.scratch,
      invoke: (_bin: string, argv: string[]) => {
        invokedRemove.push(argv)
        fresh.applyTargets([BRIDGE], null)
        return { status: 0 }
      },
    })
    expect(rolledFresh).toMatchObject({
      status: 'rolled-back',
      current: { [FLASH]: '0.6.8', [BRIDGE]: null },
    })
    expect(invokedRemove[0]).toContain(BRIDGE)
    expect(invokedRemove[0]).not.toContain(FLASH)

    // 2. Upgrade Bridge 0.4.90 -> 0.4.98 while Smart Flash stays at independent 0.6.8.
    const upg = makeDeployFixture({
      version: '0.4.98',
      previous: '0.4.90',
      installedFlash: '0.6.8',
      installedBridge: '0.4.90',
    })
    const preUpg = await deployDesktop(['preflight', ...upg.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: upg.scratch,
    })
    expect(preUpg).toMatchObject({
      status: 'preflight-ok',
      current: { [FLASH]: '0.6.8', [BRIDGE]: '0.4.90' },
    })
    const installedUpg = await deployDesktop(['install', '--apply', ...upg.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: upg.scratch,
      invoke: (_bin: string, argv: string[]) => {
        expect(argv.some(a => a.includes('personal-dsh-smart-flash'))).toBe(false)
        upg.applyTargets([BRIDGE], '0.4.98')
        return { status: 0 }
      },
    })
    expect(installedUpg).toMatchObject({
      status: 'installed',
      current: { [FLASH]: '0.6.8', [BRIDGE]: '0.4.98' },
    })

    // 3. Real conflict on Smart Flash (declared in dependencies but missing from bundles) still triggers PLUGIN_CONFLICT.
    const m = readJson(upg.manifest)
    m.dsh.profile.bundles = m.dsh.profile.bundles.filter((b: string) => b !== FLASH)
    writeJson(upg.manifest, m)
    await expect(
      deployDesktop(['preflight', ...upg.baseArgs], { inspectProcesses: () => [], scratchRoot: upg.scratch }),
    ).rejects.toMatchObject({ code: 'PLUGIN_CONFLICT' })
  })
})

describe('P0-3 · 去掉裸 import.meta.main 并加 Node 24 友好报错守卫', () => {
  it('三个 CLI 脚本均不使用裸 import.meta.main，且 owner-device.mjs 含 shebang', () => {
    for (const file of [DEPLOY_SCRIPT, DOCTOR_SCRIPT, OWNER_SCRIPT]) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).not.toMatch(/\bimport\.meta\.main\b/)
    }
    expect(readFileSync(OWNER_SCRIPT, 'utf8').startsWith('#!/usr/bin/env node')).toBe(true)
  })

  it('在模拟 Node 20.18.0 下运行三个脚本与打包后 owner-device.mjs，均以非零码退出并输出中文 Node 24 提示', async () => {
    const out = tempDir('hb-wf-bundle-n20-')
    await buildConnector({ version: '0.5.0', out })
    const bundledOwner = join(out, 'owner-device.mjs')
    const spoofNode20 = 'data:text/javascript,' + encodeURIComponent(
      "Object.defineProperty(process.versions,'node',{value:'20.18.0',configurable:true})",
    )
    const home = tempDir('hb-wf-n20-home-')
    const env = { ...process.env, DSH_HOME: home }

    for (const [script, extraArgs] of [
      [DEPLOY_SCRIPT, ['--help']],
      [DOCTOR_SCRIPT, ['--help']],
      [OWNER_SCRIPT, ['status']],
      [bundledOwner, ['status']],
    ] as const) {
      const res = await runNode(['--import', spoofNode20, script, ...extraArgs], { env })
      expect(res.code, `${script} stderr=${res.stderr}`).not.toBe(0)
      expect(res.stderr, script).toContain('Node 24')
      expect(res.stderr, script).toContain('DSH')
      expect(res.stderr, script).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE')
    }
  }, 60_000)
})

describe('P1-1 · deploy-desktop 打通 connector-dir.json 落盘', () => {
  it('新连接器缺少 peer 子命令模块时在预检阶段拒绝同步', async () => {
    const f = makeDeployFixture({ version: '0.5.0', previous: '0.4.98', withConnector: true })
    const source = join(f.candidate, 'connector')
    writeFileSync(join(source, 'dsh-bridge.mjs'), 'const peer = () => import("./peer-bridge.mjs")')
    rmSync(join(source, 'peer-bridge.mjs'))
    const fixedDir = join(f.root, 'fixed-connector')
    await expect(deployDesktop(['preflight', ...f.baseArgs, '--connector-dir', fixedDir], {
      inspectProcesses: () => [], scratchRoot: f.scratch,
    })).rejects.toMatchObject({ code: 'CONNECTOR_MISSING', message: expect.stringContaining('peer-bridge.mjs') })
    expect(existsSync(fixedDir)).toBe(false)
  })

  it('成功同步 --connector-dir 后原子写入 <DSH_HOME>/state/harness-bridge/connector-dir.json 并可被 T3 配置生成器自动发现', async () => {
    const f = makeDeployFixture({ version: '0.5.0', previous: '0.4.98', withConnector: true })
    const fixedDir = join(f.root, 'fixed-connector')
    const argsWithConn = [...f.baseArgs, '--connector-dir', fixedDir]
    const deviceDir = join(f.home, 'state', 'harness-bridge')
    const metaPath = join(deviceDir, CONNECTOR_META_FILE)

    // Preflight must not write connector-dir.json.
    const pre = await deployDesktop(['preflight', ...argsWithConn], {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
    })
    expect(pre.status).toBe('preflight-ok')
    expect(existsSync(metaPath)).toBe(false)

    // Install --apply writes connector-dir.json atomically with no leftover temp files.
    const installed = await deployDesktop(['install', '--apply', ...argsWithConn], {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => {
        f.applyTargets(PLUGINS, '0.5.0')
        return { status: 0 }
      },
    })
    expect(installed.status).toBe('installed')
    expect(existsSync(metaPath)).toBe(true)
    expect(readJson(metaPath)).toEqual({ connectorDir: fixedDir })
    expect(readdirSync(deviceDir).filter(n => n.includes('.tmp'))).toEqual([])

    // Device maintenance immediately discovers the recorded connectorDir and generates T3 config snippet.
    const isolatedLocal = tempDir('hb-wf-empty-local-')
    const t3 = buildRememberedT3Config({
      deviceDir,
      nodePath: f.node,
      env: { DSH_HOME: f.home, LOCALAPPDATA: isolatedLocal },
    })
    expect(t3.connectorDir).toBe(fixedDir)
    expect(t3.entry).toBe(join(fixedDir, 'dsh-bridge.mjs'))
    expect(JSON.parse(t3.snippet).mcpServers['dsh-bridge'].args).toEqual([join(fixedDir, 'dsh-bridge.mjs'), '--remembered'])
  })

  it('当 state/harness-bridge 为符号链接时拒绝跟随写入 connector-dir.json', async () => {
    const f = makeDeployFixture({ version: '0.5.0', previous: '0.4.98', withConnector: true })
    const fixedDir = join(f.root, 'fixed-connector')
    const outside = join(f.root, 'outside-target')
    mkdirSync(outside, { recursive: true })
    mkdirSync(join(f.home, 'state'), { recursive: true })
    symlinkSync(outside, join(f.home, 'state', 'harness-bridge'), process.platform === 'win32' ? 'junction' : 'dir')

    const installed = await deployDesktop(['install', '--apply', ...f.baseArgs, '--connector-dir', fixedDir], {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => {
        f.applyTargets(PLUGINS, '0.5.0')
        return { status: 0 }
      },
    })
    expect(installed.status).toBe('installed')
    expect(existsSync(join(outside, CONNECTOR_META_FILE))).toBe(false)
  })
})

describe('P1-2 · subscription-cli.ts 容忍 --remembered 与 --workspace 任意顺序且不吞错', () => {
  it('["--workspace", root, "--remembered"] 与 ["--remembered", "--workspace", root] 等价，且未知/残缺参数明确报错退出', async () => {
    const home = tempDir('hb-wf-subcli-home-')
    const callConnection = async (extraArgs: string[], cwd = PROJECT) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', SUB_CLI, ...extraArgs],
        cwd,
        env: { DSH_HOME: home },
        stderr: 'pipe',
      })
      const client = new Client({ name: 'wf-subcli', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
      await client.connect(transport, { timeout: 20_000 })
      cleanups.push(() => client.close())
      const res = await client.callTool({ name: 'bridge_connection', arguments: {} }, { timeout: 15_000 }) as {
        content: Array<{ text: string }>
      }
      return JSON.parse(res.content[0]!.text) as Record<string, unknown>
    }

    // Reversed order inside opted-in workspace -> remembered mode active (has `remembered` property).
    expect(await callConnection(['--workspace', PROJECT, '--remembered'])).toMatchObject({ remembered: false, paired: false })
    expect(await callConnection([`--workspace=${PROJECT}`, '--remembered'])).toMatchObject({ remembered: false, paired: false })

    // Reversed order outside opted-in workspace -> falls back to manual pairing (no `remembered` property).
    const other = join(PROJECT, '..', 'not-this-workspace')
    expect(await callConnection(['--workspace', other, '--remembered'])).not.toHaveProperty('remembered')

    // Invalid / incomplete arguments must exit non-zero with clear error, never silently start manual mode.
    for (const badArgs of [
      ['--unknown-flag'],
      ['--remember'],
      ['--remembered', 'extra-pos'],
      ['--remembered', '--workspace'],
      ['--workspace', '--remembered'],
      ['--remembered', '--workspace', './relative/path'],
      ['--remembered', '--workspace', ''],
      ['--workspace', PROJECT],
      ['--remembered', '--remembered'],
    ]) {
      const res = await runNode(
        ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', SUB_CLI, ...badArgs],
        { env: { ...process.env, DSH_HOME: home } },
      )
      expect(res.code, `args=${JSON.stringify(badArgs)}`).not.toBe(0)
      expect(res.stderr, `args=${JSON.stringify(badArgs)}`).toMatch(/参数|--workspace|--remembered/)
    }
  }, 60_000)
})

describe('P1-3 · deploy-desktop 缺 .modules.yaml、ASAR RunAsNode 熔丝与 CONNECTOR_BUSY 重跑跳过插件切换', () => {
  it('缺 .modules.yaml 时抛出友好 PNPM_LAYOUT 而非裸 ENOENT', async () => {
    const f = makeDeployFixture({ version: '0.5.0', previous: null, omitModulesYaml: true })
    await expect(
      deployDesktop(['preflight', ...f.baseArgs], { inspectProcesses: () => [], scratchRoot: f.scratch }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PNPM_LAYOUT')
      expect(err.message).toContain('.modules.yaml')
      expect(err.message).not.toMatch(/ENOENT|no such file/i)
      return true
    })
  })

  it('ASAR 分支校验 DeepSeek Harness.exe 的 RunAsNode 熔丝：关闭时拒绝，开启时通过', async () => {
    const disabled = makeDeployFixture({
      dshVersion: '0.4.0-rc.1',
      layout: 'asar',
      exeBytes: makeFakeElectron('0111'),
    })
    let invoked = 0
    await expect(
      deployDesktop(['preflight', ...disabled.baseArgs], {
        inspectProcesses: () => [],
        scratchRoot: disabled.scratch,
        invoke: () => { invoked++; return { status: 0 } },
      }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('RUN_AS_NODE_DISABLED')
      expect(err.message).toContain('RunAsNode')
      return true
    })
    expect(invoked).toBe(0)

    // Plain binary without Electron fuse wire is also refused when using real default invoke.
    const plain = makeDeployFixture({
      dshVersion: '0.4.0-rc.1',
      layout: 'asar',
      exeBytes: Buffer.alloc(2048, 0x42),
    })
    await expect(
      deployDesktop(['preflight', ...plain.baseArgs], {
        inspectProcesses: () => [],
        scratchRoot: plain.scratch,
      }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('RUN_AS_NODE_DISABLED')
      expect(err.message).toContain('RunAsNode')
      return true
    })

    // RunAsNode='1' succeeds.
    const enabled = makeDeployFixture({
      dshVersion: '0.4.0-rc.1',
      layout: 'asar',
      exeBytes: makeFakeElectron('1011'),
    })
    const pre = await deployDesktop(['preflight', ...enabled.baseArgs], {
      inspectProcesses: () => [],
      scratchRoot: enabled.scratch,
    })
    expect(pre.status).toBe('preflight-ok')
  })

  it('CONNECTOR_BUSY 失败后同命令重跑跳过插件切换（不重复调用 plugin add），只重做连接器同步并正常支持后续回退', async () => {
    const f = makeDeployFixture({ version: '0.5.0', previous: '0.4.98', withConnector: true })
    const fixedDir = join(f.root, 'fixed-connector')
    const args = ['install', '--apply', ...f.baseArgs, '--connector-dir', fixedDir]
    let invokeCalls = 0
    const mockAdd = () => {
      invokeCalls++
      f.applyTargets(PLUGINS, '0.5.0')
      return { status: 0 }
    }

    // Attempt 1: plugin add succeeds, connector rename hits EACCES/EPERM -> CONNECTOR_BUSY.
    try {
      await expect(
        deployDesktop(args, {
          inspectProcesses: () => [],
          scratchRoot: f.scratch,
          invoke: mockAdd,
          step: (name: string) => {
            if (name === 'connector:rename:dsh-bridge.mjs') {
              if (IS_WIN) mkdirSync(join(fixedDir, 'dsh-bridge.mjs'), { recursive: true })
              else chmodSync(fixedDir, 0o555)
            }
          },
        }),
      ).rejects.toMatchObject({ code: 'CONNECTOR_BUSY' })
    } finally {
      if (IS_WIN) rmSync(join(fixedDir, 'dsh-bridge.mjs'), { recursive: true, force: true })
      else chmodSync(fixedDir, 0o755)
    }
    expect(invokeCalls).toBe(1)

    // Attempt 2: rerun exact same command -> MUST skip plugin add (invokeCalls remains 1!) and sync connector + record connector-dir.json.
    const installed = await deployDesktop(args, {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => { throw new Error('CONNECTOR_BUSY retry must not re-invoke plugin add') },
    })
    expect(installed.status).toBe('installed')
    expect(invokeCalls).toBe(1)
    expect(installed.connectorFiles).toEqual(CONNECTOR_FILES)
    expect(readFileSync(join(fixedDir, 'peer-bridge.mjs'), 'utf8')).toContain('0.5.0')
    expect(readFileSync(join(fixedDir, 'dsh-bridge.mjs'), 'utf8')).toContain('0.5.0')
    expect(readJson(join(f.home, 'state', 'harness-bridge', CONNECTOR_META_FILE))).toEqual({ connectorDir: fixedDir })
    // Still only one upgrade baseline directory, so rollback auto-discovers it without ambiguity.
    const baselines = readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))
    expect(baselines).toHaveLength(1)

    const rollbackArgs = ['rollback', '--apply', ...f.baseArgs.filter(a => a !== '--package-dir' && a !== f.candidate), '--connector-dir', fixedDir]
    const rolled = await deployDesktop(rollbackArgs, {
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => {
        f.applyTargets(PLUGINS, '0.4.98')
        return { status: 0 }
      },
    })
    expect(rolled.status).toBe('rolled-back')
    expect(rolled.connectorFiles).toEqual(LEGACY_CONNECTOR_FILES)
    expect(readFileSync(join(fixedDir, 'dsh-bridge.mjs'), 'utf8')).toContain('0.4.98')
  })
})

describe('P1-4 · owner-device.mjs 与 device-maintenance.ts 排障体验', () => {
  it('status 对损坏或 POSIX 权限过宽的记录暴露 unreadable: true 及修复建议，不漏密钥', async () => {
    const home = tempDir('hb-wf-owner-unreadable-')
    const dir = join(home, 'state', 'harness-bridge')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(deviceRecordPath(dir), '{"format":1,"id":"broken', { encoding: 'utf8', mode: 0o600 })
    if (!IS_WIN) chmodSync(deviceRecordPath(dir), 0o600)

    const st = readDeviceStatus(dir)
    expect(st).toMatchObject({ remembered: false, allowSend: false, unreadable: true })
    expect(st.hint).toMatch(/forget/)

    const cliCorrupt = await runNode([OWNER_SCRIPT, 'status'], { env: { ...process.env, DSH_HOME: home } })
    expect(cliCorrupt.code, cliCorrupt.stderr).toBe(0)
    const parsedCorrupt = JSON.parse(cliCorrupt.stdout)
    expect(parsedCorrupt).toMatchObject({ remembered: false, allowSend: false, unreadable: true })
    expect(parsedCorrupt.hint).toMatch(/forget/)

    if (!IS_WIN) {
      rmSync(deviceRecordPath(dir))
      const saved = saveDevice(dir, 'sess-perm-check', true, { replace: true })
      chmodSync(deviceRecordPath(dir), 0o644)
      const cliPerm = await runNode([OWNER_SCRIPT, 'status'], { env: { ...process.env, DSH_HOME: home } })
      expect(cliPerm.code, cliPerm.stderr).toBe(0)
      const parsedPerm = JSON.parse(cliPerm.stdout)
      expect(parsedPerm).toMatchObject({ remembered: false, allowSend: false, unreadable: true })
      expect(parsedPerm.hint).toMatch(/chmod 600/)
      expect(cliPerm.stdout + cliPerm.stderr).not.toContain(saved.id)
      expect(cliPerm.stdout + cliPerm.stderr).not.toContain(saved.key.toString('base64url'))
    }
  })

  it('owner-device.mjs 支持空参数打印帮助、任意参数顺序、陈旧 lock 提示与跨平台 DSH_HOME 文案', async () => {
    const home = tempDir('hb-wf-owner-cli-')
    const env = { ...process.env, DSH_HOME: home }

    // Empty args prints help with exit code 0 and matches current OS DSH_HOME wording.
    const emptyHelp = await runNode([OWNER_SCRIPT], { env })
    expect(emptyHelp.code, emptyHelp.stderr).toBe(0)
    expect(emptyHelp.stdout).toContain('remember')
    expect(emptyHelp.stdout).toContain(IS_WIN ? '%USERPROFILE%\\.dsh' : '~/.dsh')

    // Prepare SQLite live store and test reversed option/positional order.
    makeLiveJobsDb(home, [{ id: 'job-order-1', scope: 'live:sess-order', sessionId: 'sess-order', state: 'completed' }])
    const rev1 = await runNode([OWNER_SCRIPT, 'remember', '--allow-send', 'job-order-1'], { env })
    expect(rev1.code, rev1.stderr).toBe(0)
    expect(JSON.parse(rev1.stdout)).toEqual({ remembered: true, allowSend: true, changed: true })

    await runNode([OWNER_SCRIPT, 'forget'], { env })
    const rev2 = await runNode([OWNER_SCRIPT, '--read-only', 'remember', 'job-order-1'], { env })
    expect(rev2.code, rev2.stderr).toBe(0)
    expect(JSON.parse(rev2.stdout)).toEqual({ remembered: true, allowSend: false, changed: true })

    // Stale lock guidance in DESKTOP_RUNNING error.
    await runNode([OWNER_SCRIPT, 'forget'], { env })
    const lock = join(home, 'profiles', 'desktop', 'lock')
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, '')
    const running = await runNode([OWNER_SCRIPT, 'remember', 'job-order-1', '--allow-send'], { env })
    expect(running.code).toBe(1)
    expect(running.stderr).toContain('DESKTOP_RUNNING')
    expect(running.stderr).toMatch(/lock|锁文件/)
    expect(running.stderr).toMatch(/重新打开|重开/)

    // Cross-platform wording verified explicitly for both win32 and POSIX.
    const ownerMod = await import(/* @vite-ignore */ new URL('../scripts/owner-device.mjs', import.meta.url).href)
    expect(ownerMod.ownerMessages('win32').HELP).toContain('%USERPROFILE%\\.dsh')
    expect(ownerMod.ownerMessages('linux').HELP).toContain('~/.dsh')
    expect(ownerMod.ownerMessages('darwin').ERRORS.JOB_STORE_MISSING.text).toContain('~/.dsh')
    expect(ownerMod.ownerMessages('win32').ERRORS.JOB_STORE_MISSING.text).toContain('%USERPROFILE%\\.dsh')
    expect(ownerMod.ownerMessages('win32').ERRORS.DESKTOP_RUNNING.text).toContain('profiles\\desktop\\lock')
    expect(ownerMod.ownerMessages('linux').ERRORS.DESKTOP_RUNNING.text).toContain('profiles/desktop/lock')
  })
})

describe('P1-6 · doctor 帮助与脱敏子进程 stderr 尾部捕获', () => {
  it('只保留只读诊断，拒绝真实发单参数', async () => {
    for (const flag of ['--help', '-h']) {
      const res = await runNode([DOCTOR_SCRIPT, flag])
      expect(res.code, res.stderr).toBe(0)
      expect(res.stdout).not.toContain('--send-once')
      expect(res.stdout).toContain('--hold')
    }
    expect((await runNode([DOCTOR_SCRIPT, '--send-once'])).code).toBe(2)
    const src = readFileSync(DOCTOR_SCRIPT, 'utf8')
    expect(src).not.toContain('重新解压同一版本的 Bridge 工具包')
    expect(src).not.toContain("'0.2.16'")
  })

  it('连接器启动崩溃时捕获并脱敏子进程 stderr 尾部，便于定位原因且不泄露密钥或本机路径', async () => {
    const dir = tempDir('hb-wf-session-stderr-')
    const fakeConn = join(dir, 'dsh-bridge.mjs')
    const fakeSecret = 'sk-a21-secret-must-not-leak-9876543210'
    const fakeGh = 'ghp_1234567890abcdef1234567890ABCDEF'
    writeFileSync(
      fakeConn,
      [
        `console.error("fatal at /home/alice/secret-proj/index.js token=${fakeSecret} gh=${fakeGh}")`,
        `console.error("ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite requires Node 24")`,
        `process.exit(1)`,
      ].join('\n') + '\n',
      'utf8',
    )
    const probe = new DesktopProbe(fakeConn)
    let caught: { state?: string; message?: string } | undefined
    try {
      await probe.open()
    } catch (e) {
      caught = e as { state?: string; message?: string }
    } finally {
      await probe.close().catch(() => {})
    }
    expect(caught?.state).toBe('mcp_not_loaded')
    expect(caught?.message).toContain('ERR_UNKNOWN_BUILTIN_MODULE')
    expect(caught?.message).not.toContain(fakeSecret)
    expect(caught?.message).not.toContain(fakeGh)
    expect(caught?.message).not.toContain('/home/alice/')
  })
})

describe('回归 · deploy-desktop-rc3.test.mjs (node:test)', () => {
  it('既有 deploy-desktop-rc3.test.mjs 全部通过', async () => {
    const res = await runNode(['--test', RC3_TEST])
    expect(res.code, res.stdout + '\n' + res.stderr).toBe(0)
  }, 60_000)
})

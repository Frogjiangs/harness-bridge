/**
 * Cross-platform deploy-desktop.mjs support (P0-4: macOS darwin & Linux linux)
 * and P1-3 --backup-dir auto-creation + POSIX hardening.
 * Runs directly in isolated Linux CI without touching daily DSH or Windows-only tools.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { platform as osPlatform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let deployDesktop: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let desktopPids: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let parsePosixDesktopPids: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pathContains: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let checkNodeVersion: any

beforeAll(async () => {
  const mod = await import(/* @vite-ignore */ new URL('../scripts/deploy-desktop.mjs', import.meta.url).href)
  deployDesktop = mod.deployDesktop
  desktopPids = mod.desktopPids
  parsePosixDesktopPids = mod.parsePosixDesktopPids
  pathContains = mod.pathContains
  checkNodeVersion = mod.checkNodeVersion
})

const PROJECT = fileURLToPath(new URL('..', import.meta.url))
const DEPLOY_SCRIPT = join(PROJECT, 'scripts', 'deploy-desktop.mjs')
const RC3_TEST = join(PROJECT, 'tests', 'suites', 'deploy', 'deploy-desktop-rc3.test.mjs')

const HOST = '@deepseek-ai/dsh-desktop-host'
const FLASH = '@personal/dsh-smart-flash'
const BRIDGE = '@personal/harness-bridge'
const PLUGINS = [FLASH, BRIDGE]
const CONNECTOR_FILES = ['dsh-bridge.mjs', 'desktop-session.mjs', 'doctor.mjs', 'owner-device.mjs']
const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
const IS_WIN = osPlatform() === 'win32'
const TAR = IS_WIN ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

function tempDir(prefix = 'hb-xplat-102-') {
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

function seedConnector(dir: string, tag: string) {
  mkdirSync(join(dir, 'connector'), { recursive: true })
  for (const file of CONNECTOR_FILES) {
    writeFileSync(join(dir, 'connector', file), `#!/usr/bin/env node\n// ${file} @ ${tag}\n`, 'utf8')
  }
}

/**
 * Real runnable fake DSH plugin CLI for POSIX end-to-end tests:
 * handles `plugin --profile desktop add <tgz...>` and `plugin --profile desktop remove <pkg...>`
 * against `process.env.DSH_HOME` and records env vars into `<DSH_HOME>/last-cli-env.json`.
 */
const REAL_FAKE_CLI_SOURCE = `
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const args = process.argv.slice(2)
const home = process.env.DSH_HOME
if (!home) { console.error('missing DSH_HOME'); process.exit(2) }
const profile = join(home, 'profiles', 'desktop')
const modules = join(profile, 'node_modules')
const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

writeFileSync(join(home, 'last-cli-env.json'), JSON.stringify({
  args,
  DSH_HOME: process.env.DSH_HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
  pnpm_config_cache_dir: process.env.pnpm_config_cache_dir ?? null,
  npm_config_offline: process.env.npm_config_offline,
  npm_config_ignore_scripts: process.env.npm_config_ignore_scripts,
  npm_config_store_dir: process.env.npm_config_store_dir,
}, null, 2))

const cmd = args[3]
if (cmd === 'add') {
  const tgzs = args.slice(4).filter(a => !a.startsWith('--'))
  for (const tgz of tgzs) {
    const file = basename(tgz)
    const m = /^personal-(dsh-smart-flash|harness-bridge)-(.+)\\.tgz$/.exec(file)
    if (!m) { console.error('unexpected tgz: ' + file); process.exit(3) }
    const name = '@personal/' + m[1]
    const ver = m[2]
    manifest.dependencies ??= {}
    manifest.dependencies[name] = 'file:' + file
    if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name)
    mkdirSync(join(modules, name), { recursive: true })
    writeFileSync(join(modules, name, 'package.json'), JSON.stringify({ name, version: ver }, null, 2) + '\\n')
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n')
  writeFileSync(join(profile, 'pnpm-lock.yaml'), 'lockfile-updated\\n')
} else if (cmd === 'remove') {
  const names = args.slice(4).filter(a => !a.startsWith('--'))
  for (const name of names) {
    delete manifest.dependencies[name]
    rmSync(join(modules, name), { recursive: true, force: true })
  }
  // Mirror pnpm remove leaving dsh.profile.bundles for deploy-desktop cleanup.
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n')
} else {
  console.error('unknown command: ' + cmd)
  process.exit(4)
}
`.trimStart()

type XplatFixtureOpts = {
  targetPlatform: 'linux' | 'darwin' | 'win32'
  layout?: 'asar' | 'unpacked'
  linuxBinName?: 'deepseek-harness' | 'DeepSeek Harness'
  darwinFuseInFramework?: boolean
  exeBytes?: Buffer | string
  frameworkBytes?: Buffer | string
  dshVersion?: string
  version?: string
  previous?: string | null
  createBackupDir?: boolean
  withConnector?: boolean
  withOfflineCache?: boolean
  runnableNode?: boolean
}

function makeXplatFixture(opts: XplatFixtureOpts) {
  const root = tempDir(`hb-xplat-${opts.targetPlatform}-`)
  const layout = opts.layout ?? 'unpacked'
  const dshVersion = opts.dshVersion ?? '0.4.0-rc.1'
  const version = opts.version ?? '0.5.0'
  const previous = opts.previous === undefined ? null : opts.previous

  const app = opts.targetPlatform === 'darwin'
    ? join(root, 'DeepSeek Harness.app')
    : join(root, 'DeepSeek Harness')
  const contentsDir = opts.targetPlatform === 'darwin' ? join(app, 'Contents') : app
  const resourcesDir = opts.targetPlatform === 'darwin' ? join(contentsDir, 'Resources') : join(app, 'resources')
  const runtime = join(resourcesDir, 'runtime', 'primary-runtime', 'dependencies')
  const nodeBinName = opts.targetPlatform === 'win32' ? 'node.exe' : 'node'
  const node = join(runtime, 'node', 'bin', nodeBinName)
  const pnpm = join(runtime, 'pnpm', 'bin', 'pnpm.mjs')

  let exe: string
  if (opts.targetPlatform === 'darwin') {
    exe = join(contentsDir, 'MacOS', 'DeepSeek Harness')
  } else if (opts.targetPlatform === 'linux') {
    exe = join(app, opts.linuxBinName ?? 'deepseek-harness')
  } else {
    exe = join(app, 'DeepSeek Harness.exe')
  }

  const home = join(root, 'dsh-home')
  const candidate = join(root, 'candidate')
  const recovery = join(root, 'recovery')
  const backup = join(root, 'auto-backups', 'nested')
  const scratch = join(root, 'scratch')
  const store = join(root, 'pnpm-store')
  const offlineCache = join(root, 'offline-local-data')
  const profile = join(home, 'profiles', 'desktop')
  const modules = join(profile, 'node_modules')

  const dirs = [
    candidate,
    recovery,
    scratch,
    join(modules, '.pnpm'),
    join(store, 'v11'),
    dirname(exe),
    dirname(node),
    dirname(pnpm),
  ]
  if (opts.createBackupDir !== false) dirs.push(backup)
  if (opts.withOfflineCache) dirs.push(join(offlineCache, 'pnpm-cache'))
  for (const d of dirs) mkdirSync(d, { recursive: true })

  if (opts.darwinFuseInFramework && opts.targetPlatform === 'darwin') {
    writeFileSync(exe, opts.exeBytes ?? Buffer.alloc(1024, 0x42))
    const fw = join(contentsDir, 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework')
    mkdirSync(dirname(fw), { recursive: true })
    writeFileSync(fw, opts.frameworkBytes ?? makeFakeElectron('1011'))
  } else {
    writeFileSync(exe, opts.exeBytes ?? makeFakeElectron('1011'))
  }

  if (opts.runnableNode && !IS_WIN) {
    writeFileSync(node, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, 'utf8')
    chmodSync(node, 0o755)
  } else {
    writeFileSync(node, 'node-fixture')
  }
  writeFileSync(pnpm, 'pnpm-fixture')

  const hostManifest = JSON.stringify({ name: HOST, version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const baseManifest = JSON.stringify({ name: '@deepseek-ai/dsh-base', version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  let expectedCli: string
  if (layout === 'asar') {
    const asar = join(resourcesDir, 'app.asar')
    writeFileSync(asar, buildAsar({
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json': hostManifest,
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js': '// asar cli fixture',
      'dsh/node_modules/@deepseek-ai/dsh-base/package.json': baseManifest,
    }))
    expectedCli = join(asar, 'dsh', 'node_modules', HOST, 'lib', 'cli.js')
  } else {
    const nm = join(resourcesDir, 'app', 'dsh', 'node_modules')
    mkdirSync(join(nm, HOST, 'lib'), { recursive: true })
    mkdirSync(join(nm, '@deepseek-ai/dsh-base'), { recursive: true })
    writeFileSync(join(nm, HOST, 'package.json'), hostManifest)
    expectedCli = join(nm, HOST, 'lib', 'cli.js')
    writeFileSync(expectedCli, opts.runnableNode ? REAL_FAKE_CLI_SOURCE : '// cli fixture', 'utf8')
    writeFileSync(join(nm, '@deepseek-ai/dsh-base', 'package.json'), baseManifest)
  }

  for (const name of PLUGINS) {
    makeTarball(root, candidate, name, version)
    if (previous) makeTarball(root, recovery, name, previous)
  }
  if (opts.withConnector) {
    seedConnector(candidate, version)
    if (previous) seedConnector(recovery, previous)
  }

  const deps: Record<string, string> = {}
  const bundles = ['@deepseek-ai/dsh-base', HOST]
  if (previous) {
    for (const name of PLUGINS) {
      deps[name] = `file:${pkgName(name, previous)}`
      bundles.push(name)
      mkdirSync(join(modules, name), { recursive: true })
      writeJson(join(modules, name, 'package.json'), { name, version: previous })
    }
  }
  const manifest = join(profile, 'package.json')
  writeJson(manifest, {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles } },
  })
  writeJson(join(modules, '.modules.yaml'), { virtualStoreDir: join(modules, '.pnpm'), storeDir: join(store, 'v11') })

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

  const baseArgs = [
    '--app-dir', app,
    '--dsh-home', home,
    '--version', version,
    '--package-dir', candidate,
    '--backup-dir', backup,
    ...(previous ? ['--previous-version', previous, '--recovery-dir', recovery] : []),
    ...(opts.withOfflineCache ? ['--offline-local-data', offlineCache] : []),
  ]

  return {
    root, app, contentsDir, resourcesDir, exe, node, expectedCli,
    home, profile, modules, candidate, recovery, backup, scratch, store, offlineCache,
    manifest, version, previous, baseArgs, applyTargets,
  }
}

function runNode(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: options.cwd ?? PROJECT, env: options.env ?? process.env, timeout: 30_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code !== 'number') {
          reject(err)
          return
        }
        const code = err ? (err as { code: number }).code : 0
        resolveRun({ code, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

function parseLeadingJson(stdout: string) {
  const end = stdout.indexOf('\n\n')
  const chunk = end >= 0 ? stdout.slice(0, end) : stdout
  return JSON.parse(chunk)
}

describe('P0-4 · Linux 真机端到端 CLI 部署、连接器同步与升级回退', () => {
  it('真实运行 Linux deploy-desktop.mjs（无 mock 进程探测/无 mock CLI）：预检不建目录、--apply 自动创建 --backup-dir、同步连接器、写 0o700/0o600 connector-dir.json 并完成升级回退', async () => {
    if (IS_WIN) return
    const f = makeXplatFixture({
      targetPlatform: 'linux',
      layout: 'unpacked',
      linuxBinName: 'deepseek-harness',
      version: '0.5.0',
      previous: null,
      createBackupDir: false,
      withConnector: true,
      withOfflineCache: true,
      runnableNode: true,
    })
    const fixedConnector = join(f.root, 'fixed-connector')
    const cliArgs = [...f.baseArgs, '--connector-dir', fixedConnector]

    // 1. Read-only preflight via real subprocess (exercises real Linux `ps`!)
    const pre = await runNode([DEPLOY_SCRIPT, 'preflight', ...cliArgs])
    expect(pre.code, pre.stderr).toBe(0)
    expect(JSON.parse(pre.stdout)).toMatchObject({
      status: 'preflight-ok',
      action: 'install',
      version: '0.5.0',
      previousVersion: null,
      connectorDir: fixedConnector,
    })
    expect(existsSync(f.backup)).toBe(false)
    expect(existsSync(fixedConnector)).toBe(false)
    expect(existsSync(join(f.home, 'state', 'harness-bridge', 'connector-dir.json'))).toBe(false)

    // 2. Real install --apply auto-creates nested --backup-dir, invokes real bundled node wrapper + cli.js,
    //    syncs 4 connectors, writes 0o700/0o600 connector-dir.json, prints Linux T3 config.
    const inst = await runNode([DEPLOY_SCRIPT, 'install', '--apply', ...cliArgs])
    expect(inst.code, inst.stderr).toBe(0)
    const instJson = parseLeadingJson(inst.stdout)
    expect(instJson).toMatchObject({
      status: 'installed',
      version: '0.5.0',
      current: { [FLASH]: '0.5.0', [BRIDGE]: '0.5.0' },
      connectorDir: fixedConnector,
      connectorFiles: CONNECTOR_FILES,
    })
    expect(existsSync(f.backup)).toBe(true)
    expect(statSync(f.backup).isDirectory()).toBe(true)
    expect(instJson.t3Config.mcpServers['dsh-bridge'].command).toBe(f.node)
    expect(instJson.t3Config.mcpServers['dsh-bridge'].args).toEqual([join(fixedConnector, 'dsh-bridge.mjs')])

    // Verify POSIX offline cache env vars reached the native CLI.
    const cliEnv = readJson(join(f.home, 'last-cli-env.json'))
    expect(cliEnv.DSH_HOME).toBe(f.home)
    expect(cliEnv.XDG_CACHE_HOME).toBe(f.offlineCache)
    expect(cliEnv.pnpm_config_cache_dir).toBe(join(f.offlineCache, 'pnpm-cache'))
    expect(cliEnv.npm_config_offline).toBe('true')

    // Verify connector files and connector-dir.json POSIX permissions (0o700 dir, 0o600 file).
    for (const file of CONNECTOR_FILES) {
      expect(readFileSync(join(fixedConnector, file), 'utf8')).toContain('0.5.0')
    }
    const deviceDir = join(f.home, 'state', 'harness-bridge')
    const metaPath = join(deviceDir, 'connector-dir.json')
    expect(readJson(metaPath)).toEqual({ connectorDir: fixedConnector })
    expect(statSync(deviceDir).mode & 0o777).toBe(0o700)
    expect(statSync(metaPath).mode & 0o777).toBe(0o600)
    expect(readdirSync(deviceDir).filter(n => n.includes('.tmp'))).toEqual([])

    // 3. Upgrade 0.5.0 -> 0.5.1 and rollback back to 0.5.0 via real CLI subprocess.
    const cand51 = join(f.root, 'candidate-51')
    mkdirSync(cand51, { recursive: true })
    for (const name of PLUGINS) makeTarball(f.root, cand51, name, '0.5.1')
    seedConnector(cand51, '0.5.1')

    const upgArgs = [
      '--app-dir', f.app, '--dsh-home', f.home,
      '--version', '0.5.1', '--package-dir', cand51,
      '--previous-version', '0.5.0', '--recovery-dir', f.candidate,
      '--backup-dir', f.backup, '--connector-dir', fixedConnector,
      '--offline-local-data', f.offlineCache,
    ]
    const upg = await runNode([DEPLOY_SCRIPT, 'install', '--apply', ...upgArgs])
    expect(upg.code, upg.stderr).toBe(0)
    expect(parseLeadingJson(upg.stdout)).toMatchObject({
      status: 'installed',
      current: { [FLASH]: '0.5.1', [BRIDGE]: '0.5.1' },
    })
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.5.1')

    const rbArgs = upgArgs.filter(a => a !== '--package-dir' && a !== cand51)
    const rb = await runNode([DEPLOY_SCRIPT, 'rollback', '--apply', ...rbArgs])
    expect(rb.code, rb.stderr).toBe(0)
    expect(parseLeadingJson(rb.stdout)).toMatchObject({
      status: 'rolled-back',
      version: '0.5.0',
      current: { [FLASH]: '0.5.0', [BRIDGE]: '0.5.0' },
    })
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.5.0')
  }, 60_000)

  it('Linux 支持 DeepSeek Harness 可执行名与 app.asar RunAsNode 熔丝校验，严格拒绝缺少 Linux 可执行文件的目录', async () => {
    const f = makeXplatFixture({
      targetPlatform: 'linux',
      layout: 'asar',
      linuxBinName: 'DeepSeek Harness',
      exeBytes: makeFakeElectron('1011'),
    })
    const pre = await deployDesktop(['preflight', ...f.baseArgs], {
      platform: 'linux',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
    })
    expect(pre.status).toBe('preflight-ok')

    const res = await deployDesktop(['install', '--apply', ...f.baseArgs], {
      platform: 'linux',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: (bin: string, argv: string[], options: { env: Record<string, string> }) => {
        expect(bin).toBe(f.exe)
        expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1')
        expect(argv[1]).toBe(f.expectedCli)
        f.applyTargets(PLUGINS, f.version)
        return { status: 0 }
      },
    })
    expect(res.status).toBe('installed')

    // Disabled RunAsNode fuse must be refused.
    const disabled = makeXplatFixture({
      targetPlatform: 'linux',
      layout: 'asar',
      linuxBinName: 'deepseek-harness',
      exeBytes: makeFakeElectron('0111'),
    })
    await expect(
      deployDesktop(['preflight', ...disabled.baseArgs], {
        platform: 'linux',
        inspectProcesses: () => [],
        scratchRoot: disabled.scratch,
      }),
    ).rejects.toMatchObject({ code: 'RUN_AS_NODE_DISABLED' })

    // Strict platform: 'linux' refuses a Windows-only .exe app directory.
    const winApp = makeXplatFixture({ targetPlatform: 'win32', layout: 'unpacked' })
    await expect(
      deployDesktop(['preflight', ...winApp.baseArgs], {
        platform: 'linux',
        inspectProcesses: () => [],
        scratchRoot: winApp.scratch,
      }),
    ).rejects.toMatchObject({ code: 'PATH_MISSING' })
  })
})

describe('P0-4 · macOS (darwin) .app 与 .app/Contents 布局、熔丝检查与完整部署回退', () => {
  it('支持传入 DeepSeek Harness.app 与 DeepSeek Harness.app/Contents，定位 Contents/MacOS 与 Contents/Resources', async () => {
    const f = makeXplatFixture({
      targetPlatform: 'darwin',
      layout: 'asar',
      version: '0.5.0',
      previous: '0.4.98',
      createBackupDir: false,
      withConnector: true,
    })
    const fixedConnector = join(f.root, 'mac-connector')

    // 1. Passing DeepSeek Harness.app
    const preApp = await deployDesktop(['preflight', ...f.baseArgs, '--connector-dir', fixedConnector], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
    })
    expect(preApp).toMatchObject({ status: 'preflight-ok', version: '0.5.0', previousVersion: '0.4.98' })
    expect(existsSync(f.backup)).toBe(false)

    // 2. Passing DeepSeek Harness.app/Contents
    const contentsArgs = f.baseArgs.map(a => (a === f.app ? f.contentsDir : a))
    const preContents = await deployDesktop(['preflight', ...contentsArgs, '--connector-dir', fixedConnector], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
    })
    expect(preContents).toMatchObject({ status: 'preflight-ok', version: '0.5.0', previousVersion: '0.4.98' })

    // 3. Install --apply via Contents path -> verifies Electron exe + ELECTRON_RUN_AS_NODE=1 + bundled node in t3Config
    const installed = await deployDesktop(['install', '--apply', ...contentsArgs, '--connector-dir', fixedConnector], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: (bin: string, argv: string[], options: { env: Record<string, string> }) => {
        expect(bin).toBe(f.exe)
        expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1')
        expect(argv[0]).toBe('--expose-internals')
        expect(argv[1]).toBe(f.expectedCli)
        f.applyTargets(PLUGINS, '0.5.0')
        return { status: 0 }
      },
    })
    expect(installed.status).toBe('installed')
    expect(existsSync(f.backup)).toBe(true)
    expect(installed.t3Config.mcpServers['dsh-bridge'].command).toBe(f.node)
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.5.0')

    // 4. Rollback --apply back to 0.4.98
    const rbArgs = contentsArgs.filter(a => a !== '--package-dir' && a !== f.candidate)
    const rolled = await deployDesktop(['rollback', '--apply', ...rbArgs, '--connector-dir', fixedConnector], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => {
        f.applyTargets(PLUGINS, '0.4.98')
        return { status: 0 }
      },
    })
    expect(rolled.status).toBe('rolled-back')
    expect(rolled.current).toEqual({ [FLASH]: '0.4.98', [BRIDGE]: '0.4.98' })
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.4.98')
  })

  it('macOS 支持从 Electron Framework.framework 读取 RunAsNode 熔丝并在关闭或缺失时拒绝，同时支持 unpacked 布局', async () => {
    const fwEnabled = makeXplatFixture({
      targetPlatform: 'darwin',
      layout: 'asar',
      darwinFuseInFramework: true,
      frameworkBytes: makeFakeElectron('1011'),
    })
    const preOk = await deployDesktop(['preflight', ...fwEnabled.baseArgs], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: fwEnabled.scratch,
    })
    expect(preOk.status).toBe('preflight-ok')

    const fwDisabled = makeXplatFixture({
      targetPlatform: 'darwin',
      layout: 'asar',
      darwinFuseInFramework: true,
      frameworkBytes: makeFakeElectron('0111'),
    })
    await expect(
      deployDesktop(['preflight', ...fwDisabled.baseArgs], {
        platform: 'darwin',
        inspectProcesses: () => [],
        scratchRoot: fwDisabled.scratch,
      }),
    ).rejects.toMatchObject({ code: 'RUN_AS_NODE_DISABLED' })

    const noFuse = makeXplatFixture({
      targetPlatform: 'darwin',
      layout: 'asar',
      exeBytes: Buffer.alloc(1024, 0x42),
    })
    await expect(
      deployDesktop(['preflight', ...noFuse.baseArgs], {
        platform: 'darwin',
        inspectProcesses: () => [],
        scratchRoot: noFuse.scratch,
      }),
    ).rejects.toMatchObject({ code: 'RUN_AS_NODE_DISABLED' })

    const unpacked = makeXplatFixture({ targetPlatform: 'darwin', layout: 'unpacked' })
    const res = await deployDesktop(['install', '--apply', ...unpacked.baseArgs], {
      platform: 'darwin',
      inspectProcesses: () => [],
      scratchRoot: unpacked.scratch,
      invoke: (bin: string, argv: string[], options: { env: Record<string, string> }) => {
        expect(bin).toBe(unpacked.node)
        expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
        expect(argv[1]).toBe(unpacked.expectedCli)
        unpacked.applyTargets(PLUGINS, unpacked.version)
        return { status: 0 }
      },
    })
    expect(res.status).toBe('installed')
    expect(checkNodeVersion('20.18.0', 'darwin')).toContain('Contents/Resources/runtime')
  })
})

describe('P0-4 · 三平台运行中 DSH 进程拦截、ps 降级守卫与不支持平台 PLATFORM 拒绝', () => {
  it('真实 Linux 环境：运行中的假 deepseek-harness 进程被真实 ps 拦截报 DESKTOP_RUNNING，退出后放行', async () => {
    if (IS_WIN) return
    const f = makeXplatFixture({
      targetPlatform: 'linux',
      layout: 'unpacked',
      linuxBinName: 'deepseek-harness',
      runnableNode: true,
    })
    const fakeBinDir = tempDir('hb-fake-dsh-proc-')
    const fakeBin = join(fakeBinDir, 'deepseek-harness')
    symlinkSync(process.execPath, fakeBin)

    const child = spawn(fakeBin, ['-e', "console.log('READY'); setInterval(() => {}, 1000)"], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let childClosed = false
    const closedPromise = new Promise<void>(resolve => {
      child.once('close', () => { childClosed = true; resolve() })
    })
    cleanups.push(async () => {
      if (!childClosed) {
        child.kill('SIGKILL')
        await closedPromise
      }
    })
    await new Promise<void>((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => reject(new Error('fake deepseek-harness timed out')), 10_000)
      child.stdout.on('data', chunk => {
        out += chunk.toString()
        if (out.includes('READY')) { clearTimeout(timer); resolve() }
      })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`fake process exited early: ${code}`)) })
    })

    // Real subprocess without any mock must detect the running fake deepseek-harness PID.
    const blocked = await runNode([DEPLOY_SCRIPT, 'preflight', ...f.baseArgs])
    expect(blocked.code).not.toBe(0)
    expect(blocked.stderr).toContain('DESKTOP_RUNNING')
    expect(blocked.stderr).toContain(String(child.pid))

    // Kill the fake DSH process and wait for exit -> preflight now succeeds!
    child.kill('SIGKILL')
    await closedPromise
    const ok = await runNode([DEPLOY_SCRIPT, 'preflight', ...f.baseArgs])
    expect(ok.code, ok.stderr).toBe(0)
    expect(JSON.parse(ok.stdout).status).toBe('preflight-ok')
  }, 30_000)

  it('parsePosixDesktopPids 准确识别 Linux 与 macOS DSH 主进程/Helper，排除自身、node 连接器与无关进程', () => {
    const sample = [
      '  101 deepseek-harnes /opt/DeepSeek Harness/deepseek-harness --no-sandbox',
      '  102 DeepSeek Harnes /opt/DeepSeek Harness/DeepSeek Harness --type=renderer',
      '  103 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --flag',
      '  104 /Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (GPU).app/Contents/MacOS/DeepSeek Harness Helper (GPU) /Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (GPU).app/Contents/MacOS/DeepSeek Harness Helper (GPU) --type=gpu-process',
      '  105 MainThread      /opt/deepseek-harness/deepseek-harness --no-sandbox',
      '  201 deepseek-harnes /usr/bin/deepseek-harness-extra --unrelated',
      '  202 node            node scripts/deploy-desktop.mjs --app-dir /Applications/DeepSeek Harness.app',
      '  203 /Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node /Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node ~/.local/share/dsh-bridge/connector/current/dsh-bridge.mjs',
      '  204 /bin/zsh        /bin/zsh -c "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"',
      '  205 grep            grep deepseek-harness',
      '  206 Code Helper     /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
      '  207 MainThread      /usr/bin/node dir/deepseek-harness',
      '  999 deepseek-harnes /opt/dsh/deepseek-harness',
    ].join('\n')

    expect(parsePosixDesktopPids(sample, { selfPid: 999 })).toEqual([101, 102, 103, 104, 105])
  })

  it('desktopPids 与 parsePosixDesktopPids 双列无截断查询（pid=,args= 与 pid=,comm=）识别 macOS 主进程/Helper 并去重排序', () => {
    const calls: string[][] = []
    const argsOut = [
      '  305 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --flag',
      '  302 /Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (GPU).app/Contents/MacOS/DeepSeek Harness Helper (GPU) --type=gpu-process',
      '  308 /Users/alice/My Apps/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --no-sandbox',
      '  309 electron-main --type=browser',
      '  301 /opt/deepseek-harness/deepseek-harness --no-sandbox',
      '  304 /opt/DeepSeek Harness/deepseek-harness --no-sandbox',
      '  401 /usr/bin/deepseek-harness-extra --unrelated',
      '  402 /Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node ~/.local/share/dsh-bridge/connector/current/dsh-bridge.mjs',
      '  403 /bin/zsh -c "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"',
      '  404 grep deepseek-harness',
      '  405 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness-extra --unrelated',
      `  ${process.pid} /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`,
    ].join('\n')
    // On macOS, placing comm= as the last column prevents 16-char truncation (returns full binary path).
    const commOut = [
      '  305 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      '  302 /Applications/DeepSeek Harness.app/Contents/Frameworks/DeepSeek Harness Helper (GPU).app/Contents/MacOS/DeepSeek Harness Helper (GPU)',
      '  308 /Users/alice/My Apps/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      '  309 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      '  301 MainThread',
      '  304 deepseek-harnes',
      '  401 deepseek-harnes',
      '  402 /Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node',
      '  403 /bin/zsh',
      '  404 /usr/bin/grep',
      '  405 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness-extra',
      `  ${process.pid} /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`,
    ].join('\n')

    const detected = desktopPids('darwin', {
      runPs: (psArgs: string[]) => {
        calls.push(psArgs)
        const spec = psArgs.at(-1)
        if (spec === 'pid=,args=') return argsOut
        if (spec === 'pid=,comm=') return commOut
        throw new Error(`unexpected ps args: ${JSON.stringify(psArgs)}`)
      },
    })
    expect(calls).toEqual([
      ['-ww', '-eo', 'pid=,args='],
      ['-ww', '-eo', 'pid=,comm='],
    ])
    expect(detected).toEqual([301, 302, 304, 305, 308, 309])

    // Direct dual-column parse with explicit selfPid also deduplicates and sorts ascending.
    expect(parsePosixDesktopPids(argsOut, { commOutput: commOut, selfPid: 305 })).toEqual([301, 302, 304, 308, 309, process.pid].sort((a, b) => a - b))
  })

  it('POSIX 下 ps 不可用时降级提示并仍由 profiles/desktop/lock 严格拦截运行中的 DSH', async () => {
    const f = makeXplatFixture({ targetPlatform: 'linux', layout: 'unpacked' })
    const missingPs = () => desktopPids('linux', {
      runPs: () => { throw Object.assign(new Error('spawn ps ENOENT'), { code: 'ENOENT' }) },
    })

    // 1. With lock present: MUST reject with PROFILE_LOCK (never bypass running DSH).
    const lockPath = join(f.profile, 'lock')
    writeFileSync(lockPath, 'pid=1234\n')
    await expect(
      deployDesktop(['preflight', ...f.baseArgs], {
        platform: 'linux',
        inspectProcesses: missingPs,
        scratchRoot: f.scratch,
      }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PROFILE_LOCK')
      expect(err.message).toContain('lock')
      return true
    })
    rmSync(lockPath)

    // 2. Without lock: emits warning and marks processCheckDegraded: true.
    const warnings: string[] = []
    const pre = await deployDesktop(['preflight', ...f.baseArgs], {
      platform: 'linux',
      inspectProcesses: missingPs,
      scratchRoot: f.scratch,
      onWarn: (msg: string) => warnings.push(msg),
    })
    expect(pre.status).toBe('preflight-ok')
    expect(pre.processCheckDegraded).toBe(true)
    expect(warnings.length).toBeGreaterThanOrEqual(1)
    expect(warnings[0]).toMatch(/ps|lock/)
  })

  it('不支持的冷门平台（freebsd / aix / sunos）清晰拒绝并抛出 DeployError("PLATFORM")', async () => {
    const f = makeXplatFixture({ targetPlatform: 'linux', layout: 'unpacked' })
    for (const badPlat of ['freebsd', 'aix', 'sunos']) {
      expect(() => desktopPids(badPlat)).toThrowError(expect.objectContaining({ code: 'PLATFORM' }))
      await expect(
        deployDesktop(['preflight', ...f.baseArgs], {
          platform: badPlat,
          inspectProcesses: () => [],
          scratchRoot: f.scratch,
        }),
      ).rejects.toMatchObject({ code: 'PLATFORM' })
    }
  })
})

describe('P0-4 & P1-3 · 跨平台路径大小写、DSH_HOME 提示、--backup-dir 安全校验与 POSIX symlink 防护', () => {
  it('路径包含判断在 Windows 大小写无关、在 POSIX 区分大小写，且 DSH_HOME 提示按平台区分', async () => {
    expect(pathContains('/tmp/Root/DSH-Home', '/tmp/root/dsh-home/backup', 'win32')).toBe(true)
    // path.relative ignores case on a Windows machine, whatever platform is asked about.
    if (process.platform !== 'win32') {
      expect(pathContains('/tmp/Root/DSH-Home', '/tmp/root/dsh-home/backup', 'linux')).toBe(false)
      expect(pathContains('/tmp/Root/DSH-Home', '/tmp/root/dsh-home/backup', 'darwin')).toBe(false)
    }
    expect(pathContains('/tmp/Root/DSH-Home', '/tmp/Root/DSH-Home/backup', 'linux')).toBe(true)
    expect(pathContains('/tmp/Root/DSH-Home', '/tmp/Root/DSH-Home2/backup', 'win32')).toBe(false)

    const f = makeXplatFixture({ targetPlatform: 'linux', layout: 'unpacked' })
    const wrongHome = join(f.root, 'not-a-home')
    mkdirSync(wrongHome, { recursive: true })
    const badArgs = f.baseArgs.map(a => (a === f.home ? wrongHome : a))

    await expect(
      deployDesktop(['preflight', ...badArgs], { platform: 'linux', inspectProcesses: () => [], scratchRoot: f.scratch }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('DSH_HOME')
      expect(err.message).toContain('profiles/desktop')
      expect(err.message).toContain('~/.dsh')
      return true
    })

    await expect(
      deployDesktop(['preflight', ...badArgs], { platform: 'darwin', inspectProcesses: () => [], scratchRoot: f.scratch }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('DSH_HOME')
      expect(err.message).toContain('profiles/desktop')
      expect(err.message).toContain('~/.dsh')
      return true
    })

    await expect(
      deployDesktop(['preflight', ...badArgs], { platform: 'win32', inspectProcesses: () => [], scratchRoot: f.scratch }),
    ).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('DSH_HOME')
      expect(err.message).toContain('profiles\\desktop')
      expect(err.message).toContain('%USERPROFILE%\\.dsh')
      return true
    })
  })

  it('--backup-dir 对文件、符号链接、悬空符号链接、DSH_HOME/应用目录内及 symlink 逃逸仍严格拒绝且绝不创建', async () => {
    const f = makeXplatFixture({ targetPlatform: 'linux', layout: 'unpacked', createBackupDir: false })
    const withBackup = (dir: string) => f.baseArgs.map(a => (a === f.backup ? dir : a))
    const opts = { platform: 'linux' as const, inspectProcesses: () => [], scratchRoot: f.scratch }

    // 1. Existing file (not a directory) -> PATH_TYPE
    const fileTarget = join(f.root, 'not-a-dir.txt')
    writeFileSync(fileTarget, 'x')
    await expect(deployDesktop(['install', '--apply', ...withBackup(fileTarget)], opts)).rejects.toMatchObject({ code: 'PATH_TYPE' })

    // 2. Direct symlink to outside dir -> BACKUP_LOCATION
    const outsideDir = join(f.root, 'outside-real')
    mkdirSync(outsideDir, { recursive: true })
    const symToOutside = join(f.root, 'sym-backup')
    // 'junction' needs no special rights on Windows and means nothing elsewhere.
    symlinkSync(outsideDir, symToOutside, 'junction')
    await expect(deployDesktop(['install', '--apply', ...withBackup(symToOutside)], opts)).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })

    // 3. Dangling symlink -> BACKUP_LOCATION
    const danglingSym = join(f.root, 'dangling-backup')
    symlinkSync(join(f.root, 'does-not-exist-target'), danglingSym, 'junction')
    await expect(deployDesktop(['install', '--apply', ...withBackup(danglingSym)], opts)).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })

    // 4. Non-existent directory inside DSH_HOME -> BACKUP_LOCATION and never created
    const insideHome = join(f.home, 'new-backups')
    await expect(deployDesktop(['install', '--apply', ...withBackup(insideHome)], opts)).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })
    expect(existsSync(insideHome)).toBe(false)

    // 5. Non-existent directory inside appDir -> BACKUP_LOCATION and never created
    const insideApp = join(f.app, 'new-backups')
    await expect(deployDesktop(['install', '--apply', ...withBackup(insideApp)], opts)).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })
    expect(existsSync(insideApp)).toBe(false)

    // 6. Non-existent directory under a symlink pointing into DSH_HOME -> BACKUP_LOCATION and never created
    const symToHome = join(f.root, 'sym-to-home')
    symlinkSync(f.home, symToHome, 'junction')
    const escapedInsideHome = join(symToHome, 'sneaky-backups')
    await expect(deployDesktop(['install', '--apply', ...withBackup(escapedInsideHome)], opts)).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })
    expect(existsSync(join(f.home, 'sneaky-backups'))).toBe(false)

    // 7. macOS .app bundle protection even when --app-dir points to .app/Contents
    const mac = makeXplatFixture({ targetPlatform: 'darwin', layout: 'unpacked', createBackupDir: false })
    const macInsideBundle = join(mac.app, 'backup-in-bundle')
    const macArgs = mac.baseArgs
      .map(a => (a === mac.app ? mac.contentsDir : a))
      .map(a => (a === mac.backup ? macInsideBundle : a))
    await expect(
      deployDesktop(['install', '--apply', ...macArgs], { platform: 'darwin', inspectProcesses: () => [], scratchRoot: mac.scratch }),
    ).rejects.toMatchObject({ code: 'BACKUP_LOCATION' })
    expect(existsSync(macInsideBundle)).toBe(false)
  })

  it('POSIX 下 connector-dir.json 本身为符号链接时拒绝跟随覆盖', async () => {
    if (IS_WIN) return
    const f = makeXplatFixture({ targetPlatform: 'linux', layout: 'unpacked', withConnector: true })
    const fixedConnector = join(f.root, 'fixed-conn')
    const deviceDir = join(f.home, 'state', 'harness-bridge')
    mkdirSync(deviceDir, { recursive: true, mode: 0o700 })
    const victim = join(f.root, 'victim.json')
    writeFileSync(victim, '{"untouched":true}\n', 'utf8')
    const metaLink = join(deviceDir, 'connector-dir.json')
    symlinkSync(victim, metaLink)

    const res = await deployDesktop(['install', '--apply', ...f.baseArgs, '--connector-dir', fixedConnector], {
      platform: 'linux',
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
      invoke: () => {
        f.applyTargets(PLUGINS, f.version)
        return { status: 0 }
      },
    })
    expect(res.status).toBe('installed')
    expect(lstatSync(metaLink).isSymbolicLink()).toBe(true)
    expect(readJson(victim)).toEqual({ untouched: true })
  })

  it('回归复核 #1：装桥后单独升级 Smart Flash（0.6.12 → 0.6.13），再回退桥不误报 PRESERVATION 且正确还原连接器', async () => {
    const f = makeXplatFixture({
      targetPlatform: 'linux',
      layout: 'unpacked',
      version: '0.4.100',
      previous: '0.4.98',
      withConnector: true,
    })
    // 初始装有独立更高版本 Smart Flash 0.6.12 + 桥 0.4.98
    f.applyTargets([FLASH], '0.6.12')
    const fixedConnector = join(f.root, 'fixed-conn-indep')
    const cliArgs = [...f.baseArgs, '--connector-dir', fixedConnector]
    const invokeOpts = {
      platform: 'linux' as const,
      inspectProcesses: () => [],
      scratchRoot: f.scratch,
    }

    const inst = await deployDesktop(['install', '--apply', ...cliArgs], {
      ...invokeOpts,
      invoke: () => {
        f.applyTargets([BRIDGE], '0.4.100')
        return { status: 0 }
      },
    })
    expect(inst.status).toBe('installed')
    expect(inst.current).toEqual({ [FLASH]: '0.6.12', [BRIDGE]: '0.4.100' })
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.4.100')

    // 用户之后单独把 Smart Flash 从 0.6.12 升级到 0.6.13
    f.applyTargets([FLASH], '0.6.13')

    // 回退桥 0.4.100 -> 0.4.98：绝不误报 PRESERVATION，保留 Smart Flash 0.6.13，且还原 0.4.98 连接器
    const rb = await deployDesktop(['rollback', '--apply', ...cliArgs, '--upgrade-backup', inst.backup], {
      ...invokeOpts,
      invoke: () => {
        f.applyTargets([BRIDGE], '0.4.98')
        return { status: 0 }
      },
    })
    expect(rb.status).toBe('rolled-back')
    expect(rb.current).toEqual({ [FLASH]: '0.6.13', [BRIDGE]: '0.4.98' })
    expect(readFileSync(join(fixedConnector, 'dsh-bridge.mjs'), 'utf8')).toContain('0.4.98')
  })
})

describe('回归 · deploy-desktop-rc3.test.mjs (node:test)', () => {
  it('既有 deploy-desktop-rc3.test.mjs 零破坏全通过', async () => {
    const res = await runNode(['--test', RC3_TEST])
    expect(res.code, res.stdout + '\n' + res.stderr).toBe(0)
  }, 60_000)
})

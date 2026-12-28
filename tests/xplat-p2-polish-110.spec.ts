// @vitest-environment node
/**
 * W5-14 / W4-8 P2 + AUDIT-104 P2 #2 回归：
 * 1. doctor-probe.mjs 截断未闭合多词凭据整段脱敏；
 * 2. subscription-cli.ts --remembered --workspace 真实路径规范比对与手动配对提示；
 * 3. owner-device.mjs status 区分权限过宽 / 链接结构异常 / JSON 格式损坏，保持只读；
 * 4. deploy-desktop.mjs 重复 install --apply 幂等 + Linux --app-dir 布局提示 + 混合版本文案；
 * 5. build-connector.mjs 未传版本号显式写入开发标识 0.0.0-dev。
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { platform as osPlatform, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { parseSubscriptionArgs } from '../src/subscription-cli.ts'
import { readDeviceStatus } from '../src/device-maintenance.ts'
import { deviceRecordPath, saveDevice } from '../src/remembered-device.ts'

const IS_WIN = osPlatform() === 'win32'
const PROJECT = fileURLToPath(new URL('..', import.meta.url))
const OWNER_SCRIPT = join(PROJECT, 'scripts', 'owner-device.mjs')
const SUBSCRIPTION_CLI = join(PROJECT, 'src', 'subscription-cli.ts')
const BUILD_CONNECTOR = join(PROJECT, 'scripts', 'build-connector.mjs')
const TAR = IS_WIN ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
const HOST = '@deepseek-ai/dsh-desktop-host'
const FLASH = '@personal/dsh-smart-flash'
const BRIDGE = '@personal/harness-bridge'
const PLUGINS = [FLASH, BRIDGE]
const CONNECTOR_FILES = ['dsh-bridge.mjs', 'doctor.mjs', 'owner-device.mjs', 'peer-bridge.mjs']

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sanitizeStderrTail: (raw: string) => string
let createStderrTailCollector: (limit?: number) => { push(chunk: unknown): void; read(): string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let DesktopProbe: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let deployDesktop: any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let connectorMod: any

beforeAll(async () => {
  const sessionMod = await import(/* @vite-ignore */ new URL('../scripts/doctor-probe.mjs', import.meta.url).href)
  sanitizeStderrTail = sessionMod.sanitizeStderrTail
  createStderrTailCollector = sessionMod.createStderrTailCollector
  DesktopProbe = sessionMod.DesktopProbe
  const deployMod = await import(/* @vite-ignore */ new URL('../scripts/deploy-desktop.mjs', import.meta.url).href)
  deployDesktop = deployMod.deployDesktop
  connectorMod = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
})

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

function tempDir(prefix: string, base = tmpdir()): string {
  const dir = realpathSync(mkdtempSync(join(base, prefix)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function runNode(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: options.cwd ?? PROJECT, env: options.env ?? process.env, timeout: options.timeout ?? 30_000, windowsHide: true },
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

const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const pkgName = (name: string, ver: string) => `${name.slice(1).replace('/', '-')}-${ver}.tgz`

function makePluginTarball(rootDir: string, dir: string, name: string, version: string, indexContent = '') {
  const tree = join(rootDir, `pack-${name.replace(/[^a-z0-9]/gi, '-')}-${version}-${Math.random().toString(16).slice(2, 8)}`)
  const content = join(tree, 'package')
  mkdirSync(join(content, 'lib'), { recursive: true })
  const files = ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']
  for (const f of files) writeFileSync(join(content, f), f === 'lib/index.js' ? indexContent : '')
  writeJson(join(content, 'package.json'), {
    name,
    version,
    main: 'lib/index.js',
    engines: { dsh: '^0.3.0-rc.2 || ^0.4.0-rc.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  execFileSync(TAR, ['-czf', join(dir, pkgName(name, version)), '-C', tree, ...files.map(f => `package/${f}`)], { windowsHide: true })
}

function seedConnector(dir: string, tag: string) {
  mkdirSync(join(dir, 'connector'), { recursive: true })
  for (const file of CONNECTOR_FILES) writeFileSync(join(dir, 'connector', file), `#!/usr/bin/env node\n// ${file} @ ${tag}\n`, 'utf8')
}

type DeployFixtureOpts = {
  version?: string
  previous?: string | null
  installedFlash?: string | null
  installedBridge?: string | null
  withConnector?: boolean
}

function makeDeployFixture(opts: DeployFixtureOpts = {}) {
  const version = opts.version ?? '0.4.110'
  const previous = opts.previous === undefined ? '0.4.109' : opts.previous
  const root = tempDir('hb-xplat110-deploy-')
  const app = join(root, 'DeepSeek Harness')
  const resources = join(app, 'resources')
  const runtime = join(resources, 'runtime', 'primary-runtime', 'dependencies')
  const node = join(runtime, 'node', 'bin', 'node')
  const pnpm = join(runtime, 'pnpm', 'bin', 'pnpm.mjs')
  const hostModules = join(resources, 'app', 'dsh', 'node_modules')
  const cli = join(hostModules, HOST, 'lib', 'cli.js')
  const home = join(root, 'dsh-home')
  const profile = join(home, 'profiles', 'desktop')
  const modules = join(profile, 'node_modules')
  const candidate = join(root, 'candidate')
  const recovery = join(root, 'recovery')
  const backup = join(root, 'backups')
  const scratch = join(root, 'scratch')
  const store = join(root, 'pnpm-store')
  for (const d of [
    app, dirname(node), dirname(pnpm), join(hostModules, HOST, 'lib'), join(hostModules, '@deepseek-ai/dsh-base'),
    join(modules, '.pnpm'), join(store, 'v11'), candidate, recovery, backup, scratch,
  ]) mkdirSync(d, { recursive: true })
  writeFileSync(join(app, 'deepseek-harness'), 'exe-fixture')
  writeFileSync(node, 'node-fixture')
  writeFileSync(pnpm, 'pnpm-fixture')
  writeJson(join(hostModules, HOST, 'package.json'), {
    name: HOST, version: '0.4.0-rc.1', dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeJson(join(hostModules, '@deepseek-ai/dsh-base', 'package.json'), {
    name: '@deepseek-ai/dsh-base', version: '0.4.0-rc.1', dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeFileSync(cli, '// cli fixture')

  if (previous) {
    for (const name of PLUGINS) makePluginTarball(root, recovery, name, previous)
    if (opts.withConnector) seedConnector(recovery, previous)
  }
  for (const name of PLUGINS) makePluginTarball(root, candidate, name, version)
  if (opts.withConnector) seedConnector(candidate, version)

  const installedFlash = opts.installedFlash === undefined ? previous : opts.installedFlash
  const installedBridge = opts.installedBridge === undefined ? previous : opts.installedBridge
  const deps: Record<string, string> = {}
  const bundles = ['@deepseek-ai/dsh-base', HOST]
  for (const [name, installed] of [[FLASH, installedFlash], [BRIDGE, installedBridge]] as const) {
    if (!installed) continue
    deps[name] = `file:${pkgName(name, installed)}`
    bundles.push(name)
    mkdirSync(join(modules, name), { recursive: true })
    writeJson(join(modules, name, 'package.json'), { name, version: installed })
  }
  const manifestPath = join(profile, 'package.json')
  writeJson(manifestPath, { name: 'dsh-profile-desktop', private: true, dependencies: deps, dsh: { profile: { bundles } } })
  writeJson(join(modules, '.modules.yaml'), { virtualStoreDir: join(modules, '.pnpm'), storeDir: join(store, 'v11') })

  const applyTargets = (names: string[], targetVer: string | null) => {
    const m = readJson(manifestPath)
    for (const name of names) {
      if (targetVer === null) {
        delete m.dependencies[name]
        m.dsh.profile.bundles = m.dsh.profile.bundles.filter((b: string) => b !== name)
        rmSync(join(modules, name), { recursive: true, force: true })
      } else {
        m.dependencies[name] = `file:${pkgName(name, targetVer)}`
        if (!m.dsh.profile.bundles.includes(name)) m.dsh.profile.bundles.push(name)
        mkdirSync(join(modules, name), { recursive: true })
        writeJson(join(modules, name, 'package.json'), { name, version: targetVer })
      }
    }
    writeJson(manifestPath, m)
  }

  const baseArgs = [
    '--app-dir', app, '--dsh-home', home, '--version', version, '--package-dir', candidate, '--backup-dir', backup,
    ...(previous ? ['--previous-version', previous, '--recovery-dir', recovery] : []),
  ]
  return { root, app, home, profile, modules, candidate, recovery, backup, scratch, store, node, manifestPath, baseArgs, applyTargets }
}

const deployOpts = (f: ReturnType<typeof makeDeployFixture>) => ({
  platform: 'linux' as const,
  inspectProcesses: () => [],
  scratchRoot: f.scratch,
})

describe('1 · doctor-probe.mjs 未闭合多词凭据整段脱敏', () => {
  it('authorization 的 Basic/Bearer 等带空格截断写法整段遮蔽，不再漏出半截', () => {
    const cases = [
      { input: 'authorization: "Basic dXNlcjpwYXNz', secret: 'dXNlcjpwYXNz' },
      { input: 'stderr: {\\"authorization\\":\\"Basic dXNlcjpwYXNz', secret: 'dXNlcjpwYXNz' },
      { input: 'authorization: "Basic dXNlcjpwYXNz==', secret: 'dXNlcjpwYXNz' },
      { input: "authorization: 'Basic dXNlcjpwYXNz", secret: 'dXNlcjpwYXNz' },
      { input: 'authorization: "Bearer abc_def_ghijkl', secret: 'abc_def_ghijkl' },
      { input: 'x-api-key: "partone parttwo partthree', secret: 'parttwo' },
      { input: 'client_secret: "alpha beta gamma', secret: 'gamma' },
    ]
    for (const c of cases) {
      const out = sanitizeStderrTail(c.input)
      expect(out, c.input).not.toContain(c.secret)
      expect(out, c.input).toContain('<redacted>')
    }
  })

  it('保留既有边界：空白后的 key=value 诊断信息不被吞掉，闭合引号与旧用例继续通过', () => {
    const ws = sanitizeStderrTail('"access_token":"trunc_ws_secret_02 err=ECONNRESET')
    expect(ws).not.toContain('trunc_ws_secret_02')
    expect(ws).toContain('ECONNRESET')
    expect(sanitizeStderrTail('{"access_token":"trunc_eol_secret_01')).not.toContain('trunc_eol_secret_01')
    expect(sanitizeStderrTail('{"refresh_token":"trunc_comma_secret_03,status=fail')).toContain('status=fail')
    expect(sanitizeStderrTail('{"client_secret":"trunc_brace_secret_04}')).not.toContain('trunc_brace_secret_04')
    const closed = sanitizeStderrTail('password="hunter2" next=ok')
    expect(closed).not.toContain('hunter2')
    expect(closed).toContain('next=ok')
    const big = sanitizeStderrTail(`{"access_token":"${'a'.repeat(50_000)}`)
    expect(big.length).toBeLessThanOrEqual(240)
  })

  it('authorization / proxy-authorization / cookie 整段遮蔽：Digest 参数与无引号 Basic 不漏出，仅保留已知诊断字段', () => {
    const cases = [
      { input: 'authorization: "Digest username=DEMO, realm=DEMO, response=EXAMPLE', secret: 'DEMO' },
      { input: 'authorization: "Digest username=DEMO, realm=DEMO, response=EXAMPLE', secret: 'EXAMPLE' },
      { input: 'authorization: Basic EXAMPLE', secret: 'EXAMPLE' },
      { input: 'proxy-authorization: Basic PROXY_EXAMPLE', secret: 'PROXY_EXAMPLE' },
      { input: 'cookie: sid=cookie_secret_123; theme=dark', secret: 'cookie_secret_123' },
      { input: 'Authorization: Digest username="Mufasa", realm="testrealm@host.com", nonce="abc123", response="6629fae49393"', secret: '6629fae49393' },
    ]
    for (const c of cases) {
      const out = sanitizeStderrTail(c.input)
      expect(out, c.input).not.toContain(c.secret)
      expect(out, c.input).toContain('<redacted>')
    }

    expect(sanitizeStderrTail('authorization: "Digest username=DEMO, realm=DEMO, response=EXAMPLE')).toBe('authorization=<redacted>')
    expect(sanitizeStderrTail('authorization: Basic EXAMPLE')).toBe('authorization=<redacted>')

    const withErr = sanitizeStderrTail('authorization: Basic EXAMPLE err=ECONNRESET')
    expect(withErr).not.toContain('EXAMPLE')
    expect(withErr).toContain('err=ECONNRESET')
    expect(sanitizeStderrTail('authorization: "Digest username=DEMO, response=EXAMPLE status=fail'))
      .toBe('authorization=<redacted>')
    const withStatus = sanitizeStderrTail('authorization: "Digest username=DEMO, response=EXAMPLE" status=fail')
    expect(withStatus).not.toContain('DEMO')
    expect(withStatus).not.toContain('EXAMPLE')
    expect(withStatus).toContain('status=fail')
    const withCode = sanitizeStderrTail('proxy-authorization: Basic PROXY_EXAMPLE code=401')
    expect(withCode).not.toContain('PROXY_EXAMPLE')
    expect(withCode).toContain('code=401')

    const multiLine = sanitizeStderrTail('authorization: Basic LINE_SECRET\nnext line err=ECONNRESET')
    expect(multiLine).not.toContain('LINE_SECRET')
    expect(multiLine).toContain('err=ECONNRESET')
    const plainErr = sanitizeStderrTail('normal log err=ECONNRESET status=retry')
    expect(plainErr).toContain('err=ECONNRESET')
    expect(plainErr).toContain('status=retry')
  })

  it('keeps only diagnostics outside complete headers, never quoted fields or Cookie pairs', () => {
    expect(sanitizeStderrTail('Cookie: sid=EXAMPLE; status=active; session=DEMO err=ECONNRESET'))
      .toBe('Cookie=<redacted> err=ECONNRESET')
    expect(sanitizeStderrTail('Authorization: Digest username="Test status=on", realm="DEMO", response="EXAMPLE" code=401'))
      .toBe('Authorization=<redacted> code=401')
    expect(sanitizeStderrTail('Authorization: "Digest username="Test status=EXAMPLE')).toBe('Authorization=<redacted>')
    for (const key of ['status', 'code', 'err']) {
      expect(sanitizeStderrTail(`Set-Cookie: sid=DEMO;   ${key}=EXAMPLE`)).toBe('Set-Cookie=<redacted>')
      expect(sanitizeStderrTail(`Authorization: Digest username="Test ${key}=EXAMPLE`)).toBe('Authorization=<redacted>')
      expect(sanitizeStderrTail(`Authorization: Digest realm="DEMO", ${key}=EXAMPLE`)).toBe('Authorization=<redacted>')
    }
  })

  it('4096 字符左截断时丢弃开头残行，跨块超长凭据行不在末 240 字露出原值且保留诊断 err', () => {
    const secret = 'Z'.repeat(6000)
    const collector = createStderrTailCollector()
    collector.push('authorization: Basic ' + secret.slice(0, 1500))
    collector.push(secret.slice(1500, 3000))
    collector.push(secret.slice(3000) + '\nerr=ECONNRESET\n')
    const tail = sanitizeStderrTail(collector.read())
    expect(tail).not.toContain('ZZZZZZZZ')
    expect(tail).toContain('err=ECONNRESET')
    expect(tail.length).toBeLessThanOrEqual(240)

    const singleLine = createStderrTailCollector()
    singleLine.push('authorization: Basic ' + secret)
    const emptyTail = sanitizeStderrTail(singleLine.read())
    expect(emptyTail).not.toContain('ZZZZZZZZ')
    expect(emptyTail.length).toBeLessThanOrEqual(240)
  })

  it('DesktopProbe 实际采集跨 4096 块左截断超长凭据行时，错误信息不露出原凭据', async () => {
    const dir = tempDir('hb-xplat110-stderr-trunc-')
    const fakeConn = join(dir, 'dsh-bridge.mjs')
    const secret = 'Q'.repeat(6000)
    const payload = JSON.stringify('authorization: Basic ' + secret + '\nerr=ECONNRESET\n')
    writeFileSync(fakeConn, `process.stderr.write(${payload}, () => process.exit(1))\n`, 'utf8')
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
    expect(caught?.message).not.toContain('QQQQQQQQ')
    expect(caught?.message).toContain('ECONNRESET')
  })
})

describe('2 · subscription-cli --remembered --workspace 真实路径规范比对', () => {
  it('符号链接别名与真实目录双向都判定为匹配，子目录继承，不误退手动配对', () => {
    const root = tempDir('hb-xplat110-ws-')
    const project = join(root, 'real', 'project')
    const child = join(project, 'sub')
    const aliasParent = join(root, 'alias')
    mkdirSync(child, { recursive: true })
    mkdirSync(aliasParent, { recursive: true })
    const alias = join(aliasParent, 'project')
    symlinkSync(project, alias, IS_WIN ? 'junction' : 'dir')

    const fromAlias = parseSubscriptionArgs(['--remembered', '--workspace', alias], project)
    expect(fromAlias).toMatchObject({ remembered: true, workspace: alias })
    expect(fromAlias.workspaceNotice).toBeUndefined()

    const fromReal = parseSubscriptionArgs(['--workspace', project, '--remembered'], alias)
    expect(fromReal.remembered).toBe(true)
    expect(fromReal.workspaceNotice).toBeUndefined()

    const fromChild = parseSubscriptionArgs(['--remembered', '--workspace', project], child)
    expect(fromChild.remembered).toBe(true)
    expect(fromChild.workspaceNotice).toBeUndefined()
  })

  it('不匹配或无法确认时保守退回手动配对，并返回清晰提示', () => {
    const root = tempDir('hb-xplat110-ws-out-')
    const project = join(root, 'project')
    const other = join(root, 'other')
    const missing = join(root, 'missing')
    mkdirSync(project)
    mkdirSync(other)

    const wsOutside = parseSubscriptionArgs(['--remembered', '--workspace', other], project)
    expect(wsOutside.remembered).toBe(false)
    expect(wsOutside.workspaceNotice).toContain('当前目录与限定工作区不匹配')
    expect(wsOutside.workspaceNotice).toContain('已使用手动配对')

    const wsMissing = parseSubscriptionArgs(['--remembered', '--workspace', missing], project)
    expect(wsMissing.remembered).toBe(false)
    expect(wsMissing.workspaceNotice).toContain('无法确认')
    expect(wsMissing.workspaceNotice).toContain('已使用手动配对')

    // Explicit file path is not a directory -> cannot confirm -> manual pairing.
    const filePath = join(root, 'not-a-dir.txt')
    writeFileSync(filePath, 'x')
    const wsFile = parseSubscriptionArgs(['--remembered', '--workspace', filePath], project)
    expect(wsFile.remembered).toBe(false)
    expect(wsFile.workspaceNotice).toContain('已使用手动配对')
  })

  it('CLI 启动时把不匹配提示写到 stderr，不改变 MCP 启动路径', async () => {
    const root = tempDir('hb-xplat110-ws-cli-')
    const project = join(root, 'project')
    const other = join(root, 'other')
    const home = join(root, 'home')
    mkdirSync(project)
    mkdirSync(other)
    mkdirSync(home)
    const child = spawn(
      process.execPath,
      ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', SUBSCRIPTION_CLI, '--remembered', '--workspace', other],
      { cwd: project, env: { ...process.env, DSH_HOME: home, HB_LANG: 'zh' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.stdin.end()
    const code = await new Promise<number | null>((resolveCode, reject) => {
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('subscription-cli did not exit after stdin closed'))
      }, 15_000)
      child.once('error', reject)
      child.once('close', c => { clearTimeout(timer); resolveCode(c) })
    })
    expect(code).toBe(0)
    expect(stderr).toContain('当前目录与限定工作区不匹配')
    expect(stderr).toContain('已使用手动配对')
  })
})

describe('3 · owner-device status 分型提示且保持只读', () => {
  const ownerStatus = (home: string, ...extra: string[]) =>
    runNode([OWNER_SCRIPT, 'status', ...extra], { env: { ...process.env, DSH_HOME: home } })

  it.skipIf(IS_WIN)('普通文件权限过宽：给出带完整路径的 chmod 600 指引，文件保持原样', async () => {
    const home = tempDir('hb-xplat110-owner-perm-')
    const dir = join(home, 'state', 'harness-bridge')
    const device = saveDevice(dir, 'sess-perm-110', true, { replace: true })
    const recordPath = deviceRecordPath(dir)
    chmodSync(recordPath, 0o644)
    const before = readFileSync(recordPath, 'utf8')

    const st = readDeviceStatus(dir, 'linux')
    expect(st).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'permissions' })
    expect(st.hint).toContain(`chmod 600 "${recordPath}"`)
    expect(st.hint).toContain('status')

    const res = await ownerStatus(home)
    expect(res.code, res.stderr).toBe(0)
    const out = JSON.parse(res.stdout)
    expect(out).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'permissions' })
    expect(out.hint).toContain(`chmod 600 "${recordPath}"`)
    expect(res.stdout + res.stderr).not.toContain(device.id)
    expect(res.stdout + res.stderr).not.toContain(device.key.toString('base64url'))
    expect(readFileSync(recordPath, 'utf8')).toBe(before)
    expect(statSync(recordPath).mode & 0o777).toBe(0o644)
  })

  it.skipIf(IS_WIN)('符号链接/硬链接/目录联接等结构异常归为 link，不给出 chmod 600，也不自动清除', async () => {
    const home = tempDir('hb-xplat110-owner-link-')
    const dir = join(home, 'state', 'harness-bridge')
    const planted = join(home, 'planted')
    saveDevice(planted, 'sess-link-110', true, { replace: true })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    symlinkSync(deviceRecordPath(planted), deviceRecordPath(dir), 'file')

    const st = readDeviceStatus(dir, 'linux')
    expect(st).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'link' })
    expect(st.hint).toContain(deviceRecordPath(dir))
    expect(st.hint).not.toContain('chmod 600')

    const res = await ownerStatus(home)
    expect(res.code, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout)).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'link' })
    expect(lstatSync(deviceRecordPath(dir)).isSymbolicLink()).toBe(true)

    rmSync(deviceRecordPath(dir))
    linkSync(deviceRecordPath(planted), deviceRecordPath(dir))
    expect(readDeviceStatus(dir, 'linux')).toMatchObject({ unreadable: true, issue: 'link' })

    const linkDir = join(home, 'state-link')
    symlinkSync(planted, linkDir, 'dir')
    expect(readDeviceStatus(linkDir, 'linux')).toMatchObject({ unreadable: true, issue: 'link' })
  })

  it('JSON 格式损坏/字段不完整归为 corrupt，保留文件，英文提示含 forget 且无中文', async () => {
    const home = tempDir('hb-xplat110-owner-corrupt-')
    const dir = join(home, 'state', 'harness-bridge')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const recordPath = deviceRecordPath(dir)
    writeFileSync(recordPath, '{"format":1,"id":"broken', { encoding: 'utf8', mode: 0o600 })
    chmodSync(recordPath, 0o600)
    const before = readFileSync(recordPath, 'utf8')

    const st = readDeviceStatus(dir, IS_WIN ? 'win32' : 'linux')
    expect(st).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'corrupt' })
    expect(st.hint).toContain(recordPath)
    expect(st.hint).toContain('forget')
    expect(st.hint).not.toContain('chmod 600')

    const res = await ownerStatus(home)
    expect(res.code, res.stderr).toBe(0)
    const out = JSON.parse(res.stdout)
    expect(out).toMatchObject({ remembered: false, allowSend: false, unreadable: true, issue: 'corrupt' })
    expect(out.hint).toContain('forget')
    expect(readFileSync(recordPath, 'utf8')).toBe(before)

    writeFileSync(recordPath, JSON.stringify({ format: 1, id: 'x' }), { encoding: 'utf8', mode: 0o600 })
    chmodSync(recordPath, 0o600)
    expect(readDeviceStatus(dir, IS_WIN ? 'win32' : 'linux')).toMatchObject({ unreadable: true, issue: 'corrupt' })

    const resEn = await ownerStatus(home, '--lang', 'en')
    expect(resEn.code, resEn.stderr).toBe(0)
    const outEn = JSON.parse(resEn.stdout)
    expect(outEn.issue).toBe('corrupt')
    expect(outEn.hint).toContain('forget')
    expect(outEn.hint).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

describe('4a · deploy-desktop 重复 install --apply 幂等', () => {
  it('已完成升级再次执行直接返回已安装与原备份，不新建基线、不重跑原生 CLI；连接器缺失仅补同步连接器', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109', withConnector: true })
    const fixedConnector = join(f.root, 'fixed-connector')
    const args = [...f.baseArgs, '--connector-dir', fixedConnector]
    let invokeCount = 0

    const first = await deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        f.applyTargets(PLUGINS, '0.4.110')
        return { status: 0 }
      },
    })
    expect(first).toMatchObject({ status: 'installed', version: '0.4.110', backup: expect.any(String) })
    expect(invokeCount).toBe(1)
    const backupDirs = () => readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))
    expect(backupDirs()).toHaveLength(1)
    for (const file of CONNECTOR_FILES) expect(readFileSync(join(fixedConnector, file), 'utf8')).toContain('@ 0.4.110')

    const second = await deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        return { status: 0 }
      },
    })
    expect(second).toMatchObject({
      status: 'installed',
      version: '0.4.110',
      backup: first.backup,
      alreadyInstalled: true,
      connectorDir: fixedConnector,
    })
    expect(second.current).toEqual({ [FLASH]: '0.4.110', [BRIDGE]: '0.4.110' })
    expect(invokeCount).toBe(1)
    expect(backupDirs()).toHaveLength(1)
    expect(second.t3Config.mcpServers['dsh-bridge'].args).toEqual([join(fixedConnector, 'dsh-bridge.mjs')])

    const rollbackArgs = args.filter(a => a !== '--package-dir' && a !== f.candidate)
    const rollbackPre = await deployDesktop(['rollback', ...rollbackArgs], deployOpts(f))
    expect(rollbackPre).toMatchObject({ status: 'preflight-ok', action: 'rollback', upgradeBackup: first.backup })

    rmSync(join(fixedConnector, 'doctor.mjs'))
    const third = await deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        return { status: 0 }
      },
    })
    expect(third).toMatchObject({ status: 'installed', backup: first.backup, alreadyInstalled: true })
    expect(invokeCount).toBe(1)
    expect(backupDirs()).toHaveLength(1)
    expect(readFileSync(join(fixedConnector, 'doctor.mjs'), 'utf8')).toContain('@ 0.4.110')
  })

  it('同版本号修改 lib/index.js 重打 tgz 后重跑 install --apply：绝不误跳已安装，不新建基线且原回退基线完好', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109' })
    let invokeCount = 0
    const first = await deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        f.applyTargets(PLUGINS, '0.4.110')
        return { status: 0 }
      },
    })
    expect(first).toMatchObject({ status: 'installed', version: '0.4.110' })
    expect(invokeCount).toBe(1)
    const installedReceipt = readJson(join(first.backup, 'upgrade-installed.json'))
    expect(installedReceipt.installedPackages).toHaveLength(2)
    expect(installedReceipt.installedPackages).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: FLASH, version: '0.4.110', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      expect.objectContaining({ name: BRIDGE, version: '0.4.110', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]))
    const originalBridgeDigest = installedReceipt.installedPackages.find((row: { name: string }) => row.name === BRIDGE).sha256
    const baselineBefore = readFileSync(join(first.backup, 'upgrade-baseline.json'), 'utf8')
    const backupDirs = () => readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))
    expect(backupDirs()).toHaveLength(1)

    // 同版本号换掉桥插件 lib/index.js 并重打 tgz 后重跑：不能当成已安装跳过，也不能新建基线。
    makePluginTarball(f.root, f.candidate, BRIDGE, '0.4.110', 'export const build = "same-version-repacked"')
    await expect(deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        return { status: 0 }
      },
    })).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PACKAGE_MISMATCH')
      expect(err.message).toContain('核实')
      expect(err.message).toContain('版本号')
      expect(err.message).toContain('--upgrade-backup')
      return true
    })
    expect(invokeCount).toBe(1)
    expect(backupDirs()).toHaveLength(1)
    expect(readFileSync(join(first.backup, 'upgrade-baseline.json'), 'utf8')).toBe(baselineBefore)
    expect(existsSync(join(first.backup, 'upgrade-pending.json'))).toBe(false)
    expect(readJson(join(first.backup, 'upgrade-installed.json')).installedPackages
      .find((row: { name: string }) => row.name === BRIDGE).sha256).toBe(originalBridgeDigest)

    const rollbackArgs = f.baseArgs.filter(a => a !== '--package-dir' && a !== f.candidate)
    const rollbackPre = await deployDesktop(['rollback', ...rollbackArgs], deployOpts(f))
    expect(rollbackPre).toMatchObject({ status: 'preflight-ok', action: 'rollback', upgradeBackup: first.backup })
  })

  it('旧完成回执没有包摘要时拒绝返回已安装，保留原回退基线', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109' })
    let invokeCount = 0
    const first = await deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        f.applyTargets(PLUGINS, '0.4.110')
        return { status: 0 }
      },
    })
    expect(first).toMatchObject({ status: 'installed' })
    const receiptPath = join(first.backup, 'upgrade-installed.json')
    const legacyReceipt = readJson(receiptPath)
    delete legacyReceipt.installedPackages
    writeJson(receiptPath, legacyReceipt)
    const baselineBefore = readFileSync(join(first.backup, 'upgrade-baseline.json'), 'utf8')
    const backupDirs = () => readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))

    await expect(deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        return { status: 0 }
      },
    })).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('RECEIPT_UNVERIFIED')
      expect(err.message).toContain('核实')
      expect(err.message).toContain('版本号')
      return true
    })
    expect(invokeCount).toBe(1)
    expect(backupDirs()).toHaveLength(1)
    expect(readFileSync(join(first.backup, 'upgrade-baseline.json'), 'utf8')).toBe(baselineBefore)
  })

  it('仅续装连接器路径也核对候选摘要：同版本换包后拒绝跳过插件安装、不改连接器并保留原基线', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109', withConnector: true })
    const fixedConnector = join(f.root, 'fixed-connector')
    const args = [...f.baseArgs, '--connector-dir', fixedConnector]
    let invokeCount = 0
    await expect(deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        f.applyTargets(PLUGINS, '0.4.110')
        return { status: 0 }
      },
      step: (name: string) => { if (name === 'connector:stage:dsh-bridge.mjs') throw new Error('SIMULATED_CONNECTOR_FAILURE') },
    })).rejects.toThrow('SIMULATED_CONNECTOR_FAILURE')
    expect(invokeCount).toBe(1)
    const backupDirs = readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))
    expect(backupDirs).toHaveLength(1)
    const backup = join(f.backup, backupDirs[0])
    const pending = readJson(join(backup, 'upgrade-pending.json'))
    expect(pending).toMatchObject({ action: 'install', phase: 'connector' })
    expect(pending.installedPackages).toHaveLength(2)
    expect(readJson(join(backup, 'upgrade-installed.json')).installedPackages).toHaveLength(2)
    const baselineBefore = readFileSync(join(backup, 'upgrade-baseline.json'), 'utf8')

    makePluginTarball(f.root, f.candidate, BRIDGE, '0.4.110', 'export const build = "changed-before-connector-only-retry"')
    await expect(deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => {
        invokeCount++
        return { status: 0 }
      },
    })).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PACKAGE_MISMATCH')
      expect(err.message).toContain('核实')
      return true
    })
    expect(invokeCount).toBe(1)
    expect(existsSync(join(fixedConnector, 'dsh-bridge.mjs'))).toBe(false)
    expect(readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))).toHaveLength(1)
    expect(readFileSync(join(backup, 'upgrade-baseline.json'), 'utf8')).toBe(baselineBefore)
    expect(existsSync(join(backup, 'upgrade-pending.json'))).toBe(true)
  })

  it('rollback 续装仅接受原恢复包摘要，拒绝同版本换包和旧待办，原包可原地完成', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109', withConnector: true })
    const fixed = join(f.root, 'fixed-connector')
    const args = [...f.baseArgs, '--connector-dir', fixed]
    const installed = await deployDesktop(['install', '--apply', ...args], {
      ...deployOpts(f),
      invoke: () => { f.applyTargets(PLUGINS, '0.4.110'); return { status: 0 } },
    })
    const rollback = ['rollback', '--apply', ...args.filter(a => a !== '--package-dir' && a !== f.candidate),
      '--upgrade-backup', installed.backup]
    const pending = join(installed.backup, 'upgrade-pending.json')
    const baseline = join(installed.backup, 'upgrade-baseline.json')
    const before = readFileSync(baseline, 'utf8')
    const connector = join(fixed, 'dsh-bridge.mjs')
    const installedText = readFileSync(connector, 'utf8')
    await expect(deployDesktop(rollback, {
      ...deployOpts(f),
      invoke: () => { f.applyTargets(PLUGINS, '0.4.109'); return { status: 0 } },
      step: (name: string) => { if (name === 'connector:stage:dsh-bridge.mjs') throw new Error('INTERRUPTED') },
    })).rejects.toThrow('INTERRUPTED')
    const receipt = readJson(pending)
    expect(receipt).toMatchObject({ action: 'rollback', phase: 'connector' })
    expect(receipt.installedPackages).toHaveLength(2)
    const pkg = join(f.recovery, pkgName(BRIDGE, '0.4.109'))
    const original = readFileSync(pkg)
    let invokes = 0
    const retry = () => deployDesktop(rollback, {
      ...deployOpts(f),
      invoke: () => { invokes++; throw new Error('unexpected plugin switch') },
    })
    makePluginTarball(f.root, f.recovery, BRIDGE, '0.4.109', 'export const build = "replacement"')
    await expect(retry()).rejects.toMatchObject({ code: 'PACKAGE_MISMATCH' })
    expect(readJson(pending)).toEqual(receipt)
    expect(readFileSync(connector, 'utf8')).toBe(installedText)
    writeFileSync(pkg, original)
    writeJson(pending, { ...receipt, installedPackages: undefined })
    await expect(retry()).rejects.toMatchObject({ code: 'RECEIPT_UNVERIFIED' })
    expect(readFileSync(baseline, 'utf8')).toBe(before)
    expect(readFileSync(connector, 'utf8')).toBe(installedText)
    writeJson(pending, receipt)
    await expect(retry()).resolves.toMatchObject({ status: 'rolled-back' })
    expect(invokes).toBe(0)
    expect(readFileSync(connector, 'utf8')).toContain('0.4.109')
    expect(existsSync(pending)).toBe(false)
  })

  it('存在多份有效升级前记录时不自动猜测：重新 install --apply 拒绝并提示 --upgrade-backup', async () => {
    const f = makeDeployFixture({ version: '0.4.110', previous: '0.4.109' })
    const first = await deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        f.applyTargets(PLUGINS, '0.4.110')
        return { status: 0 }
      },
    })
    const duplicate = join(f.backup, 'dsh-desktop-upgrade-duplicate')
    mkdirSync(duplicate)
    for (const name of readdirSync(first.backup)) copyFileSync(join(first.backup, name), join(duplicate, name))
    let invokes = 0
    await expect(deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        invokes++
        return { status: 0 }
      },
    })).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('UPGRADE_BACKUP_AMBIGUOUS')
      expect(err.message).toContain('--upgrade-backup')
      return true
    })
    expect(invokes).toBe(0)
    expect(readdirSync(f.backup).filter(n => n.startsWith('dsh-desktop-upgrade-'))).toHaveLength(2)
  })
})

describe('4b · deploy-desktop Linux --app-dir 预检布局提示', () => {
  it('传原始 AppImage 文件（非目录）与缺少资源的目录时，报错包含所需相对目录结构及 AppImage/deb/tarball 指引', async () => {
    const f = makeDeployFixture()
    const fakeAppImage = join(f.root, 'DeepSeek-Harness-0.4.110.AppImage')
    writeFileSync(fakeAppImage, 'not a directory')
    const argsWith = (appDir: string) => f.baseArgs.map(a => (a === f.app ? appDir : a))
    const checkHint = (message: string) => {
      expect(message).toContain('deepseek-harness')
      expect(message).toContain('DeepSeek Harness')
      expect(message).toContain('resources/')
      expect(message).toContain('app.asar 或 app/dsh/')
      expect(message).toContain('runtime/primary-runtime/dependencies/node/bin/node')
      expect(message).toContain('runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
      expect(message).toContain('AppImage')
      expect(message).toContain('squashfs-root')
      expect(message).toContain('deb')
      expect(message).toContain('tarball')
    }
    await expect(deployDesktop(['preflight', ...argsWith(fakeAppImage)], deployOpts(f))).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PATH_TYPE')
      checkHint(err.message ?? '')
      return true
    })
    const emptyDir = join(f.root, 'empty-app')
    mkdirSync(emptyDir)
    await expect(deployDesktop(['preflight', ...argsWith(emptyDir)], deployOpts(f))).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('PATH_MISSING')
      checkHint(err.message ?? '')
      return true
    })
  })
})

describe('4c · deploy-desktop 混合版本预检文案（仅更新 Bridge、保留独立 Smart Flash）', () => {
  it('预检单独列出仅更新 Bridge 与保留的独立 Smart Flash 0.6.14，旧桥版本 0.4.102 单独列出', async () => {
    const f = makeDeployFixture({ version: '0.4.104', previous: '0.4.102', installedFlash: '0.6.14', installedBridge: '0.4.102' })
    const pre = await deployDesktop(['preflight', ...f.baseArgs], deployOpts(f))
    expect(pre).toMatchObject({
      status: 'preflight-ok',
      action: 'install',
      version: '0.4.104',
      previousVersion: '0.4.102',
      current: { [FLASH]: '0.6.14', [BRIDGE]: '0.4.102' },
    })
    expect(pre.updateScope).toMatchObject({
      mode: 'bridge-only',
      bridge: { installed: '0.4.102', target: '0.4.104' },
      preservedFlash: '0.6.14',
    })
    expect(pre.updateScope.summary).toContain('仅更新 Bridge')
    expect(pre.updateScope.summary).toContain('保留独立 Smart Flash 0.6.14')
    expect(pre.updateScope.summary).toContain('0.4.102')
    expect(pre.updateScope.summary).not.toContain('双插件')
  })

  it('旧桥版本填错时 BASELINE 文案区分独立 Smart Flash 与实际桥版本，不再要求双插件同版', async () => {
    const f = makeDeployFixture({ version: '0.4.104', previous: '0.4.102', installedFlash: '0.6.14', installedBridge: '0.4.102' })
    const wrongArgs = f.baseArgs.map(a => (a === '0.4.102' ? '0.4.101' : a))
    await expect(deployDesktop(['preflight', ...wrongArgs], deployOpts(f))).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('BASELINE')
      expect(err.message).toContain('独立 Smart Flash 0.6.14')
      expect(err.message).toContain('仅更新 Bridge')
      expect(err.message).toContain('Bridge 实际为 0.4.102')
      expect(err.message).toContain('--previous-version 改为 0.4.102')
      expect(err.message).not.toContain('双插件')
      return true
    })
    const flashAsPrev = f.baseArgs.map(a => (a === '0.4.102' ? '0.6.14' : a))
    await expect(deployDesktop(['preflight', ...flashAsPrev], deployOpts(f))).rejects.toSatisfy((err: { code?: string; message?: string }) => {
      expect(err.code).toBe('VERSION')
      expect(err.message).toContain('Bridge')
      expect(err.message).toContain('Smart Flash')
      return true
    })
  })

  it('混合版本可实际完成安装与回退，保留 Smart Flash 0.6.14 并只切换 Bridge', async () => {
    const f = makeDeployFixture({ version: '0.4.104', previous: '0.4.102', installedFlash: '0.6.14', installedBridge: '0.4.102' })
    const inst = await deployDesktop(['install', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        f.applyTargets([BRIDGE], '0.4.104')
        return { status: 0 }
      },
    })
    expect(inst).toMatchObject({
      status: 'installed',
      current: { [FLASH]: '0.6.14', [BRIDGE]: '0.4.104' },
    })
    expect(inst.updateScope).toMatchObject({ mode: 'bridge-only', preservedFlash: '0.6.14' })
    const rb = await deployDesktop(['rollback', '--apply', ...f.baseArgs], {
      ...deployOpts(f),
      invoke: () => {
        f.applyTargets([BRIDGE], '0.4.102')
        return { status: 0 }
      },
    })
    expect(rb).toMatchObject({
      status: 'rolled-back',
      current: { [FLASH]: '0.6.14', [BRIDGE]: '0.4.102' },
    })
  })
})

describe('5 · build-connector 未传版本号显式开发标识', () => {
  it('未传版本直接构建写入 0.0.0-dev、给出 DEV_VERSION 警告；--release 缺版本被拒', async () => {
    expect(connectorMod.DEV_VERSION).toBe('0.0.0-dev')
    const work = tempDir('hb-xplat110-conn-')
    const out = join(work, 'out')
    const res = await runNode([BUILD_CONNECTOR, '--out', out])
    expect(res.code, res.stderr).toBe(0)
    expect(res.stderr).toContain('0.0.0-dev')
    expect(res.stderr).toContain('DEV_VERSION')
    expect(res.stdout).toContain('dsh-bridge.mjs')
    for (const file of CONNECTOR_FILES) expect(existsSync(join(out, file))).toBe(true)
    expect(readFileSync(join(out, 'doctor.mjs'), 'utf8')).toContain('0.0.0-dev')
    expect(readFileSync(join(out, 'dsh-bridge.mjs'), 'utf8')).toContain('0.0.0-dev')

    const relOut = join(work, 'rel')
    const rel = await runNode([BUILD_CONNECTOR, '--release', '--out', relOut])
    expect(rel.code).not.toBe(0)
    expect(rel.stderr).toContain('VERSION')
    expect(existsSync(relOut)).toBe(false)

    const explicitOut = join(work, 'explicit')
    const explicit = await connectorMod.buildConnector({ version: '0.4.110', out: explicitOut })
    expect(explicit.version).toBe('0.4.110')
    expect(explicit.findings.warnings.join('\n')).not.toContain('DEV_VERSION')
    expect(readFileSync(join(explicitOut, 'dsh-bridge.mjs'), 'utf8')).toContain('0.4.110')
    expect(readFileSync(join(explicitOut, 'dsh-bridge.mjs'), 'utf8')).not.toContain('0.0.0-dev')
  }, 60_000)
})

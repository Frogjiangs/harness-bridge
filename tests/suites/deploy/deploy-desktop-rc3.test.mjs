import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { deployDesktop } from '../../../scripts/deploy-desktop.mjs'

const host = '@deepseek-ai/dsh-desktop-host'
const flash = '@personal/dsh-smart-flash'
const bridge = '@personal/harness-bridge'
const plugins = [flash, bridge]
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
const pkg = (name, version) => `${name.slice(1).replace('/', '-')}-${version}.tgz`
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const read = path => JSON.parse(readFileSync(path, 'utf8'))

/** Build a real Electron ASAR archive containing the given relative path -> Buffer entries. */
function buildAsar(fileMap) {
  const root = { files: {} }
  const chunks = []
  let offset = 0
  for (const [relPath, content] of Object.entries(fileMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const parts = relPath.split('/').filter(Boolean)
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      node.files[parts[i]] ??= { files: {} }
      node = node.files[parts[i]]
    }
    node.files[parts.at(-1)] = { size: buf.length, offset: String(offset) }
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

function makeTarball(root, dir, name, version, dshEngine) {
  const tree = join(root, `pack-${name.replace(/[^a-z0-9]/gi, '-')}-${version}`)
  const content = join(tree, 'package')
  mkdirSync(join(content, 'lib'), { recursive: true })
  const files = ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']
  for (const f of files) writeFileSync(join(content, f), '')
  json(join(content, 'package.json'), {
    name, version, main: 'lib/index.js', engines: { dsh: dshEngine }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  execFileSync(tar, ['-czf', join(dir, pkg(name, version)), '-C', tree, ...files.map(f => `package/${f}`)])
}

function makeFixture(t, { dshVersion, layout = 'asar', candidateEngine = '^0.3.0-rc.2', previous = null, recoveryEngine = '0.3.0-rc.2' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-rc3-deploy-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 2 }))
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
  for (const f of [exe, node, pnpm]) writeFileSync(f, 'fixture')
  const hostManifest = JSON.stringify({ name: host, version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const baseManifest = JSON.stringify({ name: '@deepseek-ai/dsh-base', version: dshVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  let expectedCli
  if (layout === 'asar') {
    const asar = join(app, 'resources', 'app.asar')
    writeFileSync(asar, buildAsar({
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json': hostManifest,
      'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js': '// cli fixture',
      'dsh/node_modules/@deepseek-ai/dsh-base/package.json': baseManifest,
    }))
    expectedCli = join(asar, 'dsh', 'node_modules', host, 'lib', 'cli.js')
  } else {
    const nm = join(app, 'resources', 'app', 'dsh', 'node_modules')
    mkdirSync(join(nm, host, 'lib'), { recursive: true })
    mkdirSync(join(nm, '@deepseek-ai/dsh-base'), { recursive: true })
    writeFileSync(join(nm, host, 'package.json'), hostManifest)
    expectedCli = join(nm, host, 'lib', 'cli.js')
    writeFileSync(expectedCli, '// cli fixture')
    writeFileSync(join(nm, '@deepseek-ai/dsh-base', 'package.json'), baseManifest)
  }
  const version = '0.2.22'
  for (const name of plugins) {
    makeTarball(root, candidate, name, version, candidateEngine)
    if (previous) {
      makeTarball(root, recovery, name, previous, recoveryEngine)
      mkdirSync(join(modules, name), { recursive: true })
      json(join(modules, name, 'package.json'), { name, version: previous })
    }
  }
  const manifest = join(profile, 'package.json')
  json(manifest, {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: previous ? { [flash]: `file:old-${previous}.tgz`, [bridge]: `file:old-${previous}.tgz` } : {},
    dsh: { profile: { bundles: previous ? ['@deepseek-ai/dsh-base', host, flash, bridge] : ['@deepseek-ai/dsh-base', host] } },
  })
  json(join(modules, '.modules.yaml'), { virtualStoreDir: join(modules, '.pnpm'), storeDir: join(store, 'v11') })
  const args = [
    '--app-dir', app, '--dsh-home', home, '--version', version, '--package-dir', candidate, '--backup-dir', backup,
    ...(previous ? ['--previous-version', previous, '--recovery-dir', recovery] : []),
  ]
  const run = (modeArgs, hooks = {}) => deployDesktop([...modeArgs, ...args], {
    inspectProcesses: () => [],
    scratchRoot: scratch,
    invoke: () => assert.fail('preflight must not invoke CLI'),
    ...hooks,
  })
  return { run, exe, node, expectedCli, manifest, modules, store, version, candidate }
}

/** What a successful `dsh plugin add` leaves behind: both plugins at the candidate version. */
function fakeAdd(f) {
  const updated = read(f.manifest)
  for (const name of plugins) {
    updated.dependencies[name] = 'file:' + pkg(name, f.version)
    if (!updated.dsh.profile.bundles.includes(name)) updated.dsh.profile.bundles.push(name)
    mkdirSync(join(f.modules, name), { recursive: true })
    json(join(f.modules, name, 'package.json'), { name, version: f.version })
  }
  json(f.manifest, updated)
}

test('deploy-desktop supports DSH 0.3.0-rc.3 packaged as resources/app.asar and invokes Electron with ELECTRON_RUN_AS_NODE=1', async t => {
  const f = makeFixture(t, { dshVersion: '0.3.0-rc.3', layout: 'asar', candidateEngine: '^0.3.0-rc.2' })
  const pre = await f.run(['preflight'])
  assert.equal(pre.status, 'preflight-ok')
  const res = await f.run(['install', '--apply'], {
    invoke: (bin, argv, options) => {
      assert.equal(bin, f.exe)
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
      assert.equal(argv[0], '--expose-internals')
      assert.equal(argv[1], f.expectedCli)
      fakeAdd(f)
      return { status: 0 }
    },
  })
  assert.equal(res.status, 'installed')
  assert.deepEqual(res.current, { [flash]: f.version, [bridge]: f.version })
})

test('deploy-desktop rejects rc.2-only plugin packages when targeting DSH 0.3.0-rc.3', async t => {
  const f = makeFixture(t, { dshVersion: '0.3.0-rc.3', layout: 'asar', candidateEngine: '0.3.0-rc.2' })
  await assert.rejects(() => f.run(['preflight']), { code: 'PACKAGE_INVALID' })
})

test('deploy-desktop accepts DSH 0.4.0-rc.1 with a package for both lines, and refuses a 0.3-only package there', async t => {
  const both = makeFixture(t, { dshVersion: '0.4.0-rc.1', layout: 'asar', candidateEngine: '^0.3.0-rc.2 || ^0.4.0-rc.1' })
  assert.equal((await both.run(['preflight'])).status, 'preflight-ok')
  const old = makeFixture(t, { dshVersion: '0.4.0-rc.1', layout: 'asar', candidateEngine: '^0.3.0-rc.2' })
  await assert.rejects(() => old.run(['preflight']), { code: 'PACKAGE_INVALID' })
})

test('deploy-desktop supports DSH 0.3.0-rc.2 (unpacked) with ^0.3.0-rc.2 candidate and rc.2 recovery', async t => {
  const f = makeFixture(t, { dshVersion: '0.3.0-rc.2', layout: 'unpacked', candidateEngine: '^0.3.0-rc.2', previous: '0.2.21', recoveryEngine: '0.3.0-rc.2' })
  const pre = await f.run(['preflight'])
  assert.equal(pre.status, 'preflight-ok')
})

test('deploy-desktop still rejects unsupported DSH 0.3.0-rc.1 and 0.5.0-rc.1 hosts', async t => {
  const old = makeFixture(t, { dshVersion: '0.3.0-rc.1', layout: 'asar' })
  await assert.rejects(() => old.run(['preflight']), { code: 'HOST_VERSION' })
  const nextMinor = makeFixture(t, { dshVersion: '0.5.0-rc.1', layout: 'asar' })
  await assert.rejects(() => nextMinor.run(['preflight']), { code: 'HOST_VERSION' })
})

test('deploy-desktop upgrades an rc.2-era install after DSH moved to 0.3.0-rc.3, but never rolls back into rc.2-only packages there', async t => {
  const f = makeFixture(t, { dshVersion: '0.3.0-rc.3', layout: 'asar', previous: '0.2.21', recoveryEngine: '0.3.0-rc.2' })
  const pre = await f.run(['preflight'])
  assert.equal(pre.status, 'preflight-ok')
  // The recovery pair only runs on rc.2; the report says so before anything changes.
  assert.equal(pre.recoveryRequiresDsh, '0.3.0-rc.2')
  const res = await f.run(['install', '--apply'], { invoke: () => { fakeAdd(f); return { status: 0 } } })
  assert.equal(res.status, 'installed')
  await assert.rejects(() => f.run(['rollback']),
    e => e.code === 'PACKAGE_INVALID' && e.message.includes('仅支持 DSH 0.3.0-rc.2') && e.message.includes('0.3.0-rc.3'))
})

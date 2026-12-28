import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nativeAdd, nativeRemove } from './fault-child.mjs'

// DEPLOY_UNDER_TEST points the seamless cases at another copy (e.g. the pre-fix snapshot) to show them red.
const script = process.env.DEPLOY_UNDER_TEST ?? fileURLToPath(new URL('../../../scripts/deploy-desktop.mjs', import.meta.url))
const { deployDesktop } = await import(pathToFileURL(script).href)
const child = fileURLToPath(new URL('./fault-child.mjs', import.meta.url))
const host = '@deepseek-ai/dsh-desktop-host'
const flash = '@personal/dsh-smart-flash'
const bridge = '@personal/harness-bridge'
const purge = '@example/purge'
const translate = '@deepseek-ai/dsh-translate'
const plugins = [flash, bridge]
const others = [purge, translate, ...Array.from({ length: 8 }, (_, i) => `@thirdparty/layer-${i + 1}`)]
const rc = '0.3.0-rc.2'
const [previous, version] = ['0.2.15', '0.2.16']
const tar = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe')
const pkg = (name, v) => `${name.slice(1).replace('/', '-')}-${v}.tgz`
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const allAt = v => ({ [flash]: v, [bridge]: v })
const baselines = dir => readdirSync(dir).filter(name => name.startsWith('dsh-desktop-upgrade-'))

function pack(root, dir, name, v) {
  const tree = join(root, `pack ${name.split('/')[1]} ${v}`), content = join(tree, 'package')
  const files = ['LICENSE', 'README.md', 'cordis.patch.yml', 'lib/client.js', 'lib/index.js', 'package.json']
  mkdirSync(join(content, 'lib'), { recursive: true })
  for (const file of files) writeFileSync(join(content, file), '')
  json(join(content, 'package.json'), { name, version: v, main: 'lib/index.js', engines: { dsh: rc }, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  execFileSync(tar, ['-czf', join(dir, pkg(name, v)), '-C', tree, ...files.map(f => `package/${f}`)])
}

// DSH_HOME sits outside any default location, under a path with spaces and Chinese.
function fixture(t, { nest = '', fresh = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'h08 升级 故障-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 2 }))
  const base = nest ? join(root, nest) : root
  const app = join(base, 'Program Files', 'DeepSeek Harness'), home = join(base, '非默认 DSH_HOME')
  const candidate = join(base, '候选 包'), recovery = join(base, '恢复 包'), backup = join(base, '外部 备份'), scratch = join(root, 'scratch')
  const store = join(base, 'pnpm store'), profile = join(home, 'profiles', 'desktop'), modules = join(profile, 'node_modules')
  const nativeModules = join(app, 'resources/app/dsh/node_modules')
  const runtime = join(app, 'resources/runtime/primary-runtime/dependencies')
  const cli = join(nativeModules, host, 'lib/cli.js')
  const files = [join(app, 'DeepSeek Harness.exe'), join(runtime, 'node/bin/node.exe'), join(runtime, 'pnpm/bin/pnpm.mjs'), cli]
  for (const dir of [candidate, ...(fresh ? [] : [recovery]), backup, scratch, join(modules, '.pnpm'), join(store, 'v11'), ...files.map(f => join(f, '..'))]) mkdirSync(dir, { recursive: true })
  for (const file of files) writeFileSync(file, 'fixture; never executed')
  const layer = (dir, name, v) => { mkdirSync(join(dir, name), { recursive: true }); json(join(dir, name, 'package.json'), { name, version: v, dsh: { bundle: { patch: './cordis.patch.yml' } } }) }
  layer(nativeModules, host, rc)
  others.forEach((name, i) => layer(modules, name, `1.${i}.0`))
  for (const name of plugins) {
    pack(root, candidate, name, version)
    if (!fresh) {
      pack(root, recovery, name, previous)
      mkdirSync(join(modules, name), { recursive: true })
      json(join(modules, name, 'package.json'), { name, version: previous })
    }
  }
  const manifest = join(profile, 'package.json'), lockfile = join(profile, 'pnpm-lock.yaml')
  const otherDeps = Object.fromEntries(others.map((name, i) => [name, `1.${i}.0`]))
  // Hand edits before the upgrade: a user field, custom order with all 11 non-target plugins preserved.
  json(manifest, fresh ? {
    name: 'user-renamed-profile', userNote: '用户手工加的字段',
    dependencies: otherDeps,
    dsh: { profile: { bundles: [host, translate, purge, ...others.slice(2)] } },
  } : {
    name: 'user-renamed-profile', userNote: '用户手工加的字段',
    dependencies: { [flash]: `file:${pkg(flash, previous)}`, [bridge]: `file:${pkg(bridge, previous)}`, ...otherDeps },
    dsh: { profile: { bundles: [host, translate, flash, purge, ...others.slice(2, 6), bridge, ...others.slice(6)] } },
  })
  writeFileSync(lockfile, 'original lockfile\n')
  json(join(modules, '.modules.yaml'), { virtualStoreDir: join(modules, '.pnpm'), storeDir: join(store, 'v11') })
  const user = [join(profile, 'cordis.patch.yml'), join(home, 'sessions', 'session-1.jsonl'), join(home, 'state', 'harness-bridge', 'jobs.sqlite')]
  for (const file of user) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, `user data ${file.length}\n`) }
  const common = fresh
    ? ['--app-dir', app, '--dsh-home', home, '--backup-dir', backup]
    : ['--app-dir', app, '--dsh-home', home, '--previous-version', previous, '--recovery-dir', recovery, '--backup-dir', backup]
  const install = ['install', '--apply', '--version', version, '--package-dir', candidate, ...common]
  const rollback = ['rollback', '--apply', '--version', version, ...common]
  const f = { root, backup, scratch, modules, manifest, lockfile, plugins, install, rollback, user, profile, fresh, cli, store }
  f.original = { manifest: readFileSync(manifest), user: user.map(p => readFileSync(p)), others: others.map(name => read(join(modules, name, 'package.json'))) }
  f.deploy = (argv, hooks = {}) => deployDesktop(argv, { inspectProcesses: () => [], scratchRoot: scratch,
    invoke: (_bin, nativeArgs, options) => {
      if (nativeArgs[5] === 'remove') {
        assert.deepEqual(nativeArgs.slice(0, 6), ['--expose-internals', cli, 'plugin', '--profile', 'desktop', 'remove'])
        assert.equal(nativeArgs.at(-1), `--store-dir=${store}`)
        assert.deepEqual([options.env.pnpm_config_offline, options.env.pnpm_config_ignore_scripts], ['true', 'true'])
        const requested = nativeArgs.slice(6, -1)
        assert.ok(requested.length > 0 && requested.every(name => plugins.includes(name)))
        nativeRemove(f, requested)
      } else {
        nativeAdd(f, argv[0] === 'rollback' ? previous : version)
      }
      return { status: 0 }
    }, ...hooks })
  f.crash = (argv, crashAt, native = {}) => {
    const config = join(root, `crash-${crashAt}.json`)
    json(config, { module: script, argv, crashAt, native, fixture: { scratch, manifest, lockfile, modules, plugins } })
    try { execFileSync(process.execPath, [child, config], { windowsHide: true, stdio: 'pipe' }) }
    catch (e) { assert.equal(e.status, 137, `child should die at ${crashAt}: ${e.stderr}`); return }
    assert.fail(`step ${crashAt} was never reached`)
  }
  return f
}

// Others' order, enablement and versions, user data, and a single untouched original baseline.
function assertIntact(f, expected, { extraBundles = [], expectedBaselines = 1 } = {}) {
  const now = read(f.manifest)
  const before = JSON.parse(f.original.manifest)
  assert.deepEqual(now.dsh.profile.bundles.filter(n => !plugins.includes(n) && !extraBundles.includes(n)),
    before.dsh.profile.bundles.filter(n => !plugins.includes(n)))
  if (expected === null) {
    for (const name of plugins) {
      assert.equal(now.dsh.profile.bundles.includes(name), false, `${name} removed from bundles`)
      assert.equal(Object.hasOwn(now.dependencies ?? {}, name), false, `${name} removed from dependencies`)
      assert.equal(existsSync(join(f.modules, name)), false, `${name} removed from node_modules`)
    }
  } else {
    for (const name of plugins) assert.ok(now.dsh.profile.bundles.includes(name), `${name} stays enabled`)
    const current = Object.fromEntries(plugins.map(name => [name, read(join(f.modules, name, 'package.json')).version]))
    assert.deepEqual(current, allAt(expected))
  }
  assert.deepEqual(others.map(name => now.dependencies[name]), others.map(name => before.dependencies[name]))
  assert.equal(now.userNote, before.userNote)
  assert.deepEqual(others.map(name => read(join(f.modules, name, 'package.json'))), f.original.others)
  assert.deepEqual(f.user.map(p => readFileSync(p)), f.original.user)
  const originals = baselines(f.backup)
  assert.equal(originals.length, expectedBaselines, `expected ${expectedBaselines} original backup(s): ${originals}`)
  if (expectedBaselines === 1) assert.deepEqual(readFileSync(join(f.backup, originals[0], 'package.json')), f.original.manifest)
}

// The user reruns the same command; if it declines, its own message must name the way out, and that way must work.
async function recover(f, argv) {
  const rerun = await f.deploy(argv).catch(e => e)
  if (rerun.status) return rerun
  assert.match(rerun.message, /rollback|重跑|预检/, `${rerun.code} gives a next step`)
  const hint = rerun.upgradeBackup ? ['--upgrade-backup', rerun.upgradeBackup] : []
  return f.deploy([...f.rollback, ...hint])
}

const errnoFault = code => name => Object.assign(new Error(`${code}: fault at ${name}`), { code })
const faults = { 'disk full': 'ENOSPC', 'file in use': 'EBUSY', 'permission denied': 'EPERM' }
const installSteps = ['work', 'backup', 'upgrade-baseline.json', 'upgrade-pending.json', 'publish', 'native', 'verify', 'done']

for (const step of installSteps) {
  test(`install: power loss after ${step}, rerun recovers`, async t => {
    const f = fixture(t)
    f.crash(f.install, step, { target: version })
    const result = await recover(f, f.install)
    assertIntact(f, result.status === 'installed' ? version : previous)
  })
  for (const [label, code] of Object.entries(faults)) {
    test(`install: ${label} at ${step}, rerun recovers`, async t => {
      const f = fixture(t)
      await assert.rejects(f.deploy(f.install, { step: name => { if (name === step) throw errnoFault(code)(name) } }), { code, message: /^[^A-Za-z]+（E[A-Z]+）.*同一命令重跑/ })
      const result = await recover(f, f.install)
      assertIntact(f, result.status === 'installed' ? version : previous)
    })
  }
}

test('install: native write cut off after one target, rerun completes on the same baseline', async t => {
  const f = fixture(t)
  f.crash(f.install, 'native-partial', { target: version, only: [flash] })
  assert.equal((await f.deploy(f.install.filter(a => a !== '--apply'))).status, 'preflight-ok', 'preflight agrees with apply')
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version)
})

test('install: power loss after the native write dropped Purge but before the failure receipt', async t => {
  const f = fixture(t)
  f.crash(f.install, 'upgrade-failure.json', { target: version, damage: purge })
  const result = await recover(f, f.install)
  assert.equal(result.status, 'rolled-back')
  assertIntact(f, previous)
})

test('install: offline package missing, then cache restored, same command completes', async t => {
  const f = fixture(t)
  await assert.rejects(f.deploy(f.install, { invoke: () => {
    nativeAdd(f, version, { only: [bridge] })
    return { status: 1, detail: 'ERR_PNPM_NO_OFFLINE_TARBALL' }
  } }), error => error.code === 'CLI_FAILED' && /重跑安装/.test(error.message) && /ERR_PNPM_NO_OFFLINE_TARBALL/.test(error.message))
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version)
})

// Rollback after an install that dropped Purge: every rollback write step, each fault, then the same rollback again.
const rollbackSteps = ['work', 'backup', 'publish', 'repair', 'native', 'verify', 'done']
async function damaged(t) {
  const f = fixture(t)
  await assert.rejects(f.deploy(f.install, { invoke: () => { nativeAdd(f, version, { damage: purge }); return { status: 0 } } }), { code: 'PRESERVATION' })
  return f
}
for (const step of rollbackSteps) {
  test(`rollback: power loss after ${step}, same rollback finishes`, async t => {
    const f = await damaged(t)
    f.crash(f.rollback, step, { target: previous })
    assert.equal((await recover(f, f.rollback)).status, 'rolled-back')
    assertIntact(f, previous)
  })
  for (const [label, code] of Object.entries(faults)) {
    test(`rollback: ${label} at ${step}, same rollback finishes`, async t => {
      const f = await damaged(t)
      await assert.rejects(f.deploy(f.rollback, { step: name => { if (name === step) throw errnoFault(code)(name) } }), { code, message: /^[^A-Za-z]+（E[A-Z]+）.*同一命令重跑/ })
      assert.equal((await recover(f, f.rollback)).status, 'rolled-back')
      assertIntact(f, previous)
    })
  }
}

test('rollback: offline package missing mid-repair resumes after the cache is restored', async t => {
  const f = await damaged(t)
  await assert.rejects(f.deploy(f.rollback, { invoke: () => ({ status: 1, detail: 'ERR_PNPM_NO_OFFLINE_META' }) }), { code: 'CLI_FAILED' })
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  assertIntact(f, previous)
})

test('a plugin the user adds after an interrupted install is never erased by repair', async t => {
  const f = fixture(t)
  f.crash(f.install, 'upgrade-failure.json', { target: version, damage: purge })
  const manifest = read(f.manifest)
  manifest.dependencies['@later/new-plugin'] = '1.0.0'
  json(f.manifest, manifest)
  mkdirSync(join(f.modules, '@later/new-plugin'), { recursive: true })
  json(join(f.modules, '@later/new-plugin', 'package.json'), { name: '@later/new-plugin', version: '1.0.0' })
  await assert.rejects(f.deploy(f.rollback), { code: 'ROLLBACK_CONFLICT' })
  assert.equal(read(f.manifest).dependencies['@later/new-plugin'], '1.0.0')
})

test('long nested paths with spaces and Chinese work end to end', async t => {
  const f = fixture(t, { nest: Array.from({ length: 6 }, (_, i) => `很长的 目录 segment-${i}-${'x'.repeat(24)}`).join('\\') })
  assert.ok(f.manifest.length > 260, `path length ${f.manifest.length}`)
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  assertIntact(f, previous)
})

test('seamless: the install record is gone after a cut-off, yet rollback still restores Purge', async t => {
  const f = fixture(t)
  let origin
  await assert.rejects(f.deploy(f.install, { invoke: () => { nativeAdd(f, version, { damage: purge }); return { status: 0 } } }),
    error => { origin = error.upgradeBackup; return error.code === 'PRESERVATION' })
  rmSync(join(origin, 'upgrade-failure.json')) // the state a power loss before that write leaves
  const result = await recover(f, f.install)
  assert.equal(result.status, 'rolled-back')
  assertIntact(f, previous)
})

const later = '@later/new-plugin'
function addLater(f) {
  const manifest = read(f.manifest)
  manifest.dependencies[later] = '1.0.0'
  const idx = manifest.dsh.profile.bundles.indexOf(purge)
  manifest.dsh.profile.bundles.splice(idx, 0, later)
  json(f.manifest, manifest)
  mkdirSync(join(f.modules, later), { recursive: true })
  json(join(f.modules, later, 'package.json'), { name: later, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } })
}

test('a plugin added after a verified install survives rollback', async t => {
  const f = fixture(t)
  assert.equal((await f.deploy(f.install)).status, 'installed')
  addLater(f)
  const expectedBundles = read(f.manifest).dsh.profile.bundles
  const plan = await f.deploy(f.rollback.filter(arg => arg !== '--apply'))
  assert.equal(plan.status, 'preflight-ok')
  assert.equal(plan.repairNonTargets, undefined)
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  assertIntact(f, previous, { extraBundles: [later] })
  assert.deepEqual(read(f.manifest).dsh.profile.bundles, expectedBundles)
  assert.equal(read(f.manifest).dependencies[later], '1.0.0')
  assert.equal(read(join(f.modules, later, 'package.json')).version, '1.0.0')
})

test('after a completed rollback the same upgrade can run again once the user adds a plugin', async t => {
  const f = fixture(t)
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  addLater(f)
  const expectedBundles = read(f.manifest).dsh.profile.bundles
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version, { extraBundles: [later], expectedBaselines: 2 })
  assert.deepEqual(read(f.manifest).dsh.profile.bundles, expectedBundles)
  assert.equal(read(f.manifest).dependencies[later], '1.0.0')
  assert.equal(read(join(f.modules, later, 'package.json')).version, '1.0.0')
  // A subsequent rollback skips the spent baseline and rolls back cleanly without ambiguity.
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  assertIntact(f, previous, { extraBundles: [later], expectedBaselines: 2 })
  assert.deepEqual(read(f.manifest).dsh.profile.bundles, expectedBundles)
  assert.equal(read(f.manifest).dependencies[later], '1.0.0')
  assert.equal(read(join(f.modules, later, 'package.json')).version, '1.0.0')
})

// First-time install fault matrix (no --previous-version / --recovery-dir).
for (const step of installSteps) {
  test(`fresh install: power loss after ${step}, rerun recovers`, async t => {
    const f = fixture(t, { fresh: true })
    f.crash(f.install, step, { target: version })
    const result = await recover(f, f.install)
    assertIntact(f, result.status === 'installed' ? version : null)
  })
  for (const [label, code] of Object.entries(faults)) {
    test(`fresh install: ${label} at ${step}, rerun recovers`, async t => {
      const f = fixture(t, { fresh: true })
      await assert.rejects(f.deploy(f.install, { step: name => { if (name === step) throw errnoFault(code)(name) } }), { code, message: /^[^A-Za-z]+（E[A-Z]+）.*同一命令重跑/ })
      const result = await recover(f, f.install)
      assertIntact(f, result.status === 'installed' ? version : null)
    })
  }
}

test('fresh install: native write cut off after one target, rerun completes on the same baseline', async t => {
  const f = fixture(t, { fresh: true })
  f.crash(f.install, 'native-partial', { target: version, only: [flash] })
  assert.equal((await f.deploy(f.install.filter(a => a !== '--apply'))).status, 'preflight-ok', 'preflight agrees with apply')
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version)
})

test('fresh install: power loss after native write dropped Purge before the failure receipt', async t => {
  const f = fixture(t, { fresh: true })
  f.crash(f.install, 'upgrade-failure.json', { target: version, damage: purge })
  const result = await recover(f, f.install)
  assert.equal(result.status, 'rolled-back')
  assertIntact(f, null)
})

test('fresh install: offline package missing, then cache restored, same command completes', async t => {
  const f = fixture(t, { fresh: true })
  await assert.rejects(f.deploy(f.install, { invoke: () => {
    nativeAdd(f, version, { only: [bridge] })
    return { status: 1, detail: 'ERR_PNPM_NO_OFFLINE_TARBALL' }
  } }), error => error.code === 'CLI_FAILED' && /重跑安装/.test(error.message) && /移除这两款插件/.test(error.message) && /ERR_PNPM_NO_OFFLINE_TARBALL/.test(error.message))
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version)
})

// First-time install rollback fault matrix: removes both targets and cleans residual dsh.profile.bundles.
const freshRollbackSteps = ['work', 'backup', 'publish', 'repair', 'native', 'cleanup', 'verify', 'done']
async function damagedFresh(t) {
  const f = fixture(t, { fresh: true })
  await assert.rejects(f.deploy(f.install, { invoke: () => { nativeAdd(f, version, { damage: purge }); return { status: 0 } } }), { code: 'PRESERVATION' })
  return f
}
for (const step of freshRollbackSteps) {
  test(`fresh rollback: power loss after ${step}, same rollback finishes`, async t => {
    const f = await damagedFresh(t)
    f.crash(f.rollback, step)
    assert.equal((await recover(f, f.rollback)).status, 'rolled-back')
    assertIntact(f, null)
  })
  for (const [label, code] of Object.entries(faults)) {
    test(`fresh rollback: ${label} at ${step}, same rollback finishes`, async t => {
      const f = await damagedFresh(t)
      await assert.rejects(f.deploy(f.rollback, { step: name => { if (name === step) throw errnoFault(code)(name) } }), { code, message: /^[^A-Za-z]+（E[A-Z]+）.*同一命令重跑/ })
      assert.equal((await recover(f, f.rollback)).status, 'rolled-back')
      assertIntact(f, null)
    })
  }
}

test('fresh rollback: power loss after partial remove and after remove left residual bundles', async t => {
  for (const step of ['native-partial', 'cleanup']) {
    await t.test(step, async t => {
      const f = fixture(t, { fresh: true })
      assert.equal((await f.deploy(f.install)).status, 'installed')
      f.crash(f.rollback, step, step === 'native-partial' ? { only: [flash] } : {})
      assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
      assertIntact(f, null)
    })
  }
})

test('fresh rollback: offline package missing mid-repair resumes after the cache is restored', async t => {
  const f = await damagedFresh(t)
  await assert.rejects(f.deploy(f.rollback, { invoke: () => ({ status: 1, detail: 'ERR_PNPM_NO_OFFLINE_META' }) }), { code: 'CLI_FAILED' })
  assert.equal((await f.deploy(f.rollback)).status, 'rolled-back')
  assertIntact(f, null)
})

test('fresh install: a plugin added after install survives rollback and fresh install can run again', async t => {
  const f = fixture(t, { fresh: true })
  assert.equal((await f.deploy(f.install)).status, 'installed')
  addLater(f)
  const expectedAfterRollback = read(f.manifest).dsh.profile.bundles.filter(n => !plugins.includes(n))
  const plan = await f.deploy(f.rollback.filter(arg => arg !== '--apply'))
  assert.equal(plan.status, 'preflight-ok')
  assert.equal(plan.version, null)
  assert.equal(plan.repairNonTargets, undefined)
  const rolled = await f.deploy(f.rollback)
  assert.equal(rolled.status, 'rolled-back')
  assert.deepEqual(rolled.current, allAt(null))
  assertIntact(f, null, { extraBundles: [later] })
  assert.deepEqual(read(f.manifest).dsh.profile.bundles, expectedAfterRollback)
  assert.equal(read(f.manifest).dependencies[later], '1.0.0')
  assert.equal(read(join(f.modules, later, 'package.json')).version, '1.0.0')
  // Spent baseline is skipped, so fresh install can run again cleanly.
  assert.equal((await f.deploy(f.install)).status, 'installed')
  assertIntact(f, version, { extraBundles: [later], expectedBaselines: 2 })
  assert.equal(read(f.manifest).dependencies[later], '1.0.0')
  assert.equal(read(join(f.modules, later, 'package.json')).version, '1.0.0')
})

test('a wrong --dsh-home says what is wrong and where the default is, without raw English errors', async t => {
  const f = fixture(t)
  const home = f.install[f.install.indexOf('--dsh-home') + 1]
  for (const wrong of [join(f.root, '不存在的 目录'), f.backup, join(home, 'profiles')]) {
    const argv = f.install.map(arg => arg === home ? wrong : arg)
    await assert.rejects(f.deploy(argv.filter(arg => arg !== '--apply')), error => error.code === 'DSH_HOME'
      && error.message.includes(`${wrong} 不是 DSH_HOME：找不到其中的 profiles\\desktop`) && error.message.includes('%USERPROFILE%\\.dsh')
      && !/ENOENT|no such file/.test(error.message))
    // The CLI entry stops before any process probe, and prints the code once.
    const out = (() => { try { execFileSync(process.execPath, [script, ...argv.filter(arg => arg !== '--apply')], { stdio: 'pipe', windowsHide: true }) }
      catch (e) { return e.stderr.toString() } })()
    assert.match(out, /^DSH_HOME: .* 不是 DSH_HOME/)
    assert.doesNotMatch(out, /ENOENT|DSH_HOME: DSH_HOME/)
  }
  assert.deepEqual(readdirSync(f.backup), [])
})

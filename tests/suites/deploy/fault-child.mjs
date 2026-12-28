// Child for power-loss cases: process.exit() at a step leaves no catch/finally side effects behind,
// unlike an in-process throw. Only temporary fixture paths reach here; nothing is ever executed natively.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')

// Stand-in for the native `plugin add`: rewrites the two targets, optionally only one, optionally dropping a bundle.
export function nativeAdd(fixture, target, { only, damage } = {}) {
  const manifest = JSON.parse(readFileSync(fixture.manifest, 'utf8'))
  manifest.dependencies ??= {}
  for (const name of only ?? fixture.plugins) {
    manifest.dependencies[name] = `file:${name.slice(1).replace('/', '-')}-${target}.tgz`
    if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name)
    mkdirSync(join(fixture.modules, name), { recursive: true })
    json(join(fixture.modules, name, 'package.json'), { name, version: target })
  }
  if (damage) manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => name !== damage)
  json(fixture.manifest, manifest)
  writeFileSync(fixture.lockfile, `lockfile after ${target}\n`)
}

// Stand-in for the native `plugin remove` (forwards to pnpm): deletes dependencies and node_modules,
// leaving dsh.profile.bundles untouched so the deploy tool must clean up any residual entries.
export function nativeRemove(fixture, names = fixture.plugins, { only } = {}) {
  const manifest = JSON.parse(readFileSync(fixture.manifest, 'utf8'))
  for (const name of only ?? names) {
    delete manifest.dependencies?.[name]
    rmSync(join(fixture.modules, name), { recursive: true, force: true })
  }
  json(fixture.manifest, manifest)
  writeFileSync(fixture.lockfile, 'lockfile after remove\n')
}

if (import.meta.main) {
  const { module, argv, fixture, crashAt, native } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const { deployDesktop } = await import(pathToFileURL(module).href)
  try {
    const report = await deployDesktop(argv, {
      inspectProcesses: () => [], scratchRoot: fixture.scratch,
      step: name => { if (name === crashAt) process.exit(137) },
      invoke: (_bin, nativeArgs) => {
        if (nativeArgs[5] === 'remove') {
          // Like the bundled pnpm 11: an option `remove` does not know fails the command.
          if (nativeArgs.slice(6).some(arg => arg.startsWith('-') && !arg.startsWith('--store-dir='))) return { status: 1 }
          const requested = nativeArgs.slice(6).filter(arg => !arg.startsWith('-'))
          nativeRemove(fixture, requested, native)
        } else {
          nativeAdd(fixture, native.target, native)
        }
        if (crashAt === 'native-partial') process.exit(137)
        return { status: 0 }
      },
    })
    process.stdout.write(JSON.stringify({ report }))
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: { code: e.code, message: e.message, upgradeBackup: e.upgradeBackup } }))
  }
}

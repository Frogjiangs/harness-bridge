// @vitest-environment node
/** 换名报错时，备份只有在能证明原文件没变时才删。有些网络盘会先换成、再报错。 */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { applyClientFile } from '../src/client-config-file.ts'
import { planClientInit, type ClientFilePlan } from '../src/client-config-gen.ts'

const hook = vi.hoisted(() => ({ swapped: false }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return { ...real, renameSync(from: string, to: string) {
    if (hook.swapped) real.renameSync(from, to)
    throw Object.assign(Error('lost'), { code: 'EIO', syscall: 'rename' })
  } }
})

it.each([true, false])('换名报错，文件其实已换掉=%s', swapped => {
  hook.swapped = swapped
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'hb184-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const path = join(dir, 'mcp.json'), before = '{ "keep": 1 }\n'
  writeFileSync(path, before)
  const plan = planClientInit(['--client', 'cursor', '--config', path, '--write', '--lang', 'zh'],
    { runtime: { command: join(dir, 'node'), runAsNode: false }, entryPath: join(dir, 'dsh-bridge.mjs'), dshHome: join(dir, 'dsh'), customHome: true, windows: process.platform === 'win32' }) as ClientFilePlan
  expect(() => applyClientFile(plan)).toThrow()
  expect(readFileSync(path, 'utf8') === before).toBe(!swapped)
  const backups = readdirSync(dir).filter(name => name.endsWith('.bak'))
  expect(backups.map(name => readFileSync(join(dir, name), 'utf8'))).toEqual(swapped ? [before] : [])
})

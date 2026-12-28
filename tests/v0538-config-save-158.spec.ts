// @vitest-environment node
/** WORK-158 · v0.5.38: what is left on disk when saving a client's settings stops half way. */
import * as realFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ClientFilePlan } from '../src/client-config-gen.ts'

// The open file each descriptor belongs to, so a fault can be aimed at one file by name.
const fault = vi.hoisted(() => ({ write: undefined as RegExp | undefined, unlink: undefined as RegExp | undefined, opened: new Map<number, string>() }))
const failure = (code: string) => Object.assign(new Error(code), { code, syscall: 'fault' })

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    openSync(path: string, ...rest: [never, never]) {
      const fd = fs.openSync(path, ...rest)
      fault.opened.set(fd, path)
      return fd
    },
    writeFileSync(target: number | string, data: Buffer | string, options?: never) {
      if (fault.write?.test(typeof target === 'number' ? fault.opened.get(target) ?? '' : target)) {
        fs.writeFileSync(target, data.slice(0, 3), options)
        throw failure('ENOSPC')
      }
      fs.writeFileSync(target, data, options)
    },
    unlinkSync(path: string) {
      if (fault.unlink?.test(path)) throw failure('EPERM')
      fs.unlinkSync(path)
    },
  }
})
const { saveClientConfigFile } = await import('../src/client-config-file.ts')

let dir: string, path: string
const plan = () => ({ path, client: 'cursor' }) as ClientFilePlan
const files = () => realFs.readdirSync(dir).sort()

beforeEach(() => {
  dir = realFs.mkdtempSync(join(realFs.realpathSync(tmpdir()), 'hb158-save-'))
  path = join(dir, 'mcp.json')
})
afterEach(() => {
  fault.write = fault.unlink = undefined
  realFs.rmSync(dir, { recursive: true, force: true })
})

it('备份写到一半失败：清掉这次新建的残缺备份，原文件和已有备份都不动', () => {
  const before = Buffer.from('{ "mine": 1 }\n'), kept = path + '.dsh-bridge-earlier.bak'
  realFs.writeFileSync(path, before)
  realFs.writeFileSync(kept, 'earlier')
  fault.write = /\.bak$/
  expect(() => saveClientConfigFile(plan(), before, '{}\n')).toThrow('ENOSPC')
  expect(files()).toEqual(['mcp.json', 'mcp.json.dsh-bridge-earlier.bak'])
  expect(realFs.readFileSync(path)).toEqual(before)
  expect(realFs.readFileSync(kept, 'utf8')).toBe('earlier')
})

it('临时文件写到一半失败：只清掉自己的，别人留下的同名临时文件不碰', () => {
  fault.write = /\.tmp$/
  expect(() => saveClientConfigFile(plan(), undefined, '{}\n')).toThrow('ENOSPC')
  expect(files()).toEqual([])
  fault.write = undefined
  realFs.writeFileSync(path + '.dsh-bridge.tmp', 'theirs')
  expect(() => saveClientConfigFile(plan(), undefined, '{}\n')).toThrow('EEXIST')
  expect(realFs.readFileSync(path + '.dsh-bridge.tmp', 'utf8')).toBe('theirs')
})

it('文件已经写好、只是临时文件删不掉：按成功返回', () => {
  fault.unlink = /\.tmp$/
  expect(saveClientConfigFile(plan(), undefined, '{ "new": 1 }\n')).toBeUndefined()
  expect(realFs.readFileSync(path, 'utf8')).toBe('{ "new": 1 }\n')
})

it('失败原因不会被清理时的第二个错误盖住', () => {
  const before = Buffer.from('{}\n')
  realFs.writeFileSync(path, before)
  fault.write = /\.bak$/
  fault.unlink = /\.(tmp|bak)$/
  expect(() => saveClientConfigFile(plan(), before, '{ "a": 1 }\n')).toThrow('ENOSPC')
  expect(realFs.readFileSync(path)).toEqual(before)
})

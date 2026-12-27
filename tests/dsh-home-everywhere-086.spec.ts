/** 0.4.86：找 DSH 数据目录只剩一处写法（src/dsh-home.ts），空白和 `~` 开头的 DSH_HOME 处处一样解读；会话号不再靠 DSH 的运行时函数。 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { defaultConnectorCurrentDir, resolveDshHomeFromDeviceDir } from '../src/device-maintenance.ts'
import { defaultDshHome } from '../src/dsh-home.ts'
import { workFolder } from '../src/folders.ts'

const VALUES = [undefined, '', '   ', '~', '~/custom-086', '~\\custom-086', './rel-086', resolve('abs-086')]

describe('同一个 DSH_HOME，处处找到同一个目录', () => {
  it.each(VALUES)('DSH_HOME=%j', value => {
    vi.stubEnv('DSH_HOME', value)
    onTestFinished(() => { vi.unstubAllEnvs() })
    const home = resolveDshHome(), env = value === undefined ? {} : { DSH_HOME: value }
    expect(defaultDshHome()).toBe(home)
    expect(defaultDshHome(env)).toBe(home)
    expect(resolveDshHomeFromDeviceDir(resolve('elsewhere'), env)).toBe(home)
    expect(defaultConnectorCurrentDir(env, 'linux')).toBe(join(home, 'connector', 'current'))
  })
  it('Windows 上没设或只有空白时，连接器仍在 LOCALAPPDATA 下', () => {
    const base = resolve('local-086'), at = join(base, 'DSH-Bridge', 'connector', 'current')
    expect(defaultConnectorCurrentDir({ LOCALAPPDATA: base }, 'win32')).toBe(at)
    expect(defaultConnectorCurrentDir({ LOCALAPPDATA: base, DSH_HOME: '  ' }, 'win32')).toBe(at)
  })
  it('从授权目录倒推时不看 DSH_HOME', () => {
    const home = resolve('real-086')
    expect(resolveDshHomeFromDeviceDir(join(home, 'state', 'harness-bridge'), { DSH_HOME: '~/other' })).toBe(home)
  })
})

it('DSH_HOME 写成 ~ 开头时，DSH 自己的数据目录照样不给 T3 当工作文件夹', () => {
  const user = realpathSync.native(mkdtempSync(join(tmpdir(), 'hb-user-086-')))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(user, { recursive: true, force: true }) })
  const inside = join(user, 'dsh-data', 'state'), project = join(user, 'project')
  mkdirSync(inside, { recursive: true }); mkdirSync(project)
  vi.stubEnv('DSH_HOME', '~/dsh-data')
  expect(() => workFolder(inside, user)).toThrow('FOLDER_NOT_ALLOWED')
  expect(workFolder(project, user)).toBe(project)
})

it('src 里没有别处自己拼 .dsh，也不在运行时引用 DSH 的 SessionId', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f)).map(f => f.replaceAll('\\', '/'))
  const text = (f: string) => readFileSync(join('src', f), 'utf8')
  expect(files.filter(f => f !== 'dsh-home.ts' && /['"]\.dsh['"]/.test(text(f)))).toEqual([])
  expect(files.filter(f => /^import \{[^}]*\bSessionId\b[^}]*\} from/m.test(text(f)))).toEqual([])
  expect(text('subscription-cli.ts')).not.toContain('@deepseek-ai/')
  expect(homedir()).not.toBe('')
})
